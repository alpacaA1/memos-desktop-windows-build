use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;
use tauri::{AppHandle, Manager, State};

#[derive(Clone, PartialEq, Eq)]
struct EventsFingerprint {
    init: Option<(u64, SystemTime)>,
    batches_dir: Option<SystemTime>,
    batch_subdirs: Vec<(String, SystemTime)>,
}

#[derive(Clone, PartialEq, Eq)]
struct AckFingerprint {
    events: EventsFingerprint,
    device: Option<(u64, SystemTime)>,
    ack_dir: Option<SystemTime>,
}

#[derive(Default)]
struct SyncJournalCache {
    events: HashMap<PathBuf, (EventsFingerprint, Vec<serde_json::Value>)>,
    pending: HashMap<(PathBuf, String, bool), (AckFingerprint, Vec<serde_json::Value>)>,
}

static JOURNAL_CACHE: OnceLock<Mutex<SyncJournalCache>> = OnceLock::new();

fn journal_cache() -> &'static Mutex<SyncJournalCache> {
    JOURNAL_CACHE.get_or_init(|| Mutex::new(SyncJournalCache::default()))
}

fn file_stamp(path: &Path) -> Option<(u64, SystemTime)> {
    let meta = fs::metadata(path).ok()?;
    Some((meta.len(), meta.modified().ok()?))
}

fn dir_stamp(path: &Path) -> Option<SystemTime> {
    fs::metadata(path).ok()?.modified().ok()
}

fn compute_events_fingerprint(root: &Path) -> Option<EventsFingerprint> {
    if cfg!(test) || root.join("events").exists() {
        return None;
    }
    let init = if initialization_path(root).exists() {
        Some(file_stamp(&initialization_path(root))?)
    } else {
        None
    };
    let batches = root.join("batches");
    let (batches_dir, batch_subdirs) = if batches.exists() {
        let dir_mtime = dir_stamp(&batches)?;
        let mut subdirs = Vec::new();
        for entry in fs::read_dir(&batches).ok()? {
            let entry = entry.ok()?;
            if entry.file_type().ok()?.is_dir() {
                let name = entry.file_name().to_string_lossy().into_owned();
                let mtime = entry.metadata().ok()?.modified().ok()?;
                subdirs.push((name, mtime));
            }
        }
        subdirs.sort_by(|a, b| a.0.cmp(&b.0));
        (Some(dir_mtime), subdirs)
    } else {
        (None, Vec::new())
    };
    Some(EventsFingerprint {
        init,
        batches_dir,
        batch_subdirs,
    })
}

fn compute_ack_fingerprint(root: &Path, ack_dir: &str) -> Option<AckFingerprint> {
    let events = compute_events_fingerprint(root)?;
    let device_path = root.join("device.json");
    let device = if device_path.exists() {
        Some(file_stamp(&device_path)?)
    } else {
        None
    };
    let ack_path = root.join(ack_dir);
    let ack_dir = if ack_path.exists() {
        Some(dir_stamp(&ack_path)?)
    } else {
        None
    };
    Some(AckFingerprint {
        events,
        device,
        ack_dir,
    })
}

fn invalidate_ack_cache(root: &Path, ack_dir: &str) {
    if let Ok(mut cache) = journal_cache().lock() {
        cache.pending.remove(&(root.to_path_buf(), ack_dir.to_string(), true));
        cache.pending.remove(&(root.to_path_buf(), ack_dir.to_string(), false));
    }
}

#[derive(Default)]
pub struct SyncQueueState(pub(crate) Mutex<()>);

pub(crate) fn valid_restore_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncDraft {
    pub(crate) kind: String,
    pub(crate) record_id: String,
    pub(crate) parents: Vec<String>,
    pub(crate) operation: String,
    pub(crate) value: Option<serde_json::Value>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeviceIdentity {
    device_id: String,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreView {
    pub(crate) initialized: bool,
    pub(crate) sequence: u64,
    pub(crate) remote_count: usize,
    pub(crate) changes: Vec<serde_json::Value>,
}

#[derive(Debug, serde::Serialize)]
pub struct StoreCommit {
    pub(crate) committed: bool,
    pub(crate) view: StoreView,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct EventBatch {
    version: u8,
    changes: Vec<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    migration: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    restoration: Option<serde_json::Value>,
}

fn initialization_path(root: &Path) -> PathBuf {
    root.join("initialization.json")
}

fn batch_path(root: &Path, first_sequence: u64) -> PathBuf {
    root.join("batches")
        .join(format!("{:08}", (first_sequence - 1) / 500))
        .join(format!("{first_sequence:020}.json"))
}

fn read_batch(path: &Path) -> Result<EventBatch, String> {
    let batch: EventBatch = serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|e| format!("本地事务日志损坏: {e}"))?;
    if batch.version != 1 {
        return Err("本地事务日志版本无效".into());
    }
    if let Some(receipt) = &batch.restoration {
        if receipt["version"] != 1
            || !receipt["restoreId"].as_str().is_some_and(valid_restore_id)
            || !receipt["backupId"]
                .as_str()
                .is_some_and(crate::safe_backup_name)
            || !receipt["sourceChecksum"].as_str().is_some_and(|value| {
                value.len() == 16 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
            })
            || receipt["recordCount"].as_u64() != Some(batch.changes.len() as u64)
            || batch.changes.is_empty()
            || batch.migration.is_some()
        {
            return Err("备份恢复提交标记损坏".into());
        }
        let id = receipt["restoreId"].as_str().ok_or("恢复 ID 无效")?;
        for (index, event) in batch.changes.iter().enumerate() {
            let kind = event["kind"].as_str().ok_or("恢复类型无效")?;
            let record_id = format!("restore-{id}-{kind}-{}", index + 1);
            if event["recordId"] != record_id
                || event["value"]["id"] != record_id
                || event["operation"] != "put"
                || event["parents"] != serde_json::json!([])
                || (kind == "memo"
                    && event["value"]["path"] != format!("restore-{id}-{}.md", index + 1))
            {
                return Err("恢复凭据与记录不一致".into());
            }
        }
    }
    Ok(batch)
}

fn all_events_at(root: &Path) -> Result<Vec<serde_json::Value>, String> {
    let fingerprint = compute_events_fingerprint(root);
    if let Some(fp) = &fingerprint {
        if let Ok(cache) = journal_cache().lock() {
            if let Some((cached_fp, cached_events)) = cache.events.get(root) {
                if cached_fp == fp {
                    return Ok(cached_events.clone());
                }
            }
        }
    }
    let mut events = Vec::new();
    let initialization = initialization_path(root);
    if initialization.exists() {
        let batch = read_batch(&initialization)?;
        if batch.migration.is_none() {
            return Err("本地迁移标记缺失".into());
        }
        events.extend(batch.changes);
    }
    for (sequence, path) in event_files(root)? {
        let event: serde_json::Value =
            serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?)
                .map_err(|e| format!("本地同步日志损坏: {e}"))?;
        if event["sequence"].as_u64() != Some(sequence) {
            return Err("本地同步日志序号不一致".into());
        }
        events.push(event);
    }
    let batches = root.join("batches");
    if batches.exists() {
        for group in fs::read_dir(batches).map_err(|e| e.to_string())? {
            let group = group.map_err(|e| e.to_string())?;
            if !group.file_type().map_err(|e| e.to_string())?.is_dir() {
                continue;
            }
            for entry in fs::read_dir(group.path()).map_err(|e| e.to_string())? {
                let entry = entry.map_err(|e| e.to_string())?;
                if !entry.file_type().map_err(|e| e.to_string())?.is_file() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                // Unpublished temporary files are never replayed.
                if !name.ends_with(".json") {
                    continue;
                }
                let batch = read_batch(&entry.path())?;
                let first = batch
                    .changes
                    .first()
                    .and_then(|event| event["sequence"].as_u64())
                    .ok_or("本地事务为空")?;
                if first == 0
                    || first > 9_007_199_254_740_991
                    || entry.path() != batch_path(root, first)
                    || batch.migration.is_some()
                    || batch.changes.iter().enumerate().any(|(index, event)| {
                        event["sequence"].as_u64() != Some(first + index as u64)
                    })
                {
                    return Err("本地事务序号或路径无效".into());
                }
                events.extend(batch.changes);
            }
        }
    }
    events.sort_by_key(|event| event["sequence"].as_u64().unwrap_or(0));
    if events
        .iter()
        .enumerate()
        .any(|(index, event)| event["sequence"].as_u64() != Some(index as u64 + 1))
    {
        return Err("本地同步日志序号缺失或重复".into());
    }
    if let Some(fp) = fingerprint {
        if let Ok(mut cache) = journal_cache().lock() {
            cache.events.insert(root.to_path_buf(), (fp, events.clone()));
        }
    }
    Ok(events)
}

fn safe_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn safe_record_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 256
        && value != "."
        && value != ".."
        && value.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_' || byte == b'.'
        })
}

fn valid_date(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 10
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || bytes
            .iter()
            .enumerate()
            .any(|(i, byte)| i != 4 && i != 7 && !byte.is_ascii_digit())
    {
        return false;
    }
    let year = value[0..4].parse::<u32>().unwrap_or(0);
    let month = value[5..7].parse::<u32>().unwrap_or(0);
    let day = value[8..10].parse::<u32>().unwrap_or(0);
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let maximum = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if leap {
                29
            } else {
                28
            }
        }
        _ => 0,
    };
    day >= 1 && day <= maximum
}

pub(crate) fn valid_timestamp(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() < 20
        || !value.is_ascii()
        || !valid_date(&value[..10])
        || bytes[10] != b'T'
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return false;
    }
    for (start, maximum) in [(11, 23), (14, 59), (17, 59)] {
        if !bytes[start..start + 2].iter().all(u8::is_ascii_digit)
            || value[start..start + 2]
                .parse::<u32>()
                .map_or(true, |number| number > maximum)
        {
            return false;
        }
    }
    let zone = if value.ends_with('Z') {
        bytes.len() - 1
    } else {
        if bytes.len() < 25 {
            return false;
        }
        let index = bytes.len() - 6;
        if !matches!(bytes[index], b'+' | b'-') || bytes[index + 3] != b':' {
            return false;
        }
        for (start, maximum) in [(index + 1, 23), (index + 4, 59)] {
            if !bytes[start..start + 2].iter().all(u8::is_ascii_digit)
                || value[start..start + 2]
                    .parse::<u32>()
                    .map_or(true, |number| number > maximum)
            {
                return false;
            }
        }
        index
    };
    zone == 19 || zone > 20 && bytes[19] == b'.' && bytes[20..zone].iter().all(u8::is_ascii_digit)
}

fn valid_record(kind: &str, value: &serde_json::Value) -> bool {
    let string = |key: &str| value.get(key).and_then(serde_json::Value::as_str);
    let optional_string = |key: &str| value.get(key).is_none() || string(key).is_some();
    let timestamp = |key: &str| string(key).is_some_and(valid_timestamp);
    let optional_date = |key: &str| {
        value.get(key).is_none()
            || string(key).is_some_and(|date| date.is_empty() || valid_date(date))
    };
    let string_array = |key: &str, valid: fn(&str) -> bool| {
        value
            .get(key)
            .and_then(serde_json::Value::as_array)
            .is_some_and(|array| array.iter().all(|item| item.as_str().is_some_and(valid)))
    };
    if !value.is_object()
        || !["sourceTitle", "sourceUrl", "sha"]
            .iter()
            .all(|key| optional_string(key))
    {
        return false;
    }
    match kind {
        "memo" => {
            string("path").is_some_and(|path| {
                super::is_memo_filename(path) && path != "..md" && !path.contains(['/', '\\', '\0'])
            }) && string("body").is_some()
                && string_array("tags", |_| true)
                && timestamp("savedAt")
                && (value.get("updatedAt").is_none() || timestamp("updatedAt"))
                && (value.get("pinned").is_none() || value["pinned"].is_boolean())
                && (value.get("folder").is_none()
                    || string("folder").is_some_and(|folder| {
                        !folder.is_empty()
                            && !folder.contains(['\\', '\0'])
                            && folder.split('/').all(|segment| {
                                let trimmed = segment.trim();
                                !trimmed.is_empty() && trimmed != "." && trimmed != ".."
                            })
                    }))
                && (value.get("photoIds").is_none() || string_array("photoIds", safe_id))
        }
        "todo" => {
            string("text").is_some()
                && string("date").is_some_and(|date| date.is_empty() || valid_date(date))
                && value["completed"].is_boolean()
                && timestamp("createdAt")
                && timestamp("updatedAt")
                && (value.get("sortOrder").is_none()
                    || value["sortOrder"].as_f64().is_some_and(f64::is_finite))
                && (value.get("planId").is_none() || string("planId").is_some_and(safe_record_id))
        }
        "plan" => {
            ["title", "note", "reflection"]
                .iter()
                .all(|key| string(key).is_some())
                && string("companion")
                    .is_some_and(|companion| ["undecided", "solo", "together"].contains(&companion))
                && value["completed"].is_boolean()
                && string_array("photoIds", safe_id)
                && string_array("tagIds", safe_record_id)
                && ["eventDate", "plannedDate", "completedDate"]
                    .iter()
                    .all(|key| optional_date(key))
                && timestamp("createdAt")
                && timestamp("updatedAt")
        }
        "tag" => {
            string("name").is_some_and(|name| !name.trim_matches(|character: char| matches!(character as u32,
                0x0009..=0x000d | 0x0020 | 0x00a0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000 | 0xfeff)).is_empty())
                && value["hue"]
                    .as_f64()
                    .is_some_and(|hue| hue.is_finite() && (0.0..=360.0).contains(&hue))
        }
        "place" => {
            string("name").is_some_and(|name| !name.trim().is_empty())
                && string_array("tagIds", safe_record_id)
                && string("city").is_some_and(|city| !city.trim().is_empty() && city.len() <= 64)
                && optional_string("area")
                && value["lat"]
                    .as_f64()
                    .is_some_and(|lat| lat.is_finite() && (-90.0..=90.0).contains(&lat))
                && value["lng"]
                    .as_f64()
                    .is_some_and(|lng| lng.is_finite() && (-180.0..=180.0).contains(&lng))
                && string("source")
                    .is_some_and(|source| ["gps", "search", "link", "manual"].contains(&source))
                && (value.get("accuracyM").is_none()
                    || value["accuracyM"]
                        .as_f64()
                        .is_some_and(|acc| acc.is_finite() && acc >= 0.0))
                && optional_string("note")
                && (value.get("mergedInto").is_none()
                    || string("mergedInto").is_some_and(|target| {
                        safe_record_id(target) && Some(target) != string("id")
                    }))
                && timestamp("createdAt")
                && timestamp("updatedAt")
        }
        "visit" => {
            string("placeId").is_some_and(safe_record_id)
                && string("date").is_some_and(valid_date)
                && optional_string("text")
                && string_array("photoIds", safe_id)
                && string("companion")
                    .is_some_and(|companion| ["undecided", "solo", "together"].contains(&companion))
                && (value.get("planId").is_none() || string("planId").is_some_and(safe_record_id))
                && timestamp("createdAt")
                && timestamp("updatedAt")
        }
        _ => false,
    }
}

pub(crate) fn is_known_kind(kind: &str) -> bool {
    matches!(kind, "memo" | "todo" | "plan" | "tag" | "place" | "visit")
}

pub(crate) fn safe_kind(kind: &str) -> bool {
    !kind.is_empty()
        && kind.len() <= 32
        && kind.as_bytes()[0].is_ascii_lowercase()
        && kind
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-' || byte == b'_')
}

fn valid_unknown_record(value: &serde_json::Value) -> bool {
    if !value.is_object() {
        return false;
    }
    if let Some(photo_ids) = value.get("photoIds") {
        let Some(array) = photo_ids.as_array() else {
            return false;
        };
        if !array.iter().all(|item| item.as_str().is_some_and(safe_id)) {
            return false;
        }
    }
    true
}

pub(crate) fn event_photo_ids(event: &serde_json::Value) -> Result<Vec<&str>, String> {
    if event["operation"] != "put" {
        return Ok(Vec::new());
    }
    let kind = event["kind"].as_str().unwrap_or("");
    let requires_photos = matches!(kind, "plan" | "visit");
    let has_photo_field = event["value"].get("photoIds").is_some();
    if !requires_photos && !has_photo_field {
        return Ok(Vec::new());
    }
    if matches!(kind, "todo" | "tag" | "place") {
        return Ok(Vec::new());
    }
    let array = event["value"]["photoIds"]
        .as_array()
        .ok_or("照片列表无效")?;
    let mut ids = Vec::with_capacity(array.len());
    for item in array {
        let id = item.as_str().ok_or("照片 ID 无效")?;
        if !safe_id(id) {
            return Err("照片 ID 无效".into());
        }
        ids.push(id);
    }
    Ok(ids)
}

fn validate_draft_with_policy(draft: &SyncDraft, allow_unknown_kind: bool) -> Result<(), String> {
    let valid_kind = if allow_unknown_kind {
        safe_kind(&draft.kind)
    } else {
        is_known_kind(&draft.kind)
    };
    if !valid_kind
        || !safe_record_id(&draft.record_id)
        || draft.parents.len() > 16
        || draft.parents.iter().any(|parent| !safe_id(parent))
        || draft
            .parents
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len()
            != draft.parents.len()
        || !["put", "delete"].contains(&draft.operation.as_str())
    {
        return Err("本地变更格式无效".into());
    }
    if draft.operation == "put" {
        if draft
            .value
            .as_ref()
            .and_then(|value| value.get("id"))
            .and_then(serde_json::Value::as_str)
            != Some(&draft.record_id)
        {
            return Err("本地变更的记录 ID 不一致".into());
        }
        let valid = draft.value.as_ref().is_some_and(|value| {
            if is_known_kind(&draft.kind) {
                valid_record(&draft.kind, value)
            } else {
                valid_unknown_record(value)
            }
        });
        if !valid {
            return Err("本地记录字段无效".into());
        }
    } else if draft.value.is_some() {
        return Err("删除变更不能包含记录正文".into());
    }
    Ok(())
}

pub(crate) fn validate_draft(draft: &SyncDraft) -> Result<(), String> {
    validate_draft_with_policy(draft, false)
}

pub(crate) fn validate_journal_draft(draft: &SyncDraft) -> Result<(), String> {
    validate_draft_with_policy(draft, true)
}

pub(crate) fn queue_root(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    if let Some(active) = crate::recovery_activation::active_queue_at(&dir)? {
        Ok(active)
    } else {
        Ok(dir.join("sync-journal/v1"))
    }
}

fn write_synced(path: &Path, data: &[u8]) -> Result<(), String> {
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| error.to_string())?;
    file.write_all(data).map_err(|error| error.to_string())?;
    file.sync_all().map_err(|error| error.to_string())
}

pub(crate) fn write_atomic_new(path: &Path, data: &[u8]) -> Result<(), String> {
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let temporary = path.with_extension(format!("tmp-{}-{nonce}", std::process::id()));
    write_synced(&temporary, data)?;
    #[cfg(all(debug_assertions, not(target_os = "android")))]
    crate::fault_drill::pause_before_batch_publish(path, &temporary)?;
    if let Err(error) = crate::photo_store::link_or_publish_new(&temporary, path) {
        let _ = fs::remove_file(temporary);
        return Err(error.to_string());
    }
    let _ = fs::remove_file(temporary);
    #[cfg(unix)]
    fs::File::open(path.parent().ok_or("日志路径无效")?)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn device_at(root: &Path, proposed: &str) -> Result<DeviceIdentity, String> {
    let path = root.join("device.json");
    if path.exists() {
        let identity: DeviceIdentity =
            serde_json::from_slice(&fs::read(path).map_err(|error| error.to_string())?)
                .map_err(|error| format!("设备 ID 文件损坏: {error}"))?;
        if !safe_id(&identity.device_id) || identity.device_id.len() > 64 {
            return Err("设备 ID 无效".into());
        }
        return Ok(identity);
    }
    if !safe_id(proposed) || proposed.len() > 64 {
        return Err("设备 ID 无效".into());
    }
    fs::create_dir_all(root).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(root, fs::Permissions::from_mode(0o700))
            .map_err(|error| error.to_string())?;
    }
    let identity = DeviceIdentity {
        device_id: proposed.into(),
    };
    write_atomic_new(
        &path,
        &serde_json::to_vec(&identity).map_err(|error| error.to_string())?,
    )?;
    Ok(identity)
}

fn event_path(root: &Path, sequence: u64) -> PathBuf {
    root.join("events")
        .join(format!("{:08}", (sequence - 1) / 500))
        .join(format!("{sequence:020}.json"))
}

fn event_files(root: &Path) -> Result<Vec<(u64, PathBuf)>, String> {
    let events = root.join("events");
    if !events.exists() {
        return Ok(Vec::new());
    }
    let mut files = Vec::new();
    for group in fs::read_dir(events).map_err(|error| error.to_string())? {
        let group = group.map_err(|error| error.to_string())?;
        if !group
            .file_type()
            .map_err(|error| error.to_string())?
            .is_dir()
        {
            continue;
        }
        for entry in fs::read_dir(group.path()).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            if !entry
                .file_type()
                .map_err(|error| error.to_string())?
                .is_file()
            {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(sequence) = name
                .strip_suffix(".json")
                .filter(|stem| stem.len() == 20 && stem.bytes().all(|byte| byte.is_ascii_digit()))
                .and_then(|stem| stem.parse::<u64>().ok())
            else {
                continue;
            };
            if sequence == 0 || entry.path() != event_path(root, sequence) {
                return Err("本地同步日志路径无效".into());
            }
            files.push((sequence, entry.path()));
        }
    }
    files.sort_by_key(|entry| entry.0);
    if files.first().is_some_and(|entry| entry.0 != 1)
        || files.windows(2).any(|pair| pair[1].0 != pair[0].0 + 1)
    {
        return Err("本地同步日志序号缺失或重复".into());
    }
    Ok(files)
}

fn append_at(
    root: &Path,
    state: &SyncQueueState,
    proposed_device_id: &str,
    draft: SyncDraft,
) -> Result<serde_json::Value, String> {
    validate_draft(&draft)?;
    let _guard = state.0.lock().map_err(|error| error.to_string())?;
    if initialization_path(root).exists() {
        return Err("已迁移的记录必须通过事务保存".into());
    }
    let identity = device_at(root, proposed_device_id)?;
    let sequence = read_changes_at(root, false)?.len() as u64 + 1;
    if sequence == 0 || sequence > 9_007_199_254_740_991 || event_path(root, sequence).exists() {
        return Err("本地同步日志序号无效".into());
    }
    let change_id = format!("{}-{sequence}", identity.device_id);
    let mut event = serde_json::json!({
        "version": 1,
        "changeId": change_id,
        "deviceId": identity.device_id,
        "sequence": sequence,
        "kind": draft.kind,
        "recordId": draft.record_id,
        "parents": draft.parents,
        "operation": draft.operation,
    });
    if let Some(value) = draft.value {
        event["value"] = value;
    }
    let path = event_path(root, sequence);
    fs::create_dir_all(path.parent().ok_or("日志路径无效")?).map_err(|error| error.to_string())?;
    if let Err(error) = write_atomic_new(
        &path,
        &serde_json::to_vec(&event).map_err(|error| error.to_string())?,
    ) {
        return Err(error);
    }
    Ok(event)
}

fn read_changes_at(root: &Path, pending_only: bool) -> Result<Vec<serde_json::Value>, String> {
    read_changes_at_dir(root, "uploaded", pending_only)
}

fn read_changes_at_dir(
    root: &Path,
    ack_dir: &str,
    pending_only: bool,
) -> Result<Vec<serde_json::Value>, String> {
    if !root.exists() {
        return Ok(Vec::new());
    }
    let ack_fp = compute_ack_fingerprint(root, ack_dir);
    if let Some(fp) = &ack_fp {
        if let Ok(cache) = journal_cache().lock() {
            if let Some((cached_fp, cached_changes)) =
                cache.pending.get(&(root.to_path_buf(), ack_dir.to_string(), pending_only))
            {
                if cached_fp == fp {
                    return Ok(cached_changes.clone());
                }
            }
        }
    }
    if !root.join("device.json").exists() {
        if !initialization_path(root).exists() && all_events_at(root)?.is_empty() {
            return Ok(Vec::new());
        }
        return Err("已发布日志的设备 ID 缺失".into());
    }
    let device: DeviceIdentity = serde_json::from_slice(
        &fs::read(root.join("device.json")).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    let mut pending = Vec::new();
    for event in all_events_at(root)? {
        let sequence = event["sequence"].as_u64().ok_or("变更序号无效")?;
        if event.get("deviceId").and_then(serde_json::Value::as_str) != Some(&device.device_id)
            || event.get("version").and_then(serde_json::Value::as_u64) != Some(1)
            || event.get("sequence").and_then(serde_json::Value::as_u64) != Some(sequence)
            || event.get("changeId").and_then(serde_json::Value::as_str)
                != Some(format!("{}-{sequence}", device.device_id).as_str())
        {
            return Err("本地同步日志内容不一致".into());
        }
        let draft: SyncDraft = serde_json::from_value(event.clone())
            .map_err(|error| format!("本地同步日志格式无效: {error}"))?;
        validate_journal_draft(&draft)?;
        let marker = root.join(ack_dir).join(format!("{sequence:020}.ok"));
        let uploaded = if marker.exists() {
            if fs::read(marker).map_err(|error| error.to_string())? != b"uploaded" {
                return Err("上传确认记录损坏".into());
            }
            true
        } else {
            false
        };
        if !pending_only || !uploaded {
            pending.push(event);
        }
    }
    if let Some(fp) = ack_fp {
        if let Ok(mut cache) = journal_cache().lock() {
            cache.pending.insert(
                (root.to_path_buf(), ack_dir.to_string(), pending_only),
                (fp, pending.clone()),
            );
        }
    }
    Ok(pending)
}

pub(crate) fn local_changes_at(root: &Path) -> Result<Vec<serde_json::Value>, String> {
    read_changes_at(root, false)
}

pub(crate) fn local_device_id_at(root: &Path) -> Result<Option<String>, String> {
    let path = root.join("device.json");
    if !path.exists() {
        return Ok(None);
    }
    let identity: DeviceIdentity =
        serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    if !safe_id(&identity.device_id) || identity.device_id.len() > 64 {
        return Err("设备 ID 无效".into());
    }
    Ok(Some(identity.device_id))
}

pub(crate) fn pending_at(root: &Path) -> Result<Vec<serde_json::Value>, String> {
    read_changes_at_dir(root, "uploaded", true)
}

pub(crate) fn pending_cf_at(root: &Path) -> Result<Vec<serde_json::Value>, String> {
    read_changes_at_dir(root, "uploaded-cf", true)
}

pub(crate) fn mark_uploaded_at(root: &Path, change_id: &str) -> Result<(), String> {
    mark_uploaded_at_dir(root, "uploaded", change_id)
}

pub(crate) fn mark_uploaded_cf_at(root: &Path, change_id: &str) -> Result<(), String> {
    mark_uploaded_at_dir(root, "uploaded-cf", change_id)
}

fn mark_uploaded_at_dir(root: &Path, ack_dir: &str, change_id: &str) -> Result<(), String> {
    let identity: DeviceIdentity = serde_json::from_slice(
        &fs::read(root.join("device.json")).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    let suffix = change_id
        .strip_prefix(&format!("{}-", identity.device_id))
        .ok_or("变更 ID 不属于本机")?;
    let sequence = suffix.parse::<u64>().map_err(|_| "变更序号无效")?;
    if sequence == 0 {
        return Err("变更序号无效".into());
    }
    let event = read_changes_at(root, false)?
        .into_iter()
        .find(|event| event["sequence"].as_u64() == Some(sequence))
        .ok_or("变更不存在")?;
    if event.get("changeId").and_then(serde_json::Value::as_str) != Some(change_id) {
        return Err("变更 ID 不匹配".into());
    }
    let uploaded = root.join(ack_dir);
    fs::create_dir_all(&uploaded).map_err(|error| error.to_string())?;
    let marker = uploaded.join(format!("{sequence:020}.ok"));
    if marker.exists() {
        if fs::read(&marker).map_err(|error| error.to_string())? != b"uploaded" {
            return Err("上传确认记录损坏".into());
        }
        return Ok(());
    }
    write_atomic_new(&marker, b"uploaded")?;
    invalidate_ack_cache(root, ack_dir);
    Ok(())
}

pub(crate) fn view_at(root: &Path) -> Result<StoreView, String> {
    let mut changes = read_changes_at(root, false)?;
    let sequence = changes.len() as u64;
    changes.extend(crate::remote_journal::committed_events_at(root)?);
    let remote_count = changes.len() - sequence as usize;
    Ok(StoreView {
        initialized: initialization_path(root).exists(),
        sequence,
        remote_count,
        changes,
    })
}

fn with_current_memo_at<T>(
    root: &Path,
    state: &SyncQueueState,
    filename: &str,
    record: Option<&serde_json::Value>,
    write: impl FnOnce() -> Result<T, String>,
) -> Result<Option<T>, String> {
    let _guard = state.0.lock().map_err(|e| e.to_string())?;
    let view = view_at(root)?;
    if !view.initialized {
        return write().map(Some);
    }
    let record = record.ok_or("Markdown 写入缺少记录版本")?;
    let id = record["id"].as_str().ok_or("Markdown 写入缺少记录 ID")?;
    let heads = memo_heads(&view.changes, Some(id))?;
    let Some(event) = heads
        .first()
        .filter(|_| heads.len() == 1 && heads[0]["operation"] == "put")
    else {
        return Ok(None);
    };
    let value = &event["value"];
    let record_pinned = record
        .get("pinned")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let value_pinned = value
        .get("pinned")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let record_folder = record
        .get("folder")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty());
    let value_folder = value
        .get("folder")
        .and_then(serde_json::Value::as_str)
        .filter(|s| !s.is_empty());
    let empty_photos = Vec::new();
    let record_photos = record
        .get("photoIds")
        .and_then(serde_json::Value::as_array)
        .unwrap_or(&empty_photos);
    let value_photos = value
        .get("photoIds")
        .and_then(serde_json::Value::as_array)
        .unwrap_or(&empty_photos);
    if value["path"].as_str() != Some(filename)
        || record_pinned != value_pinned
        || record_folder != value_folder
        || record_photos != value_photos
        || ["body", "tags", "sourceTitle", "sourceUrl", "savedAt"]
            .iter()
            .any(|key| record.get(key) != value.get(key))
    {
        return Ok(None);
    }
    write().map(Some)
}

pub(crate) fn memo_heads<'a>(
    changes: &'a [serde_json::Value],
    id: Option<&str>,
) -> Result<Vec<&'a serde_json::Value>, String> {
    let mut events = Vec::new();
    let mut parents = std::collections::HashSet::new();
    for event in changes {
        if event["kind"] != "memo" || id.is_some_and(|value| event["recordId"] != value) {
            continue;
        }
        events.push(event);
        for parent in event["parents"].as_array().ok_or("Memo 父版本无效")? {
            parents.insert(parent.as_str().ok_or("Memo 父版本无效")?);
        }
    }
    Ok(events
        .into_iter()
        .filter(|event| !parents.contains(event["changeId"].as_str().unwrap_or("")))
        .collect())
}

pub(crate) fn with_current_memo<T>(
    app: &AppHandle,
    state: &SyncQueueState,
    filename: &str,
    record: Option<&serde_json::Value>,
    write: impl FnOnce() -> Result<T, String>,
) -> Result<Option<T>, String> {
    with_current_memo_at(&queue_root(app)?, state, filename, record, write)
}

fn with_deleted_memo_at<T>(
    root: &Path,
    state: &SyncQueueState,
    record_id: &str,
    filename: &str,
    remove: impl FnOnce() -> Result<T, String>,
) -> Result<Option<T>, String> {
    let _guard = state.0.lock().map_err(|e| e.to_string())?;
    let view = view_at(root)?;
    if !view.initialized {
        return remove().map(Some);
    }
    let heads = memo_heads(&view.changes, Some(record_id))?;
    if heads.len() != 1
        || heads[0]["operation"] != "delete"
        || memo_heads(&view.changes, None)?.iter().any(|event| {
            event["operation"] == "put" && event["value"]["path"].as_str() == Some(filename)
        })
    {
        return Ok(None);
    }
    let parents = heads[0]["parents"]
        .as_array()
        .ok_or("Memo 删除父版本无效")?;
    if !parents.iter().any(|parent| {
        view.changes.iter().any(|event| {
            event["changeId"] == *parent
                && event["kind"] == "memo"
                && event["recordId"] == record_id
                && event["operation"] == "put"
                && event["value"]["path"].as_str() == Some(filename)
        })
    }) {
        return Err("清理文件与删除记录不一致".into());
    }
    remove().map(Some)
}

pub(crate) fn with_deleted_memo<T>(
    app: &AppHandle,
    state: &SyncQueueState,
    record_id: &str,
    filename: &str,
    remove: impl FnOnce() -> Result<T, String>,
) -> Result<Option<T>, String> {
    with_deleted_memo_at(&queue_root(app)?, state, record_id, filename, remove)
}

fn make_events(
    device_id: &str,
    first: u64,
    drafts: Vec<SyncDraft>,
) -> Result<Vec<serde_json::Value>, String> {
    let mut keys = std::collections::HashSet::new();
    let mut events = Vec::new();
    for (index, draft) in drafts.into_iter().enumerate() {
        validate_draft(&draft)?;
        if !keys.insert((draft.kind.clone(), draft.record_id.clone())) {
            return Err("同一事务不能多次修改同一记录".into());
        }
        let sequence = first
            .checked_add(index as u64)
            .filter(|seq| *seq <= 9_007_199_254_740_991)
            .ok_or("本地序号超出范围")?;
        let mut event = serde_json::json!({
            "version": 1, "changeId": format!("{device_id}-{sequence}"), "deviceId": device_id,
            "sequence": sequence, "kind": draft.kind, "recordId": draft.record_id,
            "parents": draft.parents, "operation": draft.operation,
        });
        if let Some(value) = draft.value {
            event["value"] = value;
        }
        events.push(event);
    }
    Ok(events)
}

fn validate_current_parents(
    changes: &[serde_json::Value],
    drafts: &[SyncDraft],
) -> Result<(), String> {
    use std::collections::{BTreeSet, HashMap};
    let mut heads: HashMap<(&str, &str), BTreeSet<&str>> = HashMap::new();
    let mut parents = Vec::new();
    for event in changes {
        let key = (
            event["kind"].as_str().ok_or("记录类型无效")?,
            event["recordId"].as_str().ok_or("记录 ID 无效")?,
        );
        let head = heads.entry(key).or_default();
        head.insert(event["changeId"].as_str().ok_or("变更 ID 无效")?);
        for parent in event["parents"].as_array().ok_or("父版本无效")? {
            parents.push((key, parent.as_str().ok_or("父版本无效")?));
        }
    }
    for (key, parent) in parents {
        heads.get_mut(&key).ok_or("记录版本无效")?.remove(parent);
    }
    for draft in drafts {
        let expected = heads
            .get(&(draft.kind.as_str(), draft.record_id.as_str()))
            .cloned()
            .unwrap_or_default();
        let actual: BTreeSet<&str> = draft.parents.iter().map(String::as_str).collect();
        if actual != expected {
            return Err("保存引用了过期或缺失的记录版本".into());
        }
    }
    Ok(())
}

pub(crate) fn validate_migration(
    records: &serde_json::Value,
    drafts: &[SyncDraft],
    mappings: &serde_json::Value,
) -> Result<(), String> {
    let mappings = mappings.as_array().ok_or("旧 ID 映射无效")?;
    let mut remapped = std::collections::HashMap::new();
    let kinds = [
        ("memo", "savedMemos", true),
        ("todo", "todoItems", true),
        ("plan", "planItems", true),
        ("tag", "planTags", true),
        ("place", "placeItems", false),
        ("visit", "visitItems", false),
    ];
    for entry in mappings {
        let kind = entry["kind"].as_str().ok_or("旧 ID 映射无效")?;
        let key = kinds
            .iter()
            .find(|item| item.0 == kind)
            .ok_or("旧 ID 类型无效")?
            .1;
        let index = entry["index"].as_u64().ok_or("旧 ID 索引无效")? as usize;
        let original = records[key]
            .as_array()
            .and_then(|list| list.get(index))
            .ok_or("旧 ID 索引无效")?;
        let from = entry.get("from").ok_or("旧 ID 映射无效")?;
        if original.get("id").unwrap_or(&serde_json::Value::Null) != from {
            return Err("旧 ID 映射与备份不符".into());
        }
        let to = entry["to"]
            .as_str()
            .filter(|id| safe_record_id(id))
            .ok_or("新 ID 无效")?;
        if let Some(old) = from.as_str().filter(|id| !id.is_empty()) {
            if remapped.insert((kind, old), to).is_some() {
                return Err("旧 ID 映射重复".into());
            }
        }
    }
    let mut index = 0;
    let empty_vec = Vec::new();
    for (kind, key, required) in kinds {
        let list = match records.get(key) {
            Some(value) => value.as_array().ok_or("旧数据列表无效")?,
            None if !required => &empty_vec,
            None => return Err("旧数据列表无效".into()),
        };
        for (position, original) in list.iter().enumerate() {
            if !original.is_object() {
                return Err("旧记录必须是对象".into());
            }
            let draft = drafts.get(index).ok_or("迁移记录数量不一致")?;
            index += 1;
            let mapping = mappings
                .iter()
                .filter(|entry| {
                    entry["kind"].as_str() == Some(kind)
                        && entry["index"].as_u64() == Some(position as u64)
                })
                .collect::<Vec<_>>();
            if mapping.len() > 1 {
                return Err("旧 ID 映射重复".into());
            }
            let id = mapping
                .first()
                .and_then(|entry| entry["to"].as_str())
                .or_else(|| original["id"].as_str())
                .ok_or("迁移记录缺少 ID")?;
            let mut expected = original.clone();
            expected["id"] = serde_json::Value::String(id.into());
            if kind == "plan" || kind == "place" {
                let tags = original
                    .get("tagIds")
                    .and_then(serde_json::Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                expected["tagIds"] = serde_json::Value::Array(
                    tags.into_iter()
                        .map(|id| {
                            id.as_str()
                                .and_then(|old| remapped.get(&("tag", old)))
                                .map_or_else(|| id.clone(), |new| serde_json::json!(new))
                        })
                        .collect(),
                );
                if kind == "place" {
                    if let Some(new) = original["mergedInto"]
                        .as_str()
                        .and_then(|old| remapped.get(&("place", old)))
                    {
                        expected["mergedInto"] = serde_json::json!(new);
                    }
                }
            } else if kind == "todo" {
                if let Some(new) = original["planId"]
                    .as_str()
                    .and_then(|old| remapped.get(&("plan", old)))
                {
                    expected["planId"] = serde_json::json!(new);
                }
            } else if kind == "visit" {
                if let Some(new) = original["placeId"]
                    .as_str()
                    .and_then(|old| remapped.get(&("place", old)))
                {
                    expected["placeId"] = serde_json::json!(new);
                }
                if let Some(new) = original["planId"]
                    .as_str()
                    .and_then(|old| remapped.get(&("plan", old)))
                {
                    expected["planId"] = serde_json::json!(new);
                }
            }
            if draft.kind != kind
                || draft.record_id != id
                || draft.operation != "put"
                || !draft.parents.is_empty()
                || draft.value.as_ref() != Some(&expected)
            {
                return Err("迁移记录与备份内容不一致".into());
            }
        }
    }
    if index != drafts.len() {
        return Err("迁移记录数量不一致".into());
    }
    Ok(())
}

pub(crate) fn initialize_at(
    root: &Path,
    state: &SyncQueueState,
    proposed: &str,
    backup_id: &str,
    records: serde_json::Value,
    drafts: Vec<SyncDraft>,
    mappings: serde_json::Value,
) -> Result<StoreCommit, String> {
    let _guard = state.0.lock().map_err(|e| e.to_string())?;
    let view = view_at(root)?;
    if view.initialized {
        return Ok(StoreCommit {
            committed: false,
            view,
        });
    }
    if view.sequence != 0 {
        return Err("发现尚未迁移的独立日志，请先核对数据".into());
    }
    validate_migration(&records, &drafts, &mappings)?;
    let identity = device_at(root, proposed)?;
    let changes = make_events(&identity.device_id, 1, drafts)?;
    let batch = EventBatch {
        version: 1,
        changes,
        migration: Some(serde_json::json!({ "backupId": backup_id, "idMappings": mappings })),
        restoration: None,
    };
    write_atomic_new(
        &initialization_path(root),
        &serde_json::to_vec(&batch).map_err(|e| e.to_string())?,
    )?;
    Ok(StoreCommit {
        committed: true,
        view: view_at(root)?,
    })
}

#[cfg(test)]
fn commit_at(
    root: &Path,
    state: &SyncQueueState,
    expected_sequence: u64,
    proposed: &str,
    drafts: Vec<SyncDraft>,
) -> Result<StoreCommit, String> {
    commit_at_checked(root, state, expected_sequence, proposed, drafts, |_| Ok(()))
}

pub(crate) fn commit_at_checked(
    root: &Path,
    state: &SyncQueueState,
    expected_sequence: u64,
    proposed: &str,
    drafts: Vec<SyncDraft>,
    check: impl FnOnce(&[SyncDraft]) -> Result<(), String>,
) -> Result<StoreCommit, String> {
    let _guard = state.0.lock().map_err(|e| e.to_string())?;
    check(&drafts)?;
    let view = view_at(root)?;
    if !view.initialized {
        return Err("本地记录尚未完成迁移".into());
    }
    if expected_sequence != view.sequence {
        return Ok(StoreCommit {
            committed: false,
            view,
        });
    }
    if drafts.is_empty() {
        return Ok(StoreCommit {
            committed: true,
            view,
        });
    }
    validate_current_parents(&view.changes, &drafts)?;
    let identity = device_at(root, proposed)?;
    let first = view.sequence + 1;
    let batch = EventBatch {
        version: 1,
        changes: make_events(&identity.device_id, first, drafts)?,
        migration: None,
        restoration: None,
    };
    let path = batch_path(root, first);
    fs::create_dir_all(path.parent().ok_or("事务路径无效")?).map_err(|e| e.to_string())?;
    write_atomic_new(
        &path,
        &serde_json::to_vec(&batch).map_err(|e| e.to_string())?,
    )?;
    Ok(StoreCommit {
        committed: true,
        view: view_at(root)?,
    })
}

/// The receipt and all recovered versions are published in the same immutable batch.
pub(crate) fn commit_restoration_at(
    root: &Path,
    state: &SyncQueueState,
    receipt: serde_json::Value,
    drafts: Vec<SyncDraft>,
    prepare: impl FnOnce() -> Result<(), String>,
) -> Result<StoreCommit, String> {
    let _guard = state.0.lock().map_err(|error| error.to_string())?;
    let view = view_at(root)?;
    if !view.initialized {
        return Err("请先完成本地数据迁移，再恢复备份".into());
    }
    let restore_id = receipt["restoreId"]
        .as_str()
        .filter(|id| valid_restore_id(id))
        .ok_or("恢复 ID 无效")?;
    let batches = root.join("batches");
    if batches.exists() {
        for group in fs::read_dir(batches).map_err(|error| error.to_string())? {
            let group = group.map_err(|error| error.to_string())?;
            if !group
                .file_type()
                .map_err(|error| error.to_string())?
                .is_dir()
            {
                continue;
            }
            for entry in fs::read_dir(group.path()).map_err(|error| error.to_string())? {
                let entry = entry.map_err(|error| error.to_string())?;
                if !entry
                    .file_type()
                    .map_err(|error| error.to_string())?
                    .is_file()
                {
                    continue;
                }
                if entry.path().extension().and_then(|value| value.to_str()) != Some("json") {
                    continue;
                }
                let batch = read_batch(&entry.path())?;
                if let Some(previous) = batch
                    .restoration
                    .filter(|value| value["restoreId"].as_str() == Some(restore_id))
                {
                    if previous != receipt
                        || batch.changes.len() != drafts.len()
                        || batch.changes.iter().zip(&drafts).any(|(event, draft)| {
                            event["kind"] != draft.kind
                                || event["recordId"] != draft.record_id
                                || event["parents"] != serde_json::json!(draft.parents)
                                || event["operation"] != draft.operation
                                || event.get("value") != draft.value.as_ref()
                        })
                    {
                        return Err("同一恢复 ID 对应的备份不一致".into());
                    }
                    // A retry also verifies/recreates secondary files, while preserving the existing record versions.
                    prepare()?;
                    return Ok(StoreCommit {
                        committed: false,
                        view,
                    });
                }
            }
        }
    }
    if drafts.is_empty() {
        return Err("备份没有可导入的记录，可运行恢复演练".into());
    }
    validate_current_parents(&view.changes, &drafts)?;
    let identity = device_at(root, "restore")?;
    let first = view.sequence + 1;
    let batch = EventBatch {
        version: 1,
        changes: make_events(&identity.device_id, first, drafts)?,
        migration: None,
        restoration: Some(receipt),
    };
    prepare()?;
    let path = batch_path(root, first);
    fs::create_dir_all(path.parent().ok_or("事务路径无效")?).map_err(|error| error.to_string())?;
    write_atomic_new(
        &path,
        &serde_json::to_vec(&batch).map_err(|error| error.to_string())?,
    )?;
    Ok(StoreCommit {
        committed: true,
        view: view_at(root)?,
    })
}

#[tauri::command]
pub async fn read_local_record_store(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
) -> Result<StoreView, String> {
    let _guard = state.0.lock().map_err(|e| e.to_string())?;
    view_at(&queue_root(&app)?)
}

#[tauri::command]
pub async fn initialize_local_record_store(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
    proposed_device_id: String,
    backup_id: String,
    records: serde_json::Value,
    drafts: Vec<SyncDraft>,
    id_mappings: serde_json::Value,
) -> Result<StoreCommit, String> {
    let backup = super::verify_backup_at(&super::backup_root(&app)?, &backup_id)?;
    let snapshot = super::read_backup_manifest(&backup)?.snapshot;
    for key in ["savedMemos", "todoItems", "planItems", "planTags"] {
        if records.get(key).is_none() || records.get(key) != snapshot.get(key) {
            return Err("迁移数据与完成的备份不一致".into());
        }
    }
    ensure_photo_drafts(&app, &drafts)?;
    initialize_at(
        &queue_root(&app)?,
        &state,
        &proposed_device_id,
        &backup_id,
        records,
        drafts,
        id_mappings,
    )
}

#[tauri::command]
pub async fn commit_local_record_changes(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
    expected_sequence: u64,
    proposed_device_id: String,
    drafts: Vec<SyncDraft>,
) -> Result<StoreCommit, String> {
    let root = queue_root(&app)?;
    commit_at_checked(
        &root,
        &state,
        expected_sequence,
        &proposed_device_id,
        drafts,
        |drafts| {
            if queue_root(&app)? != root {
                return Err("恢复期间记录目录已切换，请重试保存".into());
            }
            ensure_photo_drafts(&app, drafts)
        },
    )
}

#[tauri::command]
pub async fn enqueue_sync_change(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
    proposed_device_id: String,
    draft: SyncDraft,
) -> Result<serde_json::Value, String> {
    ensure_photo_drafts(&app, std::slice::from_ref(&draft))?;
    append_at(&queue_root(&app)?, &state, &proposed_device_id, draft)
}

fn ensure_photo_drafts(app: &AppHandle, drafts: &[SyncDraft]) -> Result<(), String> {
    let values = drafts
        .iter()
        .map(serde_json::to_value)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    crate::photo_store::ensure_references(&crate::photo_store::photo_root(app)?, &values)
}

#[tauri::command]
pub async fn list_pending_sync_changes(
    app: AppHandle,
    provider: Option<String>,
) -> Result<Vec<serde_json::Value>, String> {
    let root = queue_root(&app)?;
    match provider.as_deref() {
        Some("cloudflare") => pending_cf_at(&root),
        _ => pending_at(&root),
    }
}

#[tauri::command]
pub async fn list_local_sync_changes(app: AppHandle) -> Result<Vec<serde_json::Value>, String> {
    read_changes_at(&queue_root(&app)?, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(record_id: &str) -> SyncDraft {
        SyncDraft {
            kind: "memo".into(),
            record_id: record_id.into(),
            parents: vec![],
            operation: "put".into(),
            value: Some(
                serde_json::json!({"id": record_id, "path": if record_id.ends_with(".md") { record_id.to_string() } else { format!("{record_id}.md") }, "body": "内容", "tags": [], "savedAt": "2026-09-30T00:00:00Z"}),
            ),
        }
    }

    fn test_root(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "memos-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    fn empty_records() -> serde_json::Value {
        serde_json::json!({ "savedMemos": [], "todoItems": [], "planItems": [], "planTags": [] })
    }

    #[test]
    fn incomplete_record_cannot_poison_the_durable_store() {
        let root = test_root("invalid-record");
        let state = SyncQueueState::default();
        initialize_at(
            &root,
            &state,
            "device-a",
            "backup",
            empty_records(),
            vec![],
            serde_json::json!([]),
        )
        .unwrap();
        let mut invalid = draft("bad");
        invalid.kind = "todo".into();
        invalid.value = Some(serde_json::json!({"id":"bad"}));
        assert!(commit_at(&root, &state, 0, "device-a", vec![invalid])
            .unwrap_err()
            .contains("字段无效"));
        assert_eq!(view_at(&root).unwrap().sequence, 0);
        let invalid_tag = SyncDraft {
            kind: "tag".into(),
            record_id: "bom".into(),
            parents: vec![],
            operation: "put".into(),
            value: Some(serde_json::json!({"id":"bom", "name":"\u{feff}", "hue":100})),
        };
        assert!(commit_at(&root, &state, 0, "device-a", vec![invalid_tag])
            .unwrap_err()
            .contains("字段无效"));
        assert_eq!(view_at(&root).unwrap().sequence, 0);
        assert!(
            commit_at(&root, &state, 0, "device-a", vec![draft("good.md")])
                .unwrap()
                .committed
        );
        assert_eq!(view_at(&root).unwrap().sequence, 1);
        assert!(!valid_date("2026-02-29"));
        assert!(valid_date("2024-02-29"));
        assert!(!valid_timestamp("2026-09-30T25:00:00Z"));
        assert!(valid_timestamp("2026-09-30T10:00:00.123+08:00"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn interrupted_device_creation_can_retry_but_published_events_require_identity() {
        let root = test_root("device-retry");
        let state = SyncQueueState::default();
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("device.tmp-interrupted"), b"incomplete").unwrap();
        assert!(!view_at(&root).unwrap().initialized);
        initialize_at(
            &root,
            &state,
            "device-a",
            "backup",
            empty_records(),
            vec![],
            serde_json::json!([]),
        )
        .unwrap();
        fs::remove_file(root.join("device.json")).unwrap();
        assert!(view_at(&root).unwrap_err().contains("设备 ID 缺失"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn delayed_markdown_write_cannot_overwrite_a_new_version_or_revive_a_tombstone() {
        let root = test_root("markdown-guard");
        let state = SyncQueueState::default();
        let first = draft("one.md");
        let old = first.value.clone().unwrap();
        let records =
            serde_json::json!({"savedMemos":[old], "todoItems":[], "planItems":[], "planTags":[]});
        initialize_at(
            &root,
            &state,
            "device-a",
            "backup",
            records,
            vec![first],
            serde_json::json!([]),
        )
        .unwrap();
        let mut edit = draft("one.md");
        edit.parents = vec!["device-a-1".into()];
        edit.value.as_mut().unwrap()["body"] = serde_json::json!("新正文");
        let latest = edit.value.clone().unwrap();
        commit_at(&root, &state, 1, "device-a", vec![edit]).unwrap();
        let file = root.join("one.md");
        let skipped = with_current_memo_at(&root, &state, "one.md", Some(&old), || {
            panic!("stale write must be skipped")
        })
        .unwrap();
        assert_eq!(skipped, None::<()>);
        with_current_memo_at(&root, &state, "one.md", Some(&latest), || {
            fs::write(&file, "新正文").map_err(|e| e.to_string())
        })
        .unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "新正文");
        let deletion = SyncDraft {
            kind: "memo".into(),
            record_id: "one.md".into(),
            parents: vec!["device-a-2".into()],
            operation: "delete".into(),
            value: None,
        };
        commit_at(&root, &state, 2, "device-a", vec![deletion]).unwrap();
        fs::remove_file(&file).unwrap();
        with_current_memo_at(&root, &state, "one.md", Some(&latest), || {
            fs::write(&file, "复活").map_err(|e| e.to_string())
        })
        .unwrap();
        assert!(!file.exists());
        let mut restored = draft("one.md");
        restored.parents = vec!["device-a-3".into()];
        let value = restored.value.clone().unwrap();
        commit_at(&root, &state, 3, "device-a", vec![restored]).unwrap();
        with_current_memo_at(&root, &state, "one.md", Some(&value), || {
            fs::write(&file, "重新保存").map_err(|e| e.to_string())
        })
        .unwrap();
        let cleaned = with_deleted_memo_at(&root, &state, "one.md", "one.md", || {
            fs::remove_file(&file).map_err(|e| e.to_string())
        })
        .unwrap();
        assert_eq!(cleaned, None::<()>);
        assert_eq!(fs::read_to_string(&file).unwrap(), "重新保存");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn memo_merge_requires_every_current_head_including_remote_changes() {
        let mut changes = make_events("device-a", 1, vec![draft("memo.md")]).unwrap();
        let mut left = draft("memo.md");
        left.parents = vec!["device-a-1".into()];
        changes.extend(make_events("device-a", 2, vec![left.clone()]).unwrap());
        changes.extend(make_events("device-b", 1, vec![left]).unwrap());
        let mut merge = draft("memo.md");
        merge.parents = vec!["device-a-2".into()];
        assert!(validate_current_parents(&changes, &[merge.clone()]).is_err());
        merge.parents.push("device-b-1".into());
        validate_current_parents(&changes, &[merge.clone()]).unwrap();
        // Remote imports need not change the local sequence; parent validation must still reject stale merges.
        let mut remote = draft("memo.md");
        remote.parents = vec!["device-b-1".into()];
        changes.extend(make_events("device-b", 2, vec![remote]).unwrap());
        assert!(validate_current_parents(&changes, &[merge]).is_err());
    }

    #[test]
    fn transaction_is_atomic_replayable_and_rejects_stale_windows() {
        let root = test_root("transaction");
        let state = SyncQueueState::default();
        initialize_at(
            &root,
            &state,
            "device-a",
            "backup-test",
            empty_records(),
            vec![],
            serde_json::json!([]),
        )
        .unwrap();
        // A killed writer's complete temporary file must remain invisible.
        let unpublished = batch_path(&root, 1).with_extension("tmp-interrupted");
        fs::create_dir_all(unpublished.parent().unwrap()).unwrap();
        write_synced(&unpublished, b"unfinished").unwrap();
        assert_eq!(view_at(&root).unwrap().sequence, 0);
        let result = commit_at(
            &root,
            &state,
            0,
            "ignored-device",
            vec![draft("one.md"), draft("two.md")],
        )
        .unwrap();
        assert!(result.committed);
        assert_eq!(result.view.sequence, 2);
        assert_eq!(result.view.changes[1]["deviceId"], "device-a");
        assert_eq!(read_changes_at(&root, false).unwrap().len(), 2);
        let stale = commit_at(
            &root,
            &SyncQueueState::default(),
            0,
            "device-a",
            vec![draft("three.md")],
        )
        .unwrap();
        assert!(!stale.committed);
        assert_eq!(stale.view.sequence, 2);
        let mut edit = draft("one.md");
        edit.parents = vec!["device-a-1".into()];
        let result =
            commit_at(&root, &SyncQueueState::default(), 2, "device-a", vec![edit]).unwrap();
        assert_eq!(result.view.sequence, 3);
        assert_eq!(
            result.view.changes[2]["parents"],
            serde_json::json!(["device-a-1"])
        );
        assert!(
            commit_at(&root, &state, 3, "device-a", vec![draft("one.md")])
                .unwrap_err()
                .contains("过期或缺失")
        );
        mark_uploaded_at(&root, "device-a-1").unwrap();
        assert_eq!(pending_at(&root).unwrap().len(), 2);
        let marker = initialization_path(&root);
        assert!(marker.is_file());
        // An already completed migration is idempotent after reopening.
        assert!(
            !initialize_at(
                &root,
                &state,
                "new-proposal",
                "other-backup",
                empty_records(),
                vec![],
                serde_json::json!([])
            )
            .unwrap()
            .committed
        );
        fs::write(batch_path(&root, 3), b"corrupt").unwrap();
        assert!(view_at(&root).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn migration_checks_every_record_and_preserves_id_associations() {
        let records = serde_json::json!({
            "savedMemos": [{"path":"old.md", "body":"旧正文"}],
            "todoItems": [{"id":"todo-1", "planId":"旧计划"}],
            "planItems": [{"id":"旧计划", "title":"打鼓", "tagIds":["旧标签"]}],
            "planTags": [{"id":"旧标签", "name":"打鼓"}]
        });
        let mappings = serde_json::json!([
            {"kind":"memo", "index":0, "from":null, "to":"old.md"},
            {"kind":"plan", "index":0, "from":"旧计划", "to":"legacy-plan-1"},
            {"kind":"tag", "index":0, "from":"旧标签", "to":"legacy-tag-1"}
        ]);
        let values = [
            (
                "memo",
                "old.md",
                serde_json::json!({"id":"old.md", "path":"old.md", "body":"旧正文"}),
            ),
            (
                "todo",
                "todo-1",
                serde_json::json!({"id":"todo-1", "planId":"legacy-plan-1"}),
            ),
            (
                "plan",
                "legacy-plan-1",
                serde_json::json!({"id":"legacy-plan-1", "title":"打鼓", "tagIds":["legacy-tag-1"]}),
            ),
            (
                "tag",
                "legacy-tag-1",
                serde_json::json!({"id":"legacy-tag-1", "name":"打鼓"}),
            ),
        ];
        let mut drafts: Vec<SyncDraft> = values
            .into_iter()
            .map(|(kind, id, value)| SyncDraft {
                kind: kind.into(),
                record_id: id.into(),
                parents: vec![],
                operation: "put".into(),
                value: Some(value),
            })
            .collect();
        assert!(validate_migration(&records, &drafts, &mappings).is_ok());
        drafts[0].value.as_mut().unwrap()["body"] = serde_json::json!("意外改写");
        assert!(validate_migration(&records, &drafts, &mappings)
            .unwrap_err()
            .contains("备份内容不一致"));
        assert!(validate_migration(&records, &drafts[..3], &mappings).is_err());
        let primitive = serde_json::json!({"savedMemos":["invalid"], "todoItems":[], "planItems":[], "planTags":[]});
        assert!(
            validate_migration(&primitive, &[draft("one.md")], &serde_json::json!([]))
                .unwrap_err()
                .contains("必须是对象")
        );
    }

    #[test]
    fn rejected_initialization_or_batch_never_publishes_partial_records() {
        let root = test_root("rejected-batch");
        let state = SyncQueueState::default();
        assert!(initialize_at(
            &root,
            &state,
            "device-a",
            "backup",
            empty_records(),
            vec![draft("one.md")],
            serde_json::json!([])
        )
        .is_err());
        assert!(!root.exists());
        initialize_at(
            &root,
            &state,
            "device-a",
            "backup",
            empty_records(),
            vec![],
            serde_json::json!([]),
        )
        .unwrap();
        assert!(commit_at(
            &root,
            &state,
            0,
            "device-a",
            vec![draft("one.md"), draft("../escape")]
        )
        .is_err());
        assert_eq!(view_at(&root).unwrap().sequence, 0);
        assert!(commit_at(
            &root,
            &state,
            0,
            "device-a",
            vec![draft("one.md"), draft("one.md")]
        )
        .is_err());
        assert_eq!(view_at(&root).unwrap().sequence, 0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn events_survive_reopening_and_upload_ack_does_not_delete_them() {
        let root = std::env::temp_dir().join(format!(
            "memos-queue-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let first = append_at(
            &root,
            &SyncQueueState::default(),
            "device-a",
            draft("memo-1.md"),
        )
        .unwrap();
        let second = append_at(
            &root,
            &SyncQueueState::default(),
            "different-proposal",
            draft("memo-2"),
        )
        .unwrap();
        assert_eq!(first["sequence"], 1);
        assert_eq!(second["sequence"], 2);
        assert_eq!(second["deviceId"], "device-a");
        assert_eq!(pending_at(&root).unwrap().len(), 2);
        mark_uploaded_at(&root, first["changeId"].as_str().unwrap()).unwrap();
        assert_eq!(pending_at(&root).unwrap(), vec![second]);
        assert!(event_path(&root, 1).is_file());
        assert_eq!(read_changes_at(&root, false).unwrap().len(), 2);
        fs::write(root.join("uploaded/00000000000000000001.ok"), b"damaged").unwrap();
        assert!(pending_at(&root).unwrap_err().contains("确认记录损坏"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn malformed_record_is_not_written() {
        let root = std::env::temp_dir().join(format!(
            "memos-queue-rejected-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        assert!(append_at(
            &root,
            &SyncQueueState::default(),
            "device-a",
            draft("../escape")
        )
        .is_err());
        assert!(!root.exists());
    }

    #[test]
    fn atomic_creation_never_overwrites_an_existing_event() {
        let root = std::env::temp_dir().join(format!(
            "memos-queue-atomic-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&root).unwrap();
        let event = root.join("event.json");
        write_atomic_new(&event, b"first").unwrap();
        assert!(write_atomic_new(&event, b"second").is_err());
        assert_eq!(fs::read(event).unwrap(), b"first");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn validates_nested_memo_folder_paths() {
        let memo_with_folder = |folder: &str| {
            serde_json::json!({
                "id": "memo-1",
                "path": "memo-1.md",
                "body": "正文",
                "tags": [],
                "folder": folder,
                "savedAt": "2026-09-30T00:00:00Z"
            })
        };
        assert!(valid_record("memo", &memo_with_folder("Examples")));
        assert!(valid_record("memo", &memo_with_folder("Examples/11")));
        assert!(valid_record("memo", &memo_with_folder("工作/项目/2026")));
        assert!(!valid_record("memo", &memo_with_folder("")));
        assert!(!valid_record("memo", &memo_with_folder("/Examples")));
        assert!(!valid_record("memo", &memo_with_folder("Examples/")));
        assert!(!valid_record("memo", &memo_with_folder("Examples//11")));
        assert!(!valid_record("memo", &memo_with_folder("Examples/../11")));
        assert!(!valid_record("memo", &memo_with_folder("Examples/./11")));
        assert!(!valid_record("memo", &memo_with_folder("Examples\\11")));
    }
}
