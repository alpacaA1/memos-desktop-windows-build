//! A damaged live journal can be replaced by an independently verified copy.
//! Old generations stay on disk; one immutable marker switches both records and originals.
use crate::photo_store::{backup_inventory_at, regular, same_bytes, sync_dir};
use crate::sync_queue::{self, valid_restore_id, SyncDraft, SyncQueueState};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Manager, State};

static NEXT_COPY: AtomicU64 = AtomicU64::new(0);

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ActivationMarker {
    version: u8,
    restore_id: String,
    backup_id: String,
    source_checksum: String,
    generation: u64,
}

pub(crate) struct ActivePaths {
    pub(crate) queue: PathBuf,
    pub(crate) photos: PathBuf,
    marker: ActivationMarker,
}

fn root(base: &Path) -> PathBuf {
    base.join("recovery-activation")
}
fn generation_path(base: &Path, restore_id: &str) -> PathBuf {
    root(base)
        .join("roots")
        .join(format!("restore-{restore_id}"))
}

fn exists_no_follow(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

fn owned_dir(path: &Path) -> Result<(), String> {
    let parent = path.parent().ok_or("恢复路径无效")?;
    regular(parent, true)?;
    if exists_no_follow(path)? {
        return regular(path, true);
    }
    fs::create_dir(path).map_err(|error| error.to_string())?;
    regular(path, true)?;
    sync_dir(parent)
}

pub(crate) fn active_paths_at(base: &Path) -> Result<Option<ActivePaths>, String> {
    let directory = root(base).join("markers");
    if !exists_no_follow(&root(base))? {
        return Ok(None);
    }
    regular(&root(base), true)?;
    if !exists_no_follow(&directory)? {
        return Ok(None);
    }
    regular(&directory, true)?;
    let mut markers = Vec::new();
    for entry in fs::read_dir(&directory).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(sequence) = name
            .strip_prefix("activation-")
            .and_then(|value| value.strip_suffix(".json"))
        else {
            continue;
        };
        if sequence.len() != 20 || !sequence.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err("恢复切换标记名称无效".into());
        }
        regular(&entry.path(), false)?;
        let marker: ActivationMarker =
            serde_json::from_slice(&fs::read(entry.path()).map_err(|error| error.to_string())?)
                .map_err(|error| format!("恢复切换标记损坏: {error}"))?;
        let number = sequence.parse::<u64>().map_err(|_| "恢复切换序号无效")?;
        if number == 0
            || marker.version != 1
            || marker.generation != number
            || !valid_restore_id(&marker.restore_id)
            || !crate::safe_backup_name(&marker.backup_id)
            || marker.source_checksum.len() != 16
            || !marker
                .source_checksum
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit())
        {
            return Err("恢复切换标记字段无效".into());
        }
        markers.push(marker);
    }
    markers.sort_by_key(|marker| marker.generation);
    if markers
        .iter()
        .enumerate()
        .any(|(index, marker)| marker.generation != index as u64 + 1)
    {
        return Err("恢复切换序号缺失".into());
    }
    let Some(marker) = markers.pop() else {
        return Ok(None);
    };
    let live = generation_path(base, &marker.restore_id);
    regular(&root(base).join("roots"), true)?;
    regular(&live, true)?;
    let queue = live.join("sync-journal/v1");
    let photos = live.join("photos/v1");
    for path in [
        &live.join("sync-journal"),
        &queue,
        &live.join("photos"),
        &photos,
    ] {
        regular(path, true)?;
    }
    Ok(Some(ActivePaths {
        queue,
        photos,
        marker,
    }))
}

pub(crate) fn active_queue_at(base: &Path) -> Result<Option<PathBuf>, String> {
    let Some(active) = active_paths_at(base)? else {
        return Ok(None);
    };
    regular(&active.queue.join("initialization.json"), false)
        .map_err(|_| "已启用的恢复日志缺少初始化文件".to_string())?;
    Ok(Some(active.queue))
}

fn copy_file(source: &Path, target: &Path) -> Result<(), String> {
    regular(source, false)?;
    if target.exists() {
        regular(target, false)?;
        return if same_bytes(source, target)? {
            Ok(())
        } else {
            Err("恢复副本与已发布文件不同".into())
        };
    }
    let parent = target.parent().ok_or("恢复路径无效")?;
    let (temporary, mut output) = loop {
        let number = NEXT_COPY.fetch_add(1, Ordering::Relaxed);
        let temporary = parent.join(format!(".copy-{}-{number}.tmp", std::process::id()));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
        {
            Ok(file) => break (temporary, file),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.to_string()),
        }
    };
    let mut input = fs::File::open(source).map_err(|error| error.to_string())?;
    let count = io::copy(&mut input, &mut output).map_err(|error| error.to_string())?;
    output.sync_all().map_err(|error| error.to_string())?;
    if count
        != fs::metadata(source)
            .map_err(|error| error.to_string())?
            .len()
        || !same_bytes(source, &temporary)?
    {
        return Err("恢复文件复制校验失败".into());
    }
    #[cfg(test)]
    if let Ok(marker) = std::env::var("MEMOS_TEST_STOP_BEFORE_PUBLISH") {
        fs::write(marker, b"copy complete, final name absent")
            .map_err(|error| error.to_string())?;
        std::thread::sleep(std::time::Duration::from_secs(60));
    }
    fs::hard_link(&temporary, target).map_err(|error| error.to_string())?;
    fs::remove_file(&temporary).map_err(|error| error.to_string())?;
    sync_dir(target.parent().ok_or("恢复路径无效")?)?;
    Ok(())
}

fn copy_tree(source: &Path, target: &Path) -> Result<(), String> {
    regular(source, true)?;
    owned_dir(target)?;
    for entry in fs::read_dir(source).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let destination = target.join(entry.file_name());
        let kind = entry.file_type().map_err(|error| error.to_string())?;
        if kind.is_dir() {
            copy_tree(&entry.path(), &destination)?;
        } else if kind.is_file() {
            copy_file(&entry.path(), &destination)?;
        } else {
            return Err("恢复目录包含链接或无效文件".into());
        }
    }
    sync_dir(target)?;
    Ok(())
}

fn verified_copy(source: &Path, destination: &Path) -> Result<(), String> {
    owned_dir(destination)?;
    copy_tree(
        &source.join("sync-journal"),
        &destination.join("sync-journal"),
    )?;
    copy_tree(&source.join("photos"), &destination.join("photos"))?;
    let source_view = sync_queue::view_at(&source.join("sync-journal/v1"))?;
    let copied_view = sync_queue::view_at(&destination.join("sync-journal/v1"))?;
    if !copied_view.initialized || copied_view.changes != source_view.changes {
        return Err("恢复日志复制校验失败".into());
    }
    let source_photos =
        backup_inventory_at(&source.join("photos/v1"))?.ok_or("恢复原图尚未封存")?;
    let copied_photos =
        backup_inventory_at(&destination.join("photos/v1"))?.ok_or("恢复原图复制未完成")?;
    if copied_photos != source_photos {
        return Err("恢复原图清单不一致".into());
    }
    Ok(())
}

fn replayable_at(root: &Path) -> Result<sync_queue::StoreView, String> {
    let view = sync_queue::view_at(root)?;
    if view.initialized {
        crate::periodic_backup::records_at(&view)?;
    }
    Ok(view)
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivationResult {
    restore_id: String,
    pub(crate) already_activated: bool,
    live_path: String,
    previous_path: String,
}

pub(crate) fn activate_at(
    base: &Path,
    backups: &Path,
    recoveries: &Path,
    state: &SyncQueueState,
    backup_id: &str,
    checksum: &str,
    restore_id: &str,
    normalized: &[SyncDraft],
    mappings: &serde_json::Value,
) -> Result<ActivationResult, String> {
    let _guard = state.0.lock().map_err(|_| "记录存储锁失败")?;
    if !crate::backup_restore::has_reservation_at(recoveries, backup_id, checksum, restore_id)? {
        return Err("恢复操作尚未预约".into());
    }
    let previous = active_paths_at(base)?;
    let previous_path = previous
        .as_ref()
        .map(|paths| paths.queue.clone())
        .unwrap_or_else(|| base.join("sync-journal/v1"));
    if let Some(active) = &previous {
        if active.marker.restore_id == restore_id {
            if active.marker.backup_id != backup_id || active.marker.source_checksum != checksum {
                return Err("恢复切换凭据与备份不一致".into());
            }
            if !replayable_at(&active.queue).is_ok_and(|view| view.initialized)
                || crate::photo_store::verify_recovery_originals_at(&active.photos).is_err()
            {
                return Err("已启用的恢复副本已损坏，需要新建恢复操作".into());
            }
            return Ok(ActivationResult {
                restore_id: restore_id.into(),
                already_activated: true,
                live_path: active.queue.to_string_lossy().into_owned(),
                previous_path: String::new(),
            });
        }
    }
    match replayable_at(&previous_path) {
        Ok(view)
            if view.initialized
                && previous.as_ref().map_or(true, |active| {
                    crate::photo_store::verify_recovery_originals_at(&active.photos).is_ok()
                }) =>
        {
            return Err("当前记录日志仍可读取，请使用恢复为副本".into())
        }
        Err(_) => {}
        Ok(_) => {}
    }
    if normalized.is_empty() {
        return Err("备份中没有可恢复的事项或标签".into());
    }
    let staged = crate::backup_restore::stage_verified_at(
        backups, recoveries, backup_id, checksum, restore_id, normalized, mappings,
    )?;
    let roots = root(base).join("roots");
    owned_dir(&root(base))?;
    owned_dir(&roots)?;
    let live = generation_path(base, restore_id);
    if exists_no_follow(&live)? {
        verified_copy(&staged, &live)?;
    } else {
        let partial = roots.join(format!(".partial-{restore_id}"));
        verified_copy(&staged, &partial)?;
        fs::rename(&partial, &live).map_err(|error| format!("恢复副本发布失败: {error}"))?;
        sync_dir(&roots)?;
    }
    crate::verify_backup_at(backups, backup_id)?;
    let markers = root(base).join("markers");
    owned_dir(&markers)?;
    let generation = previous
        .as_ref()
        .map_or(1, |active| active.marker.generation + 1);
    let marker = ActivationMarker {
        version: 1,
        restore_id: restore_id.into(),
        backup_id: backup_id.into(),
        source_checksum: checksum.into(),
        generation,
    };
    let path = markers.join(format!("activation-{generation:020}.json"));
    crate::backup_restore::write_same(
        &path,
        &serde_json::to_vec(&marker).map_err(|error| error.to_string())?,
    )?;
    sync_dir(&markers)?;
    sync_dir(&root(base))?;
    let active = active_paths_at(base)?.ok_or("恢复切换未生效")?;
    if active.marker.restore_id != restore_id
        || sync_queue::view_at(&active.queue)?.changes
            != sync_queue::view_at(&live.join("sync-journal/v1"))?.changes
    {
        return Err("恢复切换结果无法确认".into());
    }
    Ok(ActivationResult {
        restore_id: restore_id.into(),
        already_activated: false,
        live_path: active.queue.to_string_lossy().into_owned(),
        previous_path: previous_path.to_string_lossy().into_owned(),
    })
}

#[tauri::command]
pub async fn activate_local_backup_recovery(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
    backup_id: String,
    source_checksum: String,
    restore_id: String,
    normalized: Vec<SyncDraft>,
    id_mappings: serde_json::Value,
) -> Result<ActivationResult, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    activate_at(
        &base,
        &crate::backup_root(&app)?,
        &base.join("restores"),
        &state,
        &backup_id,
        &source_checksum,
        &restore_id,
        &normalized,
        &id_mappings,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn child_copy_until_killed() {
        let Ok(directory) = std::env::var("MEMOS_TEST_CHILD_COPY_DIR") else {
            return;
        };
        let directory = PathBuf::from(directory);
        copy_file(
            &directory.join("original.blob"),
            &directory.join("published.blob"),
        )
        .unwrap();
    }

    #[test]
    fn process_termination_before_publication_leaves_no_final_file_and_retry_succeeds() {
        let directory = std::env::temp_dir().join(format!(
            "memos-kill-copy-{}-{}",
            std::process::id(),
            NEXT_COPY.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&directory).unwrap();
        let bytes = vec![82_u8; 700 * 1024];
        let original = directory.join("original.blob");
        let target = directory.join("published.blob");
        let marker = directory.join("ready.marker");
        fs::write(&original, &bytes).unwrap();
        let mut child = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("--exact")
            .arg("recovery_activation::tests::child_copy_until_killed")
            .env("MEMOS_TEST_CHILD_COPY_DIR", &directory)
            .env("MEMOS_TEST_STOP_BEFORE_PUBLISH", &marker)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        let mut reached = false;
        for _ in 0..500 {
            if marker.exists() {
                reached = true;
                break;
            }
            if child.try_wait().unwrap().is_some() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(reached, "复制进程未到达发布前断点");
        assert!(!target.exists());
        assert_eq!(
            fs::read_dir(&directory)
                .unwrap()
                .filter(|entry| entry
                    .as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".copy-"))
                .count(),
            1
        );
        copy_file(&original, &target).unwrap();
        assert_eq!(fs::read(target).unwrap(), bytes);
        fs::remove_dir_all(directory).unwrap();
    }
}
