//! Remote events are staged as immutable files. A single immutable marker makes a
//! complete, validated generation visible to every record view.
use crate::photo_store::{self, regular, sync_dir};
use crate::sync_queue::{self, SyncDraft, SyncQueueState};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

const MAX_REMOTE_EVENTS: u64 = 100_000;

#[derive(Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommitMarker {
    version: u8,
    generation: u64,
    devices: BTreeMap<String, u64>,
}

fn root(queue: &Path) -> PathBuf {
    queue.join("remote/v1")
}
fn event_path(queue: &Path, device: &str, sequence: u64) -> PathBuf {
    root(queue)
        .join("events")
        .join(device)
        .join(format!("{:08}", (sequence - 1) / 500))
        .join(format!("{sequence:020}.json"))
}
fn marker_path(queue: &Path, generation: u64) -> PathBuf {
    root(queue)
        .join("markers")
        .join(format!("commit-{generation:020}.json"))
}
fn safe_device(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}
fn present(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}
fn owned_child(parent: &Path, child: &Path) -> Result<(), String> {
    regular(parent, true)?;
    if present(child)? {
        return regular(child, true);
    }
    match fs::create_dir(child) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(error.to_string()),
    }
    regular(child, true)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(child, fs::Permissions::from_mode(0o700))
            .map_err(|error| error.to_string())?;
    }
    sync_dir(parent)
}

fn latest_marker(queue: &Path) -> Result<Option<CommitMarker>, String> {
    let remote = root(queue);
    if !present(&queue.join("remote"))? {
        return Ok(None);
    }
    regular(&queue.join("remote"), true)?;
    if !present(&remote)? {
        return Ok(None);
    }
    regular(&remote, true)?;
    let markers = remote.join("markers");
    if !present(&markers)? {
        return Ok(None);
    }
    regular(&markers, true)?;
    let mut found = Vec::new();
    for entry in fs::read_dir(markers).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with("commit-") || !name.ends_with(".json") {
            continue;
        }
        let number = name
            .strip_prefix("commit-")
            .and_then(|value| value.strip_suffix(".json"))
            .filter(|value| value.len() == 20 && value.bytes().all(|byte| byte.is_ascii_digit()))
            .and_then(|value| value.parse::<u64>().ok())
            .ok_or("远端提交标记名称无效")?;
        regular(&entry.path(), false)?;
        let marker: CommitMarker =
            serde_json::from_slice(&fs::read(entry.path()).map_err(|error| error.to_string())?)
                .map_err(|error| format!("远端提交标记损坏: {error}"))?;
        if number == 0
            || marker.version != 1
            || marker.generation != number
            || marker.devices.is_empty()
            || marker
                .devices
                .iter()
                .any(|(device, sequence)| !safe_device(device) || *sequence == 0)
            || marker
                .devices
                .values()
                .try_fold(0u64, |total, sequence| total.checked_add(*sequence))
                .map_or(true, |total| total > MAX_REMOTE_EVENTS)
        {
            return Err("远端提交标记字段无效".into());
        }
        found.push(marker);
    }
    found.sort_by_key(|marker| marker.generation);
    if found
        .iter()
        .enumerate()
        .any(|(index, marker)| marker.generation != index as u64 + 1)
    {
        return Err("远端提交标记序号缺失".into());
    }
    Ok(found.pop())
}

pub(crate) fn validate_event(event: &serde_json::Value) -> Result<(String, u64), String> {
    let device = event["deviceId"].as_str().ok_or("远端设备 ID 缺失")?;
    let sequence = event["sequence"].as_u64().ok_or("远端序号缺失")?;
    if !safe_device(device)
        || sequence == 0
        || sequence > 9_007_199_254_740_991
        || event["version"] != 1
        || event["changeId"] != format!("{device}-{sequence}")
    {
        return Err("远端变更身份无效".into());
    }
    let draft: SyncDraft =
        serde_json::from_value(event.clone()).map_err(|error| error.to_string())?;
    sync_queue::validate_draft(&draft)?;
    Ok((device.into(), sequence))
}

fn check_remote_photos(event: &serde_json::Value, photo_root: Option<&Path>) -> Result<(), String> {
    if matches!(event["kind"].as_str(), Some("plan" | "memo")) && event["operation"] == "put" {
        if event["kind"] == "plan" || event["value"].get("photoIds").is_some() {
            for id in event["value"]["photoIds"]
                .as_array()
                .ok_or("照片列表无效")?
            {
                let root = photo_root.ok_or("远端记录的原图尚未下载")?;
                photo_store::original_bytes_at(root, id.as_str().ok_or("照片 ID 无效")?)?;
            }
        }
    }
    Ok(())
}

pub(crate) fn validate_graph(events: &[serde_json::Value]) -> Result<(), String> {
    let mut by_id = HashMap::new();
    let mut sequences: HashMap<String, HashSet<u64>> = HashMap::new();
    for event in events {
        let (device, sequence) = validate_event(event)?;
        let id = event["changeId"]
            .as_str()
            .ok_or("变更 ID 缺失")?
            .to_string();
        if by_id.insert(id, event).is_some()
            || !sequences.entry(device).or_default().insert(sequence)
        {
            return Err("远端变更 ID 或设备序号重复".into());
        }
    }
    for numbers in sequences.values() {
        if numbers.iter().copied().max() != Some(numbers.len() as u64) {
            return Err("远端设备序号缺页".into());
        }
    }
    let mut indegrees = HashMap::new();
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for event in events {
        let id = event["changeId"].as_str().ok_or("变更 ID 缺失")?;
        let parents = event["parents"].as_array().ok_or("父版本无效")?;
        indegrees.insert(id, parents.len());
        for parent in parents {
            let parent_id = parent.as_str().ok_or("父版本无效")?;
            let previous = by_id.get(parent_id).ok_or("远端变更缺少父版本")?;
            if previous["kind"] != event["kind"] || previous["recordId"] != event["recordId"] {
                return Err("远端变更引用了其他记录的父版本".into());
            }
            children.entry(parent_id).or_default().push(id);
        }
    }
    let mut ready: Vec<_> = indegrees
        .iter()
        .filter(|(_, count)| **count == 0)
        .map(|(id, _)| *id)
        .collect();
    let mut visited = 0;
    while let Some(id) = ready.pop() {
        visited += 1;
        for child in children.get(id).into_iter().flatten() {
            let count = indegrees.get_mut(child).ok_or("远端变更父版本无效")?;
            *count -= 1;
            if *count == 0 {
                ready.push(child);
            }
        }
    }
    if visited != events.len() {
        return Err("远端变更形成循环".into());
    }
    Ok(())
}

pub(crate) fn committed_events_at(queue: &Path) -> Result<Vec<serde_json::Value>, String> {
    let Some(marker) = latest_marker(queue)? else {
        return Ok(Vec::new());
    };
    let local_device = sync_queue::local_device_id_at(queue)?.ok_or("本地设备 ID 缺失")?;
    if marker.devices.contains_key(&local_device) {
        return Err("远端提交混入本机设备事件".into());
    }
    let mut events = Vec::new();
    for (device, highest) in marker.devices {
        for sequence in 1..=highest {
            let path = event_path(queue, &device, sequence);
            regular(path.parent().ok_or("远端事件目录无效")?, true)?;
            regular(&path, false)?;
            let event: serde_json::Value =
                serde_json::from_slice(&fs::read(path).map_err(|error| error.to_string())?)
                    .map_err(|error| format!("远端变更文件损坏: {error}"))?;
            if validate_event(&event)? != (device.clone(), sequence) {
                return Err("远端变更路径与内容不一致".into());
            }
            events.push(event);
        }
    }
    let mut combined = sync_queue::local_changes_at(queue)?;
    combined.extend(events.iter().cloned());
    validate_graph(&combined)?;
    Ok(events)
}

pub(crate) fn publish_at(
    queue: &Path,
    state: &SyncQueueState,
    downloaded: Vec<serde_json::Value>,
    photo_root: Option<&Path>,
    same_active_root: impl FnOnce() -> Result<bool, String>,
) -> Result<usize, String> {
    let _guard = state.0.lock().map_err(|error| error.to_string())?;
    if !same_active_root()? {
        return Err("下载期间活动记录目录已切换，请重新同步".into());
    }
    let local_device = sync_queue::local_device_id_at(queue)?.ok_or("本地设备 ID 缺失")?;
    let old = committed_events_at(queue)?;
    let mut by_id: HashMap<String, serde_json::Value> = old
        .iter()
        .map(|event| (event["changeId"].as_str().unwrap().into(), event.clone()))
        .collect();
    for event in downloaded {
        let (device, _) = validate_event(&event)?;
        check_remote_photos(&event, photo_root)?;
        if device == local_device {
            return Err("下载结果包含本机设备事件".into());
        }
        let id = event["changeId"]
            .as_str()
            .ok_or("变更 ID 缺失")?
            .to_string();
        if let Some(previous) = by_id.get(&id) {
            if previous != &event {
                return Err("同一远端变更 ID 的内容不同".into());
            }
        } else {
            by_id.insert(id, event);
        }
    }
    let added = by_id.len() - old.len();
    if added == 0 {
        return Ok(0);
    }
    if by_id.len() as u64 > MAX_REMOTE_EVENTS {
        return Err("远端变更数量超出当前版本上限".into());
    }
    let mut all = sync_queue::local_changes_at(queue)?;
    all.extend(by_id.values().cloned());
    validate_graph(&all)?;
    owned_child(queue, &queue.join("remote"))?;
    owned_child(&queue.join("remote"), &root(queue))?;
    owned_child(&root(queue), &root(queue).join("events"))?;
    let mut devices = BTreeMap::new();
    for event in by_id.values() {
        let (device, sequence) = validate_event(event)?;
        devices
            .entry(device)
            .and_modify(|highest: &mut u64| *highest = (*highest).max(sequence))
            .or_insert(sequence);
    }
    for event in by_id.values() {
        let (device, sequence) = validate_event(event)?;
        let device_dir = root(queue).join("events").join(&device);
        owned_child(&root(queue).join("events"), &device_dir)?;
        let group = device_dir.join(format!("{:08}", (sequence - 1) / 500));
        owned_child(&device_dir, &group)?;
        let path = event_path(queue, &device, sequence);
        let bytes = serde_json::to_vec(event).map_err(|error| error.to_string())?;
        if present(&path)? {
            regular(&path, false)?;
            if fs::read(&path).map_err(|error| error.to_string())? != bytes {
                return Err("远端暂存事件与下载结果不同".into());
            }
        } else {
            sync_queue::write_atomic_new(&path, &bytes)?;
        }
    }
    let markers = root(queue).join("markers");
    owned_child(&root(queue), &markers)?;
    let generation = latest_marker(queue)?.map_or(1, |marker| marker.generation + 1);
    let marker = CommitMarker {
        version: 1,
        generation,
        devices,
    };
    sync_queue::write_atomic_new(
        &marker_path(queue, generation),
        &serde_json::to_vec(&marker).map_err(|error| error.to_string())?,
    )?;
    if committed_events_at(queue)?.len() != by_id.len() {
        return Err("远端事件提交读回不完整".into());
    }
    Ok(added)
}
