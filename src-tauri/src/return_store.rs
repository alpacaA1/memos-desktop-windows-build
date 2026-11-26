//! Return is a private, local-only journal. It is deliberately separate from the
//! four synchronized record kinds and their Markdown copies/backups.
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

#[derive(Default)]
pub struct ReturnStoreState(std::sync::Arc<Mutex<()>>);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    #[serde(rename = "self")]
    SelfAuthored,
    Recall,
    Gpt,
    Friend,
    Reading,
    Other,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Closeness {
    Close,
    Some,
    Unknown,
    Not,
    Changed,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Wording {
    id: String,
    text: String,
    created_at: String,
    parent_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Review {
    id: String,
    wording_id: String,
    closeness: Closeness,
    created_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Entry {
    id: String,
    text: String,
    source: Source,
    created_at: String,
    wordings: Vec<Wording>,
    reviews: Vec<Review>,
    claimed_ids: Vec<String>,
    revisit: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct View {
    schema_version: u8,
    sequence: u64,
    entries: Vec<Entry>,
}

#[derive(Serialize)]
pub struct Commit {
    committed: bool,
    view: View,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Change {
    schema_version: u8,
    sequence: u64,
    entry: Entry,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RestoreChange {
    schema_version: u8,
    sequence: u64,
    entries: Vec<Entry>,
}
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum JournalChange {
    Entry(Change),
    Restore(RestoreChange),
}
impl JournalChange {
    fn sequence(&self) -> u64 {
        match self {
            Self::Entry(change) => change.sequence,
            Self::Restore(change) => change.sequence,
        }
    }
    fn apply(self, entries: &mut BTreeMap<String, Entry>) -> Result<(), String> {
        match self {
            Self::Entry(change) => {
                if change.schema_version != 1 {
                    return Err("Return 日志版本无效".into());
                }
                validate(&change.entry, entries.get(&change.entry.id))?;
                entries.insert(change.entry.id.clone(), change.entry);
            }
            Self::Restore(change) => {
                if change.schema_version != 2 || change.entries.is_empty() {
                    return Err("Return 恢复事务无效".into());
                }
                let mut ids = BTreeSet::new();
                for entry in &change.entries {
                    if entries.contains_key(&entry.id) || !ids.insert(&entry.id) {
                        return Err("Return 恢复记录 ID 重复".into());
                    }
                    validate(entry, Some(entry))?;
                }
                for entry in change.entries {
                    entries.insert(entry.id.clone(), entry);
                }
            }
        }
        Ok(())
    }
}

fn empty() -> View {
    View {
        schema_version: 1,
        sequence: 0,
        entries: Vec::new(),
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

fn valid_text(text: &str) -> bool {
    !text.trim().is_empty() && text.chars().count() <= 20000
}
fn valid_date(date: &str) -> bool {
    date.len() <= 64 && crate::sync_queue::valid_timestamp(date)
}

fn validate(entry: &Entry, previous: Option<&Entry>) -> Result<(), String> {
    if !valid_id(&entry.id) || !valid_text(&entry.text) || !valid_date(&entry.created_at) {
        return Err("Return 原句格式无效".into());
    }
    let mut ids = BTreeSet::from(["original".to_string()]);
    for wording in &entry.wordings {
        if !valid_id(&wording.id)
            || !valid_text(&wording.text)
            || !valid_date(&wording.created_at)
            || !ids.contains(&wording.parent_id)
            || !ids.insert(wording.id.clone())
        {
            return Err("Return 的说法或关联格式无效".into());
        }
    }
    let mut reviews = BTreeSet::new();
    for review in &entry.reviews {
        if !valid_id(&review.id)
            || !valid_date(&review.created_at)
            || !ids.contains(&review.wording_id)
            || !reviews.insert(&review.id)
        {
            return Err("Return 核对记录格式无效".into());
        }
    }
    if entry.claimed_ids.iter().collect::<BTreeSet<_>>().len() != entry.claimed_ids.len()
        || entry.claimed_ids.iter().any(|id| !ids.contains(id))
    {
        return Err("Return 认领的说法无法找到".into());
    }
    if let Some(old) = previous {
        if old.id != entry.id
            || old.text != entry.text
            || old.source != entry.source
            || old.created_at != entry.created_at
            || !entry.wordings.starts_with(&old.wordings)
            || !entry.reviews.starts_with(&old.reviews)
        {
            return Err("Return 原句和历史不能覆盖，请追加新的说法".into());
        }
    } else if !entry.wordings.is_empty()
        || !entry.reviews.is_empty()
        || !entry.claimed_ids.is_empty()
        || entry.revisit
    {
        return Err("新的 Return 只能先保存原句".into());
    }
    Ok(())
}

fn root(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("return-v1"))
}

fn read_at(root: &Path) -> Result<View, String> {
    if !root.try_exists().map_err(|e| e.to_string())? {
        return Ok(empty());
    }
    crate::photo_store::regular(root, true)?;
    let mut markers = BTreeSet::new();
    let mut pages = BTreeSet::new();
    for item in fs::read_dir(root).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let name = item.file_name().to_string_lossy().into_owned();
        let extension = item
            .path()
            .extension()
            .map(|e| e.to_string_lossy().into_owned())
            .unwrap_or_default();
        if name == "init.json" || (extension != "json" && extension != "commit") {
            continue;
        }
        crate::photo_store::regular(&item.path(), false)?;
        let stem = item
            .path()
            .file_stem()
            .ok_or("Return 日志文件名无效")?
            .to_string_lossy()
            .into_owned();
        let sequence: u64 = stem.parse().map_err(|_| "Return 日志文件名无效")?;
        if sequence == 0 || stem != format!("{sequence:020}") {
            return Err("Return 日志序号无效".into());
        }
        if extension == "commit" {
            markers.insert(sequence);
        } else {
            pages.insert(sequence);
        }
    }
    let init = root.join("init.json");
    if !init.try_exists().map_err(|e| e.to_string())? {
        if markers.is_empty() && pages.is_empty() {
            return Ok(empty());
        }
        return Err("Return 初始化文件缺失，请保留日志后检查".into());
    }
    crate::photo_store::regular(&init, false)?;
    if fs::read(&init).map_err(|e| e.to_string())? != br#"{"schemaVersion":1}"# {
        return Err("Return 初始化文件损坏".into());
    }
    let mut entries: BTreeMap<String, Entry> = BTreeMap::new();
    let mut sequence = 0;
    for next in markers {
        if next != sequence + 1 || !pages.contains(&next) {
            return Err("Return 日志缺页，请保留日志后检查".into());
        }
        let page = root.join(format!("{next:020}.json"));
        let marker = root.join(format!("{next:020}.commit"));
        if fs::read_to_string(marker).map_err(|e| e.to_string())? != crate::file_digest(&page)? {
            return Err("Return 日志校验失败，请保留日志后检查".into());
        }
        let change: JournalChange =
            serde_json::from_slice(&fs::read(page).map_err(|e| e.to_string())?)
                .map_err(|e| format!("Return 日志格式损坏: {e}"))?;
        if change.sequence() != next {
            return Err("Return 日志序号不匹配".into());
        }
        change.apply(&mut entries)?;
        sequence = next;
    }
    // A crash before publishing the checksum marker may leave one complete,
    // atomically published page. Validate its history before finishing it.
    if pages.iter().any(|n| *n > sequence + 1) {
        return Err("Return 日志含有不完整提交".into());
    }
    if pages.contains(&(sequence + 1)) {
        let next = sequence + 1;
        let page = root.join(format!("{next:020}.json"));
        let change: JournalChange =
            serde_json::from_slice(&fs::read(&page).map_err(|e| e.to_string())?)
                .map_err(|e| format!("Return 未完成的日志损坏: {e}"))?;
        if change.sequence() != next {
            return Err("Return 日志序号不匹配".into());
        }
        change.apply(&mut entries)?;
        crate::sync_queue::write_atomic_new(
            &root.join(format!("{next:020}.commit")),
            crate::file_digest(&page)?.as_bytes(),
        )?;
        sequence = next;
    }
    Ok(View {
        schema_version: 1,
        sequence,
        entries: entries.into_values().collect(),
    })
}

fn commit_at(root: &Path, expected: u64, entry: Entry) -> Result<Commit, String> {
    let mut view = read_at(root)?;
    if view.sequence != expected {
        return Ok(Commit {
            committed: false,
            view,
        });
    }
    let previous = view.entries.iter().find(|item| item.id == entry.id);
    validate(&entry, previous)?;
    if previous == Some(&entry) {
        return Ok(Commit {
            committed: true,
            view,
        });
    }
    crate::photo_store::mkdir(root)?;
    let init = root.join("init.json");
    if !init.try_exists().map_err(|e| e.to_string())? {
        crate::sync_queue::write_atomic_new(&init, br#"{"schemaVersion":1}"#)?;
    }
    let next = view.sequence.checked_add(1).ok_or("Return 日志序号已满")?;
    let page = root.join(format!("{next:020}.json"));
    let bytes = serde_json::to_vec(&Change {
        schema_version: 1,
        sequence: next,
        entry: entry.clone(),
    })
    .map_err(|e| e.to_string())?;
    if page.try_exists().map_err(|e| e.to_string())? {
        if fs::read(&page).map_err(|e| e.to_string())? != bytes {
            return Err("Return 有一次未完成的保存，请重试原操作".into());
        }
    } else {
        crate::sync_queue::write_atomic_new(&page, &bytes)?;
    }
    let marker = root.join(format!("{next:020}.commit"));
    crate::sync_queue::write_atomic_new(&marker, crate::file_digest(&page)?.as_bytes())?;
    view.sequence = next;
    view.entries.retain(|item| item.id != entry.id);
    view.entries.push(entry);
    Ok(Commit {
        committed: true,
        view,
    })
}

#[tauri::command]
pub fn read_return_store(
    app: AppHandle,
    state: State<'_, ReturnStoreState>,
) -> Result<View, String> {
    let _lock = state.0.lock().map_err(|_| "Return 存储锁不可用")?;
    read_at(&root(&app)?)
}

#[tauri::command]
pub fn commit_return_entry(
    app: AppHandle,
    state: State<'_, ReturnStoreState>,
    expected_sequence: u64,
    entry: Entry,
) -> Result<Commit, String> {
    let _lock = state.0.lock().map_err(|_| "Return 存储锁不可用")?;
    commit_at(&root(&app)?, expected_sequence, entry)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReturnBackup {
    format: String,
    snapshot: View,
    checksum: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReturnBackupPreview {
    checksum: String,
    entry_count: usize,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReturnRestoreResult {
    imported: usize,
    already_imported: bool,
}

fn digest(bytes: &[u8]) -> String {
    let hash = bytes.iter().fold(0xcbf29ce484222325u64, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
    });
    format!("{hash:016x}")
}

fn read_backup(path: &Path) -> Result<ReturnBackup, String> {
    crate::photo_store::regular(path, false)?;
    if fs::metadata(path).map_err(|e| e.to_string())?.len() > 64 * 1024 * 1024 {
        return Err("Return 备份超过 64 MiB，请分批处理".into());
    }
    let backup: ReturnBackup = serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|e| format!("Return 备份格式无效: {e}"))?;
    if backup.format != "memos-return-backup-v1"
        || backup.snapshot.schema_version != 1
        || backup.checksum
            != digest(&serde_json::to_vec(&backup.snapshot).map_err(|e| e.to_string())?)
    {
        return Err("Return 备份校验失败".into());
    }
    let mut ids = BTreeSet::new();
    for entry in &backup.snapshot.entries {
        if !ids.insert(&entry.id) {
            return Err("Return 备份记录 ID 重复".into());
        }
        validate(entry, Some(entry))?;
    }
    Ok(backup)
}

#[cfg(test)]
fn export_at(root: &Path, destination: &Path) -> Result<PathBuf, String> {
    export_snapshot(read_at(root)?, destination)
}

fn export_snapshot(snapshot: View, destination: &Path) -> Result<PathBuf, String> {
    let checksum = digest(&serde_json::to_vec(&snapshot).map_err(|e| e.to_string())?);
    let bytes = serde_json::to_vec_pretty(&ReturnBackup {
        format: "memos-return-backup-v1".into(),
        snapshot,
        checksum,
    })
    .map_err(|e| e.to_string())?;
    let path = destination.join(format!(
        "{}.json",
        crate::backup_transfer::unique_name("return-backup")?
    ));
    crate::backup_transfer::write_private_new(&path, &bytes)?;
    read_backup(&path)?;
    Ok(path)
}

#[cfg(test)]
fn restore_at(
    root: &Path,
    source: &Path,
    expected_checksum: &str,
) -> Result<ReturnRestoreResult, String> {
    restore_snapshot(root, read_backup(source)?, expected_checksum)
}

fn restore_snapshot(
    root: &Path,
    backup: ReturnBackup,
    expected_checksum: &str,
) -> Result<ReturnRestoreResult, String> {
    if backup.checksum != expected_checksum {
        return Err("预览后 Return 备份发生变化，请重新核对".into());
    }
    let view = read_at(root)?;
    let mut entries = backup.snapshot.entries;
    for (index, entry) in entries.iter_mut().enumerate() {
        entry.id = format!("return-restore-{}-{index}", backup.checksum);
    }
    let existing = entries
        .iter()
        .filter(|entry| view.entries.iter().any(|old| old.id == entry.id))
        .count();
    if existing > 0 {
        if existing != entries.len() {
            return Err("Return 恢复凭据不完整，请保留日志后检查".into());
        }
        for entry in &entries {
            validate(
                view.entries.iter().find(|old| old.id == entry.id).unwrap(),
                Some(entry),
            )?;
        }
        return Ok(ReturnRestoreResult {
            imported: 0,
            already_imported: true,
        });
    }
    if entries.is_empty() {
        return Ok(ReturnRestoreResult {
            imported: 0,
            already_imported: false,
        });
    }
    let imported = entries.len();
    crate::photo_store::mkdir(root)?;
    if !root
        .join("init.json")
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        crate::sync_queue::write_atomic_new(&root.join("init.json"), br#"{"schemaVersion":1}"#)?;
    }
    let next = view.sequence.checked_add(1).ok_or("Return 日志序号已满")?;
    let page = root.join(format!("{next:020}.json"));
    let bytes = serde_json::to_vec(&RestoreChange {
        schema_version: 2,
        sequence: next,
        entries,
    })
    .map_err(|e| e.to_string())?;
    crate::sync_queue::write_atomic_new(&page, &bytes)?;
    crate::sync_queue::write_atomic_new(
        &root.join(format!("{next:020}.commit")),
        crate::file_digest(&page)?.as_bytes(),
    )?;
    read_at(root)?;
    Ok(ReturnRestoreResult {
        imported,
        already_imported: false,
    })
}

#[tauri::command]
pub async fn export_return_backup(
    app: AppHandle,
    state: State<'_, ReturnStoreState>,
    destination: String,
) -> Result<String, String> {
    let lock = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let destination = crate::backup_transfer::external_path(&destination, true)?;
        let snapshot = {
            let _lock = lock.lock().map_err(|_| "Return 存储锁不可用")?;
            read_at(&root(&app)?)?
        };
        export_snapshot(snapshot, &destination).map(|path| path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn preview_return_backup(source: String) -> Result<ReturnBackupPreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let backup = read_backup(&crate::backup_transfer::external_path(&source, false)?)?;
        Ok(ReturnBackupPreview {
            checksum: backup.checksum,
            entry_count: backup.snapshot.entries.len(),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn restore_return_backup(
    app: AppHandle,
    state: State<'_, ReturnStoreState>,
    source: String,
    checksum: String,
) -> Result<ReturnRestoreResult, String> {
    let lock = state.0.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let source = crate::backup_transfer::external_path(&source, false)?;
        let backup = read_backup(&source)?;
        let _lock = lock.lock().map_err(|_| "Return 存储锁不可用")?;
        restore_snapshot(&root(&app)?, backup, &checksum)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    static DIR_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    fn dir() -> PathBuf {
        let count = DIR_COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "memos-return-test-{}-{}-{}",
            std::process::id(),
            count,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }
    fn entry() -> Entry {
        Entry {
            id: "entry".into(),
            text: "有点失落".into(),
            source: Source::SelfAuthored,
            created_at: "2026-10-08T00:00:00Z".into(),
            wordings: vec![],
            reviews: vec![],
            claimed_ids: vec![],
            revisit: false,
        }
    }
    #[test]
    fn backup_restore_preserves_history_current_entries_and_retries_after_restart() {
        let root = dir();
        let target = dir();
        let destination = dir();
        fs::create_dir(&destination).unwrap();
        commit_at(&root, 0, entry()).unwrap();
        let mut original = entry();
        original.wordings.push(Wording {
            id: "wording".into(),
            text: "换个说法".into(),
            created_at: "2026-10-10T01:00:00Z".into(),
            parent_id: "original".into(),
        });
        original.claimed_ids.push("wording".into());
        original.revisit = true;
        commit_at(&root, 1, original.clone()).unwrap();
        let backup = export_at(&root, &destination).unwrap();
        let checksum = read_backup(&backup).unwrap().checksum;
        let mut local = entry();
        local.id = "current".into();
        commit_at(&target, 0, local.clone()).unwrap();
        assert_eq!(restore_at(&target, &backup, &checksum).unwrap().imported, 1);
        let view = read_at(&target).unwrap();
        assert_eq!(view.entries.len(), 2);
        assert!(view.entries.contains(&local));
        let restored = view.entries.iter().find(|e| e.id != "current").unwrap();
        assert_eq!(restored.wordings, original.wordings);
        assert_eq!(restored.claimed_ids, original.claimed_ids);
        assert!(restored.revisit);
        let mut edited = restored.clone();
        edited.revisit = false;
        commit_at(&target, 2, edited.clone()).unwrap();
        assert!(
            restore_at(&target, &backup, &checksum)
                .unwrap()
                .already_imported
        );
        assert!(read_at(&target).unwrap().entries.contains(&edited));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&backup).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
    #[test]
    fn changed_or_malformed_backups_never_append_live_entries() {
        let root = dir();
        let target = dir();
        let destination = dir();
        fs::create_dir(&destination).unwrap();
        commit_at(&root, 0, entry()).unwrap();
        let path = export_at(&root, &destination).unwrap();
        let mut backup = read_backup(&path).unwrap();
        let checksum = backup.checksum.clone();
        backup.snapshot.entries[0].text = " changed ".into();
        fs::write(&path, serde_json::to_vec(&backup).unwrap()).unwrap();
        assert!(restore_at(&target, &path, &checksum).is_err());
        assert_eq!(read_at(&target).unwrap().sequence, 0);
        backup.checksum = digest(&serde_json::to_vec(&backup.snapshot).unwrap());
        fs::write(&path, serde_json::to_vec(&backup).unwrap()).unwrap();
        assert!(restore_at(&target, &path, &checksum).is_err());
        backup.snapshot.entries[0].created_at = "invalid".into();
        backup.checksum = digest(&serde_json::to_vec(&backup.snapshot).unwrap());
        fs::write(&path, serde_json::to_vec(&backup).unwrap()).unwrap();
        assert!(read_backup(&path).is_err());
        assert!(!target.exists());
    }
    #[test]
    fn complete_restore_transaction_recovers_all_entries_after_marker_interruption() {
        let root = dir();
        let target = dir();
        let destination = dir();
        fs::create_dir(&destination).unwrap();
        commit_at(&root, 0, entry()).unwrap();
        let mut second = entry();
        second.id = "second".into();
        commit_at(&root, 1, second).unwrap();
        let backup = export_at(&root, &destination).unwrap();
        let checksum = read_backup(&backup).unwrap().checksum;
        restore_at(&target, &backup, &checksum).unwrap();
        fs::rename(
            target.join("00000000000000000001.commit"),
            target.join("preserved-marker"),
        )
        .unwrap();
        let view = read_at(&target).unwrap();
        assert_eq!(view.sequence, 1);
        assert_eq!(view.entries.len(), 2);
        assert!(
            restore_at(&target, &backup, &checksum)
                .unwrap()
                .already_imported
        );
    }
    #[test]
    fn fragments_are_complete_and_stale_commits_cannot_overwrite() {
        let root = dir();
        assert_eq!(read_at(&root).unwrap().sequence, 0);
        let saved = commit_at(&root, 0, entry()).unwrap();
        assert!(saved.committed);
        assert!(saved.view.entries[0].claimed_ids.is_empty());
        assert!(!commit_at(&root, 0, entry()).unwrap().committed);
        assert_eq!(read_at(&root).unwrap().entries, vec![entry()]);
    }
    #[test]
    fn claims_are_explicit_and_history_is_append_only() {
        let root = dir();
        commit_at(&root, 0, entry()).unwrap();
        let mut updated = entry();
        updated.reviews.push(Review {
            id: "review".into(),
            wording_id: "original".into(),
            closeness: Closeness::Close,
            created_at: "2026-10-08T01:00:00Z".into(),
        });
        assert!(
            commit_at(&root, 1, updated.clone()).unwrap().view.entries[0]
                .claimed_ids
                .is_empty()
        );
        updated.wordings.push(Wording {
            id: "wording".into(),
            text: "也可能只是累了".into(),
            created_at: "2026-10-08T02:00:00Z".into(),
            parent_id: "original".into(),
        });
        updated.claimed_ids = vec!["original".into(), "wording".into()];
        commit_at(&root, 2, updated.clone()).unwrap();
        updated.reviews.clear();
        assert!(commit_at(&root, 3, updated).is_err());
        assert_eq!(read_at(&root).unwrap().entries[0].claimed_ids.len(), 2);
    }
    #[test]
    fn missing_or_corrupted_pages_are_errors_not_empty_lists() {
        let root = dir();
        commit_at(&root, 0, entry()).unwrap();
        fs::rename(
            root.join("00000000000000000001.json"),
            root.join("preserved-page"),
        )
        .unwrap();
        assert!(read_at(&root).is_err());
        fs::rename(
            root.join("preserved-page"),
            root.join("00000000000000000001.json"),
        )
        .unwrap();
        fs::write(root.join("00000000000000000001.json"), b"corrupt").unwrap();
        assert!(read_at(&root).is_err());
    }
    #[test]
    fn finishes_a_complete_page_after_a_crash_before_its_marker() {
        let root = dir();
        commit_at(&root, 0, entry()).unwrap();
        let mut updated = entry();
        updated.revisit = true;
        let bytes = serde_json::to_vec(&Change {
            schema_version: 1,
            sequence: 2,
            entry: updated.clone(),
        })
        .unwrap();
        crate::sync_queue::write_atomic_new(&root.join("00000000000000000002.json"), &bytes)
            .unwrap();
        let recovered = read_at(&root).unwrap();
        assert_eq!(recovered.sequence, 2);
        assert_eq!(recovered.entries, vec![updated]);
        assert!(root.join("00000000000000000002.commit").exists());
    }
}
