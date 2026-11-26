//! Discover immutable remote event paths with bounded WebDAV listings, then
//! publish one fully validated remote generation into the native journal.
use crate::remote_journal;
use crate::sync_queue::{self, SyncQueueState};
use crate::webdav_upload::{CurlDav, Dav};
use std::collections::{HashMap, HashSet};
use tauri::{AppHandle, Manager};

const EVENTS: &str = "MemosDesktop/v1/events/";
const PROPFIND: &[u8] = b"<?xml version=\"1.0\"?><d:propfind xmlns:d=\"DAV:\"><d:prop><d:resourcetype/></d:prop></d:propfind>";
const MAX_CHILDREN: usize = 750;

fn xml_hrefs(xml: &[u8]) -> Result<Vec<String>, String> {
    let source = std::str::from_utf8(xml).map_err(|_| "WebDAV 目录响应不是 UTF-8")?;
    let mut found = Vec::new();
    let mut offset = 0;
    while let Some(start) = source[offset..].find('<') {
        let open = offset + start;
        let end = source[open..]
            .find('>')
            .map(|value| open + value)
            .ok_or("WebDAV XML 不完整")?;
        let token = source[open + 1..end].trim();
        let tag = token.split_whitespace().next().unwrap_or("");
        if !tag.starts_with('/') && tag.rsplit(':').next() == Some("href") {
            let close = format!("</{tag}>");
            let finish = source[end + 1..]
                .find(&close)
                .map(|value| end + 1 + value)
                .ok_or("WebDAV href 未闭合")?;
            found.push(source[end + 1..finish].trim().to_string());
            offset = finish + close.len();
        } else {
            offset = end + 1;
        }
    }
    if found.is_empty() {
        return Err("WebDAV 目录没有 href，无法确认列表完整".into());
    }
    Ok(found)
}

fn decode_href(raw: &str) -> Result<String, String> {
    let xml = raw
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"");
    if xml.contains('&') || xml.contains('?') || xml.contains('#') {
        return Err("WebDAV href 含有不支持的转义或参数".into());
    }
    let path = if xml.starts_with("https://") || xml.starts_with("http://") {
        xml.find("/dav/")
            .map(|index| &xml[index + 5..])
            .ok_or("WebDAV href 不在服务目录")?
    } else {
        xml.strip_prefix("/dav/")
            .unwrap_or(xml.trim_start_matches('/'))
    };
    let mut bytes = Vec::new();
    let source = path.as_bytes();
    let mut index = 0;
    while index < source.len() {
        if source[index] == b'%' {
            if index + 2 >= source.len() {
                return Err("WebDAV href 百分号转义不完整".into());
            }
            let digit = |byte: u8| (byte as char).to_digit(16).map(|value| value as u8);
            bytes.push(
                digit(source[index + 1]).ok_or("WebDAV href 转义无效")? * 16
                    + digit(source[index + 2]).ok_or("WebDAV href 转义无效")?,
            );
            index += 3;
        } else {
            bytes.push(source[index]);
            index += 1;
        }
    }
    let decoded = String::from_utf8(bytes).map_err(|_| "WebDAV href 路径不是 UTF-8")?;
    if decoded.contains("..")
        || !decoded
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"/_-.".contains(&byte))
    {
        return Err("WebDAV href 路径无效".into());
    }
    Ok(decoded)
}

fn list_children(
    client: &mut impl Dav,
    directory: &str,
    missing_ok: bool,
) -> Result<Option<Vec<String>>, String> {
    let response = client.request("PROPFIND", directory, Some(PROPFIND), false)?;
    if response.status == 404 && missing_ok {
        return Ok(None);
    }
    if response.status != 207 {
        return Err(format!("WebDAV 目录查询失败：HTTP {}", response.status));
    }
    let mut names = HashSet::new();
    for href in xml_hrefs(&response.body)? {
        let path = decode_href(&href)?;
        if path.trim_end_matches('/') == directory.trim_end_matches('/') {
            continue;
        }
        let rest = path
            .strip_prefix(directory)
            .ok_or("WebDAV 目录返回了范围外的项目")?;
        let name = rest.trim_end_matches('/');
        if name.is_empty() || name.contains('/') {
            return Err("WebDAV 目录返回了非直属项目".into());
        }
        names.insert(name.to_string());
    }
    if names.len() >= MAX_CHILDREN - 1 {
        return Err("WebDAV 目录可能超过服务端单次列表上限，已停止扫描".into());
    }
    let mut result: Vec<_> = names.into_iter().collect();
    result.sort();
    Ok(Some(result))
}

fn remote_head(
    client: &mut impl Dav,
    device_dir: &str,
    device: &str,
) -> Result<Option<u64>, String> {
    let heads_dir = format!("{device_dir}heads/");
    let Some(groups) = list_children(client, &heads_dir, true)? else {
        return Ok(None);
    };
    let mut latest = None;
    for group in groups {
        if group.len() != 8 || !group.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err("WebDAV 提交标记分组无效".into());
        }
        let group_number = group
            .parse::<u64>()
            .map_err(|_| "WebDAV 提交标记分组无效")?;
        let group_dir = format!("{heads_dir}{group}/");
        let files = list_children(client, &group_dir, false)?.ok_or("WebDAV 提交标记目录缺失")?;
        for file in files {
            let sequence = file
                .strip_prefix("commit-")
                .and_then(|value| value.strip_suffix(".json"))
                .filter(|value| {
                    value.len() == 20 && value.bytes().all(|byte| byte.is_ascii_digit())
                })
                .and_then(|value| value.parse::<u64>().ok())
                .filter(|sequence| {
                    *sequence > 0 && (*sequence - 1) / 500 == group_number && *sequence <= 100_000
                })
                .ok_or("WebDAV 提交标记文件名无效")?;
            if latest.map_or(true, |current| sequence > current) {
                latest = Some(sequence);
            }
        }
    }
    let Some(highest) = latest else {
        return Ok(None);
    };
    let path = format!(
        "{heads_dir}{:08}/commit-{highest:020}.json",
        (highest - 1) / 500
    );
    let response = client.request("GET", &path, None, false)?;
    if response.status != 200 {
        return Err(format!("WebDAV 提交标记下载失败：HTTP {}", response.status));
    }
    let marker: serde_json::Value = serde_json::from_slice(&response.body)
        .map_err(|_| "WebDAV 提交标记不是有效 JSON".to_string())?;
    if marker["version"] != 1 || marker["deviceId"] != device || marker["sequence"] != highest {
        return Err("WebDAV 提交标记内容与路径不一致".into());
    }
    Ok(Some(highest))
}

fn download_at(
    client: &mut impl Dav,
    local_device: &str,
) -> Result<Option<Vec<serde_json::Value>>, String> {
    let Some(devices) = list_children(client, EVENTS, true)? else {
        return Ok(None);
    };
    let mut events = Vec::new();
    for device in devices {
        if device == local_device {
            continue;
        }
        if device.len() > 64
            || device.is_empty()
            || !device
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        {
            return Err("WebDAV 设备目录名称无效".into());
        }
        let device_dir = format!("{EVENTS}{device}/");
        let groups = list_children(client, &device_dir, false)?.ok_or("WebDAV 设备目录缺失")?;
        let Some(highest) = remote_head(client, &device_dir, &device)? else {
            continue;
        };
        let mut count = 0u64;
        for group in groups {
            if group == "heads" {
                continue;
            }
            if group.len() != 8 || !group.bytes().all(|byte| byte.is_ascii_digit()) {
                return Err("WebDAV 序号段目录无效".into());
            }
            let group_number = group.parse::<u64>().map_err(|_| "WebDAV 序号段无效")?;
            if group_number > (highest - 1) / 500 {
                continue;
            }
            let group_dir = format!("{device_dir}{group}/");
            let files = list_children(client, &group_dir, false)?.ok_or("WebDAV 序号段缺失")?;
            for file in files {
                let sequence = file
                    .get(..20)
                    .and_then(|value| value.parse::<u64>().ok())
                    .filter(|number| *number > 0 && (*number - 1) / 500 == group_number)
                    .ok_or("WebDAV 事件文件序号无效")?;
                if file != format!("{sequence:020}-{device}-{sequence}.json") {
                    return Err("WebDAV 事件文件名称无效".into());
                }
                if sequence > highest {
                    continue;
                }
                let response = client.request("GET", &format!("{group_dir}{file}"), None, false)?;
                if response.status != 200 {
                    return Err(format!("WebDAV 事件下载失败：HTTP {}", response.status));
                }
                let event: serde_json::Value = serde_json::from_slice(&response.body)
                    .map_err(|_| "WebDAV 事件内容不是有效 JSON".to_string())?;
                if remote_journal::validate_event(&event)? != (device.clone(), sequence) {
                    return Err("WebDAV 事件文件与内容不一致".into());
                }
                events.push(event);
                count += 1;
                if events.len() > 100_000 {
                    return Err("WebDAV 事件数量超出当前版本上限".into());
                }
            }
        }
        if count != highest {
            return Err("WebDAV 已提交的设备事件序号缺页".into());
        }
    }
    Ok(Some(events))
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullReport {
    imported: usize,
    total_remote: usize,
    memo_ids: Vec<String>,
}

#[tauri::command]
pub async fn pull_webdav_changes(
    app: AppHandle,
    username: Option<String>,
    app_password: Option<String>,
) -> Result<PullReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let credentials = crate::webdav_credentials::resolve(&app, username, app_password)?;
        let queue = sync_queue::queue_root(&app)?;
        if !sync_queue::view_at(&queue)?.initialized {
            return Err("本地记录日志尚未完成迁移".into());
        }
        let local_device = sync_queue::local_device_id_at(&queue)?.ok_or("本地设备 ID 缺失")?;
        let mut client = CurlDav::new(&credentials.username, &credentials.app_password, &queue)?;
        let old = remote_journal::committed_events_at(&queue)?;
        let Some(downloaded) = download_at(&mut client, &local_device)? else {
            if old.is_empty() {
                return Ok(PullReport {
                    imported: 0,
                    total_remote: 0,
                    memo_ids: vec![],
                });
            }
            return Err("云端事件目录缺失，保留本机已下载记录".into());
        };
        let by_id: HashMap<_, _> = downloaded
            .iter()
            .map(|event| (event["changeId"].as_str().unwrap(), event))
            .collect();
        for previous in &old {
            if by_id
                .get(previous["changeId"].as_str().unwrap())
                .map_or(true, |event| **event != *previous)
            {
                return Err("云端列表缺少已下载事件或内容已变化，保留本机记录".into());
            }
        }
        let previous_ids: HashSet<_> = old
            .iter()
            .filter_map(|event| event["changeId"].as_str())
            .collect();
        let memo_ids: HashSet<_> = downloaded
            .iter()
            .filter(|event| {
                event["kind"] == "memo"
                    && !previous_ids.contains(event["changeId"].as_str().unwrap_or(""))
            })
            .filter_map(|event| event["recordId"].as_str().map(str::to_string))
            .collect();
        let mut memo_ids: Vec<_> = memo_ids.into_iter().collect();
        memo_ids.sort();
        let photos = crate::photo_store::photo_root(&app)?;
        let mut seen = HashSet::new();
        for event in &downloaded {
            if matches!(event["kind"].as_str(), Some("plan" | "memo")) && event["operation"] == "put" {
                if event["kind"] == "plan" || event["value"].get("photoIds").is_some() {
                    for id in event["value"]["photoIds"]
                        .as_array()
                        .ok_or("照片列表无效")?
                    {
                        let id = id.as_str().ok_or("照片 ID 无效")?;
                        if seen.insert(id.to_string()) {
                            crate::webdav_photos::download_original(&mut client, &photos, id)?;
                        }
                    }
                }
            }
        }
        let total_remote = downloaded.len();
        let state = app.state::<SyncQueueState>();
        let imported =
            remote_journal::publish_at(&queue, &state, downloaded, Some(&photos), || {
                Ok(sync_queue::queue_root(&app)? == queue)
            })?;
        Ok(PullReport {
            imported,
            total_remote,
            memo_ids,
        })
    })
    .await
    .map_err(|error| format!("WebDAV 下载任务异常: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync_queue::SyncDraft;
    use crate::webdav_upload::{upload_at, Response};
    use std::collections::{BTreeSet, HashMap, HashSet};
    use std::fs;
    use std::path::PathBuf;

    #[derive(Default)]
    struct MemoryDav {
        directories: HashSet<String>,
        files: HashMap<String, Vec<u8>>,
        puts: usize,
    }

    impl Dav for MemoryDav {
        fn request(
            &mut self,
            method: &str,
            path: &str,
            body: Option<&[u8]>,
            create_only: bool,
        ) -> Result<Response, String> {
            match method {
                "MKCOL" => {
                    let created = self.directories.insert(path.into());
                    Ok(Response {
                        status: if created { 201 } else { 405 },
                        body: vec![],
                    })
                }
                "PUT" => {
                    if create_only && self.files.contains_key(path) {
                        return Ok(Response {
                            status: 412,
                            body: vec![],
                        });
                    }
                    self.puts += 1;
                    self.files.insert(path.into(), body.unwrap().to_vec());
                    Ok(Response {
                        status: 201,
                        body: vec![],
                    })
                }
                "GET" => Ok(match self.files.get(path) {
                    Some(value) => Response {
                        status: 200,
                        body: value.clone(),
                    },
                    None => Response {
                        status: 404,
                        body: vec![],
                    },
                }),
                "PROPFIND" => {
                    if !self.directories.contains(path) {
                        return Ok(Response {
                            status: 404,
                            body: vec![],
                        });
                    }
                    let mut hrefs = BTreeSet::from([path.to_string()]);
                    for candidate in self.directories.iter().chain(self.files.keys()) {
                        let Some(rest) = candidate.strip_prefix(path) else {
                            continue;
                        };
                        if rest.is_empty() {
                            continue;
                        }
                        let child = rest
                            .split_once('/')
                            .map_or(rest.to_string(), |(first, _)| format!("{first}/"));
                        hrefs.insert(format!("{path}{child}"));
                    }
                    let xml = format!(
                        "<d:multistatus xmlns:d=\"DAV:\">{}</d:multistatus>",
                        hrefs
                            .into_iter()
                            .map(|href| format!(
                                "<d:response><d:href>/dav/{href}</d:href></d:response>"
                            ))
                            .collect::<String>()
                    );
                    Ok(Response {
                        status: 207,
                        body: xml.into_bytes(),
                    })
                }
                _ => unreachable!(),
            }
        }
    }

    fn journal(name: &str, device: &str, with_tag: bool) -> (PathBuf, SyncQueueState) {
        let root = std::env::temp_dir().join(format!(
            "memos-webdav-roundtrip-{name}-{}",
            std::process::id()
        ));
        let state = SyncQueueState::default();
        let tag = serde_json::json!({"id":"tag-one","name":"跨设备","hue":210});
        let records = serde_json::json!({"savedMemos":[],"todoItems":[],"planItems":[],
            "planTags":if with_tag {vec![tag.clone()]} else {vec![]}});
        let drafts = if with_tag {
            vec![SyncDraft {
                kind: "tag".into(),
                record_id: "tag-one".into(),
                parents: vec![],
                operation: "put".into(),
                value: Some(tag),
            }]
        } else {
            vec![]
        };
        sync_queue::initialize_at(
            &root,
            &state,
            device,
            "backup-test",
            records,
            drafts,
            serde_json::json!([]),
        )
        .unwrap();
        (root, state)
    }

    #[test]
    fn text_event_roundtrip_moves_from_one_native_journal_to_another() {
        let (first, first_state) = journal("first", "device-a", true);
        let (second, second_state) = journal("second", "device-b", false);
        let mut cloud = MemoryDav::default();
        upload_at(&first, &first_state, &mut cloud, None, || Ok(true)).unwrap();
        assert!(sync_queue::pending_at(&first).unwrap().is_empty());
        let head = cloud
            .files
            .keys()
            .find(|path| path.contains("/heads/"))
            .unwrap()
            .clone();
        let marker = cloud.files.remove(&head).unwrap();
        assert!(download_at(&mut cloud, "device-b")
            .unwrap()
            .unwrap()
            .is_empty());
        cloud.files.insert(head, marker);
        let downloaded = download_at(&mut cloud, "device-b").unwrap().unwrap();
        assert_eq!(
            remote_journal::publish_at(&second, &second_state, downloaded, None, || Ok(true))
                .unwrap(),
            1
        );
        let view = sync_queue::view_at(&second).unwrap();
        assert_eq!(view.sequence, 0);
        assert_eq!(view.changes.len(), 1);
        assert_eq!(view.changes[0]["value"]["name"], "跨设备");
        let downloaded = download_at(&mut cloud, "device-b").unwrap().unwrap();
        assert_eq!(
            remote_journal::publish_at(&second, &second_state, downloaded, None, || Ok(true))
                .unwrap(),
            0
        );
        assert_eq!(cloud.puts, 2);
        fs::remove_dir_all(first).unwrap();
        fs::remove_dir_all(second).unwrap();
    }

    #[test]
    fn plan_original_arrives_before_remote_event_becomes_visible() {
        let first =
            std::env::temp_dir().join(format!("memos-webdav-photo-first-{}", std::process::id()));
        let second =
            std::env::temp_dir().join(format!("memos-webdav-photo-second-{}", std::process::id()));
        let first_photos = first.with_extension("photos");
        let second_photos = second.with_extension("photos");
        let source_state = SyncQueueState::default();
        let target_state = SyncQueueState::default();
        let plan = serde_json::json!({"id":"plan-one","title":"出行","note":"","reflection":"",
            "companion":"solo","completed":false,"photoIds":["photo-one"],"tagIds":[],
            "createdAt":"2026-09-30T00:00:00Z","updatedAt":"2026-09-30T00:00:00Z"});
        sync_queue::initialize_at(
            &first,
            &source_state,
            "device-a",
            "backup-test",
            serde_json::json!({"savedMemos":[],"todoItems":[],"planItems":[plan],"planTags":[]}),
            vec![SyncDraft {
                kind: "plan".into(),
                record_id: "plan-one".into(),
                parents: vec![],
                operation: "put".into(),
                value: Some(plan),
            }],
            serde_json::json!([]),
        )
        .unwrap();
        sync_queue::initialize_at(
            &second,
            &target_state,
            "device-b",
            "backup-test",
            serde_json::json!({"savedMemos":[],"todoItems":[],"planItems":[],"planTags":[]}),
            vec![],
            serde_json::json!([]),
        )
        .unwrap();
        for root in [&first_photos, &second_photos] {
            crate::photo_store::seal_recovery_at(
                root,
                "backup-test",
                "00112233445566778899aabbccddeeff",
            )
            .unwrap();
        }
        let bytes = vec![42u8; 700 * 1024];
        let checksum = bytes.iter().fold(0xcbf29ce484222325_u64, |hash, byte| {
            (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
        });
        let photo = crate::photo_store::PhotoInfo {
            id: "photo-one".into(),
            size: bytes.len() as u64,
            mime_type: "image/png".into(),
            checksum: format!("{checksum:016x}"),
        };
        crate::photo_store::import_remote_original_at(&first_photos, &photo, &bytes).unwrap();
        let mut cloud = MemoryDav::default();
        upload_at(
            &first,
            &source_state,
            &mut cloud,
            Some(&first_photos),
            || Ok(true),
        )
        .unwrap();
        let downloaded = download_at(&mut cloud, "device-b").unwrap().unwrap();
        assert!(remote_journal::publish_at(
            &second,
            &target_state,
            downloaded.clone(),
            Some(&second_photos),
            || Ok(true)
        )
        .is_err());
        assert_eq!(sync_queue::view_at(&second).unwrap().changes.len(), 0);
        crate::webdav_photos::download_original(&mut cloud, &second_photos, "photo-one").unwrap();
        assert_eq!(
            remote_journal::publish_at(
                &second,
                &target_state,
                downloaded,
                Some(&second_photos),
                || Ok(true)
            )
            .unwrap(),
            1
        );
        assert_eq!(
            sync_queue::view_at(&second).unwrap().changes[0]["value"]["title"],
            "出行"
        );
        assert_eq!(
            crate::photo_store::original_bytes_at(&second_photos, "photo-one")
                .unwrap()
                .1,
            bytes
        );
        for path in [&first, &second, &first_photos, &second_photos] {
            fs::remove_dir_all(path).unwrap();
        }
    }
}
