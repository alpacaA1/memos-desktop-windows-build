//! Android supplies system credentials and share intents; journals and sync remain shared with desktop.
use std::sync::OnceLock;
use tauri::{
    plugin::{Builder, PluginHandle},
    Manager,
};

static BRIDGE: OnceLock<PluginHandle<tauri::Wry>> = OnceLock::new();

pub(crate) fn call<T: serde::de::DeserializeOwned>(
    command: &str,
    payload: serde_json::Value,
) -> Result<T, String> {
    BRIDGE
        .get()
        .ok_or("安卓服务尚未准备完成")?
        .run_mobile_plugin(command, payload)
        .map_err(|error| format!("安卓服务操作失败: {error}"))
}

#[tauri::command]
async fn get_android_memos_dir(app: tauri::AppHandle) -> Result<String, String> {
    let directory = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("memos");
    crate::photo_store::mkdir(&directory)?;
    Ok(directory.to_string_lossy().into_owned())
}

#[tauri::command]
async fn read_android_share() -> Result<Option<serde_json::Value>, String> {
    tauri::async_runtime::spawn_blocking(|| call("readShare", serde_json::json!({})))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn acknowledge_android_share(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        call("acknowledgeShare", serde_json::json!({"id": id}))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn open_android_link(url: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || call("openLink", serde_json::json!({"url": url})))
        .await
        .map_err(|error| error.to_string())?
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PickedAndroidFile {
    path: String,
    mime_type: String,
    name: String,
    exif_lat: Option<f64>,
    exif_lng: Option<f64>,
    exif_date: Option<String>,
}

#[derive(serde::Deserialize)]
struct PickedAndroidResponse {
    cancelled: bool,
    #[serde(default)]
    files: Vec<PickedAndroidFile>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ImportedAndroidPhoto {
    id: String,
    mime_type: String,
    size: u64,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    exif_lat: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exif_lng: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exif_date: Option<String>,
}

#[tauri::command]
async fn pick_android_photos(
    app: tauri::AppHandle,
    state: tauri::State<'_, crate::sync_queue::SyncQueueState>,
    max_count: Option<u32>,
    max_bytes: Option<u64>,
) -> Result<Option<Vec<ImportedAndroidPhoto>>, String> {
    let temp_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("upload-temp");
    crate::photo_store::mkdir(&temp_dir)?;
    let max_count = max_count.unwrap_or(9).clamp(1, 9);
    let max_bytes = max_bytes.unwrap_or(20 * 1024 * 1024).clamp(1024, 64 * 1024 * 1024);
    let temp_dir_str = temp_dir.to_string_lossy().into_owned();
    let response: PickedAndroidResponse = tauri::async_runtime::spawn_blocking(move || {
        call(
            "pickPhotos",
            serde_json::json!({
                "tempDir": temp_dir_str,
                "maxCount": max_count,
                "maxBytes": max_bytes,
            }),
        )
    })
    .await
    .map_err(|error| error.to_string())??;

    if response.cancelled {
        return Ok(None);
    }

    let canonical_temp_dir = std::fs::canonicalize(&temp_dir).map_err(|error| error.to_string())?;
    let photo_root = crate::photo_store::photo_root(&app)?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();

    let mut imported = Vec::with_capacity(response.files.len());
    let mut first_error: Option<String> = None;

    {
        let _guard = state.0.lock().map_err(|_| "照片存储锁失败")?;
        for (index, item) in response.files.iter().enumerate() {
            let candidate = std::path::PathBuf::from(&item.path);
            let result = (|| -> Result<ImportedAndroidPhoto, String> {
                let canonical =
                    std::fs::canonicalize(&candidate).map_err(|error| error.to_string())?;
                let file_name = canonical
                    .file_name()
                    .and_then(|name| name.to_str())
                    .ok_or("照片临时文件名无效")?;
                if canonical.parent() != Some(canonical_temp_dir.as_path())
                    || !file_name.starts_with("memos-photo-")
                    || !file_name.ends_with(".tmp")
                {
                    return Err("照片临时文件路径无效".into());
                }
                let photo_id = format!("ap-{stamp}-{index}");
                let info = crate::photo_store::import_temp_file_at(
                    &photo_root,
                    &photo_id,
                    &item.mime_type,
                    &canonical,
                    max_bytes,
                )?;
                Ok(ImportedAndroidPhoto {
                    id: info.id,
                    mime_type: info.mime_type,
                    size: info.size,
                    name: item.name.clone(),
                    exif_lat: item.exif_lat,
                    exif_lng: item.exif_lng,
                    exif_date: item.exif_date.clone(),
                })
            })();
            let _ = std::fs::remove_file(&candidate);
            match result {
                Ok(entry) => imported.push(entry),
                Err(error) => {
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                }
            }
        }
    }

    if let Some(error) = first_error {
        return Err(error);
    }
    Ok(Some(imported))
}

#[tauri::command]
async fn set_android_system_bar_theme(dark: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _: serde_json::Value = call("setSystemBarTheme", serde_json::json!({"dark": dark}))?;
        Ok(())
    })
    .await
    .map_err(|error| error.to_string())?
}

pub(crate) fn request(
    method: &str,
    path: &str,
    authorization: &str,
    body: Option<&std::path::Path>,
    output: &std::path::Path,
    create_only: bool,
) -> Result<u16, String> {
    #[derive(serde::Deserialize)]
    struct ResultStatus {
        status: u16,
    }
    let response: ResultStatus = call(
        "davRequest",
        serde_json::json!({
            "method": method, "path": path, "authorization": authorization,
            "bodyPath": body.map(|path| path.to_string_lossy()), "outputPath": output.to_string_lossy(), "createOnly": create_only,
        }),
    )?;
    if !(100..=599).contains(&response.status) {
        return Err("WebDAV 响应状态无效".into());
    }
    Ok(response.status)
}

pub(crate) fn cf_request(
    method: &str,
    url: &str,
    token: &str,
    body: Option<&std::path::Path>,
    output: &std::path::Path,
    content_type: &str,
) -> Result<u16, String> {
    #[derive(serde::Deserialize)]
    struct ResultStatus {
        status: u16,
    }
    let response: ResultStatus = call(
        "cfRequest",
        serde_json::json!({
            "method": method,
            "url": url,
            "token": token,
            "bodyPath": body.map(|path| path.to_string_lossy()),
            "outputPath": output.to_string_lossy(),
            "contentType": content_type,
        }),
    )?;
    if !(100..=599).contains(&response.status) {
        return Err("Cloudflare 响应状态无效".into());
    }
    Ok(response.status)
}

pub fn run() {
    let bridge = Builder::<tauri::Wry, ()>::new("memos-android")
        .setup(|_, api| {
            let handle = api.register_android_plugin("com.memos.plan", "MemosPlugin")?;
            BRIDGE
                .set(handle)
                .map_err(|_| std::io::Error::other("安卓服务已初始化"))?;
            Ok(())
        })
        .build();
    tauri::Builder::default()
        .manage(crate::sync_queue::SyncQueueState::default())
        .manage(crate::periodic_backup::PeriodicBackupState::default())
        .manage(crate::backup_transfer::BackupTransferState::default())
        .plugin(bridge)
        .invoke_handler(tauri::generate_handler![
            get_android_memos_dir,
            read_android_share,
            acknowledge_android_share,
            open_android_link,
            pick_android_photos,
            set_android_system_bar_theme,
            crate::get_default_memos_dir,
            crate::list_local_memo_files,
            crate::save_local_memo,
            crate::begin_local_backup,
            crate::append_local_backup_photo,
            crate::finish_local_backup,
            crate::verify_latest_local_backup,
            crate::backup_restore::list_local_backups,
            crate::backup_restore::preview_local_backup,
            crate::periodic_backup::create_periodic_local_backup,
            crate::photo_store::read_local_photo_store,
            crate::photo_store::is_local_photo_migration_complete,
            crate::photo_store::read_local_photo_info,
            crate::photo_store::begin_local_photo,
            crate::photo_store::append_local_photo,
            crate::photo_store::finish_local_photo,
            crate::photo_store::read_local_photo_chunk,
            crate::photo_store::migrate_local_photos_from_backup,
            crate::sync_queue::list_pending_sync_changes,
            crate::sync_queue::list_local_sync_changes,
            crate::sync_queue::read_local_record_store,
            crate::sync_queue::initialize_local_record_store,
            crate::sync_queue::commit_local_record_changes,
            crate::webdav_upload::upload_pending_webdav_changes,
            crate::webdav_pull::pull_webdav_changes,
            crate::webdav_credentials::get_webdav_credential_status,
            crate::webdav_credentials::save_webdav_credentials,
            crate::webdav_credentials::clear_webdav_credentials,
            crate::cloudflare_sync::get_cloudflare_credential_status,
            crate::cloudflare_sync::save_cloudflare_credentials,
            crate::cloudflare_sync::clear_cloudflare_credentials,
            crate::cloudflare_sync::verify_cloudflare_credentials,
            crate::cloudflare_sync::upload_pending_cloudflare_changes,
            crate::cloudflare_sync::pull_cloudflare_changes,
            crate::footprint_net::expand_map_short_url,
            crate::footprint_net::search_amap_poi,
        ])
        .run(tauri::generate_context!())
        .expect("无法启动 Plan 安卓应用");
}
