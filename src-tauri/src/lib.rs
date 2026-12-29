use std::fs;
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
#[cfg(target_os = "macos")]
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
#[cfg(all(not(target_os = "android"), not(target_os = "macos")))]
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
#[cfg(not(target_os = "android"))]
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};
#[cfg(not(target_os = "android"))]
use tauri::{Emitter, LogicalPosition, LogicalSize, WebviewUrl, WebviewWindowBuilder, Window};
#[cfg(not(target_os = "android"))]
use tauri_plugin_autostart::ManagerExt;

mod sync_queue;
mod photo_store;
mod backup_restore;
mod backup_transfer;
#[cfg(windows)]
mod windows_private;
mod periodic_backup;
mod recovery_activation;
mod remote_journal;
mod webdav_pull;
mod webdav_photos;
mod webdav_upload;
mod webdav_credentials;
mod cloudflare_sync;
mod footprint_net;
#[cfg(not(target_os = "android"))]
mod webdav_proxy;
#[cfg(not(target_os = "android"))]
mod return_store;
#[cfg(not(target_os = "android"))]
mod global_shortcuts;
#[cfg(not(target_os = "android"))]
mod windows_quicklook;
#[cfg(not(target_os = "android"))]
mod url_import;
#[cfg(not(target_os = "android"))]
mod local_update;
#[cfg(not(target_os = "android"))]
mod system_fonts;
#[cfg(not(target_os = "android"))]
mod memo_export;
#[cfg(not(target_os = "android"))]
mod local_api;
#[cfg(target_os = "android")]
mod android;
#[cfg(all(debug_assertions, not(target_os = "android")))]
mod fault_drill;

#[cfg(not(target_os = "android"))]
const AUTOSTART_FLAG: &str = "--memos-autostart";

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn is_autostart_launch() -> bool {
    std::env::args().any(|arg| arg == AUTOSTART_FLAG)
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn get_autostart_enabled(app: AppHandle) -> Result<bool, String> {
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn set_autostart_enabled(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let autostart = app.autolaunch();
    if enabled {
        autostart.enable().map_err(|e| e.to_string())?;
    } else {
        autostart.disable().map_err(|e| e.to_string())?;
    }
    autostart.is_enabled().map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn show_autostart_bubble(app: AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("浮窗不存在")?;
    window.show().map_err(|e| e.to_string())
}

#[derive(serde::Serialize, serde::Deserialize)]
pub struct LocalMemoItem {
    pub filename: String,
    pub path: String,
    pub modified_at: u64,
    pub content: String,
}

fn resolve_memos_dir(custom_dir: Option<String>) -> PathBuf {
    let home = std::env::var("HOME")
        .ok()
        .filter(|value| !value.is_empty())
        .or_else(|| std::env::var("USERPROFILE").ok().filter(|value| !value.is_empty()));
    if let Some(dir) = custom_dir {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            if trimmed.starts_with("~/") {
                if let Some(home) = &home {
                    return Path::new(&home).join(&trimmed[2..]);
                }
            }
            return PathBuf::from(trimmed);
        }
    }

    if let Some(home) = home {
        Path::new(&home).join("Documents").join("Memos")
    } else {
        PathBuf::from("Memos")
    }
}

#[tauri::command]
async fn get_default_memos_dir() -> Result<String, String> {
    let dir = resolve_memos_dir(None);
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
async fn save_local_memo(
    app: AppHandle,
    state: tauri::State<'_, sync_queue::SyncQueueState>,
    dir: Option<String>,
    filename: String,
    content: String,
    record: Option<serde_json::Value>,
) -> Result<Option<String>, String> {
    if !is_memo_filename(&filename) {
        return Err("无效的 Memo 文件名".into());
    }
    sync_queue::with_current_memo(&app, &state, &filename, record.as_ref(), || {
        let target_dir = resolve_memos_dir(dir);
        if !target_dir.exists() {
            fs::create_dir_all(&target_dir).map_err(|e| format!("创建目录失败: {}", e))?;
        }
        let file_path = target_dir.join(&filename);
        fs::write(&file_path, content.as_bytes())
            .map_err(|e| format!("保存本地 Markdown 失败: {}", e))?;
        Ok(file_path.to_string_lossy().to_string())
    })
}

fn is_memo_filename(filename: &str) -> bool {
    let mut components = Path::new(filename).components();
    matches!(components.next(), Some(Component::Normal(_)))
        && components.next().is_none()
        && filename.ends_with(".md")
}

fn restore_memo_if_missing_at(dir: &Path, filename: &str, content: &str) -> Result<bool, String> {
    if !is_memo_filename(filename) { return Err("无效的 Memo 文件名".into()); }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join(filename);
    if fs::symlink_metadata(&path).is_ok() {
        photo_store::regular(&path, false)?;
        if fs::read(&path).map_err(|error| error.to_string())? == content.as_bytes() { return Ok(false); }
        return Err("已有 Markdown 副本内容不同，文件未覆盖".into());
    }
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|error| error.to_string())?.as_nanos();
    let temporary = dir.join(format!(".restore-{}-{stamp}.tmp", std::process::id()));
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temporary).map_err(|error| error.to_string())?;
    file.write_all(content.as_bytes()).and_then(|_| file.sync_all()).map_err(|e| e.to_string())?;
    if let Err(error) = photo_store::link_or_publish_new(&temporary, &path) {
        if error.kind() == std::io::ErrorKind::AlreadyExists && fs::read(&path).map_err(|error| error.to_string())? == content.as_bytes() { return Ok(false); }
        return Err(error.to_string());
    }
    photo_store::sync_dir(dir)?;
    Ok(true)
}

#[tauri::command]
async fn restore_local_memo_if_missing(app: AppHandle, state: tauri::State<'_, sync_queue::SyncQueueState>,
    dir: Option<String>, filename: String, content: String, record: Option<serde_json::Value>) -> Result<Option<bool>, String> {
    sync_queue::with_current_memo(&app, &state, &filename, record.as_ref(), || restore_memo_if_missing_at(&resolve_memos_dir(dir), &filename, &content))
}

#[derive(Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct LocalMemoFileInfo {
    filename: String,
    size: u64,
    modified_at_millis: u64,
}

#[derive(serde::Serialize, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct BackupPhotoInfo {
    id: String,
    size: u64,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupManifest {
    format: String,
    source_dir: String,
    snapshot: serde_json::Value,
    markdown: Vec<LocalMemoFileInfo>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct BackupChecksums {
    algorithm: String,
    manifest: String,
    photo_index: String,
    markdown: Vec<(String, String)>,
    photos: Vec<(String, String)>,
}

fn list_memo_files_at(dir: &Path) -> Result<Vec<LocalMemoFileInfo>, String> {
    if !dir.exists() {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).map_err(|error| format!("读取 Markdown 目录失败: {error}"))? {
        let entry = entry.map_err(|error| error.to_string())?;
        let filename = entry.file_name().to_string_lossy().into_owned();
        if !is_memo_filename(&filename) {
            continue;
        }
        let metadata = fs::symlink_metadata(entry.path()).map_err(|error| error.to_string())?;
        if !metadata.file_type().is_file() {
            continue;
        }
        let modified_at_millis = metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis() as u64)
            .unwrap_or(0);
        files.push(LocalMemoFileInfo {
            filename,
            size: metadata.len(),
            modified_at_millis,
        });
    }
    files.sort_by(|a, b| a.filename.cmp(&b.filename));
    Ok(files)
}

#[tauri::command]
async fn list_local_memo_files(dir: Option<String>) -> Result<Vec<LocalMemoFileInfo>, String> {
    list_memo_files_at(&resolve_memos_dir(dir))
}

fn safe_backup_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn backup_photos(snapshot: &serde_json::Value) -> Result<Vec<BackupPhotoInfo>, String> {
    if snapshot.get("format").and_then(serde_json::Value::as_str)
        != Some("memos-local-backup-v1")
        || ["savedMemos", "todoItems", "planItems", "planTags"]
            .iter()
            .any(|key| !snapshot.get(*key).is_some_and(serde_json::Value::is_array))
        || ["placeItems", "visitItems"]
            .iter()
            .any(|key| snapshot.get(*key).is_some_and(|value| !value.is_array()))
    {
        return Err("备份数据格式无效".into());
    }
    let photos: Vec<BackupPhotoInfo> = serde_json::from_value(
        snapshot.get("photos").cloned().ok_or("缺少照片清单")?,
    )
    .map_err(|error| format!("照片清单格式无效: {error}"))?;
    let mut seen = std::collections::HashSet::new();
    if photos.iter().any(|photo| !safe_backup_name(&photo.id) || !seen.insert(&photo.id)) {
        return Err("照片 ID 无效或重复".into());
    }
    Ok(photos)
}

fn backup_root(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("backups"))
        .map_err(|error| format!("读取应用数据目录失败: {error}"))
}

fn partial_backup_path(root: &Path, backup_id: &str) -> Result<PathBuf, String> {
    if !backup_id.starts_with("backup-") || !safe_backup_name(backup_id) {
        return Err("备份 ID 无效".into());
    }
    Ok(root.join(format!(".partial-{backup_id}")))
}

fn write_synced(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut file = fs::File::create(path).map_err(|error| error.to_string())?;
    file.write_all(bytes).map_err(|error| error.to_string())?;
    file.sync_all().map_err(|error| error.to_string())
}

fn file_digest(path: &Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|error| error.to_string())?;
    let mut hash = 0xcbf29ce484222325_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        for byte in &buffer[..count] {
            hash = (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3);
        }
    }
    Ok(format!("{hash:016x}"))
}

fn backup_checksums(dir: &Path, manifest: &BackupManifest) -> Result<BackupChecksums, String> {
    let markdown = manifest
        .markdown
        .iter()
        .map(|memo| Ok((memo.filename.clone(), file_digest(&dir.join("markdown").join(&memo.filename))?)))
        .collect::<Result<Vec<_>, String>>()?;
    let photos = backup_photos(&manifest.snapshot)?
        .into_iter()
        .map(|photo| Ok((photo.id.clone(), file_digest(&dir.join("photos").join(format!("{}.blob", photo.id)))?)))
        .collect::<Result<Vec<_>, String>>()?;
    Ok(BackupChecksums {
        algorithm: "fnv1a64".into(),
        manifest: file_digest(&dir.join("manifest.json"))?,
        photo_index: file_digest(&dir.join("photo-index.json"))?,
        markdown,
        photos,
    })
}

fn begin_backup_at(
    root: &Path,
    source_dir: &Path,
    snapshot: serde_json::Value,
) -> Result<String, String> {
    let photos = backup_photos(&snapshot)?;
    photo_store::mkdir(root).map_err(|error| format!("创建备份目录失败: {error}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(root, fs::Permissions::from_mode(0o700))
            .map_err(|error| format!("保护备份目录失败: {error}"))?;
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?;
    let backup_id = format!("backup-{}-{}-{}", now.as_secs(), now.subsec_nanos(), std::process::id());
    let partial = partial_backup_path(root, &backup_id)?;
    fs::create_dir(&partial).map_err(|error| format!("创建备份失败: {error}"))?;
    let markdown_dir = partial.join("markdown");
    let photos_dir = partial.join("photos");
    fs::create_dir(&markdown_dir).map_err(|error| error.to_string())?;
    fs::create_dir(&photos_dir).map_err(|error| error.to_string())?;

    let markdown = list_memo_files_at(source_dir)?;
    for memo in &markdown {
        let copied = fs::copy(source_dir.join(&memo.filename), markdown_dir.join(&memo.filename))
            .map_err(|error| format!("备份 Markdown 失败: {error}"))?;
        if copied != memo.size {
            return Err(format!("Markdown {} 在备份期间发生变化", memo.filename));
        }
    }
    for photo in &photos {
        write_synced(&photos_dir.join(format!("{}.blob", photo.id)), &[])?;
    }
    let photo_index = serde_json::to_vec(&photos).map_err(|error| error.to_string())?;
    write_synced(&partial.join("photo-index.json"), &photo_index)?;
    let manifest = BackupManifest {
        format: "memos-local-backup-v1".into(),
        source_dir: source_dir.to_string_lossy().into_owned(),
        snapshot,
        markdown,
    };
    let bytes = serde_json::to_vec_pretty(&manifest).map_err(|error| error.to_string())?;
    write_synced(&partial.join("manifest.json"), &bytes)?;
    Ok(backup_id)
}

#[tauri::command]
async fn begin_local_backup(
    app: AppHandle,
    dir: Option<String>,
    snapshot: serde_json::Value,
) -> Result<String, String> {
    if snapshot.get("automaticSnapshot").is_some() {
        return Err("自动快照标记只能由本机周期备份生成".into());
    }
    begin_backup_at(&backup_root(&app)?, &resolve_memos_dir(dir), snapshot)
}

fn read_backup_manifest(partial: &Path) -> Result<BackupManifest, String> {
    let bytes = fs::read(partial.join("manifest.json"))
        .map_err(|error| format!("读取备份清单失败: {error}"))?;
    let manifest: BackupManifest = serde_json::from_slice(&bytes)
        .map_err(|error| format!("备份清单损坏: {error}"))?;
    let mut names = std::collections::HashSet::new();
    if manifest.format != "memos-local-backup-v1" || manifest.markdown.iter()
        .any(|memo| !is_memo_filename(&memo.filename) || !names.insert(&memo.filename)) {
        return Err("备份 Markdown 清单无效".into());
    }
    backup_photos(&manifest.snapshot)?;
    Ok(manifest)
}

fn append_backup_photo_at(
    root: &Path,
    backup_id: &str,
    photo_id: &str,
    offset: u64,
    bytes: &[u8],
) -> Result<(), String> {
    let partial = partial_backup_path(root, backup_id)?;
    let index = fs::read(partial.join("photo-index.json"))
        .map_err(|error| format!("读取照片清单失败: {error}"))?;
    let photos: Vec<BackupPhotoInfo> = serde_json::from_slice(&index)
        .map_err(|error| format!("照片清单损坏: {error}"))?;
    let photo = photos
        .into_iter()
        .find(|photo| photo.id == photo_id)
        .ok_or("照片不在备份清单中")?;
    if bytes.len() > 256 * 1024 || offset > photo.size || bytes.len() as u64 > photo.size - offset {
        return Err("照片分块超出预期大小".into());
    }
    let file_path = partial.join("photos").join(format!("{photo_id}.blob"));
    let mut file = fs::OpenOptions::new()
        .append(true)
        .open(&file_path)
        .map_err(|error| error.to_string())?;
    if file.metadata().map_err(|error| error.to_string())?.len() != offset {
        return Err("照片分块顺序不正确".into());
    }
    file.write_all(bytes).map_err(|error| format!("写入备份照片失败: {error}"))
}

#[tauri::command]
async fn append_local_backup_photo(
    app: AppHandle,
    backup_id: String,
    photo_id: String,
    offset: u64,
    bytes: Vec<u8>,
) -> Result<(), String> {
    append_backup_photo_at(&backup_root(&app)?, &backup_id, &photo_id, offset, &bytes)
}

fn finish_backup_at(root: &Path, backup_id: &str) -> Result<PathBuf, String> {
    let partial = partial_backup_path(root, backup_id)?;
    let manifest = read_backup_manifest(&partial)?;
    let source_dir = Path::new(&manifest.source_dir);
    if list_memo_files_at(source_dir)? != manifest.markdown {
        return Err("备份期间 Markdown 文件发生变化，请重新备份".into());
    }
    for memo in &manifest.markdown {
        let copy = partial.join("markdown").join(&memo.filename);
        if fs::metadata(&copy).map_err(|error| error.to_string())?.len() != memo.size {
            return Err(format!("备份 Markdown {} 不完整", memo.filename));
        }
        let source_content = fs::read(source_dir.join(&memo.filename))
            .map_err(|error| format!("复核 Markdown 失败: {error}"))?;
        let backup_content = fs::read(&copy).map_err(|error| error.to_string())?;
        if source_content != backup_content {
            return Err(format!("备份 Markdown {} 与原文件不一致", memo.filename));
        }
        fs::OpenOptions::new().write(true).open(copy).and_then(|file| file.sync_all()).map_err(|error| error.to_string())?;
    }
    for photo in backup_photos(&manifest.snapshot)? {
        let copy = partial.join("photos").join(format!("{}.blob", photo.id));
        if fs::metadata(&copy).map_err(|error| error.to_string())?.len() != photo.size {
            return Err(format!("备份照片 {} 不完整", photo.id));
        }
        fs::OpenOptions::new().write(true).open(copy).and_then(|file| file.sync_all()).map_err(|error| error.to_string())?;
    }
    let checksums = backup_checksums(&partial, &manifest)?;
    write_synced(
        &partial.join("checksums.json"),
        &serde_json::to_vec_pretty(&checksums).map_err(|error| error.to_string())?,
    )?;
    let complete = root.join(backup_id);
    photo_store::sync_dir(&partial.join("markdown"))?;
    photo_store::sync_dir(&partial.join("photos"))?;
    photo_store::sync_dir(&partial)?;
    fs::rename(partial, &complete).map_err(|error| format!("完成备份失败: {error}"))?;
    photo_store::sync_dir(root)?;
    Ok(complete)
}

#[tauri::command]
async fn finish_local_backup(app: AppHandle, backup_id: String) -> Result<String, String> {
    finish_backup_at(&backup_root(&app)?, &backup_id)
        .map(|path| path.to_string_lossy().into_owned())
}

fn verify_backup_at(root: &Path, backup_id: &str) -> Result<PathBuf, String> {
    partial_backup_path(root, backup_id)?;
    let complete = root.join(backup_id);
    photo_store::regular(root, true)?;
    for directory in [&complete, &complete.join("markdown"), &complete.join("photos")] { photo_store::regular(directory, true)?; }
    for filename in ["manifest.json", "photo-index.json", "checksums.json"] { photo_store::regular(&complete.join(filename), false)?; }
    if !fs::symlink_metadata(&complete).map_err(|error| error.to_string())?.file_type().is_dir() {
        return Err("备份目录无效".into());
    }
    let manifest = read_backup_manifest(&complete)?;
    for memo in &manifest.markdown { photo_store::regular(&complete.join("markdown").join(&memo.filename), false)?; }
    for photo in backup_photos(&manifest.snapshot)? { photo_store::regular(&complete.join("photos").join(format!("{}.blob", photo.id)), false)?; }
    let index: Vec<BackupPhotoInfo> = serde_json::from_slice(
        &fs::read(complete.join("photo-index.json")).map_err(|error| error.to_string())?,
    ).map_err(|error| error.to_string())?;
    if index != backup_photos(&manifest.snapshot)? {
        return Err("备份照片清单不一致".into());
    }
    let saved: BackupChecksums = serde_json::from_slice(
        &fs::read(complete.join("checksums.json")).map_err(|error| error.to_string())?,
    ).map_err(|error| format!("备份校验信息损坏: {error}"))?;
    let actual = backup_checksums(&complete, &manifest)?;
    if saved.algorithm != actual.algorithm || saved.manifest != actual.manifest || saved.photo_index != actual.photo_index
        || saved.markdown != actual.markdown || saved.photos != actual.photos {
        return Err("备份文件内容校验失败".into());
    }
    for memo in &manifest.markdown {
        if fs::metadata(complete.join("markdown").join(&memo.filename))
            .map_err(|error| error.to_string())?.len() != memo.size {
            return Err(format!("备份 Markdown {} 大小不一致", memo.filename));
        }
    }
    for photo in index {
        if fs::metadata(complete.join("photos").join(format!("{}.blob", photo.id)))
            .map_err(|error| error.to_string())?.len() != photo.size {
            return Err(format!("备份照片 {} 大小不一致", photo.id));
        }
    }
    Ok(complete)
}

#[tauri::command]
async fn verify_latest_local_backup(app: AppHandle) -> Result<String, String> {
    let root = backup_root(&app)?;
    let mut backups = fs::read_dir(&root)
        .map_err(|error| format!("读取备份目录失败: {error}"))?
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with("backup-") || !safe_backup_name(&name) { return None; }
            Some((entry.metadata().ok()?.modified().ok()?, name))
        })
        .collect::<Vec<_>>();
    backups.sort_by(|a, b| b.0.cmp(&a.0));
    let backup_id = &backups.first().ok_or("还没有已完成的本地备份")?.1;
    verify_backup_at(&root, backup_id).map(|path| path.to_string_lossy().into_owned())
}

#[tauri::command]
async fn delete_local_memo(dir: Option<String>, filename: String) -> Result<(), String> {
    if !is_memo_filename(&filename) {
        return Err("无效的 Memo 文件名".into());
    }
    let file_path = resolve_memos_dir(dir).join(filename);
    match fs::remove_file(&file_path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("删除本地 Markdown 失败: {}", error)),
    }
}

#[tauri::command]
async fn delete_local_memo_if_deleted(app: AppHandle, state: tauri::State<'_, sync_queue::SyncQueueState>,
    dir: Option<String>, filename: String, record_id: String) -> Result<Option<()>, String> {
    if !is_memo_filename(&filename) { return Err("无效的 Memo 文件名".into()); }
    sync_queue::with_deleted_memo(&app, &state, &record_id, &filename, || {
        match fs::remove_file(resolve_memos_dir(dir).join(&filename)) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("删除本地 Markdown 失败: {error}")),
        }
    })
}

#[cfg(test)]
mod memo_file_tests {
    use super::{delete_local_memo, is_memo_filename, restore_memo_if_missing_at};

    #[test]
    fn restoration_never_overwrites_a_copy_saved_by_another_window() {
        let dir = std::env::temp_dir().join(format!("memos-restore-test-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        assert!(restore_memo_if_missing_at(&dir, "one.md", "最新正文").unwrap());
        assert!(restore_memo_if_missing_at(&dir, "one.md", "旧正文").unwrap_err().contains("内容不同"));
        assert!(!restore_memo_if_missing_at(&dir, "one.md", "最新正文").unwrap());
        assert_eq!(std::fs::read_to_string(dir.join("one.md")).unwrap(), "最新正文");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn deletion_only_accepts_a_markdown_filename_in_the_configured_directory() {
        assert!(is_memo_filename("2026-09-29-170000.md"));
        assert!(!is_memo_filename("../outside.md"));
        assert!(!is_memo_filename("nested/memo.md"));
        assert!(!is_memo_filename("/tmp/outside.md"));
        assert!(!is_memo_filename("memo.txt"));
    }

    #[test]
    fn deletion_removes_the_local_file_and_accepts_an_already_missing_file() {
        let dir = std::env::temp_dir().join(format!(
            "memos-delete-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let filename = "memo.md".to_string();
        let file_path = dir.join(&filename);
        std::fs::write(&file_path, "test memo").unwrap();
        let dir_arg = Some(dir.to_string_lossy().into_owned());

        tauri::async_runtime::block_on(delete_local_memo(dir_arg.clone(), filename.clone())).unwrap();
        assert!(!file_path.exists());
        tauri::async_runtime::block_on(delete_local_memo(dir_arg, filename)).unwrap();
        std::fs::remove_dir(dir).unwrap();
    }
}

#[cfg(test)]
mod local_backup_tests {
    use super::{append_backup_photo_at, begin_backup_at, finish_backup_at, safe_backup_name, verify_backup_at};
    use serde_json::json;

    #[test]
    fn incomplete_photos_cannot_become_a_completed_backup() {
        let base = std::env::temp_dir().join(format!(
            "memos-backup-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let source = base.join("source");
        let root = base.join("backups");
        std::fs::create_dir_all(&source).unwrap();
        std::fs::write(source.join("memo.md"), "memo content").unwrap();
        let snapshot = json!({
            "format": "memos-local-backup-v1",
            "createdAt": "2026-09-30T00:00:00Z",
            "savedMemos": [], "todoItems": [], "planItems": [], "planTags": [],
            "photos": [{"id": "photo-1", "size": 3, "mimeType": "image/png"}]
        });
        let id = begin_backup_at(&root, &source, snapshot).unwrap();
        assert!(finish_backup_at(&root, &id).unwrap_err().contains("不完整"));
        append_backup_photo_at(&root, &id, "photo-1", 0, &[1, 2]).unwrap();
        assert!(append_backup_photo_at(&root, &id, "photo-1", 0, &[3]).is_err());
        assert!(finish_backup_at(&root, &id).is_err());
        append_backup_photo_at(&root, &id, "photo-1", 2, &[3]).unwrap();
        let complete = finish_backup_at(&root, &id).unwrap();
        assert_eq!(std::fs::read(complete.join("photos/photo-1.blob")).unwrap(), vec![1, 2, 3]);
        assert_eq!(std::fs::read_to_string(complete.join("markdown/memo.md")).unwrap(), "memo content");
        assert!(complete.join("manifest.json").is_file());
        assert!(verify_backup_at(&root, &id).is_ok());
        std::fs::write(complete.join("photos/photo-1.blob"), [1, 2, 4]).unwrap();
        assert!(verify_backup_at(&root, &id).unwrap_err().contains("内容校验失败"));
        std::fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn backup_file_names_cannot_escape_the_backup_directory() {
        assert!(safe_backup_name("photo-1"));
        assert!(!safe_backup_name("../outside"));
        assert!(!safe_backup_name("nested/photo"));
        assert!(!safe_backup_name(""));
    }
}

#[tauri::command]
async fn open_memos_dir(dir: Option<String>) -> Result<(), String> {
    let target_dir = resolve_memos_dir(dir);
    if !target_dir.exists() {
        let _ = fs::create_dir_all(&target_dir);
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&target_dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&target_dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&target_dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn open_memos_dir_in_terminal(dir: Option<String>) -> Result<(), String> {
    let target_dir = resolve_memos_dir(dir);
    if !target_dir.exists() {
        let _ = fs::create_dir_all(&target_dir);
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .args(["-a", "Terminal"])
            .arg(&target_dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("cmd")
            .args(["/C", "start", "cmd", "/K", &format!("cd /d \"{}\"", target_dir.to_string_lossy())])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("x-terminal-emulator")
            .arg("--working-directory")
            .arg(&target_dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn reveal_local_memo(dir: Option<String>, filename: String) -> Result<(), String> {
    if !is_memo_filename(&filename) {
        return Err("无效的 Memo 文件名".into());
    }
    let target_dir = resolve_memos_dir(dir);
    let file_path = target_dir.join(&filename);
    if !file_path.exists() {
        return Err("文件尚未落盘或已被移动".into());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg("-R")
            .arg(&file_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(format!("/select,{}", file_path.to_string_lossy()))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(parent) = file_path.parent() {
            std::process::Command::new("xdg-open")
                .arg(parent)
                .spawn()
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
async fn open_local_memo_external(dir: Option<String>, filename: String) -> Result<(), String> {
    if !is_memo_filename(&filename) {
        return Err("无效的 Memo 文件名".into());
    }
    let target_dir = resolve_memos_dir(dir);
    let file_path = target_dir.join(&filename);
    if !file_path.exists() {
        return Err("文件尚未落盘或已被移动".into());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&file_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("cmd")
            .creation_flags(0x08000000)
            .args(["/C", "start", "", &file_path.to_string_lossy()])
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        std::process::Command::new("xdg-open")
            .arg(&file_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(not(target_os = "android"))]
#[derive(Default)]
pub struct PanelAnchorState {
    // (orig_bubble_x, orig_bubble_y, expanded_x, expanded_y)
    anchor: std::sync::Mutex<Option<(f64, f64, f64, f64)>>,
    expanded_size: std::sync::Mutex<Option<(f64, f64)>>,
}

#[cfg(not(target_os = "android"))]
fn keep_window_in_screen(window: &Window, width: f64, height: f64) {
    let scale = window.scale_factor().unwrap_or(1.0);
    if let Ok(Some(monitor)) = window.current_monitor() {
        let monitor_pos = monitor.position().to_logical::<f64>(scale);
        let monitor_size = monitor.size().to_logical::<f64>(scale);

        if let Ok(current_pos) = window.outer_position() {
            let log_pos = current_pos.to_logical::<f64>(scale);
            let margin = 16.0;

            let mut new_x = log_pos.x;
            let mut new_y = log_pos.y;

            if log_pos.x + width > monitor_pos.x + monitor_size.width {
                new_x = (monitor_pos.x + monitor_size.width - width - margin).max(monitor_pos.x);
            }
            if log_pos.y + height > monitor_pos.y + monitor_size.height {
                new_y = (monitor_pos.y + monitor_size.height - height - margin).max(monitor_pos.y);
            }

            if (new_x - log_pos.x).abs() > 0.5 || (new_y - log_pos.y).abs() > 0.5 {
                let _ = window.set_position(LogicalPosition::new(new_x, new_y));
            }
        }
    }
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn set_panel_state(
    window: Window,
    state: tauri::State<'_, PanelAnchorState>,
    expanded: bool,
) -> Result<(), String> {
    let scale = window.scale_factor().unwrap_or(1.0);
    if expanded {
        let (target_width, target_height) = state
            .expanded_size
            .lock()
            .unwrap()
            .unwrap_or((380.0, 252.0));

        let mut new_x = 0.0;
        let mut new_y = 0.0;
        let mut orig_bx = 0.0;
        let mut orig_by = 0.0;

        if let Ok(current_pos) = window.outer_position() {
            let log_pos = current_pos.to_logical::<f64>(scale);
            orig_bx = log_pos.x;
            orig_by = log_pos.y;
            new_x = log_pos.x;
            new_y = log_pos.y;

            if let Ok(Some(monitor)) = window.current_monitor() {
                let monitor_pos = monitor.position().to_logical::<f64>(scale);
                let monitor_size = monitor.size().to_logical::<f64>(scale);
                let margin = 16.0;

                if log_pos.x + target_width > monitor_pos.x + monitor_size.width {
                    new_x = (monitor_pos.x + monitor_size.width - target_width - margin).max(monitor_pos.x);
                }
                if log_pos.y + target_height > monitor_pos.y + monitor_size.height {
                    new_y = (monitor_pos.y + monitor_size.height - target_height - margin).max(monitor_pos.y);
                }
            }

            if (new_x - log_pos.x).abs() > 0.5 || (new_y - log_pos.y).abs() > 0.5 {
                let _ = window.set_position(LogicalPosition::new(new_x, new_y));
            }
        }

        *state.anchor.lock().unwrap() = Some((orig_bx, orig_by, new_x, new_y));

        window
            .set_size(LogicalSize::new(target_width, target_height))
            .map_err(|e| e.to_string())?;
        let _ = window.set_focus();
    } else {
        if let Ok(current_size) = window.inner_size() {
            let logical_size = current_size.to_logical::<f64>(scale);
            if logical_size.width >= 300.0 && logical_size.height >= 300.0 {
                *state.expanded_size.lock().unwrap() = Some((logical_size.width, logical_size.height));
            }
        }
        let anchor = state.anchor.lock().unwrap().take();
        let restore_position = anchor.and_then(|(orig_bx, orig_by, exp_x, exp_y)| {
            let current_pos = window.outer_position().ok()?;
            let log_pos = current_pos.to_logical::<f64>(scale);
            ((log_pos.x - exp_x).abs() < 5.0 && (log_pos.y - exp_y).abs() < 5.0)
                .then_some((orig_bx, orig_by))
        });

        window
            .set_size(LogicalSize::new(48.0, 48.0))
            .map_err(|e| e.to_string())?;

        if let Some((orig_bx, orig_by)) = restore_position {
            window
                .set_position(LogicalPosition::new(orig_bx, orig_by))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn set_window_size(window: Window, width: f64, height: f64) -> Result<(), String> {
    keep_window_in_screen(&window, width, height);
    window
        .set_size(LogicalSize::new(width, height))
        .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn hide_window(window: Window) -> Result<(), String> {
    window.hide().map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn get_window_position(window: Window) -> Result<(f64, f64), String> {
    let scale = window.scale_factor().unwrap_or(1.0);
    let pos = window.outer_position().map_err(|e| e.to_string())?;
    let log_pos = pos.to_logical::<f64>(scale);
    Ok((log_pos.x, log_pos.y))
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn set_window_position(window: Window, x: f64, y: f64) -> Result<(), String> {
    window
        .set_position(LogicalPosition::new(x, y))
        .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn start_drag(window: Window) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn set_always_on_top(app: AppHandle, always_on_top: bool) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or("浮窗不存在")?;
    window
        .set_always_on_top(always_on_top)
        .map_err(|e| e.to_string())?;
    let _ = window.set_visible_on_all_workspaces(always_on_top);
    Ok(())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn toggle_window_visibility(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        if window.is_visible().unwrap_or(false) {
            window.hide().map_err(|e| e.to_string())?;
        } else {
            window.show().map_err(|e| e.to_string())?;
            window.set_focus().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn open_main_interface(app: AppHandle) -> Result<(), String> {
    open_library_window(app, false).await
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn open_external_http_url(url: String) -> Result<(), String> {
    let parsed = tauri::Url::parse(&url).map_err(|_| "链接无效")?;
    if !["http", "https"].contains(&parsed.scheme()) || parsed.host_str().is_none()
        || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("仅支持 http 或 https 链接".into());
    }
    #[cfg(target_os = "macos")]
    std::process::Command::new("open").arg(parsed.as_str()).spawn().map_err(|error| error.to_string())?;
    #[cfg(target_os = "windows")]
    std::process::Command::new("rundll32.exe").args(["url.dll,FileProtocolHandler", parsed.as_str()]).spawn().map_err(|error| error.to_string())?;
    #[cfg(target_os = "linux")]
    std::process::Command::new("xdg-open").arg(parsed.as_str()).spawn().map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(not(target_os = "android"))]
async fn open_library_window(app: AppHandle, return_page: bool) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("library") {
        if return_page {
            app.emit_to("library", "memos_open_return", ()).map_err(|e| e.to_string())?;
        }
        window.show().map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }

    let url = if return_page { "index.html?view=library&page=return" } else { "index.html?view=library" };
    let builder = WebviewWindowBuilder::new(&app, "library", WebviewUrl::App(url.into()))
        .disable_drag_drop_handler()
        .title("Memos")
        .inner_size(1100.0, 760.0)
        .min_inner_size(760.0, 520.0)
        .center();
    #[cfg(target_os = "macos")]
    let builder = builder.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
    builder
        .build()
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn show_capture_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        window.show().map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
async fn open_return_window(app: AppHandle, reflect: bool) -> Result<(), String> {
    if reflect { return open_library_window(app, true).await; }
    let (label, url) = ("return-capture", "index.html?view=return-capture");
    if let Some(window) = app.get_webview_window(label) {
        window.show().map_err(|e| e.to_string())?;
        window.set_focus().map_err(|e| e.to_string())?;
        return Ok(());
    }
    let builder = WebviewWindowBuilder::new(&app, label, WebviewUrl::App(url.into()))
        .disable_drag_drop_handler()
        .title("Return / 回来")
        .inner_size(460.0, 320.0)
        .min_inner_size(360.0, 280.0)
        .always_on_top(true)
        .center();
    #[cfg(target_os = "macos")]
    let builder = builder.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
    let window = builder.build().map_err(|e| e.to_string())?;
    let retained = window.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            // Keep the capture draft when closing to the tray.
            api.prevent_close();
            let _ = retained.hide();
        }
    });
    Ok(())
}

#[cfg(not(target_os = "android"))]
#[derive(Default)]
struct TodoWeekdaysMenuState {
    #[cfg(target_os = "macos")]
    items: std::sync::Mutex<Vec<(u8, CheckMenuItem<tauri::Wry>)>>,
}

#[cfg(not(target_os = "android"))]
#[derive(Default)]
struct MemoFontSizeMenuState {
    #[cfg(target_os = "macos")]
    items: std::sync::Mutex<Vec<(u8, CheckMenuItem<tauri::Wry>)>>,
    #[cfg(target_os = "macos")]
    increase_item: std::sync::Mutex<Option<MenuItem<tauri::Wry>>>,
    #[cfg(target_os = "macos")]
    decrease_item: std::sync::Mutex<Option<MenuItem<tauri::Wry>>>,
    #[cfg(target_os = "macos")]
    reset_item: std::sync::Mutex<Option<MenuItem<tauri::Wry>>>,
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn sync_todo_weekdays_menu(
    state: tauri::State<'_, TodoWeekdaysMenuState>,
    days: Vec<u8>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let guard = state
            .items
            .lock()
            .map_err(|_| "menu state poisoned".to_string())?;
        for (day, item) in guard.iter() {
            let checked = days.contains(day);
            let _ = item.set_checked(checked);
            let _ = item.set_enabled(!(days.len() == 1 && checked));
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (state, days);
    Ok(())
}

#[cfg(not(target_os = "android"))]
#[tauri::command]
fn sync_memo_font_size_menu(
    state: tauri::State<'_, MemoFontSizeMenuState>,
    font_size: u8,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let guard = state
            .items
            .lock()
            .map_err(|_| "menu state poisoned".to_string())?;
        for (size, item) in guard.iter() {
            let _ = item.set_checked(*size == font_size);
        }
        if let Ok(inc) = state.increase_item.lock() {
            if let Some(item) = inc.as_ref() {
                let _ = item.set_enabled(font_size < 18);
            }
        }
        if let Ok(dec) = state.decrease_item.lock() {
            if let Some(item) = dec.as_ref() {
                let _ = item.set_enabled(font_size > 13);
            }
        }
        if let Ok(rst) = state.reset_item.lock() {
            if let Some(item) = rst.as_ref() {
                let _ = item.set_enabled(font_size != 17);
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (state, font_size);
    Ok(())
}

#[cfg(not(target_os = "android"))]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(PanelAnchorState::default())
        .manage(TodoWeekdaysMenuState::default())
        .manage(MemoFontSizeMenuState::default())
        .manage(sync_queue::SyncQueueState::default())
        .manage(backup_transfer::BackupTransferState::default())
        .manage(periodic_backup::PeriodicBackupState::default())
        .manage(return_store::ReturnStoreState::default())
        .manage(global_shortcuts::ShortcutState::default())
        .manage(windows_quicklook::WindowsQuickLookState::default())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![AUTOSTART_FLAG]),
        ))
        .setup(|app| {
            #[cfg(debug_assertions)]
            if std::env::var_os("MEMOS_FAULT_DRILL_ROOT").is_some() {
                fault_drill::run(app).map_err(std::io::Error::other)?;
            }
            if let Some(window) = app.get_webview_window("main") {
                eprintln!("[memos-desktop] main window url: {:?}", window.url());
                if std::env::var("MEMOS_DEBUG").is_ok() || cfg!(debug_assertions) {
                    window.open_devtools();
                }

                let _ = window.set_always_on_top(true);
                let _ = window.set_visible_on_all_workspaces(true);
                if !is_autostart_launch() {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }

            #[cfg(target_os = "macos")]
            {
                let _ = app.set_activation_policy(tauri::ActivationPolicy::Regular);
                let app_submenu = Submenu::with_items(
                    app,
                    "Memos",
                    true,
                    &[
                        &PredefinedMenuItem::about(app, Some("关于 Memos"), None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::services(app, Some("服务"))?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::hide(app, Some("隐藏 Memos"))?,
                        &PredefinedMenuItem::hide_others(app, Some("隐藏其他"))?,
                        &PredefinedMenuItem::show_all(app, Some("全部显示"))?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::quit(app, Some("退出 Memos"))?,
                    ],
                )?;
                let file_submenu = Submenu::with_items(
                    app,
                    "文件",
                    true,
                    &[&PredefinedMenuItem::close_window(app, Some("关闭窗口"))?],
                )?;
                let edit_submenu = Submenu::with_items(
                    app,
                    "编辑",
                    true,
                    &[
                        &PredefinedMenuItem::undo(app, Some("撤销"))?,
                        &PredefinedMenuItem::redo(app, Some("重做"))?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::cut(app, Some("剪切"))?,
                        &PredefinedMenuItem::copy(app, Some("拷贝"))?,
                        &PredefinedMenuItem::paste(app, Some("粘贴"))?,
                        &PredefinedMenuItem::select_all(app, Some("全选"))?,
                    ],
                )?;
                let weekday_workdays = MenuItem::with_id(
                    app,
                    "todo_weekdays_workdays",
                    "工作日",
                    true,
                    None::<&str>,
                )?;
                let weekday_all =
                    MenuItem::with_id(app, "todo_weekdays_all", "整周", true, None::<&str>)?;
                let weekday_1 =
                    CheckMenuItem::with_id(app, "todo_weekday_1", "周一", true, true, None::<&str>)?;
                let weekday_2 =
                    CheckMenuItem::with_id(app, "todo_weekday_2", "周二", true, true, None::<&str>)?;
                let weekday_3 =
                    CheckMenuItem::with_id(app, "todo_weekday_3", "周三", true, true, None::<&str>)?;
                let weekday_4 =
                    CheckMenuItem::with_id(app, "todo_weekday_4", "周四", true, true, None::<&str>)?;
                let weekday_5 =
                    CheckMenuItem::with_id(app, "todo_weekday_5", "周五", true, true, None::<&str>)?;
                let weekday_6 =
                    CheckMenuItem::with_id(app, "todo_weekday_6", "周六", true, true, None::<&str>)?;
                let weekday_0 =
                    CheckMenuItem::with_id(app, "todo_weekday_0", "周日", true, true, None::<&str>)?;
                if let Ok(mut guard) = app.state::<TodoWeekdaysMenuState>().items.lock() {
                    *guard = vec![
                        (1, weekday_1.clone()),
                        (2, weekday_2.clone()),
                        (3, weekday_3.clone()),
                        (4, weekday_4.clone()),
                        (5, weekday_5.clone()),
                        (6, weekday_6.clone()),
                        (0, weekday_0.clone()),
                    ];
                }
                let weekdays_submenu = Submenu::with_items(
                    app,
                    "显示日期",
                    true,
                    &[
                        &weekday_workdays,
                        &weekday_all,
                        &PredefinedMenuItem::separator(app)?,
                        &weekday_1,
                        &weekday_2,
                        &weekday_3,
                        &weekday_4,
                        &weekday_5,
                        &weekday_6,
                        &weekday_0,
                    ],
                )?;
                let font_size_increase = MenuItem::with_id(
                    app,
                    "memo_font_size_increase",
                    "增大字号",
                    true,
                    Some("CmdOrCtrl+="),
                )?;
                let font_size_decrease = MenuItem::with_id(
                    app,
                    "memo_font_size_decrease",
                    "减小字号",
                    true,
                    Some("CmdOrCtrl+-"),
                )?;
                let font_size_reset = MenuItem::with_id(
                    app,
                    "memo_font_size_reset",
                    "默认字号（17px）",
                    false,
                    Some("CmdOrCtrl+0"),
                )?;
                let font_size_13 = CheckMenuItem::with_id(
                    app,
                    "memo_font_size_13",
                    "13px",
                    true,
                    false,
                    None::<&str>,
                )?;
                let font_size_14 = CheckMenuItem::with_id(
                    app,
                    "memo_font_size_14",
                    "14px",
                    true,
                    false,
                    None::<&str>,
                )?;
                let font_size_15 = CheckMenuItem::with_id(
                    app,
                    "memo_font_size_15",
                    "15px",
                    true,
                    false,
                    None::<&str>,
                )?;
                let font_size_16 = CheckMenuItem::with_id(
                    app,
                    "memo_font_size_16",
                    "16px",
                    true,
                    false,
                    None::<&str>,
                )?;
                let font_size_17 = CheckMenuItem::with_id(
                    app,
                    "memo_font_size_17",
                    "17px（默认）",
                    true,
                    true,
                    None::<&str>,
                )?;
                let font_size_18 = CheckMenuItem::with_id(
                    app,
                    "memo_font_size_18",
                    "18px",
                    true,
                    false,
                    None::<&str>,
                )?;
                {
                    let font_state = app.state::<MemoFontSizeMenuState>();
                    if let Ok(mut guard) = font_state.items.lock() {
                        *guard = vec![
                            (13, font_size_13.clone()),
                            (14, font_size_14.clone()),
                            (15, font_size_15.clone()),
                            (16, font_size_16.clone()),
                            (17, font_size_17.clone()),
                            (18, font_size_18.clone()),
                        ];
                    }
                    if let Ok(mut guard) = font_state.increase_item.lock() {
                        *guard = Some(font_size_increase.clone());
                    }
                    if let Ok(mut guard) = font_state.decrease_item.lock() {
                        *guard = Some(font_size_decrease.clone());
                    }
                    if let Ok(mut guard) = font_state.reset_item.lock() {
                        *guard = Some(font_size_reset.clone());
                    };
                }
                let font_size_submenu = Submenu::with_items(
                    app,
                    "字号",
                    true,
                    &[
                        &font_size_increase,
                        &font_size_decrease,
                        &font_size_reset,
                        &PredefinedMenuItem::separator(app)?,
                        &font_size_13,
                        &font_size_14,
                        &font_size_15,
                        &font_size_16,
                        &font_size_17,
                        &font_size_18,
                    ],
                )?;
                let view_submenu = Submenu::with_items(
                    app,
                    "视图",
                    true,
                    &[
                        &font_size_submenu,
                        &weekdays_submenu,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::fullscreen(app, Some("进入全屏"))?,
                    ],
                )?;
                let window_submenu = Submenu::with_items(
                    app,
                    "窗口",
                    true,
                    &[
                        &PredefinedMenuItem::minimize(app, Some("最小化"))?,
                        &PredefinedMenuItem::maximize(app, Some("缩放"))?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::close_window(app, Some("关闭窗口"))?,
                    ],
                )?;
                let help_submenu = Submenu::with_items(app, "帮助", true, &[])?;
                let app_menu = Menu::with_items(
                    app,
                    &[
                        &app_submenu,
                        &file_submenu,
                        &edit_submenu,
                        &view_submenu,
                        &window_submenu,
                        &help_submenu,
                    ],
                )?;
                app.set_menu(app_menu)?;
                app.on_menu_event(|app, event| {
                    let id = event.id().as_ref();
                    if id == "todo_weekdays_workdays" {
                        let _ = app.emit("memos_todo_weekdays_action", "workdays");
                    } else if id == "todo_weekdays_all" {
                        let _ = app.emit("memos_todo_weekdays_action", "all");
                    } else if let Some(day_str) = id.strip_prefix("todo_weekday_") {
                        let _ = app.emit("memos_todo_weekdays_action", format!("toggle:{day_str}"));
                    } else if id == "memo_font_size_increase" {
                        let _ = app.emit("memos_font_size_action", "increase");
                    } else if id == "memo_font_size_decrease" {
                        let _ = app.emit("memos_font_size_action", "decrease");
                    } else if id == "memo_font_size_reset" {
                        let _ = app.emit("memos_font_size_action", "reset");
                    } else if let Some(size_str) = id.strip_prefix("memo_font_size_") {
                        let _ = app.emit("memos_font_size_action", format!("set:{size_str}"));
                    }
                });
            }

            global_shortcuts::init(app.handle());
            windows_quicklook::init(app.handle());
            local_api::init(app.handle());

            // 系统托盘菜单
            let toggle_item =
                MenuItem::with_id(app, "toggle", "显示/隐藏 Memos", true, None::<&str>)?;
            let show_main_item = MenuItem::with_id(app, "show_main", "显示主界面", true, None::<&str>)?;
            let return_item = MenuItem::with_id(app, "return", "Return / 回来", true, None::<&str>)?;
            let return_separator = PredefinedMenuItem::separator(app)?;
            let quit_separator = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&toggle_item, &show_main_item, &return_separator, &return_item, &quit_separator, &quit_item])?;

            #[cfg(target_os = "macos")]
            let tray_builder = {
                let tray_rgba = include_bytes!("../icons/tray-icon.rgba");
                let tray_icon = tauri::image::Image::new(tray_rgba, 32, 32);
                TrayIconBuilder::new().icon(tray_icon).icon_as_template(true)
            };
            #[cfg(not(target_os = "macos"))]
            let tray_builder = {
                let tray_icon = app
                    .default_window_icon()
                    .cloned()
                    .map(tauri::image::Image::to_owned)
                    .unwrap_or_else(|| {
                        let tray_rgba = include_bytes!("../icons/tray-icon.rgba");
                        tauri::image::Image::new(tray_rgba, 32, 32)
                    });
                TrayIconBuilder::new().icon(tray_icon)
            };

            let _tray = tray_builder
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "toggle" => {
                        let _ =
                            tauri::async_runtime::block_on(toggle_window_visibility(app.clone()));
                    }
                    "show_main" => {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(error) = open_main_interface(app).await {
                                eprintln!("[memos-desktop] 打开主界面失败: {error}");
                            }
                        });
                    }
                    "return" => {
                        let app = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Err(error) = open_return_window(app, false).await {
                                eprintln!("[memos-desktop] 打开 Return 失败: {error}");
                            }
                        });
                    }
                    "quit" => {
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        let _ =
                            tauri::async_runtime::block_on(toggle_window_visibility(app.clone()));
                    }
                })
                .build(app)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            set_panel_state,
            set_window_size,
            set_always_on_top,
            get_window_position,
            set_window_position,
            start_drag,
            hide_window,
            toggle_window_visibility,
            open_main_interface,
            open_external_http_url,
            show_capture_window,
            open_return_window,
            return_store::read_return_store,
            return_store::commit_return_entry,
            return_store::export_return_backup,
            return_store::preview_return_backup,
            return_store::restore_return_backup,
            get_default_memos_dir,
            list_local_memo_files,
            begin_local_backup,
            append_local_backup_photo,
            finish_local_backup,
            verify_latest_local_backup,
            backup_restore::list_local_backups,
            backup_transfer::export_local_backup,
            backup_transfer::import_external_backup,
            backup_transfer::export_memo_files,
            backup_restore::preview_local_backup,
            backup_restore::restore_local_backup,
            backup_restore::reserve_local_backup_restore,
            recovery_activation::activate_local_backup_recovery,
            periodic_backup::create_periodic_local_backup,
            photo_store::read_local_photo_store,
            photo_store::is_local_photo_migration_complete,
            photo_store::read_local_photo_info,
            photo_store::begin_local_photo,
            photo_store::append_local_photo,
            photo_store::finish_local_photo,
            photo_store::read_local_photo_chunk,
            photo_store::migrate_local_photos_from_backup,
            sync_queue::enqueue_sync_change,
            sync_queue::list_pending_sync_changes,
            sync_queue::list_local_sync_changes,
            webdav_upload::upload_pending_webdav_changes,
            webdav_pull::pull_webdav_changes,
            webdav_credentials::get_webdav_credential_status,
            webdav_credentials::save_webdav_credentials,
            webdav_credentials::verify_webdav_credentials,
            webdav_credentials::clear_webdav_credentials,
            cloudflare_sync::get_cloudflare_credential_status,
            cloudflare_sync::save_cloudflare_credentials,
            cloudflare_sync::clear_cloudflare_credentials,
            cloudflare_sync::verify_cloudflare_credentials,
            cloudflare_sync::upload_pending_cloudflare_changes,
            cloudflare_sync::pull_cloudflare_changes,
            sync_queue::read_local_record_store,
            sync_queue::initialize_local_record_store,
            sync_queue::commit_local_record_changes,
            save_local_memo,
            restore_local_memo_if_missing,
            delete_local_memo,
            delete_local_memo_if_deleted,
            open_memos_dir,
            open_memos_dir_in_terminal,
            reveal_local_memo,
            open_local_memo_external,
            is_autostart_launch,
            get_autostart_enabled,
            set_autostart_enabled,
            show_autostart_bubble,
            global_shortcuts::get_capture_shortcut_status,
            global_shortcuts::set_capture_shortcuts,
            global_shortcuts::set_capture_shortcut_recording,
            windows_quicklook::get_windows_quicklook_status,
            windows_quicklook::set_windows_quicklook_config,
            windows_quicklook::get_quicklook_preview_state,
            windows_quicklook::read_quicklook_preview_binary,
            windows_quicklook::close_quicklook_preview,
            windows_quicklook::open_quicklook_preview_external,
            url_import::import_url_markdown,
            footprint_net::expand_map_short_url,
            footprint_net::search_amap_poi,
            local_update::check_local_update,
            local_update::install_local_update,
            local_update::download_and_launch_windows_update,
            system_fonts::list_system_fonts,
            memo_export::get_default_export_dir,
            memo_export::pick_export_dir,
            memo_export::export_memo_document,
            memo_export::reveal_exported_file,
            memo_export::open_exported_file,
            sync_todo_weekdays_menu,
            sync_memo_font_size_menu
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    #[cfg(target_os = "macos")]
    app.run(|app_handle, event| {
        if let tauri::RunEvent::Reopen { .. } = event {
            if let Some(window) = app_handle.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        } else if let tauri::RunEvent::Exit = event {
            windows_quicklook::cleanup();
            local_api::cleanup(app_handle);
        }
    });
    #[cfg(not(target_os = "macos"))]
    app.run(|app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            windows_quicklook::cleanup();
            local_api::cleanup(app_handle);
        }
    });
}

#[cfg(target_os = "android")]
#[tauri::mobile_entry_point]
pub fn run() { android::run(); }
