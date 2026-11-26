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
        ])
        .run(tauri::generate_context!())
        .expect("无法启动 Plan 安卓应用");
}
