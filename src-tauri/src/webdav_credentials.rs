use crate::webdav_upload::{CurlDav, Dav};
use tauri::{AppHandle, Manager};

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Credentials {
    pub(crate) username: String,
    pub(crate) app_password: String,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialStatus {
    configured: bool,
    username: Option<String>,
}

fn service(app: &AppHandle) -> String {
    format!("{}.webdav", app.config().identifier)
}

fn input_credentials(username: String, app_password: String) -> Result<Credentials, String> {
    let username = username.trim();
    if username.is_empty() || username.contains(':') || app_password.is_empty() {
        return Err("请输入坚果云账号和应用密码".into());
    }
    Ok(Credentials { username: username.into(), app_password })
}

fn save_credentials(
    credentials: Credentials,
    save: impl FnOnce(&Credentials) -> Result<(), String>,
) -> Result<CredentialStatus, String> {
    save(&credentials)?;
    Ok(CredentialStatus { configured: true, username: Some(credentials.username) })
}

fn verify_connection(client: &mut impl Dav) -> Result<(), String> {
    let response = client.request("PROPFIND", "", Some(b"<?xml version=\"1.0\"?><d:propfind xmlns:d=\"DAV:\"><d:prop><d:resourcetype/></d:prop></d:propfind>"), false)?;
    match response.status {
        207 => Ok(()),
        401 => Err("账号或应用密码无效（HTTP 401）".into()),
        429 => Err("坚果云请求过于频繁（HTTP 429），请稍后再验证".into()),
        503 => Err("坚果云服务暂时不可用（HTTP 503），请稍后再验证".into()),
        status => Err(format!("WebDAV 连接验证失败（HTTP {status}）")),
    }
}

pub(crate) fn resolve(
    app: &AppHandle,
    username: Option<String>,
    app_password: Option<String>,
) -> Result<Credentials, String> {
    match (username, app_password) {
        (Some(username), Some(app_password)) => input_credentials(username, app_password),
        (None, None) => platform::read(&service(app))?.ok_or("尚未开启自动同步，请先在设置中保存应用密码".into()),
        _ => Err("请输入坚果云账号和应用密码".into()),
    }
}

#[tauri::command]
pub async fn get_webdav_credential_status(app: AppHandle) -> Result<CredentialStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let saved = platform::read(&service(&app))?;
        Ok(CredentialStatus {
            configured: saved.is_some(),
            username: saved.map(|value| value.username),
        })
    }).await.map_err(|error| format!("读取系统凭据状态失败: {error}"))?
}

#[tauri::command]
pub async fn save_webdav_credentials(app: AppHandle, username: String, app_password: String) -> Result<CredentialStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let credentials = input_credentials(username, app_password)?;
        save_credentials(credentials, |value| platform::save(&service(&app), value))
    }).await.map_err(|error| format!("保存系统凭据失败: {error}"))?
}

#[tauri::command]
pub async fn verify_webdav_credentials(app: AppHandle, username: Option<String>, app_password: Option<String>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let credentials = resolve(&app, username, app_password)?;
        let root = app.path().app_data_dir().map_err(|_| "无法读取应用数据目录".to_string())?
            .join("webdav-connection-check");
        crate::photo_store::mkdir(&root)?;
        let mut client = CurlDav::new(&credentials.username, &credentials.app_password, &root)?;
        verify_connection(&mut client)
    }).await.map_err(|error| format!("WebDAV 连接验证任务异常: {error}"))?
}

#[cfg(test)]
mod credential_tests {
    use super::*;
    use crate::webdav_upload::Response;

    struct Verification(Result<u16, &'static str>);
    impl Dav for Verification {
        fn request(&mut self, method: &str, path: &str, body: Option<&[u8]>, create_only: bool) -> Result<Response, String> {
            assert_eq!(method, "PROPFIND");
            assert_eq!(path, "");
            assert!(body.is_some() && !create_only);
            self.0.map(|status| Response { status, body: vec![] }).map_err(str::to_string)
        }
    }

    #[test]
    fn local_save_survives_network_authentication_and_service_failures() {
        for response in [Err("offline"), Ok(401), Ok(503)] {
            let credentials = input_credentials(" a@example.com ".into(), "secret".into()).unwrap();
            let mut saved = None;
            let status = save_credentials(credentials, |value| {
                saved = Some((value.username.clone(), value.app_password.clone()));
                Ok(())
            }).unwrap();
            assert!(status.configured);
            assert_eq!(status.username.as_deref(), Some("a@example.com"));
            assert!(verify_connection(&mut Verification(response)).is_err());
            assert_eq!(saved, Some(("a@example.com".into(), "secret".into())));
        }
        assert!(verify_connection(&mut Verification(Ok(207))).is_ok());
        assert!(verify_connection(&mut Verification(Ok(503))).unwrap_err().contains("服务暂时不可用"));
    }

    #[test]
    fn invalid_input_and_failed_secure_storage_never_report_a_saved_credential() {
        for username in ["", "  ", "invalid:account"] {
            assert!(input_credentials(username.into(), "secret".into()).is_err());
        }
        assert!(input_credentials("a@example.com".into(), "".into()).is_err());
        let credentials = input_credentials("a@example.com".into(), "secret".into()).unwrap();
        let result = save_credentials(credentials, |_| Err("keychain unavailable".into()));
        assert!(matches!(result, Err(error) if error == "keychain unavailable"));
    }
}

#[tauri::command]
pub async fn clear_webdav_credentials(app: AppHandle) -> Result<CredentialStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        platform::delete(&service(&app))?;
        Ok(CredentialStatus { configured: false, username: None })
    }).await.map_err(|error| format!("移除系统凭据失败: {error}"))?
}

#[cfg(target_os = "macos")]
pub(crate) mod platform {
    use super::Credentials;
    use std::ffi::{c_char, c_void, CString};
    use std::ptr;

    const NOT_FOUND: i32 = -25300;
    const ACCOUNT: &[u8] = b"sync";

    #[link(name = "Security", kind = "framework")]
    extern "C" {
        fn SecKeychainOpen(path: *const c_char, keychain: *mut *mut c_void) -> i32;
        fn SecKeychainFindGenericPassword(keychain: *mut c_void, service_len: u32, service: *const c_char,
            account_len: u32, account: *const c_char, password_len: *mut u32, password: *mut *mut c_void,
            item: *mut *mut c_void) -> i32;
        fn SecKeychainAddGenericPassword(keychain: *mut c_void, service_len: u32, service: *const c_char,
            account_len: u32, account: *const c_char, password_len: u32, password: *const c_void,
            item: *mut *mut c_void) -> i32;
        fn SecKeychainItemModifyAttributesAndData(item: *mut c_void, attributes: *const c_void,
            length: u32, data: *const c_void) -> i32;
        fn SecKeychainItemDelete(item: *mut c_void) -> i32;
        fn SecKeychainItemFreeContent(attributes: *mut c_void, data: *mut c_void) -> i32;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" { fn CFRelease(value: *const c_void); }

    fn status(code: i32) -> Result<(), String> {
        if code == 0 { Ok(()) }
        else if code == -60008 { Err("macOS 无法授权访问登录钥匙串（OSStatus -60008）".into()) }
        else { Err(format!("macOS 钥匙串操作失败（OSStatus {code}）")) }
    }

    struct Keychain(*mut c_void);
    impl Drop for Keychain {
        fn drop(&mut self) {
            if !self.0.is_null() { unsafe { CFRelease(self.0); } }
        }
    }

    fn keychain() -> Result<Keychain, String> {
        // The isolated preview has a temporary HOME for its journal and Markdown.
        // Only its debug launcher supplies the real login keychain path.
        #[cfg(debug_assertions)]
        if let Ok(path) = std::env::var("MEMOS_PREVIEW_KEYCHAIN_PATH") {
            let path = CString::new(path).map_err(|_| "预览钥匙串路径无效".to_string())?;
            let mut item = ptr::null_mut();
            status(unsafe { SecKeychainOpen(path.as_ptr(), &mut item) })?;
            if item.is_null() { return Err("预览登录钥匙串不可用".into()); }
            return Ok(Keychain(item));
        }
        Ok(Keychain(ptr::null_mut()))
    }

    fn find(service: &str) -> Result<Option<(Vec<u8>, *mut c_void)>, String> {
        let keychain = keychain()?;
        let mut length = 0u32;
        let mut data = ptr::null_mut();
        let mut item = ptr::null_mut();
        let code = unsafe { SecKeychainFindGenericPassword(keychain.0, service.len() as u32,
            service.as_ptr().cast(), ACCOUNT.len() as u32, ACCOUNT.as_ptr().cast(),
            &mut length, &mut data, &mut item) };
        if code == NOT_FOUND { return Ok(None); }
        status(code)?;
        if data.is_null() || item.is_null() {
            if !data.is_null() { unsafe { SecKeychainItemFreeContent(ptr::null_mut(), data); } }
            if !item.is_null() { unsafe { CFRelease(item); } }
            return Err("macOS 钥匙串返回了不完整的凭据".into());
        }
        let bytes = unsafe { std::slice::from_raw_parts(data.cast::<u8>(), length as usize).to_vec() };
        unsafe { SecKeychainItemFreeContent(ptr::null_mut(), data); }
        Ok(Some((bytes, item)))
    }

    pub(crate) fn read(service: &str) -> Result<Option<Credentials>, String> {
        let Some((bytes, item)) = find(service)? else { return Ok(None); };
        unsafe { CFRelease(item); }
        let credential: Credentials = serde_json::from_slice(&bytes).map_err(|_| "系统凭据格式无效".to_string())?;
        if credential.username.trim().is_empty() || credential.app_password.is_empty() {
            return Err("系统凭据内容无效".into());
        }
        Ok(Some(credential))
    }

    pub(crate) fn save(service: &str, credentials: &Credentials) -> Result<(), String> {
        let bytes = serde_json::to_vec(credentials).map_err(|error| error.to_string())?;
        let code = match find(service)? {
            Some((_, item)) => {
                let code = unsafe { SecKeychainItemModifyAttributesAndData(item, ptr::null(), bytes.len() as u32, bytes.as_ptr().cast()) };
                unsafe { CFRelease(item); }
                code
            }
            None => {
                let keychain = keychain()?;
                unsafe { SecKeychainAddGenericPassword(keychain.0, service.len() as u32, service.as_ptr().cast(),
                    ACCOUNT.len() as u32, ACCOUNT.as_ptr().cast(), bytes.len() as u32, bytes.as_ptr().cast(), ptr::null_mut()) }
            }
        };
        status(code)
    }

    pub(crate) fn delete(service: &str) -> Result<(), String> {
        let Some((_, item)) = find(service)? else { return Ok(()); };
        let code = unsafe { SecKeychainItemDelete(item) };
        unsafe { CFRelease(item); }
        status(code)
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::{input_credentials, platform, save_credentials, Credentials};

    #[test]
    #[ignore = "creates and removes a temporary macOS Keychain item"]
    fn keychain_roundtrip() {
        let service = format!("com.memos.desktop.credential-test.{}", std::process::id());
        struct Cleanup(String);
        impl Drop for Cleanup { fn drop(&mut self) { let _ = platform::delete(&self.0); } }
        let _cleanup = Cleanup(service.clone());
        let saved = save_credentials(input_credentials(" a@example.com ".into(), "temporary-one".into()).unwrap(), |credentials| platform::save(&service, credentials)).unwrap();
        assert!(saved.configured);
        assert_eq!(saved.username.as_deref(), Some("a@example.com"));
        assert_eq!(platform::read(&service).unwrap().unwrap().app_password, "temporary-one");
        platform::save(&service, &Credentials { username: "b@example.com".into(), app_password: "temporary-two".into() }).unwrap();
        assert_eq!(platform::read(&service).unwrap().unwrap().username, "b@example.com");
        platform::delete(&service).unwrap();
        assert!(platform::read(&service).unwrap().is_none());
    }
}

#[cfg(target_os = "windows")]
pub(crate) mod platform {
    use super::Credentials;
    use std::ffi::c_void;
    use std::ptr;

    const CRED_TYPE_GENERIC: u32 = 1;
    const CRED_PERSIST_LOCAL_MACHINE: u32 = 2;
    const ERROR_NOT_FOUND: i32 = 1168;
    const MAX_BLOB_BYTES: usize = 5 * 512;

    #[repr(C)]
    struct FileTime { low: u32, high: u32 }

    #[repr(C)]
    struct CredentialW {
        flags: u32,
        kind: u32,
        target_name: *mut u16,
        comment: *mut u16,
        last_written: FileTime,
        blob_size: u32,
        blob: *mut u8,
        persist: u32,
        attribute_count: u32,
        attributes: *mut c_void,
        target_alias: *mut u16,
        user_name: *mut u16,
    }

    #[link(name = "Advapi32")]
    extern "system" {
        fn CredReadW(target_name: *const u16, kind: u32, flags: u32, credential: *mut *mut CredentialW) -> i32;
        fn CredWriteW(credential: *const CredentialW, flags: u32) -> i32;
        fn CredDeleteW(target_name: *const u16, kind: u32, flags: u32) -> i32;
        fn CredFree(buffer: *mut c_void);
    }

    struct ReadCredential(*mut CredentialW);
    impl Drop for ReadCredential {
        fn drop(&mut self) { unsafe { CredFree(self.0.cast()); } }
    }

    fn target_name(service: &str) -> Vec<u16> {
        service.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn failure(action: &str) -> String {
        format!("Windows 凭据管理器{action}失败：{}", std::io::Error::last_os_error())
    }

    pub(crate) fn read(service: &str) -> Result<Option<Credentials>, String> {
        let target = target_name(service);
        let mut item = ptr::null_mut();
        if unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut item) } == 0 {
            let error = std::io::Error::last_os_error();
            return if error.raw_os_error() == Some(ERROR_NOT_FOUND) { Ok(None) }
                else { Err(format!("Windows 凭据管理器读取失败：{error}")) };
        }
        if item.is_null() { return Err("Windows 凭据管理器返回了空凭据".into()); }
        let item = ReadCredential(item);
        let saved = unsafe { &*item.0 };
        if saved.blob_size == 0 || saved.blob_size as usize > MAX_BLOB_BYTES || saved.blob.is_null() {
            return Err("Windows 凭据管理器返回了无效凭据".into());
        }
        let bytes = unsafe { std::slice::from_raw_parts(saved.blob, saved.blob_size as usize) };
        let credentials: Credentials = serde_json::from_slice(bytes).map_err(|_| "系统凭据格式无效".to_string())?;
        if credentials.username.trim().is_empty() || credentials.app_password.is_empty() {
            return Err("系统凭据内容无效".into());
        }
        Ok(Some(credentials))
    }

    pub(crate) fn save(service: &str, credentials: &Credentials) -> Result<(), String> {
        let mut target = target_name(service);
        let mut bytes = serde_json::to_vec(credentials).map_err(|error| error.to_string())?;
        if bytes.len() > MAX_BLOB_BYTES { return Err("应用密码过长，超出 Windows 凭据管理器容量".into()); }
        let item = CredentialW {
            flags: 0,
            kind: CRED_TYPE_GENERIC,
            target_name: target.as_mut_ptr(),
            comment: ptr::null_mut(),
            last_written: FileTime { low: 0, high: 0 },
            blob_size: bytes.len() as u32,
            blob: bytes.as_mut_ptr(),
            persist: CRED_PERSIST_LOCAL_MACHINE,
            attribute_count: 0,
            attributes: ptr::null_mut(),
            target_alias: ptr::null_mut(),
            user_name: ptr::null_mut(),
        };
        if unsafe { CredWriteW(&item, 0) } == 0 { return Err(failure("保存")); }
        Ok(())
    }

    pub(crate) fn delete(service: &str) -> Result<(), String> {
        let target = target_name(service);
        if unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) } == 0 {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_NOT_FOUND) {
                return Err(format!("Windows 凭据管理器删除失败：{error}"));
            }
        }
        Ok(())
    }
}

#[cfg(all(test, target_os = "windows"))]
mod windows_tests {
    use super::{platform, Credentials};

    #[test]
    #[ignore = "creates and removes a temporary Windows Credential Manager item"]
    fn credential_manager_roundtrip() {
        let service = format!("com.memos.desktop.credential-test.{}", std::process::id());
        struct Cleanup(String);
        impl Drop for Cleanup { fn drop(&mut self) { let _ = platform::delete(&self.0); } }
        let _cleanup = Cleanup(service.clone());
        assert!(platform::read(&service).unwrap().is_none());
        platform::save(&service, &Credentials { username: "a@example.com".into(), app_password: "temporary-one".into() }).unwrap();
        assert_eq!(platform::read(&service).unwrap().unwrap().app_password, "temporary-one");
        platform::save(&service, &Credentials { username: "b@example.com".into(), app_password: "temporary-two".into() }).unwrap();
        assert_eq!(platform::read(&service).unwrap().unwrap().username, "b@example.com");
        platform::delete(&service).unwrap();
        assert!(platform::read(&service).unwrap().is_none());
    }
}

#[cfg(target_os = "android")]
pub(crate) mod platform {
    use super::Credentials;
    fn slot(service: &str) -> &'static str {
        if service.ends_with(".cloudflare") { "cloudflare" } else { "webdav" }
    }
    pub(crate) fn read(service: &str) -> Result<Option<Credentials>, String> {
        crate::android::call("readCredentials", serde_json::json!({ "slot": slot(service) }))
    }
    pub(crate) fn save(service: &str, credentials: &Credentials) -> Result<(), String> {
        crate::android::call("saveCredentials", serde_json::json!({
            "slot": slot(service),
            "username": credentials.username,
            "appPassword": credentials.app_password,
        }))
    }
    pub(crate) fn delete(service: &str) -> Result<(), String> {
        crate::android::call("clearCredentials", serde_json::json!({ "slot": slot(service) }))
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "android")))]
pub(crate) mod platform {
    use super::Credentials;
    pub(crate) fn read(_: &str) -> Result<Option<Credentials>, String> { Ok(None) }
    pub(crate) fn save(_: &str, _: &Credentials) -> Result<(), String> { Err("此设备尚不支持系统安全保存同步密码，请使用手动同步".into()) }
    pub(crate) fn delete(_: &str) -> Result<(), String> { Ok(()) }
}
