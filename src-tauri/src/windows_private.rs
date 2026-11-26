//! Restrict newly created backup objects before writing any private bytes.
use std::os::windows::ffi::OsStrExt;
use std::{ffi::c_void, path::Path, ptr};

#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> isize;
    fn CloseHandle(handle: isize) -> i32;
    fn LocalFree(memory: *mut c_void) -> *mut c_void;
    fn CreateDirectoryW(path: *const u16, attributes: *const SecurityAttributes) -> i32;
    fn CreateFileW(
        path: *const u16,
        access: u32,
        sharing: u32,
        attributes: *const SecurityAttributes,
        disposition: u32,
        flags: u32,
        template: isize,
    ) -> isize;
    fn GetVolumePathNameW(path: *const u16, volume: *mut u16, length: u32) -> i32;
    fn GetVolumeInformationW(
        root: *const u16,
        name: *mut u16,
        name_size: u32,
        serial: *mut u32,
        max_component: *mut u32,
        flags: *mut u32,
        filesystem: *mut u16,
        filesystem_size: u32,
    ) -> i32;
}
#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(process: isize, access: u32, token: *mut isize) -> i32;
    fn GetTokenInformation(
        token: isize,
        class: u32,
        buffer: *mut c_void,
        length: u32,
        needed: *mut u32,
    ) -> i32;
    fn ConvertSidToStringSidW(sid: *mut c_void, text: *mut *mut u16) -> i32;
    fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
        text: *const u16,
        revision: u32,
        descriptor: *mut *mut c_void,
        size: *mut u32,
    ) -> i32;

}
struct Token(isize);
impl Drop for Token {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}
struct Allocation(*mut c_void);
impl Drop for Allocation {
    fn drop(&mut self) {
        unsafe {
            LocalFree(self.0);
        }
    }
}

fn error() -> String {
    format!("保护备份访问权限失败: {}", std::io::Error::last_os_error())
}
fn current_sid() -> Result<String, String> {
    let mut token = 0;
    if unsafe { OpenProcessToken(GetCurrentProcess(), 8, &mut token) } == 0 {
        return Err(error());
    }
    let token = Token(token);
    let mut needed = 0;
    unsafe {
        GetTokenInformation(token.0, 1, ptr::null_mut(), 0, &mut needed);
    }
    if needed < std::mem::size_of::<usize>() as u32 || needed > 1024 * 1024 {
        return Err(error());
    }
    // usize storage ensures TOKEN_USER's pointer field is aligned.
    let mut buffer = vec![
        0usize;
        (needed as usize + std::mem::size_of::<usize>() - 1)
            / std::mem::size_of::<usize>()
    ];
    if unsafe { GetTokenInformation(token.0, 1, buffer.as_mut_ptr().cast(), needed, &mut needed) }
        == 0
    {
        return Err(error());
    }
    let sid = buffer[0] as *mut c_void;
    let mut text = ptr::null_mut();
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return Err(error());
    }
    let _memory = Allocation(text.cast());
    let mut length = 0;
    while length < 512 && unsafe { *text.add(length) } != 0 {
        length += 1;
    }
    if length == 512 {
        return Err("当前账户 SID 无效".into());
    }
    String::from_utf16(unsafe { std::slice::from_raw_parts(text, length) })
        .map_err(|_| "当前账户 SID 无效".into())
}

fn descriptor() -> Result<Allocation, String> {
    let sid = current_sid()?;
    // Protected DACL: current user and SYSTEM only; new children inherit it.
    let sddl: Vec<u16> = format!("D:P(A;OICI;FA;;;{sid})(A;OICI;FA;;;SY)")
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let mut descriptor = ptr::null_mut();
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut descriptor,
            ptr::null_mut(),
        )
    } == 0
    {
        return Err(error());
    }
    Ok(Allocation(descriptor))
}

#[repr(C)]
struct SecurityAttributes {
    length: u32,
    descriptor: *mut c_void,
    inherit: i32,
}
fn wide(path: &Path) -> Result<Vec<u16>, String> {
    let text: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    if text[..text.len() - 1].contains(&0) {
        return Err("路径无效".into());
    }
    Ok(text)
}
fn require_acl(path: &Path) -> Result<(), String> {
    let parent = wide(path.parent().ok_or("路径无效")?)?;
    let mut volume = vec![0u16; 32768];
    let mut flags = 0;
    if unsafe { GetVolumePathNameW(parent.as_ptr(), volume.as_mut_ptr(), volume.len() as u32) } == 0
        || unsafe {
            GetVolumeInformationW(
                volume.as_ptr(),
                ptr::null_mut(),
                0,
                ptr::null_mut(),
                ptr::null_mut(),
                &mut flags,
                ptr::null_mut(),
                0,
            )
        } == 0
    {
        return Err(error());
    }
    if flags & 8 == 0 {
        return Err("当前磁盘不支持备份访问权限保护，请选择支持权限控制的目录".into());
    }
    Ok(())
}
fn attributes(descriptor: &Allocation) -> SecurityAttributes {
    SecurityAttributes {
        length: std::mem::size_of::<SecurityAttributes>() as u32,
        descriptor: descriptor.0,
        inherit: 0,
    }
}
pub(crate) fn create_directory(path: &Path) -> Result<(), String> {
    require_acl(path)?;
    let descriptor = descriptor()?;
    let attributes = attributes(&descriptor);
    let path = wide(path)?;
    if unsafe { CreateDirectoryW(path.as_ptr(), &attributes) } == 0 {
        return Err(error());
    }
    Ok(())
}
pub(crate) fn create_file(path: &Path) -> Result<std::fs::File, String> {
    use std::os::windows::io::FromRawHandle;
    require_acl(path)?;
    let descriptor = descriptor()?;
    let attributes = attributes(&descriptor);
    let path = wide(path)?;
    // CREATE_NEW rejects existing files; the private DACL is installed by the creation itself.
    let handle = unsafe { CreateFileW(path.as_ptr(), 0x40000000, 0, &attributes, 1, 0x80, 0) };
    if handle == -1 {
        return Err(error());
    }
    Ok(unsafe { std::fs::File::from_raw_handle(handle as _) })
}
