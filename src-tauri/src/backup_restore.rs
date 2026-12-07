//! Recovery is staged and replayed in isolation before one additive journal transaction.
use crate::photo_store::{copy_original_at, mkdir, regular, same_bytes, sync_dir};
use crate::sync_queue::{self, valid_restore_id, SyncDraft, SyncQueueState};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSummary {
    backup_id: String,
    created_at: String,
    memo_count: usize,
    todo_count: usize,
    plan_count: usize,
    tag_count: usize,
    photo_count: usize,
    photo_bytes: u64,
    markdown_count: usize,
    automatic: bool,
    historical: bool,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupPreview {
    backup_id: String,
    path: String,
    source_checksum: String,
    snapshot: serde_json::Value,
    markdown_count: usize,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestorationResult {
    restore_id: String,
    recovery_path: String,
    imported: bool,
    already_imported: bool,
    sequence: u64,
    memo_count: usize,
    todo_count: usize,
    plan_count: usize,
    tag_count: usize,
    photo_count: usize,
    markdown_count: usize,
    detached_references: usize,
}

struct Original {
    id: String,
    source: PathBuf,
    size: u64,
    mime_type: String,
    checksum: String,
}
struct Prepared {
    backup: PathBuf,
    records: serde_json::Value,
    drafts: Vec<SyncDraft>,
    originals: Vec<Original>,
    markdown: Vec<String>,
    detached_references: usize,
}

fn preview_at(backups: &Path, backup_id: &str) -> Result<BackupPreview, String> {
    regular(backups, true)?;
    let path = crate::verify_backup_at(backups, backup_id)?;
    let manifest = crate::read_backup_manifest(&path)?;
    Ok(BackupPreview {
        backup_id: backup_id.into(),
        source_checksum: crate::file_digest(&path.join("manifest.json"))?,
        path: path.to_string_lossy().into_owned(),
        snapshot: manifest.snapshot,
        markdown_count: manifest.markdown.len(),
    })
}

fn prepare_at(
    backups: &Path,
    backup_id: &str,
    source_checksum: &str,
    restore_id: &str,
    normalized: &[SyncDraft],
    mappings: &serde_json::Value,
) -> Result<Prepared, String> {
    if !valid_restore_id(restore_id) {
        return Err("恢复 ID 无效".into());
    }
    let preview = preview_at(backups, backup_id)?;
    if preview.source_checksum != source_checksum {
        return Err("预览后备份发生变化，请重新选择备份".into());
    }
    sync_queue::validate_migration(&preview.snapshot, normalized, mappings)?;
    for draft in normalized {
        sync_queue::validate_draft(draft)?;
    }
    let backup = PathBuf::from(&preview.path);
    let manifest = crate::read_backup_manifest(&backup)?;
    let checksums: crate::BackupChecksums = serde_json::from_slice(
        &fs::read(backup.join("checksums.json")).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    let mut record_ids = HashMap::new();
    let originals_by_position = [
        ("memo", "savedMemos"),
        ("todo", "todoItems"),
        ("plan", "planItems"),
        ("tag", "planTags"),
        ("place", "placeItems"),
        ("visit", "visitItems"),
    ]
    .into_iter()
    .flat_map(|(kind, key)| {
        preview.snapshot[key]
            .as_array()
            .into_iter()
            .flatten()
            .map(move |value| (kind, value))
    })
    .collect::<Vec<_>>();
    let mut original_ids = HashMap::new();
    for (index, draft) in normalized.iter().enumerate() {
        let next = format!("restore-{restore_id}-{}-{}", draft.kind, index + 1);
        if record_ids
            .insert((draft.kind.clone(), draft.record_id.clone()), next)
            .is_some()
        {
            return Err("备份记录 ID 重复".into());
        }
        if let Some(old) = originals_by_position[index].1["id"]
            .as_str()
            .filter(|id| !id.is_empty())
        {
            original_ids.insert(
                (draft.kind.clone(), old.to_string()),
                record_ids[&(draft.kind.clone(), draft.record_id.clone())].clone(),
            );
        }
    }
    let mut photo_ids = HashMap::new();
    let mut originals = Vec::new();
    for (index, photo) in crate::backup_photos(&preview.snapshot)?.iter().enumerate() {
        let id = format!("restore-{restore_id}-photo-{}", index + 1);
        photo_ids.insert(photo.id.clone(), id.clone());
        let checksum = checksums
            .photos
            .iter()
            .find(|(original, _)| original == &photo.id)
            .ok_or("照片校验值缺失")?
            .1
            .clone();
        originals.push(Original {
            id,
            source: backup.join("photos").join(format!("{}.blob", photo.id)),
            size: photo.size,
            mime_type: preview.snapshot["photos"][index]["mimeType"]
                .as_str()
                .ok_or("照片类型缺失")?
                .into(),
            checksum,
        });
    }
    let mut records =
        serde_json::json!({"savedMemos":[], "todoItems":[], "planItems":[], "planTags":[]});
    let mut drafts = Vec::new();
    let mut detached_references = 0;
    for (index, draft) in normalized.iter().enumerate() {
        let mut value = draft.value.clone().ok_or("备份只能包含完整记录")?;
        let id = record_ids
            .get(&(draft.kind.clone(), draft.record_id.clone()))
            .ok_or("记录映射缺失")?
            .clone();
        value["id"] = serde_json::json!(id);
        let key = match draft.kind.as_str() {
            "memo" => {
                value["path"] = serde_json::json!(format!("restore-{restore_id}-{}.md", index + 1));
                value.as_object_mut().ok_or("Memo 格式无效")?.remove("sha");
                if let Some(existing_photos) = value.get("photoIds") {
                    let photos = existing_photos
                        .as_array()
                        .ok_or("照片引用无效")?
                        .iter()
                        .map(|old| {
                            old.as_str()
                                .and_then(|old| photo_ids.get(old))
                                .map(|id| serde_json::json!(id))
                                .ok_or("备份中缺少关联原图")
                        })
                        .collect::<Result<Vec<_>, _>>()?;
                    value["photoIds"] = serde_json::json!(photos);
                }
                if let Some(mut body) = value["body"].as_str().map(str::to_string) {
                    for (old, new) in &photo_ids {
                        let old_uri = format!("memo-photo://{old}");
                        if body.contains(&old_uri) {
                            body = body.replace(&old_uri, &format!("memo-photo://{new}"));
                        }
                    }
                    value["body"] = serde_json::json!(body);
                }
                "savedMemos"
            }
            "todo" => {
                if let Some(old) = originals_by_position[index].1["planId"].as_str() {
                    if let Some(new) = original_ids.get(&("plan".into(), old.into())) {
                        value["planId"] = serde_json::json!(new);
                    } else {
                        value
                            .as_object_mut()
                            .ok_or("Todo 格式无效")?
                            .remove("planId");
                        detached_references += 1;
                    }
                }
                "todoItems"
            }
            "plan" => {
                let mut tags = Vec::new();
                for old in originals_by_position[index].1["tagIds"]
                    .as_array()
                    .unwrap_or(&Vec::new())
                {
                    if let Some(new) = old
                        .as_str()
                        .and_then(|old| original_ids.get(&("tag".into(), old.into())))
                    {
                        tags.push(serde_json::json!(new));
                    } else {
                        detached_references += 1;
                    }
                }
                value["tagIds"] = serde_json::json!(tags);
                let photos = value["photoIds"]
                    .as_array()
                    .ok_or("照片引用无效")?
                    .iter()
                    .map(|old| {
                        old.as_str()
                            .and_then(|old| photo_ids.get(old))
                            .map(|id| serde_json::json!(id))
                            .ok_or("备份中缺少关联原图")
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                value["photoIds"] = serde_json::json!(photos);
                "planItems"
            }
            "tag" => "planTags",
            "place" => {
                let mut tags = Vec::new();
                for old in originals_by_position[index].1["tagIds"]
                    .as_array()
                    .unwrap_or(&Vec::new())
                {
                    if let Some(new) = old
                        .as_str()
                        .and_then(|old| original_ids.get(&("tag".into(), old.into())))
                    {
                        tags.push(serde_json::json!(new));
                    } else {
                        detached_references += 1;
                    }
                }
                value["tagIds"] = serde_json::json!(tags);
                if let Some(old) = originals_by_position[index].1["mergedInto"].as_str() {
                    if let Some(new) = original_ids.get(&("place".into(), old.into())) {
                        value["mergedInto"] = serde_json::json!(new);
                    } else {
                        value
                            .as_object_mut()
                            .ok_or("地点格式无效")?
                            .remove("mergedInto");
                        detached_references += 1;
                    }
                }
                if records.get("placeItems").is_none() {
                    records["placeItems"] = serde_json::json!([]);
                }
                "placeItems"
            }
            "visit" => {
                let old_place = originals_by_position[index].1["placeId"]
                    .as_str()
                    .ok_or("打卡缺少所属地点")?;
                let new_place = original_ids
                    .get(&("place".into(), old_place.into()))
                    .ok_or("备份中缺少打卡所属地点")?;
                value["placeId"] = serde_json::json!(new_place);
                if let Some(old) = originals_by_position[index].1["planId"].as_str() {
                    if let Some(new) = original_ids.get(&("plan".into(), old.into())) {
                        value["planId"] = serde_json::json!(new);
                    } else {
                        value
                            .as_object_mut()
                            .ok_or("打卡格式无效")?
                            .remove("planId");
                        detached_references += 1;
                    }
                }
                let photos = value["photoIds"]
                    .as_array()
                    .ok_or("照片引用无效")?
                    .iter()
                    .map(|old| {
                        old.as_str()
                            .and_then(|old| photo_ids.get(old))
                            .map(|id| serde_json::json!(id))
                            .ok_or("备份中缺少关联原图")
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                value["photoIds"] = serde_json::json!(photos);
                if records.get("visitItems").is_none() {
                    records["visitItems"] = serde_json::json!([]);
                }
                "visitItems"
            }
            _ => return Err("备份记录类型无效".into()),
        };
        records[key]
            .as_array_mut()
            .ok_or("记录列表无效")?
            .push(value.clone());
        drafts.push(SyncDraft {
            kind: draft.kind.clone(),
            record_id: id,
            parents: vec![],
            operation: "put".into(),
            value: Some(value),
        });
    }
    // Validate the exact resulting records before any staged file is written.
    sync_queue::validate_migration(&records, &drafts, &serde_json::json!([]))?;
    for draft in &drafts {
        sync_queue::validate_draft(draft)?;
    }
    Ok(Prepared {
        backup,
        records,
        drafts,
        originals,
        markdown: manifest
            .markdown
            .into_iter()
            .map(|file| file.filename)
            .collect(),
        detached_references,
    })
}

pub(crate) fn write_same(path: &Path, content: &[u8]) -> Result<(), String> {
    if fs::symlink_metadata(path).is_ok() {
        regular(path, false)?;
        if fs::read(path).map_err(|error| error.to_string())? != content {
            return Err("恢复暂存文件与备份不一致".into());
        }
        return Ok(());
    }
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let temporary = path.with_extension(format!("tmp-{nonce}"));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|error| error.to_string())?;
    use std::io::Write;
    file.write_all(content)
        .and_then(|_| file.sync_all())
        .map_err(|error| error.to_string())?;
    crate::photo_store::link_or_publish_new(&temporary, path).map_err(|error| error.to_string())?;
    sync_dir(path.parent().ok_or("恢复路径无效")?)
}

fn reservation_group(
    recoveries: &Path,
    backup_id: &str,
    checksum: &str,
) -> Result<PathBuf, String> {
    if !backup_id.starts_with("backup-")
        || !crate::safe_backup_name(backup_id)
        || checksum.len() != 16
        || !checksum
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("恢复操作标识无效".into());
    }
    mkdir(recoveries)?;
    let operations = recoveries.join("operations");
    mkdir(&operations)?;
    let group = operations.join(backup_id);
    mkdir(&group)?;
    Ok(group)
}

fn reservations_at(
    group: &Path,
    backup_id: &str,
    checksum: &str,
) -> Result<Vec<(u64, String)>, String> {
    let mut reservations = Vec::new();
    let mut ids = std::collections::HashSet::new();
    for entry in fs::read_dir(group).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let sequence = if name == format!("{checksum}.json") {
            0
        } else {
            let Some(suffix) = name
                .strip_prefix(&format!("{checksum}-"))
                .and_then(|name| name.strip_suffix(".json"))
            else {
                continue;
            };
            if suffix.len() != 20 || !suffix.bytes().all(|byte| byte.is_ascii_digit()) {
                return Err("恢复操作序号无效".into());
            }
            suffix.parse::<u64>().map_err(|_| "恢复操作序号无效")?
        };
        regular(&entry.path(), false)?;
        let previous: serde_json::Value =
            serde_json::from_slice(&fs::read(entry.path()).map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?;
        let id = previous["restoreId"]
            .as_str()
            .filter(|id| valid_restore_id(id))
            .ok_or("恢复操作记录损坏")?;
        if previous["backupId"] != backup_id
            || previous["sourceChecksum"] != checksum
            || !ids.insert(id.to_string())
            || (sequence > 0 && previous["generation"].as_u64() != Some(sequence))
        {
            return Err("恢复操作记录与备份不一致".into());
        }
        reservations.push((sequence, id.to_string()));
    }
    reservations.sort_by_key(|entry| entry.0);
    if reservations
        .iter()
        .enumerate()
        .any(|(index, entry)| entry.0 != index as u64)
    {
        return Err("恢复操作序号不连续".into());
    }
    Ok(reservations)
}

pub(crate) fn reserve_operation_at(
    recoveries: &Path,
    backup_id: &str,
    checksum: &str,
    proposed: &str,
    new_operation: bool,
) -> Result<String, String> {
    if !valid_restore_id(proposed) {
        return Err("恢复 ID 无效".into());
    }
    let group = reservation_group(recoveries, backup_id, checksum)?;
    let reservations = reservations_at(&group, backup_id, checksum)?;
    // Retrying an explicit new operation must reuse its already-published reservation.
    if let Some((_, id)) = reservations.iter().find(|(_, id)| id == proposed) {
        return Ok(id.clone());
    }
    if !new_operation {
        if let Some((_, id)) = reservations.last() {
            return Ok(id.clone());
        }
    }
    let generation = reservations.len() as u64;
    let filename = if generation == 0 {
        format!("{checksum}.json")
    } else {
        format!("{checksum}-{generation:020}.json")
    };
    write_same(&group.join(filename), &serde_json::to_vec(&serde_json::json!({"restoreId":proposed, "backupId":backup_id, "sourceChecksum":checksum, "generation":generation})).map_err(|error| error.to_string())?)?;
    sync_dir(&group)?;
    sync_dir(group.parent().ok_or("恢复路径无效")?)?;
    sync_dir(recoveries)?;
    if let Some(parent) = recoveries.parent() {
        sync_dir(parent)?;
    }
    Ok(proposed.into())
}

pub(crate) fn has_reservation_at(recoveries: &Path, backup_id: &str, checksum: &str, restore_id: &str) -> Result<bool, String> {
    let group = reservation_group(recoveries, backup_id, checksum)?;
    Ok(reservations_at(&group, backup_id, checksum)?.iter().any(|(_, id)| id == restore_id))
}

#[cfg(test)]
fn reserve_at(
    recoveries: &Path,
    backup_id: &str,
    checksum: &str,
    proposed: &str,
) -> Result<String, String> {
    reserve_operation_at(recoveries, backup_id, checksum, proposed, false)
}

fn stage_at(
    recoveries: &Path,
    backups: &Path,
    backup_id: &str,
    restore_id: &str,
    prepared: &Prepared,
) -> Result<PathBuf, String> {
    mkdir(recoveries)?;
    let destination = recoveries.join(format!("restore-{restore_id}"));
    let partial = recoveries.join(format!(".partial-{restore_id}"));
    let work = if destination.exists() {
        regular(&destination, true)?;
        destination.clone()
    } else {
        mkdir(&partial)?;
        partial.clone()
    };
    let markdown = work.join("source-markdown");
    mkdir(&markdown)?;
    let mut index = Vec::new();
    for (position, name) in prepared.markdown.iter().enumerate() {
        let source = prepared.backup.join("markdown").join(name);
        regular(&source, false)?;
        let filename = format!("{}.md", position + 1);
        let copy = markdown.join(&filename);
        write_same(
            &copy,
            &fs::read(&source).map_err(|error| error.to_string())?,
        )?;
        if !same_bytes(&source, &copy)? {
            return Err("恢复的 Markdown 内容不同".into());
        }
        index.push(serde_json::json!({"filename":filename, "originalFilename":name}));
    }
    write_same(
        &work.join("markdown-index.json"),
        &serde_json::to_vec(&index).map_err(|error| error.to_string())?,
    )?;
    write_same(
        &work.join("restored-records.json"),
        &serde_json::to_vec(&prepared.records).map_err(|error| error.to_string())?,
    )?;
    for photo in &prepared.originals {
        copy_original_at(
            &work.join("photos/v1"),
            &photo.id,
            photo.size,
            &photo.mime_type,
            &photo.source,
            &photo.checksum,
        )?;
    }
    mkdir(&work.join("photos"))?;
    mkdir(&work.join("photos/v1"))?;
    crate::photo_store::seal_recovery_at(&work.join("photos/v1"), backup_id, restore_id)?;
    let values = prepared
        .drafts
        .iter()
        .map(serde_json::to_value)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    crate::photo_store::ensure_references(&work.join("photos/v1"), &values)?;
    let queue = work.join("sync-journal/v1");
    mkdir(&work.join("sync-journal"))?;
    mkdir(&queue)?;
    sync_queue::initialize_at(
        &queue,
        &SyncQueueState::default(),
        &format!("drill-{restore_id}"),
        backup_id,
        prepared.records.clone(),
        prepared.drafts.clone(),
        serde_json::json!([]),
    )?;
    let replay = sync_queue::view_at(&queue)?;
    if !replay.initialized
        || replay.changes.len() != prepared.drafts.len()
        || replay
            .changes
            .iter()
            .zip(&prepared.drafts)
            .any(|(event, draft)| {
                event["kind"] != draft.kind
                    || event["recordId"] != draft.record_id
                    || event.get("value") != draft.value.as_ref()
            })
    {
        return Err("恢复演练的日志重建与备份不一致".into());
    }
    crate::verify_backup_at(backups, backup_id)?;
    sync_dir(&markdown)?;
    sync_dir(&work)?;
    if work == partial {
        fs::rename(&partial, &destination).map_err(|error| error.to_string())?;
    }
    sync_dir(recoveries)?;
    Ok(destination)
}

pub(crate) fn stage_verified_at(
    backups: &Path,
    recoveries: &Path,
    backup_id: &str,
    source_checksum: &str,
    restore_id: &str,
    normalized: &[SyncDraft],
    mappings: &serde_json::Value,
) -> Result<PathBuf, String> {
    let prepared = prepare_at(backups, backup_id, source_checksum, restore_id, normalized, mappings)?;
    stage_at(recoveries, backups, backup_id, restore_id, &prepared)
}

fn result(
    prepared: &Prepared,
    restore_id: &str,
    path: PathBuf,
    imported: bool,
    already_imported: bool,
    sequence: u64,
) -> RestorationResult {
    let count = |key: &str| prepared.records[key].as_array().map_or(0, Vec::len);
    RestorationResult {
        restore_id: restore_id.into(),
        recovery_path: path.to_string_lossy().into_owned(),
        imported,
        already_imported,
        sequence,
        memo_count: count("savedMemos"),
        todo_count: count("todoItems"),
        plan_count: count("planItems"),
        tag_count: count("planTags"),
        photo_count: prepared.originals.len(),
        markdown_count: prepared.markdown.len(),
        detached_references: prepared.detached_references,
    }
}

fn restore_at(
    backups: &Path,
    recoveries: &Path,
    queue: &Path,
    photos: &Path,
    state: &SyncQueueState,
    backup_id: &str,
    source_checksum: &str,
    restore_id: &str,
    normalized: &[SyncDraft],
    mappings: &serde_json::Value,
    import: bool,
) -> Result<RestorationResult, String> {
    let prepared = prepare_at(
        backups,
        backup_id,
        source_checksum,
        restore_id,
        normalized,
        mappings,
    )?;
    if !import {
        let path = stage_at(recoveries, backups, backup_id, restore_id, &prepared)?;
        return Ok(result(&prepared, restore_id, path, false, false, 0));
    }
    let receipt = serde_json::json!({"version":1, "restoreId":restore_id, "backupId":backup_id, "sourceChecksum":source_checksum, "recordCount":prepared.drafts.len()});
    let commit =
        sync_queue::commit_restoration_at(queue, state, receipt, prepared.drafts.clone(), || {
            stage_at(recoveries, backups, backup_id, restore_id, &prepared)?;
            for photo in &prepared.originals {
                copy_original_at(
                    photos,
                    &photo.id,
                    photo.size,
                    &photo.mime_type,
                    &photo.source,
                    &photo.checksum,
                )?;
            }
            let values = prepared
                .drafts
                .iter()
                .map(serde_json::to_value)
                .collect::<Result<Vec<_>, _>>()
                .map_err(|error| error.to_string())?;
            crate::photo_store::ensure_references(photos, &values)?;
            crate::verify_backup_at(backups, backup_id)?;
            Ok(())
        })?;
    Ok(result(
        &prepared,
        restore_id,
        recoveries.join(format!("restore-{restore_id}")),
        true,
        !commit.committed,
        commit.view.sequence,
    ))
}

#[tauri::command]
pub async fn list_local_backups(app: AppHandle) -> Result<Vec<BackupSummary>, String> {
    let root = crate::backup_root(&app)?;
    if !root.exists() {
        return Ok(vec![]);
    }
    regular(&root, true)?;
    let mut backups = Vec::new();
    for entry in fs::read_dir(root).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let id = entry.file_name().to_string_lossy().into_owned();
        if !id.starts_with("backup-")
            || !crate::safe_backup_name(&id)
            || !entry
                .file_type()
                .map_err(|error| error.to_string())?
                .is_dir()
        {
            continue;
        }
        let Ok(manifest) = crate::read_backup_manifest(&entry.path()) else {
            continue;
        };
        let count = |key: &str| manifest.snapshot[key].as_array().map_or(0, Vec::len);
        let photos = crate::backup_photos(&manifest.snapshot)?;
        backups.push(BackupSummary {
            backup_id: id,
            created_at: manifest.snapshot["createdAt"].as_str().unwrap_or("").into(),
            memo_count: count("savedMemos"),
            todo_count: count("todoItems"),
            plan_count: count("planItems"),
            tag_count: count("planTags"),
            photo_count: photos.len(),
            photo_bytes: photos.iter().map(|photo| photo.size).sum(),
            markdown_count: manifest.markdown.len(),
            automatic: crate::periodic_backup::automatic_week(&manifest.snapshot).is_some(),
            historical: false,
        });
    }
    backups.sort_by(|a, b| b.backup_id.cmp(&a.backup_id));
    let mut recent_automatic = 0;
    for backup in &mut backups {
        if backup.automatic {
            recent_automatic += 1;
            backup.historical = recent_automatic > 4;
        }
    }
    Ok(backups)
}

#[tauri::command]
pub async fn preview_local_backup(
    app: AppHandle,
    backup_id: String,
) -> Result<BackupPreview, String> {
    preview_at(&crate::backup_root(&app)?, &backup_id)
}

#[tauri::command]
pub async fn reserve_local_backup_restore(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
    backup_id: String,
    source_checksum: String,
    proposed_restore_id: String,
    new_operation: Option<bool>,
) -> Result<String, String> {
    let _guard = state.0.lock().map_err(|error| error.to_string())?;
    let preview = preview_at(&crate::backup_root(&app)?, &backup_id)?;
    if preview.source_checksum != source_checksum {
        return Err("备份发生变化，请重新预览".into());
    }
    let root = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("restores");
    reserve_operation_at(
        &root,
        &backup_id,
        &source_checksum,
        &proposed_restore_id,
        new_operation.unwrap_or(false),
    )
}

#[tauri::command]
pub async fn restore_local_backup(
    app: AppHandle,
    state: State<'_, SyncQueueState>,
    backup_id: String,
    source_checksum: String,
    restore_id: String,
    normalized: Vec<SyncDraft>,
    id_mappings: serde_json::Value,
    import: bool,
) -> Result<RestorationResult, String> {
    let recoveries = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("restores");
    if import {
        {
            let _guard = state.0.lock().map_err(|error| error.to_string())?;
            let group = reservation_group(&recoveries, &backup_id, &source_checksum)?;
            if !reservations_at(&group, &backup_id, &source_checksum)?
                .iter()
                .any(|(_, id)| id == &restore_id)
            {
                return Err("恢复操作尚未预约，请重新核对后继续".into());
            }
        }
        restore_at(
            &crate::backup_root(&app)?,
            &recoveries,
            &sync_queue::queue_root(&app)?,
            &crate::photo_store::photo_root(&app)?,
            &state,
            &backup_id,
            &source_checksum,
            &restore_id,
            &normalized,
            &id_mappings,
            true,
        )
    } else {
        // Drills share the same operation lock, but never read or write the live journal/photos.
        let _guard = state.0.lock().map_err(|error| error.to_string())?;
        restore_at(
            &crate::backup_root(&app)?,
            &recoveries,
            &PathBuf::new(),
            &PathBuf::new(),
            &SyncQueueState::default(),
            &backup_id,
            &source_checksum,
            &restore_id,
            &normalized,
            &id_mappings,
            false,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const NOW: &str = "2026-09-30T00:00:00Z";
    const RESTORE: &str = "00112233445566778899aabbccddeeff";
    fn base() -> PathBuf {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
        std::env::temp_dir().join(format!(
            "memos-restoration-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ))
    }
    fn fixture(base: &Path, bytes: &[u8]) -> (String, String, Vec<SyncDraft>) {
        let source = base.join("source");
        fs::create_dir_all(&source).unwrap();
        fs::write(source.join("one.md"), b"original Markdown").unwrap();
        fs::write(source.join("orphan.md"), b"unlisted Markdown").unwrap();
        let records = serde_json::json!({
            "format":"memos-local-backup-v1", "createdAt":NOW,
            "savedMemos":[{"id":"memo-1", "path":"one.md", "body":"恢复正文", "tags":["tag"], "savedAt":NOW, "sha":"old-github-sha"}],
            "todoItems":[{"id":"todo-1", "text":"订票", "date":"2026-10-04", "completed":false, "createdAt":NOW, "updatedAt":NOW, "planId":"plan-1"}],
            "planItems":[{"id":"plan-1", "title":"看电影", "note":"备注", "companion":"solo", "completed":true, "reflection":"感想", "photoIds":["photo-1"], "tagIds":["tag-1"], "createdAt":NOW, "updatedAt":NOW, "eventDate":"2026-10-04", "completedDate":"2026-10-04"}],
            "planTags":[{"id":"tag-1", "name":"电影", "hue":230}],
            "photos":[{"id":"photo-1", "size":bytes.len(), "mimeType":"image/png"}]
        });
        let mut drafts = Vec::new();
        for (kind, key) in [
            ("memo", "savedMemos"),
            ("todo", "todoItems"),
            ("plan", "planItems"),
            ("tag", "planTags"),
        ] {
            for value in records[key].as_array().unwrap() {
                drafts.push(SyncDraft {
                    kind: kind.into(),
                    record_id: value["id"].as_str().unwrap().into(),
                    parents: vec![],
                    operation: "put".into(),
                    value: Some(value.clone()),
                });
            }
        }
        let backups = base.join("backups");
        let id = crate::begin_backup_at(&backups, &source, records).unwrap();
        for (index, chunk) in bytes.chunks(256 * 1024).enumerate() {
            crate::append_backup_photo_at(
                &backups,
                &id,
                "photo-1",
                (index * 256 * 1024) as u64,
                chunk,
            )
            .unwrap();
        }
        crate::finish_backup_at(&backups, &id).unwrap();
        let checksum = preview_at(&backups, &id).unwrap().source_checksum;
        (id, checksum, drafts)
    }
    fn initialize_live(root: &Path) {
        let value = serde_json::json!({"id":"current", "path":"current.md", "body":"当前正文", "tags":[], "savedAt":NOW});
        let records = serde_json::json!({"savedMemos":[value], "todoItems":[], "planItems":[], "planTags":[]});
        let draft = SyncDraft {
            kind: "memo".into(),
            record_id: "current".into(),
            parents: vec![],
            operation: "put".into(),
            value: Some(value),
        };
        sync_queue::initialize_at(
            root,
            &SyncQueueState::default(),
            "device-a",
            "backup-current",
            records,
            vec![draft],
            serde_json::json!([]),
        )
        .unwrap();
    }
    fn run(
        base: &Path,
        id: &str,
        checksum: &str,
        drafts: &[SyncDraft],
        import: bool,
    ) -> Result<RestorationResult, String> {
        restore_at(
            &base.join("backups"),
            &base.join("restores"),
            &base.join("live/sync-journal/v1"),
            &base.join("live/photos/v1"),
            &SyncQueueState::default(),
            id,
            checksum,
            RESTORE,
            drafts,
            &serde_json::json!([]),
            import,
        )
    }

    #[test]
    fn full_restore_replays_all_kinds_remaps_links_preserves_current_and_is_idempotent() {
        let base = base();
        let bytes: Vec<u8> = (0..700 * 1024).map(|index| (index % 251) as u8).collect();
        let (id, checksum, drafts) = fixture(&base, &bytes);
        let queue = base.join("live/sync-journal/v1");
        initialize_live(&queue);
        let outcome = run(&base, &id, &checksum, &drafts, true).unwrap();
        assert!(outcome.imported);
        assert_eq!(outcome.sequence, 5);
        assert_eq!(outcome.photo_count, 1);
        assert_eq!(outcome.markdown_count, 2);
        let view = sync_queue::view_at(&queue).unwrap();
        assert_eq!(view.changes[0]["value"]["body"], "当前正文");
        let memo = &view.changes[1]["value"];
        let todo = &view.changes[2]["value"];
        let plan = &view.changes[3]["value"];
        let tag = &view.changes[4]["value"];
        assert_eq!(memo["body"], "恢复正文");
        assert!(memo.get("sha").is_none());
        assert_ne!(memo["path"], "one.md");
        assert_eq!(todo["planId"], plan["id"]);
        assert_eq!(plan["tagIds"][0], tag["id"]);
        assert_eq!(tag["hue"], 230);
        assert_eq!(plan["completedDate"], "2026-10-04");
        assert_eq!(plan["reflection"], "感想");
        assert!(plan["photoIds"][0]
            .as_str()
            .unwrap()
            .starts_with(&format!("restore-{RESTORE}-photo-")));
        let records: serde_json::Value = serde_json::from_slice(
            &fs::read(PathBuf::from(&outcome.recovery_path).join("restored-records.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(records["planItems"][0], *plan);
        assert_eq!(
            fs::read(PathBuf::from(&outcome.recovery_path).join("source-markdown/2.md")).unwrap(),
            b"unlisted Markdown"
        );
        let repeated = run(&base, &id, &checksum, &drafts, true).unwrap();
        assert!(repeated.already_imported);
        assert_eq!(repeated.sequence, 5);
        assert_eq!(
            fs::read(base.join("backups").join(&id).join("photos/photo-1.blob")).unwrap(),
            bytes
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn drill_recovers_even_when_live_journal_is_corrupt_and_never_changes_it() {
        let base = base();
        let (id, checksum, drafts) = fixture(&base, &[1, 2, 3]);
        let live = base.join("live/sync-journal/v1");
        fs::create_dir_all(&live).unwrap();
        fs::write(live.join("device.json"), b"corrupt").unwrap();
        let outcome = run(&base, &id, &checksum, &drafts, false).unwrap();
        assert!(!outcome.imported);
        assert_eq!(outcome.memo_count, 1);
        assert_eq!(outcome.todo_count, 1);
        assert_eq!(outcome.plan_count, 1);
        assert_eq!(outcome.tag_count, 1);
        assert_eq!(fs::read(live.join("device.json")).unwrap(), b"corrupt");
        assert!(!base.join("live/photos").exists());
        let staged =
            sync_queue::view_at(&PathBuf::from(outcome.recovery_path).join("sync-journal/v1"))
                .unwrap();
        assert_eq!(staged.sequence, 4);
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn damaged_live_journal_can_activate_verified_copy_and_preserve_old_bytes() {
        let base = base();
        let bytes = vec![73_u8; 700 * 1024];
        let (id, checksum, drafts) = fixture(&base, &bytes);
        let data = base.join("live");
        let queue = data.join("sync-journal/v1");
        initialize_live(&queue);
        fs::write(queue.join("initialization.json"), b"interrupted write").unwrap();
        assert!(sync_queue::view_at(&queue).is_err());
        reserve_operation_at(&base.join("restores"), &id, &checksum, RESTORE, false).unwrap();
        // A crash can leave an unpublished temporary copy, which the next attempt ignores.
        let partial = data.join(format!("recovery-activation/roots/.partial-{RESTORE}/sync-journal/v1"));
        fs::create_dir_all(&partial).unwrap();
        fs::write(partial.join(".copy-interrupted.tmp"), b"unfinished").unwrap();
        let state = SyncQueueState::default();
        let recovered = crate::recovery_activation::activate_at(&data, &base.join("backups"), &base.join("restores"),
            &state, &id, &checksum, RESTORE, &drafts, &serde_json::json!([])).unwrap();
        assert!(!recovered.already_activated);
        assert_eq!(fs::read(queue.join("initialization.json")).unwrap(), b"interrupted write");
        let active = crate::recovery_activation::active_paths_at(&data).unwrap().unwrap();
        let view = sync_queue::view_at(&active.queue).unwrap();
        assert_eq!(view.sequence, 4);
        assert_eq!(view.changes[0]["value"]["body"], "恢复正文");
        assert_eq!(crate::photo_store::backup_inventory_at(&active.photos).unwrap().unwrap()[0].size, bytes.len() as u64);
        let repeated = crate::recovery_activation::activate_at(&data, &base.join("backups"), &base.join("restores"),
            &state, &id, &checksum, RESTORE, &drafts, &serde_json::json!([])).unwrap();
        assert!(repeated.already_activated);
        assert_eq!(fs::read_dir(data.join("recovery-activation/markers")).unwrap()
            .filter(|entry| entry.as_ref().unwrap().path().extension().and_then(|value| value.to_str()) == Some("json")).count(), 1);
        fs::remove_file(active.queue.join("initialization.json")).unwrap();
        assert!(crate::recovery_activation::active_queue_at(&data).is_err());
        assert!(crate::recovery_activation::activate_at(&data, &base.join("backups"), &base.join("restores"),
            &state, &id, &checksum, RESTORE, &drafts, &serde_json::json!([])).unwrap_err().contains("需要新建恢复操作"));
        let again_id = "11223344556677889900aabbccddeeff";
        reserve_operation_at(&base.join("restores"), &id, &checksum, again_id, true).unwrap();
        let second = crate::recovery_activation::activate_at(&data, &base.join("backups"), &base.join("restores"),
            &state, &id, &checksum, again_id, &drafts, &serde_json::json!([])).unwrap();
        assert!(!second.already_activated);
        assert_eq!(sync_queue::view_at(&crate::recovery_activation::active_queue_at(&data).unwrap().unwrap()).unwrap().sequence, 4);
        assert!(active.queue.exists());
        let second_active = crate::recovery_activation::active_paths_at(&data).unwrap().unwrap();
        let objects = second_active.photos.join("objects");
        let group = fs::read_dir(objects).unwrap().next().unwrap().unwrap().path();
        let photo = fs::read_dir(group).unwrap().next().unwrap().unwrap().path().join("original.blob");
        fs::write(photo, vec![0_u8; bytes.len()]).unwrap();
        assert!(crate::recovery_activation::activate_at(&data, &base.join("backups"), &base.join("restores"),
            &state, &id, &checksum, again_id, &drafts, &serde_json::json!([])).unwrap_err().contains("需要新建恢复操作"));
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn activation_refuses_healthy_journal_and_bad_backup_without_changing_live_pointer() {
        let base = base();
        let (id, checksum, drafts) = fixture(&base, &[1, 2, 3]);
        let data = base.join("live");
        let queue = data.join("sync-journal/v1");
        initialize_live(&queue);
        reserve_operation_at(&base.join("restores"), &id, &checksum, RESTORE, false).unwrap();
        let state = SyncQueueState::default();
        assert!(crate::recovery_activation::activate_at(&data, &base.join("backups"), &base.join("restores"),
            &state, &id, &checksum, RESTORE, &drafts, &serde_json::json!([])).unwrap_err().contains("仍可读取"));
        fs::write(queue.join("initialization.json"), b"bad").unwrap();
        fs::write(base.join("backups").join(&id).join("photos/photo-1.blob"), b"changed").unwrap();
        assert!(crate::recovery_activation::activate_at(&data, &base.join("backups"), &base.join("restores"),
            &state, &id, &checksum, RESTORE, &drafts, &serde_json::json!([])).is_err());
        assert!(crate::recovery_activation::active_paths_at(&data).unwrap().is_none());
        assert_eq!(fs::read(queue.join("initialization.json")).unwrap(), b"bad");
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn valid_json_with_missing_parent_is_treated_as_damaged_and_recoverable() {
        let base = base();
        let (id, checksum, drafts) = fixture(&base, &[1, 2, 3]);
        let data = base.join("live");
        let queue = data.join("sync-journal/v1");
        initialize_live(&queue);
        let mut event = sync_queue::view_at(&queue).unwrap().changes[0].clone();
        event["sequence"] = serde_json::json!(2);
        event["changeId"] = serde_json::json!("device-a-2");
        event["parents"] = serde_json::json!(["nonexistent-parent"]);
        let group = queue.join("batches/00000000");
        fs::create_dir_all(&group).unwrap();
        fs::write(group.join("00000000000000000002.json"), serde_json::to_vec(&serde_json::json!({"version":1,"changes":[event]})).unwrap()).unwrap();
        let readable = sync_queue::view_at(&queue).unwrap();
        assert_eq!(readable.sequence, 2);
        assert!(crate::periodic_backup::records_at(&readable).is_err());
        reserve_operation_at(&base.join("restores"), &id, &checksum, RESTORE, false).unwrap();
        let recovered = crate::recovery_activation::activate_at(&data, &base.join("backups"), &base.join("restores"),
            &SyncQueueState::default(), &id, &checksum, RESTORE, &drafts, &serde_json::json!([])).unwrap();
        assert!(!recovered.already_activated);
        assert!(!fs::read(group.join("00000000000000000002.json")).unwrap().is_empty());
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn activation_rejects_linked_owned_roots_before_copying_any_files() {
        use std::os::unix::fs::symlink;
        let base = base();
        let (id, checksum, drafts) = fixture(&base, &[1, 2, 3]);
        let data = base.join("live");
        let queue = data.join("sync-journal/v1");
        initialize_live(&queue);
        fs::write(queue.join("initialization.json"), b"bad").unwrap();
        reserve_operation_at(&base.join("restores"), &id, &checksum, RESTORE, false).unwrap();
        let outside = base.join("outside");
        fs::create_dir_all(&outside).unwrap();
        symlink(&outside, data.join("recovery-activation")).unwrap();
        let state = SyncQueueState::default();
        assert!(crate::recovery_activation::activate_at(&data, &base.join("backups"), &base.join("restores"),
            &state, &id, &checksum, RESTORE, &drafts, &serde_json::json!([])).is_err());
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        fs::remove_file(data.join("recovery-activation")).unwrap();
        fs::create_dir_all(data.join("recovery-activation/roots")).unwrap();
        symlink(&outside, data.join(format!("recovery-activation/roots/.partial-{RESTORE}"))).unwrap();
        assert!(crate::recovery_activation::activate_at(&data, &base.join("backups"), &base.join("restores"),
            &state, &id, &checksum, RESTORE, &drafts, &serde_json::json!([])).is_err());
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        assert!(crate::recovery_activation::active_paths_at(&data).unwrap().is_none());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn corrupted_backups_changed_previews_and_forged_records_are_rejected_without_live_changes() {
        let base = base();
        let (id, checksum, drafts) = fixture(&base, &[1, 2, 3]);
        let queue = base.join("live/sync-journal/v1");
        initialize_live(&queue);
        assert!(run(&base, &id, "0000000000000000", &drafts, true)
            .unwrap_err()
            .contains("发生变化"));
        let mut forged = drafts.clone();
        forged[0].value.as_mut().unwrap()["body"] = serde_json::json!("篡改");
        assert!(run(&base, &id, &checksum, &forged, true)
            .unwrap_err()
            .contains("不一致"));
        fs::write(
            base.join("backups").join(&id).join("photos/photo-1.blob"),
            [1, 2, 4],
        )
        .unwrap();
        assert!(run(&base, &id, &checksum, &drafts, true).is_err());
        assert_eq!(sync_queue::view_at(&queue).unwrap().sequence, 1);
        assert!(!base.join("restores").exists());
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn failed_photo_publish_leaves_live_records_unchanged_and_retry_reuses_the_staged_recovery() {
        let base = base();
        let (id, checksum, drafts) = fixture(&base, &[1, 2, 3]);
        let queue = base.join("live/sync-journal/v1");
        initialize_live(&queue);
        fs::create_dir_all(base.join("live/photos")).unwrap();
        fs::write(base.join("live/photos/v1"), b"blocked").unwrap();
        assert!(run(&base, &id, &checksum, &drafts, true).is_err());
        assert_eq!(sync_queue::view_at(&queue).unwrap().sequence, 1);
        assert!(base
            .join("restores")
            .join(format!("restore-{RESTORE}"))
            .exists());
        fs::remove_file(base.join("live/photos/v1")).unwrap();
        assert_eq!(
            run(&base, &id, &checksum, &drafts, true).unwrap().sequence,
            5
        );
        assert_eq!(
            run(&base, &id, &checksum, &drafts, true).unwrap().sequence,
            5
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn missing_associations_are_detached_in_copies_without_binding_to_current_records() {
        let base = base();
        let (id, checksum, drafts) = fixture(&base, &[1, 2, 3]);
        let mut modified = drafts.clone();
        modified[1].value.as_mut().unwrap()["planId"] = serde_json::json!("gone");
        modified[2].value.as_mut().unwrap()["tagIds"] = serde_json::json!(["gone"]);
        // Change a complete backup consistently, representing old dangling links.
        let dir = base.join("backups").join(&id);
        let mut manifest = crate::read_backup_manifest(&dir).unwrap();
        manifest.snapshot["todoItems"][0] = modified[1].value.clone().unwrap();
        manifest.snapshot["planItems"][0] = modified[2].value.clone().unwrap();
        crate::write_synced(
            &dir.join("manifest.json"),
            &serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        let checksums = crate::backup_checksums(&dir, &manifest).unwrap();
        crate::write_synced(
            &dir.join("checksums.json"),
            &serde_json::to_vec(&checksums).unwrap(),
        )
        .unwrap();
        let changed = preview_at(&base.join("backups"), &id)
            .unwrap()
            .source_checksum;
        assert_ne!(changed, checksum);
        let prepared = prepare_at(
            &base.join("backups"),
            &id,
            &changed,
            RESTORE,
            &modified,
            &serde_json::json!([]),
        )
        .unwrap();
        assert_eq!(prepared.detached_references, 2);
        assert!(prepared.records["todoItems"][0].get("planId").is_none());
        assert_eq!(
            prepared.records["planItems"][0]["tagIds"],
            serde_json::json!([])
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn backup_symlinks_and_unsafe_restore_ids_cannot_escape_owned_directories() {
        let base = base();
        let (id, checksum, drafts) = fixture(&base, &[1, 2, 3]);
        assert!(restore_at(
            &base.join("backups"),
            &base.join("restores"),
            &base.join("live"),
            &base.join("photos"),
            &SyncQueueState::default(),
            &id,
            &checksum,
            "../escape",
            &drafts,
            &serde_json::json!([]),
            false
        )
        .is_err());
        let source = base.join("backups").join(&id).join("photos/photo-1.blob");
        fs::remove_file(&source).unwrap();
        std::os::unix::fs::symlink(base.join("source/one.md"), &source).unwrap();
        assert!(run(&base, &id, &checksum, &drafts, false)
            .unwrap_err()
            .contains("链接"));
        assert!(!base.join("restores").exists());
        fs::remove_dir_all(base).unwrap();
    }
    #[test]
    fn reservation_survives_restart_and_reuses_the_same_operation_for_the_same_backup() {
        let base = base();
        let root = base.join("restores");
        let first = reserve_at(&root, "backup-one", "0123456789abcdef", RESTORE).unwrap();
        let reopened = reserve_at(
            &root,
            "backup-one",
            "0123456789abcdef",
            "ffffffffffffffffffffffffffffffff",
        )
        .unwrap();
        assert_eq!(first, reopened);
        assert!(reserve_at(&root, "../escape", "0123456789abcdef", RESTORE).is_err());
        assert_ne!(
            reserve_at(
                &root,
                "backup-two",
                "0123456789abcdef",
                "ffffffffffffffffffffffffffffffff"
            )
            .unwrap(),
            first
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn normalized_id_collisions_do_not_attach_missing_original_associations() {
        let base = base();
        let (id, _, mut drafts) = fixture(&base, &[1, 2, 3]);
        let dir = base.join("backups").join(&id);
        let mut manifest = crate::read_backup_manifest(&dir).unwrap();
        manifest.snapshot["todoItems"][0]["planId"] = serde_json::json!("legacy-plan-1");
        manifest.snapshot["planItems"][0]["id"] = serde_json::json!("旧计划");
        manifest.snapshot["planItems"][0]["tagIds"] = serde_json::json!(["legacy-tag-1"]);
        manifest.snapshot["planTags"][0]["id"] = serde_json::json!("旧标签");
        drafts[1].value = Some(manifest.snapshot["todoItems"][0].clone());
        drafts[2].record_id = "legacy-plan-1".into();
        drafts[2].value = Some(manifest.snapshot["planItems"][0].clone());
        drafts[2].value.as_mut().unwrap()["id"] = serde_json::json!("legacy-plan-1");
        drafts[3].record_id = "legacy-tag-1".into();
        drafts[3].value = Some(manifest.snapshot["planTags"][0].clone());
        drafts[3].value.as_mut().unwrap()["id"] = serde_json::json!("legacy-tag-1");
        crate::write_synced(
            &dir.join("manifest.json"),
            &serde_json::to_vec(&manifest).unwrap(),
        )
        .unwrap();
        let checksums = crate::backup_checksums(&dir, &manifest).unwrap();
        crate::write_synced(
            &dir.join("checksums.json"),
            &serde_json::to_vec(&checksums).unwrap(),
        )
        .unwrap();
        let checksum = preview_at(&base.join("backups"), &id)
            .unwrap()
            .source_checksum;
        let mappings = serde_json::json!([{"kind":"plan","index":0,"from":"旧计划","to":"legacy-plan-1"},{"kind":"tag","index":0,"from":"旧标签","to":"legacy-tag-1"}]);
        let prepared = prepare_at(
            &base.join("backups"),
            &id,
            &checksum,
            RESTORE,
            &drafts,
            &mappings,
        )
        .unwrap();
        assert_eq!(prepared.detached_references, 2);
        assert!(prepared.records["todoItems"][0].get("planId").is_none());
        assert_eq!(
            prepared.records["planItems"][0]["tagIds"],
            serde_json::json!([])
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn a_receipt_cannot_hide_different_recovered_content_and_missing_originals_are_repaired_on_retry(
    ) {
        let base = base();
        let (id, checksum, drafts) = fixture(&base, &[1, 2, 3]);
        let queue = base.join("live/sync-journal/v1");
        initialize_live(&queue);
        let restored = run(&base, &id, &checksum, &drafts, true).unwrap();
        // Secondary recovery files can be reconstructed without importing any extra records.
        fs::remove_dir_all(&restored.recovery_path).unwrap();
        assert!(
            run(&base, &id, &checksum, &drafts, true)
                .unwrap()
                .already_imported
        );
        assert!(PathBuf::from(&restored.recovery_path)
            .join("restored-records.json")
            .exists());
        let batch = queue.join("batches/00000000/00000000000000000002.json");
        let mut forged: serde_json::Value =
            serde_json::from_slice(&fs::read(&batch).unwrap()).unwrap();
        forged["changes"][0]["value"]["body"] = serde_json::json!("不同内容");
        fs::write(&batch, serde_json::to_vec(&forged).unwrap()).unwrap();
        assert!(run(&base, &id, &checksum, &drafts, true)
            .unwrap_err()
            .contains("不一致"));
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn receipt_lookup_does_not_follow_batches_ignored_by_the_authoritative_replay() {
        let base = base();
        let (id, checksum, drafts) = fixture(&base, &[1, 2, 3]);
        let queue = base.join("live/sync-journal/v1");
        initialize_live(&queue);
        let prepared = prepare_at(
            &base.join("backups"),
            &id,
            &checksum,
            RESTORE,
            &drafts,
            &serde_json::json!([]),
        )
        .unwrap();
        let events=prepared.drafts.iter().enumerate().map(|(index,draft)|serde_json::json!({"version":1,"deviceId":"device-a","changeId":format!("device-a-{}",index+2),"sequence":index+2,"kind":draft.kind,"recordId":draft.record_id,"operation":"put","parents":[],"value":draft.value})).collect::<Vec<_>>();
        let fake = serde_json::json!({"version":1,"changes":events,"restoration":{"version":1,"restoreId":RESTORE,"backupId":id,"sourceChecksum":checksum,"recordCount":4}});
        let outside = base.join("fake.json");
        fs::write(&outside, serde_json::to_vec(&fake).unwrap()).unwrap();
        let group = queue.join("batches/00000000");
        fs::create_dir_all(&group).unwrap();
        std::os::unix::fs::symlink(&outside, group.join("00000000000000000002.json")).unwrap();
        assert!(run(&base, &id, &checksum, &drafts, true).is_err());
        assert_eq!(sync_queue::view_at(&queue).unwrap().sequence, 1);
        fs::remove_dir_all(base).unwrap();
    }
    #[test]
    fn an_explicit_new_recovery_gets_new_copies_while_restart_and_retries_reuse_it() {
        let base = base();
        let (id, checksum, drafts) = fixture(&base, &[1, 2, 3]);
        let queue = base.join("live/sync-journal/v1");
        initialize_live(&queue);
        let recoveries = base.join("restores");
        assert_eq!(
            reserve_operation_at(&recoveries, &id, &checksum, RESTORE, false).unwrap(),
            RESTORE
        );
        run(&base, &id, &checksum, &drafts, true).unwrap();
        let second = "ffffffffffffffffffffffffffffffff";
        assert_eq!(
            reserve_operation_at(&recoveries, &id, &checksum, second, true).unwrap(),
            second
        );
        assert_eq!(
            reserve_operation_at(&recoveries, &id, &checksum, second, true).unwrap(),
            second
        );
        assert_eq!(
            reserve_operation_at(
                &recoveries,
                &id,
                &checksum,
                "11111111111111111111111111111111",
                false
            )
            .unwrap(),
            second
        );
        let imported = restore_at(
            &base.join("backups"),
            &recoveries,
            &queue,
            &base.join("live/photos/v1"),
            &SyncQueueState::default(),
            &id,
            &checksum,
            second,
            &drafts,
            &serde_json::json!([]),
            true,
        )
        .unwrap();
        assert_eq!(imported.sequence, 9);
        let view = sync_queue::view_at(&queue).unwrap();
        assert_ne!(view.changes[1]["recordId"], view.changes[5]["recordId"]);
        assert_eq!(
            view.changes[1]["value"]["body"],
            view.changes[5]["value"]["body"]
        );
        assert_eq!(
            reservations_at(&recoveries.join("operations").join(&id), &id, &checksum)
                .unwrap()
                .len(),
            2
        );
        fs::remove_dir_all(base).unwrap();
    }
}
