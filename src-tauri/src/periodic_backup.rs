//! Weekly snapshots use the complete backup format. Incomplete attempts never satisfy the schedule.
use crate::photo_store::{self, regular};
use crate::sync_queue::{self, StoreView, SyncQueueState};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::{Mutex, TryLockError};
use tauri::{AppHandle, Manager};

#[derive(Default)]
pub struct PeriodicBackupState(Mutex<()>);

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PeriodicBackupResult {
    status: &'static str,
    path: Option<String>,
    created_at: Option<String>,
}

fn result(
    status: &'static str,
    path: Option<&Path>,
    created_at: Option<String>,
) -> PeriodicBackupResult {
    PeriodicBackupResult {
        status,
        path: path.map(|p| p.to_string_lossy().into_owned()),
        created_at,
    }
}

// Week boundaries use the caller's current local UTC offset, including daylight saving time.
fn week_at(seconds: u64, utc_offset_minutes: i32) -> Result<u64, String> {
    if !(-840..=840).contains(&utc_offset_minutes) || seconds > 253_402_300_799 {
        return Err("自动快照日期无效".into());
    }
    let day = (seconds as i64 + i64::from(utc_offset_minutes) * 60).div_euclid(86_400);
    u64::try_from((day + 3).div_euclid(7)).map_err(|_| "自动快照日期无效".into())
}

fn iso_time(seconds: u64) -> String {
    let mut days = seconds / 86_400;
    let mut year = 1970;
    let leap = |y: u64| y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    loop {
        let length = if leap(year) { 366 } else { 365 };
        if days < length {
            break;
        }
        days -= length;
        year += 1;
    }
    let months = [
        31,
        if leap(year) { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let mut month = 0;
    while days >= months[month] {
        days -= months[month];
        month += 1;
    }
    format!(
        "{year:04}-{:02}-{:02}T{:02}:{:02}:{:02}.000Z",
        month + 1,
        days + 1,
        seconds / 3600 % 24,
        seconds / 60 % 60,
        seconds % 60
    )
}

pub(crate) fn automatic_week(snapshot: &serde_json::Value) -> Option<u64> {
    let metadata = snapshot.get("automaticSnapshot")?;
    if metadata["version"] != 1 || metadata["sequence"].as_u64().is_none() {
        return None;
    }
    let seconds = metadata["epochSeconds"].as_u64()?;
    let offset = i32::try_from(metadata["utcOffsetMinutes"].as_i64()?).ok()?;
    let week = week_at(seconds, offset).ok()?;
    (metadata["week"].as_u64() == Some(week)
        && snapshot["createdAt"].as_str() == Some(iso_time(seconds).as_str()))
    .then_some(week)
}

fn current_backup_at(root: &Path, week: u64) -> Result<Option<PeriodicBackupResult>, String> {
    if !root.exists() {
        return Ok(None);
    }
    regular(root, true)?;
    let mut candidates = Vec::new();
    for entry in fs::read_dir(root).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let id = entry.file_name().to_string_lossy().into_owned();
        if !id.starts_with("backup-") || !crate::safe_backup_name(&id) {
            continue;
        }
        if regular(&entry.path(), true).is_err()
            || regular(&entry.path().join("manifest.json"), false).is_err()
        {
            continue;
        }
        let Ok(manifest) = crate::read_backup_manifest(&entry.path()) else {
            continue;
        };
        if let Some(saved_week) = automatic_week(&manifest.snapshot).filter(|saved| *saved == week)
        {
            candidates.push((
                saved_week,
                id,
                manifest.snapshot["createdAt"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned(),
            ));
        }
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
    for (_, id, created_at) in candidates {
        // A corrupted or interrupted snapshot cannot suppress a new healthy snapshot.
        if let Ok(path) = crate::verify_backup_at(root, &id) {
            return Ok(Some(result("current", Some(&path), Some(created_at))));
        }
    }
    Ok(None)
}

pub(crate) fn records_at(view: &StoreView) -> Result<serde_json::Value, String> {
    crate::remote_journal::validate_graph(&view.changes)?;
    let mut groups: BTreeMap<(&str, &str), Vec<&serde_json::Value>> = BTreeMap::new();
    let mut parents = std::collections::HashSet::new();
    for change in &view.changes {
        let kind = change["kind"].as_str().ok_or("快照记录类型无效")?;
        let id = change["recordId"].as_str().ok_or("快照记录 ID 无效")?;
        groups.entry((kind, id)).or_default().push(change);
        for parent in change["parents"].as_array().ok_or("快照父版本无效")? {
            parents.insert(parent.as_str().ok_or("快照父版本无效")?);
        }
    }
    let mut projected: Vec<(&str, String, u64, serde_json::Value)> = Vec::new();
    for ((kind, id), changes) in groups {
        let first = changes
            .iter()
            .filter_map(|change| change["sequence"].as_u64())
            .min()
            .ok_or("快照序号无效")?;
        let mut leaves: Vec<_> = changes
            .into_iter()
            .filter(|change| !parents.contains(change["changeId"].as_str().unwrap_or("")))
            .collect();
        leaves.sort_by_key(|change| change["changeId"].as_str().unwrap_or(""));
        let canonical_index = leaves
            .iter()
            .position(|change| change["operation"] == "delete")
            .unwrap_or(0);
        let canonical = leaves.get(canonical_index).ok_or("快照记录缺少终态")?;
        if canonical["operation"] == "put" {
            projected.push((kind, id.into(), first, canonical["value"].clone()));
        }
        for (index, leaf) in leaves.iter().enumerate() {
            if index == canonical_index
                || leaf["operation"] != "put"
                || (canonical["operation"] == "put" && leaf["value"] == canonical["value"])
            {
                continue;
            }
            let conflict_id = format!(
                "conflict-{}",
                leaf["changeId"].as_str().ok_or("快照冲突 ID 无效")?
            );
            let mut value = leaf["value"].clone();
            value["id"] = serde_json::json!(conflict_id);
            if kind == "memo" {
                value["path"] = serde_json::json!(format!("{conflict_id}.md"));
            }
            projected.push((
                kind,
                conflict_id,
                leaf["sequence"].as_u64().ok_or("快照序号无效")?,
                value,
            ));
        }
    }
    let mut records =
        serde_json::json!({"savedMemos":[], "todoItems":[], "planItems":[], "planTags":[]});
    for (kind, field, date, optional) in [
        ("memo", "savedMemos", "savedAt", false),
        ("todo", "todoItems", "createdAt", false),
        ("plan", "planItems", "createdAt", false),
        ("tag", "planTags", "", false),
        ("place", "placeItems", "createdAt", true),
        ("visit", "visitItems", "createdAt", true),
    ] {
        let mut values: Vec<_> = projected.iter().filter(|(k, _, _, _)| *k == kind).collect();
        if optional && values.is_empty() {
            continue;
        }
        values.sort_by(|a, b| {
            if kind == "tag" {
                a.2.cmp(&b.2).then_with(|| a.1.cmp(&b.1))
            } else {
                b.3[date]
                    .as_str()
                    .cmp(&a.3[date].as_str())
                    .then_with(|| a.1.cmp(&b.1))
            }
        });
        records[field] = values
            .into_iter()
            .map(|(_, _, _, value)| value.clone())
            .collect();
    }
    Ok(records)
}

fn snapshot_at(
    backups: &Path,
    queue: &Path,
    photos_root: &Path,
    source: &Path,
    record_state: &SyncQueueState,
    periodic_state: &PeriodicBackupState,
    seconds: u64,
    offset: i32,
) -> Result<PeriodicBackupResult, String> {
    let _operation = match periodic_state.0.try_lock() {
        Ok(guard) => guard,
        Err(TryLockError::WouldBlock) => return Ok(result("busy", None, None)),
        Err(_) => return Err("自动快照锁失败".into()),
    };
    let week = week_at(seconds, offset)?;
    if let Some(current) = current_backup_at(backups, week)? {
        return Ok(current);
    }
    let view = {
        let _guard = record_state.0.lock().map_err(|_| "记录存储锁失败")?;
        sync_queue::view_at(queue)?
    };
    if !view.initialized {
        return Ok(result("notReady", None, None));
    }
    let mut snapshot = records_at(&view)?;
    let Some(photos) = photo_store::backup_inventory_at(photos_root)? else {
        return Ok(result("notReady", None, None));
    };
    let by_id: std::collections::HashSet<_> =
        photos.iter().map(|photo| photo.id.as_str()).collect();
    for plan in snapshot["planItems"]
        .as_array()
        .ok_or("快照 Plan 格式无效")?
    {
        for id in plan["photoIds"].as_array().ok_or("快照照片引用无效")? {
            if !by_id.contains(id.as_str().ok_or("快照照片 ID 无效")?) {
                return Err("自动快照缺少关联原图".into());
            }
        }
    }
    for memo in snapshot["savedMemos"]
        .as_array()
        .ok_or("快照 Memo 格式无效")?
    {
        if let Some(ids) = memo.get("photoIds").and_then(serde_json::Value::as_array) {
            for id in ids {
                if !by_id.contains(id.as_str().ok_or("快照照片 ID 无效")?) {
                    return Err("自动快照缺少关联原图".into());
                }
            }
        }
    }
    let created_at = iso_time(seconds);
    snapshot["format"] = "memos-local-backup-v1".into();
    snapshot["createdAt"] = created_at.clone().into();
    snapshot["photos"] = serde_json::to_value(&photos).map_err(|e| e.to_string())?;
    snapshot["automaticSnapshot"] = serde_json::json!({"version":1, "week":week, "sequence":view.sequence,
            "epochSeconds":seconds, "utcOffsetMinutes":offset});
    let id = crate::begin_backup_at(backups, source, snapshot)?;
    let partial = crate::partial_backup_path(backups, &id)?;
    for photo in &photos {
        photo_store::copy_backup_original_at(
            photos_root,
            photo,
            &partial.join("photos").join(format!("{}.blob", photo.id)),
        )?;
    }
    let path = crate::finish_backup_at(backups, &id)?;
    crate::verify_backup_at(backups, &id)?;
    Ok(result("created", Some(&path), Some(created_at)))
}

#[tauri::command]
pub async fn create_periodic_local_backup(
    app: AppHandle,
    dir: Option<String>,
    utc_offset_minutes: i32,
) -> Result<PeriodicBackupResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let seconds = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_secs();
        snapshot_at(
            &crate::backup_root(&app)?,
            &sync_queue::queue_root(&app)?,
            &photo_store::photo_root(&app)?,
            &crate::resolve_memos_dir(dir),
            &app.state::<SyncQueueState>(),
            &app.state::<PeriodicBackupState>(),
            seconds,
            utc_offset_minutes,
        )
    })
    .await
    .map_err(|e| format!("自动快照任务失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync_queue::SyncDraft;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);

    fn temp(name: &str) -> std::path::PathBuf {
        let path = std::env::temp_dir().join(format!(
            "memos-periodic-{name}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        path
    }
    fn migrate_empty(photos: &Path) {
        photo_store::mkdir(photos).unwrap();
        let index = photos.join("index.json");
        fs::write(&index, b"[]").unwrap();
        fs::write(photos.join("migration.json"), serde_json::to_vec(&serde_json::json!({
            "version":1,"backupId":"backup-fixture","indexId":"index","indexChecksum":crate::file_digest(&index).unwrap()
        })).unwrap()).unwrap();
    }
    fn live(queue: &Path, id: &str) {
        let memo = serde_json::json!({"id":id,"path":format!("{id}.md"),"body":"正文","tags":[],"savedAt":"2026-09-30T00:00:00.000Z"});
        let records =
            serde_json::json!({"savedMemos":[memo],"todoItems":[],"planItems":[],"planTags":[]});
        let drafts = vec![SyncDraft {
            kind: "memo".into(),
            record_id: id.into(),
            parents: vec![],
            operation: "put".into(),
            value: Some(memo),
        }];
        sync_queue::initialize_at(
            queue,
            &SyncQueueState::default(),
            "device-fixture",
            "backup-fixture",
            records,
            drafts,
            serde_json::json!([]),
        )
        .unwrap();
    }

    #[test]
    fn snapshot_keeps_both_offline_memo_branches() {
        let first = serde_json::json!({"version":1,"changeId":"device-a-1","deviceId":"device-a","sequence":1,
            "kind":"memo","recordId":"one","parents":[],"operation":"put",
            "value":{"id":"one","path":"one.md","body":"A 的内容","tags":[],"savedAt":"2026-09-30T00:00:00Z"}});
        let second = serde_json::json!({"version":1,"changeId":"device-b-1","deviceId":"device-b","sequence":1,
            "kind":"memo","recordId":"one","parents":[],"operation":"put",
            "value":{"id":"one","path":"one.md","body":"B 的内容","tags":[],"savedAt":"2026-09-30T00:00:00Z"}});
        let view = StoreView {
            initialized: true,
            sequence: 1,
            remote_count: 1,
            changes: vec![first, second],
        };
        let snapshot = records_at(&view).unwrap();
        let memos = snapshot["savedMemos"].as_array().unwrap();
        assert_eq!(memos.len(), 2);
        assert!(memos
            .iter()
            .any(|memo| memo["id"] == "one" && memo["body"] == "A 的内容"));
        assert!(memos
            .iter()
            .any(|memo| memo["id"] == "conflict-device-b-1" && memo["body"] == "B 的内容"));
    }

    #[test]
    fn weekly_snapshot_is_complete_reused_after_restart_and_repaired_if_corrupt() {
        let base = temp("weekly");
        let backups = base.join("backups");
        let queue = base.join("queue");
        let photos = base.join("photos/v1");
        let source = base.join("memos");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("one.md"), b"Markdown body").unwrap();
        live(&queue, "one");
        migrate_empty(&photos);
        let clock = 1_780_272_000_u64;
        let first = snapshot_at(
            &backups,
            &queue,
            &photos,
            &source,
            &SyncQueueState::default(),
            &PeriodicBackupState::default(),
            clock,
            480,
        )
        .unwrap();
        assert_eq!(first.status, "created");
        let path = std::path::PathBuf::from(first.path.unwrap());
        let id = path.file_name().unwrap().to_str().unwrap();
        assert!(crate::verify_backup_at(&backups, id).is_ok());
        let manifest = crate::read_backup_manifest(&path).unwrap();
        assert_eq!(manifest.snapshot["savedMemos"][0]["body"], "正文");
        assert_eq!(
            fs::read(path.join("markdown/one.md")).unwrap(),
            b"Markdown body"
        );
        let again = snapshot_at(
            &backups,
            &queue,
            &photos,
            &source,
            &SyncQueueState::default(),
            &PeriodicBackupState::default(),
            clock + 3600,
            480,
        )
        .unwrap();
        assert_eq!(again.status, "current");
        assert_eq!(again.path.as_deref(), Some(path.to_str().unwrap()));
        let future = snapshot_at(
            &backups,
            &queue,
            &photos,
            &source,
            &SyncQueueState::default(),
            &PeriodicBackupState::default(),
            clock + 8 * 86_400,
            480,
        )
        .unwrap();
        assert_eq!(future.status, "created");
        fs::write(path.join("markdown/one.md"), b"corrupted").unwrap();
        let repaired = snapshot_at(
            &backups,
            &queue,
            &photos,
            &source,
            &SyncQueueState::default(),
            &PeriodicBackupState::default(),
            clock + 7200,
            480,
        )
        .unwrap();
        assert_eq!(repaired.status, "created");
        assert_ne!(repaired.path.as_deref(), Some(path.to_str().unwrap()));
        assert!(crate::verify_backup_at(&backups, id).is_err());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn incomplete_attempt_does_not_count_and_missing_original_never_publishes() {
        let base = temp("photo");
        let backups = base.join("backups");
        let queue = base.join("queue");
        let photos = base.join("photos/v1");
        let source = base.join("memos");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("one.md"), b"body").unwrap();
        live(&queue, "one");
        migrate_empty(&photos);
        let bytes = vec![42_u8; 700 * 1024];
        let original = base.join("original.blob");
        fs::write(&original, &bytes).unwrap();
        let info = photo_store::PhotoInfo {
            id: "photo-one".into(),
            size: bytes.len() as u64,
            mime_type: "image/png".into(),
            checksum: crate::file_digest(&original).unwrap(),
        };
        photo_store::copy_original_at(
            &photos,
            &info.id,
            info.size,
            &info.mime_type,
            &original,
            &info.checksum,
        )
        .unwrap();
        let index = photos.join("index.json");
        fs::write(&index, serde_json::to_vec(&vec![&info]).unwrap()).unwrap();
        let marker = photos.join("migration.json");
        fs::write(&marker,serde_json::to_vec(&serde_json::json!({"version":1,"backupId":"backup-fixture","indexId":"index","indexChecksum":crate::file_digest(&index).unwrap()})).unwrap()).unwrap();
        let first = snapshot_at(
            &backups,
            &queue,
            &photos,
            &source,
            &SyncQueueState::default(),
            &PeriodicBackupState::default(),
            1_780_272_000,
            480,
        )
        .unwrap();
        let path = std::path::PathBuf::from(first.path.unwrap());
        assert_eq!(fs::read(path.join("photos/photo-one.blob")).unwrap(), bytes);
        fs::remove_file(marker).unwrap();
        fs::remove_file(path.join("checksums.json")).unwrap();
        assert_eq!(photo_store::backup_inventory_at(&photos).unwrap(), None);
        let waiting = snapshot_at(
            &backups,
            &queue,
            &photos,
            &source,
            &SyncQueueState::default(),
            &PeriodicBackupState::default(),
            1_780_272_100,
            480,
        )
        .unwrap();
        assert_eq!(waiting.status, "notReady");
        assert_eq!(fs::read_dir(&backups).unwrap().count(), 1);
        fs::remove_dir_all(base).unwrap();
    }
}
