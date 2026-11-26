//! Portable backup copies are verified before import and never overwrite a destination file.
use crate::photo_store::{regular, same_bytes, sync_dir};
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use tauri::{AppHandle, State};
#[derive(Default)]
pub struct BackupTransferState(std::sync::Arc<std::sync::Mutex<()>>);

pub(crate) fn private_dir(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        crate::windows_private::create_directory(path)
    }
    #[cfg(not(windows))]
    {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(path).map_err(|error| error.to_string())
    }
}
fn private_file(path: &Path) -> Result<fs::File, String> {
    #[cfg(windows)]
    {
        crate::windows_private::create_file(path)
    }
    #[cfg(not(windows))]
    {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        options.open(path).map_err(|e| e.to_string())
    }
}

// Atomic no-replace rename also works on disks without hard-link support.
pub(crate) fn publish_new(source: &Path, target: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let from =
            std::ffi::CString::new(source.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
        let to =
            std::ffi::CString::new(target.as_os_str().as_bytes()).map_err(|e| e.to_string())?;
        #[cfg(target_os = "macos")]
        let result = unsafe {
            extern "C" {
                fn renamex_np(
                    from: *const std::ffi::c_char,
                    to: *const std::ffi::c_char,
                    flags: u32,
                ) -> i32;
            }
            renamex_np(from.as_ptr(), to.as_ptr(), 0x00000004) // SDK sys/stdio.h: RENAME_EXCL
        };
        #[cfg(target_os = "linux")]
        let result = unsafe {
            extern "C" {
                fn renameat2(
                    from_fd: i32,
                    from: *const std::ffi::c_char,
                    to_fd: i32,
                    to: *const std::ffi::c_char,
                    flags: u32,
                ) -> i32;
            }
            renameat2(-100, from.as_ptr(), -100, to.as_ptr(), 1) // AT_FDCWD, RENAME_NOREPLACE
        };
        #[cfg(target_os = "android")]
        let result = {
            #[cfg(target_arch = "aarch64")]
            const SYS_RENAMEAT2: std::ffi::c_long = 276;
            #[cfg(target_arch = "x86_64")]
            const SYS_RENAMEAT2: std::ffi::c_long = 316;
            #[cfg(target_arch = "arm")]
            const SYS_RENAMEAT2: std::ffi::c_long = 382;
            #[cfg(target_arch = "x86")]
            const SYS_RENAMEAT2: std::ffi::c_long = 353;
            extern "C" {
                fn syscall(num: std::ffi::c_long, ...) -> std::ffi::c_long;
            }
            unsafe {
                syscall(
                    SYS_RENAMEAT2,
                    -100_i32,
                    from.as_ptr(),
                    -100_i32,
                    to.as_ptr(),
                    1_u32,
                ) as i32
            }
        };
        #[cfg(any(target_os = "macos", target_os = "linux", target_os = "android"))]
        if result != 0 {
            return Err(format!(
                "发布失败，未覆盖已有文件: {}",
                std::io::Error::last_os_error()
            ));
        }
        #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "android")))]
        return Err("当前平台不支持无覆盖发布".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let from: Vec<_> = source.as_os_str().encode_wide().chain(Some(0)).collect();
        let to: Vec<_> = target.as_os_str().encode_wide().chain(Some(0)).collect();
        if from[..from.len() - 1].contains(&0) || to[..to.len() - 1].contains(&0) {
            return Err("路径无效".into());
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
        }
        if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 8) } == 0 {
            return Err(format!(
                "发布失败，未覆盖已有文件: {}",
                std::io::Error::last_os_error()
            ));
        }
    }
    sync_dir(target.parent().ok_or("目标路径无效")?)
}

pub(crate) fn write_private_new(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let temporary = path.with_extension(unique_name("partial")?);
    let mut file = private_file(&temporary)?;
    file.write_all(bytes)
        .and_then(|_| file.sync_all())
        .map_err(|e| e.to_string())?;
    drop(file);
    publish_new(&temporary, path)
}

pub(crate) fn external_path(value: &str, directory: bool) -> Result<PathBuf, String> {
    let path = PathBuf::from(value.trim());
    if !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err("请输入已存在的完整路径".into());
    }
    // Reject links at each component, including Windows junctions/reparse points.
    let mut ancestor = PathBuf::new();
    let parts: Vec<_> = path.components().collect();
    for (index, part) in parts.iter().enumerate() {
        ancestor.push(part.as_os_str());
        let _metadata =
            fs::symlink_metadata(&ancestor).map_err(|error| format!("路径不可读: {error}"))?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if _metadata.file_attributes() & 0x400 != 0 {
                return Err("路径不能包含链接或连接点".into());
            }
        }
        regular(&ancestor, index + 1 < parts.len() || directory)?;
    }
    Ok(path)
}

pub(crate) fn unique_name(prefix: &str) -> Result<String, String> {
    static NEXT_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let seq = NEXT_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    Ok(format!(
        "{prefix}-{}-{}-{seq}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_nanos(),
        std::process::id()
    ))
}

fn copy_same(source: &Path, target: &Path) -> Result<(), String> {
    regular(source, false)?;
    if fs::symlink_metadata(target).is_ok() {
        regular(target, false)?;
        return if same_bytes(source, target)? {
            Ok(())
        } else {
            Err("目标已有不同内容，已保留原文件".into())
        };
    }
    let temporary = target.with_extension(unique_name("partial")?);
    let mut input = fs::File::open(source).map_err(|error| error.to_string())?;
    let mut output = private_file(&temporary)?;
    std::io::copy(&mut input, &mut output).map_err(|error| error.to_string())?;
    output
        .flush()
        .and_then(|_| output.sync_all())
        .map_err(|error| error.to_string())?;
    drop(output);
    if !same_bytes(source, &temporary)? {
        return Err("复制期间源文件发生变化，请重试".into());
    }
    publish_new(&temporary, target)
}

fn transfer_at(source_root: &Path, id: &str, destination: &Path) -> Result<PathBuf, String> {
    let source = crate::verify_backup_at(source_root, id)?;
    regular(destination, true)?;
    let target = destination.join(id);
    if source == target {
        return Ok(source);
    }
    let manifest = crate::read_backup_manifest(&source)?;
    let mut files = vec![
        PathBuf::from("manifest.json"),
        PathBuf::from("photo-index.json"),
    ];
    files.extend(
        manifest
            .markdown
            .iter()
            .map(|item| PathBuf::from("markdown").join(&item.filename)),
    );
    files.extend(
        crate::backup_photos(&manifest.snapshot)?
            .iter()
            .map(|item| PathBuf::from("photos").join(format!("{}.blob", item.id))),
    );
    files.push(PathBuf::from("checksums.json"));
    if fs::symlink_metadata(&target).is_ok() {
        crate::verify_backup_at(destination, id)?;
        for file in &files {
            regular(&target.join(file), false)?;
            if !same_bytes(&source.join(file), &target.join(file))? {
                return Err("目标已有不同内容，已保留原备份".into());
            }
        }
        return Ok(target);
    }
    let staging = destination.join(format!(".{}", unique_name("backup-transfer")?));
    private_dir(&staging)?;
    let partial = staging.join(id);
    private_dir(&partial)?;
    for dir in ["markdown", "photos"] {
        private_dir(&partial.join(dir))?;
    }
    for file in &files {
        copy_same(&source.join(file), &partial.join(file))?;
    }
    crate::verify_backup_at(source_root, id)?;
    crate::verify_backup_at(&staging, id)?;
    sync_dir(&partial.join("markdown"))?;
    sync_dir(&partial.join("photos"))?;
    sync_dir(&partial)?;
    publish_new(&partial, &target)?;
    crate::verify_backup_at(destination, id)?;
    sync_dir(&target)?;
    sync_dir(destination)?;
    Ok(target)
}

#[tauri::command]
pub async fn export_local_backup(
    app: AppHandle,
    state: State<'_, BackupTransferState>,
    backup_id: String,
    destination: String,
) -> Result<String, String> {
    let lock = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock.lock().map_err(|error| error.to_string())?;
        let destination = external_path(&destination, true)?;
        transfer_at(&crate::backup_root(&app)?, &backup_id, &destination)
            .map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn import_external_backup(
    app: AppHandle,
    state: State<'_, BackupTransferState>,
    source: String,
) -> Result<String, String> {
    let lock = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = lock.lock().map_err(|error| error.to_string())?;
        let source = external_path(&source, true)?;
        let id = source
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("备份目录名称无效")?;
        let root = crate::backup_root(&app)?;
        crate::photo_store::mkdir(&root)?;
        transfer_at(source.parent().ok_or("备份目录无效")?, id, &root)?;
        Ok(id.into())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(serde::Deserialize)]
pub struct MemoExport {
    filename: String,
    content: String,
}

fn is_reserved_windows_name(segment: &str) -> bool {
    let base = segment
        .split('.')
        .next()
        .unwrap_or(segment)
        .to_ascii_uppercase();
    matches!(
        base.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn is_safe_export_segment(segment: &str) -> bool {
    if segment.is_empty()
        || segment == "."
        || segment == ".."
        || segment.trim() != segment
        || segment.ends_with('.')
        || segment.len() > 240
    {
        return false;
    }
    if segment
        .chars()
        .any(|c| c.is_control() || matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*'))
    {
        return false;
    }
    !is_reserved_windows_name(segment)
}

fn is_safe_export_relative_path(path: &str) -> bool {
    if path.is_empty()
        || path.contains(['\\', '\0'])
        || path.starts_with('/')
        || path.ends_with('/')
    {
        return false;
    }
    let segments: Vec<&str> = path.split('/').collect();
    if segments.is_empty() || segments.len() > 16 {
        return false;
    }
    if !segments.iter().all(|segment| is_safe_export_segment(segment)) {
        return false;
    }
    let filename = segments[segments.len() - 1];
    if filename.len() <= 3 || !filename[filename.len() - 3..].eq_ignore_ascii_case(".md") {
        return false;
    }
    let stem = &filename[..filename.len() - 3];
    !stem.is_empty() && stem.trim() == stem && !stem.ends_with('.')
}

fn export_memo_files_to(destination: &Path, files: &[MemoExport]) -> Result<PathBuf, String> {
    if files.is_empty() {
        return Err("请选择 Memo".into());
    }
    let mut file_paths = std::collections::BTreeSet::new();
    let mut dir_paths = std::collections::BTreeSet::new();
    for file in files {
        if !is_safe_export_relative_path(&file.filename) {
            return Err("Memo 文件名无效或包含不安全路径".into());
        }
        let lowered = file.filename.to_lowercase();
        if !file_paths.insert(lowered.clone()) {
            return Err("Memo 文件名重复".into());
        }
        let segments: Vec<&str> = lowered.split('/').collect();
        for depth in 1..segments.len() {
            dir_paths.insert(segments[..depth].join("/"));
        }
    }
    if file_paths.iter().any(|path| dir_paths.contains(path)) {
        return Err("Memo 导出路径存在目录与文件冲突".into());
    }

    let folder = destination.join(unique_name("memos-export")?);
    private_dir(&folder)?;
    let mut created_dirs = std::collections::BTreeSet::new();
    for file in files {
        let segments: Vec<&str> = file.filename.split('/').collect();
        let mut current = folder.clone();
        for dir_segment in &segments[..segments.len() - 1] {
            current.push(dir_segment);
            if created_dirs.insert(current.clone()) {
                private_dir(&current)?;
            }
        }
        let target = current.join(segments[segments.len() - 1]);
        write_private_new(&target, file.content.as_bytes())?;
    }
    for dir in created_dirs.iter().rev() {
        sync_dir(dir)?;
    }
    sync_dir(&folder)?;
    sync_dir(destination)?;
    Ok(folder)
}

#[tauri::command]
pub async fn export_memo_files(
    destination: String,
    files: Vec<MemoExport>,
) -> Result<String, String> {
    let destination = external_path(&destination, true)?;
    let folder = export_memo_files_to(&destination, &files)?;
    Ok(folder.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (PathBuf, String) {
        let base = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(unique_name("memos-transfer-test").unwrap());
        fs::create_dir_all(base.join("notes")).unwrap();
        fs::create_dir(base.join("external")).unwrap();
        fs::write(base.join("notes/one.md"), b"memo").unwrap();
        let bytes = vec![0x5a; 700 * 1024];
        let snapshot = serde_json::json!({"format":"memos-local-backup-v1", "createdAt":"2026-10-10T00:00:00Z", "savedMemos":[], "todoItems":[], "planItems":[], "planTags":[], "photos":[{"id":"photo-one", "size":bytes.len(), "mimeType":"image/png"}]});
        let id =
            crate::begin_backup_at(&base.join("backups"), &base.join("notes"), snapshot).unwrap();
        for (index, chunk) in bytes.chunks(256 * 1024).enumerate() {
            crate::append_backup_photo_at(
                &base.join("backups"),
                &id,
                "photo-one",
                (index * 256 * 1024) as u64,
                chunk,
            )
            .unwrap();
        }
        crate::finish_backup_at(&base.join("backups"), &id).unwrap();
        (base, id)
    }
    #[test]
    fn external_copy_roundtrip_retries_and_rejects_collision_or_corruption() {
        let (base, id) = fixture();
        let external = transfer_at(&base.join("backups"), &id, &base.join("external")).unwrap();
        assert_eq!(
            transfer_at(&base.join("backups"), &id, &base.join("external")).unwrap(),
            external
        );
        fs::create_dir(base.join("imported")).unwrap();
        transfer_at(&base.join("external"), &id, &base.join("imported")).unwrap();
        assert!(same_bytes(
            &base.join("backups").join(&id).join("markdown/one.md"),
            &base.join("imported").join(&id).join("markdown/one.md")
        )
        .unwrap());
        assert!(same_bytes(
            &base.join("backups").join(&id).join("photos/photo-one.blob"),
            &base
                .join("imported")
                .join(&id)
                .join("photos/photo-one.blob")
        )
        .unwrap());
        fs::write(external.join("markdown/one.md"), b"bad!").unwrap();
        assert!(transfer_at(&base.join("backups"), &id, &base.join("external")).is_err());
        assert_eq!(fs::read(external.join("markdown/one.md")).unwrap(), b"bad!");
        assert!(transfer_at(&base.join("external"), &id, &base.join("imported")).is_err());
    }
    #[test]
    fn unfinished_staging_is_not_published_and_retry_uses_a_new_staging_area() {
        let (base, id) = fixture();
        let staging = base.join("external/.backup-transfer-interrupted");
        fs::create_dir(&staging).unwrap();
        let target = staging.join(&id);
        fs::create_dir(&target).unwrap();
        fs::create_dir(target.join("markdown")).unwrap();
        fs::write(target.join("markdown/one.md"), b"memo").unwrap();
        assert!(crate::verify_backup_at(&base.join("external"), &id).is_err());
        transfer_at(&base.join("backups"), &id, &base.join("external")).unwrap();
        assert!(target.exists());
        assert!(crate::verify_backup_at(&base.join("external"), &id).is_ok());
    }
    #[test]
    fn no_replace_publication_preserves_existing_files_and_empty_directories() {
        let (base, _) = fixture();
        fs::write(base.join("first"), b"first").unwrap();
        fs::write(base.join("target"), b"target").unwrap();
        assert!(publish_new(&base.join("first"), &base.join("target")).is_err());
        assert_eq!(fs::read(base.join("target")).unwrap(), b"target");
        fs::create_dir(base.join("dir1")).unwrap();
        fs::create_dir(base.join("dir2")).unwrap();
        assert!(publish_new(&base.join("dir1"), &base.join("dir2")).is_err());
        assert!(base.join("dir1").is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let folder = base.join("private");
            private_dir(&folder).unwrap();
            write_private_new(&folder.join("file"), b"private").unwrap();
            assert_eq!(
                fs::metadata(&folder).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(folder.join("file"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
    }
    #[test]
    fn paths_must_be_absolute_existing_and_without_links() {
        assert!(external_path("relative", true).is_err());
        let (base, _) = fixture();
        assert!(external_path(base.join("missing").to_str().unwrap(), true).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(base.join("external"), base.join("link")).unwrap();
            assert!(external_path(base.join("link").to_str().unwrap(), true).is_err());
        }
    }
    #[test]
    fn exports_memos_into_nested_subfolders_and_rejects_unsafe_paths() {
        let (base, _) = fixture();
        let dest = base.join("external");
        let files = vec![
            MemoExport {
                filename: "Daily/11月/11月 W3/11.18 周三.md".into(),
                content: "# 11.18 周三\n正文".into(),
            },
            MemoExport {
                filename: "Daily/11月/11月 W3/11.18 周三-2.md".into(),
                content: "# 11.18 周三\n另一篇".into(),
            },
            MemoExport {
                filename: "随记.md".into(),
                content: "# 随记\n根目录笔记".into(),
            },
        ];
        let exported = export_memo_files_to(&dest, &files).unwrap();
        assert_eq!(
            fs::read_to_string(exported.join("Daily/11月/11月 W3/11.18 周三.md")).unwrap(),
            "# 11.18 周三\n正文"
        );
        assert_eq!(
            fs::read_to_string(exported.join("Daily/11月/11月 W3/11.18 周三-2.md")).unwrap(),
            "# 11.18 周三\n另一篇"
        );
        assert_eq!(
            fs::read_to_string(exported.join("随记.md")).unwrap(),
            "# 随记\n根目录笔记"
        );

        for invalid in [
            "../escape.md",
            "/abs.md",
            "Daily\\note.md",
            "Daily//note.md",
            "Daily/..md",
            "CON.md",
            "Daily/CON/note.md",
            "Daily/note.txt",
            "Daily/note..md",
        ] {
            assert!(
                export_memo_files_to(
                    &dest,
                    &[MemoExport {
                        filename: invalid.into(),
                        content: "bad".into()
                    }]
                )
                .is_err(),
                "expected {invalid} to be rejected"
            );
        }

        // Case-insensitive duplicate path must fail
        assert!(export_memo_files_to(
            &dest,
            &[
                MemoExport {
                    filename: "Notes/Letter.md".into(),
                    content: "a".into()
                },
                MemoExport {
                    filename: "notes/letter.md".into(),
                    content: "b".into()
                },
            ]
        )
        .is_err());
    }
}
