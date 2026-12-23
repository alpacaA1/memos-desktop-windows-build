use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};

use crate::sync_queue::{self, SyncDraft, SyncQueueState};

const DISCOVERY_FILENAME: &str = "local-api.json";
const MAX_REQUEST_BYTES: usize = 4 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const RESERVED_ROOT_FOLDERS: [&str; 3] = ["全部", "全部 Memo", "未分类"];

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveryInfo {
    pub version: u8,
    pub port: u16,
    pub token: String,
    pub pid: u32,
}

#[derive(serde::Deserialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct SearchRequest {
    query: Option<String>,
    source_url: Option<String>,
    folder: Option<String>,
    tag: Option<String>,
    limit: Option<usize>,
}

#[derive(serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct CreateMemoRequest {
    body: String,
    #[serde(default)]
    tags: Vec<String>,
    folder: Option<String>,
    source_title: Option<String>,
    source_url: Option<String>,
    pinned: Option<bool>,
}

#[derive(serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
struct ImportUrlRequest {
    url: String,
    #[serde(default)]
    include_images: bool,
}

#[derive(serde::Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct TaxonomyCount {
    name: String,
    count: usize,
}

#[derive(serde::Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct TaxonomyResponse {
    total_memos: usize,
    folders: Vec<TaxonomyCount>,
    tags: Vec<TaxonomyCount>,
}

#[derive(serde::Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct SearchMemoItem {
    id: String,
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    folder: Option<String>,
    tags: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source_url: Option<String>,
    saved_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    updated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pinned: Option<bool>,
    excerpt: String,
}

#[derive(serde::Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct SearchResponse {
    total: usize,
    memos: Vec<SearchMemoItem>,
}

#[derive(serde::Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
struct CreateMemoResponse {
    memo: serde_json::Value,
    sequence: u64,
}

fn discovery_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建应用数据目录失败: {e}"))?;
    Ok(dir.join(DISCOVERY_FILENAME))
}

fn generate_hex_bytes(len: usize) -> String {
    let mut bytes = vec![0u8; len];
    #[cfg(unix)]
    {
        if let Ok(mut file) = fs::File::open("/dev/urandom") {
            if file.read_exact(&mut bytes).is_ok() {
                return bytes.iter().map(|b| format!("{b:02x}")).collect();
            }
        }
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id() as u128;
    let mut seed = nanos ^ (pid.wrapping_mul(0x9e37_79b9_7f4a_7c15));
    for slot in &mut bytes {
        seed = seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        *slot = ((seed >> 56) & 0xff) as u8;
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        generate_hex_bytes(4)
    ));
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| format!("写入 local-api 临时文件失败: {e}"))?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| format!("写入 local-api 配置失败: {e}"))?;
    }
    #[cfg(not(unix))]
    {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("写入 local-api 临时文件失败: {e}"))?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| format!("写入 local-api 配置失败: {e}"))?;
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("发布 local-api 配置失败: {e}")
    })
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (lhs, rhs) in a.iter().zip(b.iter()) {
        diff |= lhs ^ rhs;
    }
    diff == 0
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = (if mp < 10 { mp + 3 } else { mp - 9 }) as u32;
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m, d)
}

fn format_utc_parts(unix_secs: u64) -> (i64, u32, u32, u32, u32, u32) {
    let days = (unix_secs / 86_400) as i64;
    let rem = unix_secs % 86_400;
    let hour = (rem / 3600) as u32;
    let min = ((rem % 3600) / 60) as u32;
    let sec = (rem % 60) as u32;
    let (year, month, day) = civil_from_days(days);
    (year, month, day, hour, min, sec)
}

fn format_utc_iso(unix_secs: u64) -> String {
    let (y, m, d, hh, mm, ss) = format_utc_parts(unix_secs);
    format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z")
}

fn format_memo_filename_stem(unix_secs: u64) -> String {
    let (y, m, d, hh, mm, ss) = format_utc_parts(unix_secs);
    format!("{y:04}-{m:02}-{d:02}-{hh:02}{mm:02}{ss:02}")
}

fn normalize_folder(raw: &str) -> Result<Option<String>, String> {
    let cleaned = raw.replace(['\\', '\0'], "");
    let parts: Vec<&str> = cleaned
        .split('/')
        .map(str::trim)
        .filter(|segment| !segment.is_empty() && *segment != "." && *segment != "..")
        .collect();
    if parts.is_empty() {
        return Ok(None);
    }
    let joined = parts.join("/");
    let root = parts[0];
    if RESERVED_ROOT_FOLDERS.contains(&joined.as_str()) || RESERVED_ROOT_FOLDERS.contains(&root) {
        return Err(format!("文件夹名称不能使用系统保留分组: {joined}"));
    }
    Ok(Some(joined))
}

fn normalize_tags(raw: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for tag in raw {
        let trimmed = tag.trim().trim_start_matches('#').trim();
        if trimmed.is_empty() {
            continue;
        }
        let key = trimmed.to_lowercase();
        if seen.insert(key) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn normalize_url_for_match(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let without_hash = trimmed.split('#').next().unwrap_or(trimmed);
    let (base, query) = match without_hash.split_once('?') {
        Some((b, q)) => (b, Some(q)),
        None => (without_hash, None),
    };
    let clean_base = base
        .trim_end_matches('/')
        .replace("https://www.rednote.com/discovery/item/", "https://www.xiaohongshu.com/explore/")
        .replace("https://www.xiaohongshu.com/discovery/item/", "https://www.xiaohongshu.com/explore/")
        .to_lowercase();
    let Some(query) = query else {
        return clean_base;
    };
    let mut kept: Vec<String> = query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .filter(|pair| {
            let key = pair.split('=').next().unwrap_or("").to_lowercase();
            !matches!(
                key.as_str(),
                "xsec_token"
                    | "xsec_source"
                    | "xhsshare"
                    | "appuid"
                    | "apptime"
                    | "share_from_user_hidden"
                    | "spm"
                    | "from"
                    | "isappinstalled"
            ) && !key.starts_with("utm_")
        })
        .map(|s| s.to_lowercase())
        .collect();
    kept.sort();
    if kept.is_empty() {
        clean_base
    } else {
        format!("{clean_base}?{}", kept.join("&"))
    }
}

fn active_memos(changes: &[serde_json::Value]) -> Result<Vec<serde_json::Value>, String> {
    let heads = sync_queue::memo_heads(changes, None)?;
    let mut by_record: HashMap<String, Vec<&serde_json::Value>> = HashMap::new();
    for head in heads {
        if let Some(id) = head["recordId"].as_str() {
            by_record.entry(id.to_string()).or_default().push(head);
        }
    }
    let mut memos = Vec::new();
    for (_id, mut record_heads) in by_record {
        record_heads.sort_by(|a, b| {
            let a_id = a["changeId"].as_str().unwrap_or("");
            let b_id = b["changeId"].as_str().unwrap_or("");
            a_id.cmp(b_id)
        });
        for head in record_heads {
            if head["operation"] == "put" {
                if let Some(value) = head.get("value") {
                    if value.is_object() {
                        memos.push(value.clone());
                        break;
                    }
                }
            }
        }
    }
    memos.sort_by(|a, b| {
        let a_ts = a["savedAt"].as_str().unwrap_or("");
        let b_ts = b["savedAt"].as_str().unwrap_or("");
        b_ts.cmp(a_ts)
    });
    Ok(memos)
}

fn taxonomy_at(root: &Path, state: &SyncQueueState) -> Result<TaxonomyResponse, String> {
    let _guard = state.0.lock().map_err(|e| e.to_string())?;
    let view = sync_queue::view_at(root)?;
    if !view.initialized {
        return Err("本地记录尚未完成初始化迁移，请先在桌面端打开一次 Memos".into());
    }
    let memos = active_memos(&view.changes)?;
    let mut folder_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut tag_counts: BTreeMap<String, usize> = BTreeMap::new();
    for memo in &memos {
        if let Some(folder) = memo["folder"].as_str().filter(|s| !s.trim().is_empty()) {
            *folder_counts.entry(folder.trim().to_string()).or_insert(0) += 1;
        }
        if let Some(tags) = memo["tags"].as_array() {
            for tag in tags.iter().filter_map(serde_json::Value::as_str) {
                let trimmed = tag.trim();
                if !trimmed.is_empty() {
                    *tag_counts.entry(trimmed.to_string()).or_insert(0) += 1;
                }
            }
        }
    }
    let mut folders: Vec<TaxonomyCount> = folder_counts
        .into_iter()
        .map(|(name, count)| TaxonomyCount { name, count })
        .collect();
    folders.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));

    let mut tags: Vec<TaxonomyCount> = tag_counts
        .into_iter()
        .map(|(name, count)| TaxonomyCount { name, count })
        .collect();
    tags.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.name.cmp(&b.name)));

    Ok(TaxonomyResponse {
        total_memos: memos.len(),
        folders,
        tags,
    })
}

fn excerpt(body: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut count = 0usize;
    for ch in body.chars() {
        if count >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
        count += 1;
    }
    out
}

fn search_memos_at(
    root: &Path,
    state: &SyncQueueState,
    req: SearchRequest,
) -> Result<SearchResponse, String> {
    let _guard = state.0.lock().map_err(|e| e.to_string())?;
    let view = sync_queue::view_at(root)?;
    if !view.initialized {
        return Err("本地记录尚未完成初始化迁移，请先在桌面端打开一次 Memos".into());
    }
    let memos = active_memos(&view.changes)?;
    let query_lower = req
        .query
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let target_url_raw = req
        .source_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let target_url_norm = target_url_raw.map(normalize_url_for_match);
    let target_folder = req
        .folder
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let target_tag = req
        .tag
        .as_deref()
        .map(|s| s.trim().trim_start_matches('#').trim())
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase);
    let limit = req.limit.unwrap_or(20).clamp(1, 100);

    let mut matched = Vec::new();
    for memo in memos {
        let memo_folder = memo["folder"].as_str().unwrap_or("");
        let memo_source_url = memo["sourceUrl"].as_str().unwrap_or("");
        let memo_source_title = memo["sourceTitle"].as_str().unwrap_or("");
        let memo_body = memo["body"].as_str().unwrap_or("");
        let memo_tags: Vec<String> = memo["tags"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(serde_json::Value::as_str)
                    .map(ToString::to_string)
                    .collect()
            })
            .unwrap_or_default();

        if let Some(ref norm_url) = target_url_norm {
            if memo_source_url.is_empty() {
                continue;
            }
            let raw_eq = target_url_raw.is_some_and(|raw| memo_source_url.trim() == raw);
            let norm_eq = !norm_url.is_empty() && normalize_url_for_match(memo_source_url) == *norm_url;
            if !raw_eq && !norm_eq {
                continue;
            }
        }
        if let Some(ref folder) = target_folder {
            let mf = memo_folder.to_lowercase();
            if mf != *folder && !mf.starts_with(&format!("{folder}/")) {
                continue;
            }
        }
        if let Some(ref tag) = target_tag {
            if !memo_tags.iter().any(|t| t.to_lowercase() == *tag) {
                continue;
            }
        }
        if let Some(ref q) = query_lower {
            let hit = memo_body.to_lowercase().contains(q)
                || memo_source_title.to_lowercase().contains(q)
                || memo_source_url.to_lowercase().contains(q)
                || memo_folder.to_lowercase().contains(q)
                || memo_tags.iter().any(|t| t.to_lowercase().contains(q));
            if !hit {
                continue;
            }
        }

        matched.push(SearchMemoItem {
            id: memo["id"].as_str().unwrap_or("").to_string(),
            path: memo["path"].as_str().unwrap_or("").to_string(),
            folder: memo["folder"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
            tags: memo_tags,
            source_title: memo["sourceTitle"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
            source_url: memo["sourceUrl"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(ToString::to_string),
            saved_at: memo["savedAt"].as_str().unwrap_or("").to_string(),
            updated_at: memo["updatedAt"].as_str().map(ToString::to_string),
            pinned: memo["pinned"].as_bool(),
            excerpt: excerpt(memo_body, 240),
        });
    }

    let total = matched.len();
    matched.truncate(limit);
    Ok(SearchResponse {
        total,
        memos: matched,
    })
}

fn create_memo_at(
    root: &Path,
    state: &SyncQueueState,
    req: CreateMemoRequest,
) -> Result<CreateMemoResponse, String> {
    let body = req.body.trim_end().to_string();
    if body.trim().is_empty() {
        return Err("Memo 正文不能为空".into());
    }
    let tags = normalize_tags(&req.tags);
    let folder = match req.folder.as_deref() {
        Some(raw) => normalize_folder(raw)?,
        None => None,
    };
    let source_title = req
        .source_title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let source_url = req
        .source_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let pinned = req.pinned.filter(|v| *v);

    for _attempt in 0..6 {
        let (expected_sequence, existing_paths, proposed_device_id) = {
            let _guard = state.0.lock().map_err(|e| e.to_string())?;
            let view = sync_queue::view_at(root)?;
            if !view.initialized {
                return Err("本地记录尚未完成初始化迁移，请先在桌面端打开一次 Memos".into());
            }
            let heads = sync_queue::memo_heads(&view.changes, None)?;
            let mut paths = HashSet::new();
            for head in heads {
                if head["operation"] == "put" {
                    if let Some(path) = head["value"]["path"].as_str() {
                        paths.insert(path.to_lowercase());
                    }
                }
            }
            let device_id = sync_queue::local_device_id_at(root)?
                .unwrap_or_else(|| format!("local-api-{}", generate_hex_bytes(8)));
            (view.sequence, paths, device_id)
        };

        let unix_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_secs();
        let now_iso = format_utc_iso(unix_secs);
        let stem = format_memo_filename_stem(unix_secs);
        let mut filename = format!("{stem}.md");
        let mut suffix = 2u32;
        while existing_paths.contains(&filename.to_lowercase()) {
            filename = format!("{stem}-{suffix}.md");
            suffix += 1;
        }

        let record_id = format!("mcp-{unix_secs}-{}", generate_hex_bytes(4));
        let mut value = serde_json::json!({
            "id": record_id,
            "path": filename,
            "body": body,
            "tags": tags,
            "savedAt": now_iso,
            "updatedAt": now_iso,
        });
        if let Some(obj) = value.as_object_mut() {
            if let Some(ref f) = folder {
                obj.insert("folder".into(), serde_json::Value::String(f.clone()));
            }
            if let Some(p) = pinned {
                obj.insert("pinned".into(), serde_json::Value::Bool(p));
            }
            if let Some(ref title) = source_title {
                obj.insert("sourceTitle".into(), serde_json::Value::String(title.clone()));
            }
            if let Some(ref url) = source_url {
                obj.insert("sourceUrl".into(), serde_json::Value::String(url.clone()));
            }
        }

        let draft = SyncDraft {
            kind: "memo".into(),
            record_id: record_id.clone(),
            parents: Vec::new(),
            operation: "put".into(),
            value: Some(value.clone()),
        };

        let commit = sync_queue::commit_at_checked(
            root,
            state,
            expected_sequence,
            &proposed_device_id,
            vec![draft],
            |_| Ok(()),
        )?;

        if commit.committed {
            return Ok(CreateMemoResponse {
                memo: value,
                sequence: commit.view.sequence,
            });
        }
    }

    Err("桌面端正在连续保存，请稍后重试".into())
}

struct ParsedHttpRequest {
    method: String,
    path: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn read_http_request(stream: &mut TcpStream) -> Result<ParsedHttpRequest, (u16, String)> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));

    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        if buffer.len() >= MAX_HEADER_BYTES {
            return Err((431, "请求头过大".into()));
        }
        let n = stream
            .read(&mut chunk)
            .map_err(|e| (400, format!("读取请求失败: {e}")))?;
        if n == 0 {
            return Err((400, "空请求".into()));
        }
        buffer.extend_from_slice(&chunk[..n]);
    };

    let header_str = std::str::from_utf8(&buffer[..header_end])
        .map_err(|_| (400, "请求头编码无效".into()))?;
    let mut lines = header_str.split("\r\n");
    let request_line = lines.next().ok_or((400, "缺少请求行".into()))?;
    let mut parts = request_line.split_whitespace();
    let method = parts
        .next()
        .ok_or((400, "缺少 HTTP 方法".into()))?
        .to_uppercase();
    let raw_target = parts.next().ok_or((400, "缺少请求路径".into()))?;
    let path = raw_target.split('?').next().unwrap_or(raw_target).to_string();

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let content_length: usize = match headers.get("content-length") {
        Some(raw) => raw
            .parse::<usize>()
            .map_err(|_| (400, "Content-Length 无效".into()))?,
        None => 0,
    };
    if content_length > MAX_REQUEST_BYTES {
        return Err((413, "请求体超过大小限制".into()));
    }

    let mut body = buffer[header_end + 4..].to_vec();
    while body.len() < content_length {
        let remaining = content_length - body.len();
        let to_read = remaining.min(chunk.len());
        let n = stream
            .read(&mut chunk[..to_read])
            .map_err(|e| (400, format!("读取请求体失败: {e}")))?;
        if n == 0 {
            return Err((400, "请求体不完整".into()));
        }
        body.extend_from_slice(&chunk[..n]);
    }
    body.truncate(content_length);

    Ok(ParsedHttpRequest {
        method,
        path,
        headers,
        body,
    })
}

fn write_json_response(stream: &mut TcpStream, status: u16, reason: &str, payload: &serde_json::Value) {
    let body = serde_json::to_vec(payload).unwrap_or_else(|_| b"{}".to_vec());
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes());
    let _ = stream.write_all(&body);
    let _ = stream.flush();
}

fn handle_connection(mut stream: TcpStream, app: &AppHandle, token: &str) {
    let req = match read_http_request(&mut stream) {
        Ok(r) => r,
        Err((status, msg)) => {
            write_json_response(
                &mut stream,
                status,
                "Bad Request",
                &serde_json::json!({ "error": msg }),
            );
            return;
        }
    };

    if req.headers.contains_key("origin") {
        write_json_response(
            &mut stream,
            403,
            "Forbidden",
            &serde_json::json!({ "error": "拒绝浏览器跨域访问" }),
        );
        return;
    }

    let auth_ok = req
        .headers
        .get("authorization")
        .and_then(|v| v.strip_prefix("Bearer "))
        .is_some_and(|presented| constant_time_eq(presented.as_bytes(), token.as_bytes()));
    if !auth_ok {
        write_json_response(
            &mut stream,
            401,
            "Unauthorized",
            &serde_json::json!({ "error": "无效的本地访问令牌" }),
        );
        return;
    }

    let state = app.state::<SyncQueueState>();
    let root = match sync_queue::queue_root(app) {
        Ok(r) => r,
        Err(err) => {
            write_json_response(
                &mut stream,
                500,
                "Internal Server Error",
                &serde_json::json!({ "error": err }),
            );
            return;
        }
    };

    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/health") => {
            write_json_response(
                &mut stream,
                200,
                "OK",
                &serde_json::json!({
                    "ok": true,
                    "version": env!("CARGO_PKG_VERSION"),
                    "pid": std::process::id(),
                }),
            );
        }
        ("GET", "/api/v1/taxonomy") => match taxonomy_at(&root, &state) {
            Ok(resp) => write_json_response(
                &mut stream,
                200,
                "OK",
                &serde_json::to_value(resp).unwrap_or_default(),
            ),
            Err(err) => write_json_response(
                &mut stream,
                500,
                "Internal Server Error",
                &serde_json::json!({ "error": err }),
            ),
        },
        ("POST", "/api/v1/memos/search") => {
            let parsed: SearchRequest = if req.body.is_empty() {
                SearchRequest::default()
            } else {
                match serde_json::from_slice(&req.body) {
                    Ok(v) => v,
                    Err(e) => {
                        write_json_response(
                            &mut stream,
                            400,
                            "Bad Request",
                            &serde_json::json!({ "error": format!("JSON 解析失败: {e}") }),
                        );
                        return;
                    }
                }
            };
            match search_memos_at(&root, &state, parsed) {
                Ok(resp) => write_json_response(
                    &mut stream,
                    200,
                    "OK",
                    &serde_json::to_value(resp).unwrap_or_default(),
                ),
                Err(err) => write_json_response(
                    &mut stream,
                    500,
                    "Internal Server Error",
                    &serde_json::json!({ "error": err }),
                ),
            }
        }
        ("POST", "/api/v1/memos") => {
            let parsed: CreateMemoRequest = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(e) => {
                    write_json_response(
                        &mut stream,
                        400,
                        "Bad Request",
                        &serde_json::json!({ "error": format!("JSON 解析失败: {e}") }),
                    );
                    return;
                }
            };
            match create_memo_at(&root, &state, parsed) {
                Ok(resp) => {
                    let payload = serde_json::to_value(&resp).unwrap_or_default();
                    let _ = app.emit("memos_external_memo_created", payload.clone());
                    write_json_response(&mut stream, 201, "Created", &payload);
                }
                Err(err) => {
                    let status = if err.contains("不能为空") || err.contains("保留分组") {
                        400
                    } else {
                        500
                    };
                    let reason = if status == 400 {
                        "Bad Request"
                    } else {
                        "Internal Server Error"
                    };
                    write_json_response(
                        &mut stream,
                        status,
                        reason,
                        &serde_json::json!({ "error": err }),
                    );
                }
            }
        }
        ("POST", "/api/v1/import-url") => {
            let parsed: ImportUrlRequest = match serde_json::from_slice(&req.body) {
                Ok(v) => v,
                Err(e) => {
                    write_json_response(
                        &mut stream,
                        400,
                        "Bad Request",
                        &serde_json::json!({ "error": format!("JSON 解析失败: {e}") }),
                    );
                    return;
                }
            };
            let _ = stream.set_write_timeout(Some(Duration::from_secs(90)));
            match tauri::async_runtime::block_on(crate::url_import::import_url_with_options(
                app.clone(),
                parsed.url,
                parsed.include_images,
            )) {
                Ok(result) => {
                    let mut payload = serde_json::json!({
                        "title": result.title,
                        "markdown": result.markdown,
                        "sourceUrl": result.source_url,
                        "imageCount": result.images.len(),
                    });
                    if let Some(author) = result.author {
                        payload["author"] = serde_json::Value::String(author);
                    }
                    write_json_response(&mut stream, 200, "OK", &payload);
                }
                Err(err) => {
                    let status = if err.contains("有效的 http") || err.contains("仅支持 http") {
                        400
                    } else {
                        502
                    };
                    let reason = if status == 400 {
                        "Bad Request"
                    } else {
                        "Bad Gateway"
                    };
                    write_json_response(
                        &mut stream,
                        status,
                        reason,
                        &serde_json::json!({ "error": err }),
                    );
                }
            }
        }
        _ => {
            write_json_response(
                &mut stream,
                404,
                "Not Found",
                &serde_json::json!({ "error": "接口不存在" }),
            );
        }
    }
}

pub fn init(app: &AppHandle) {
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(err) => {
            eprintln!("[memos-desktop] 启动本地 API 监听失败: {err}");
            return;
        }
    };
    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(err) => {
            eprintln!("[memos-desktop] 获取本地 API 端口失败: {err}");
            return;
        }
    };
    let token = generate_hex_bytes(32);
    let info = DiscoveryInfo {
        version: 1,
        port,
        token: token.clone(),
        pid: std::process::id(),
    };
    match discovery_path(app).and_then(|path| {
        let bytes = serde_json::to_vec_pretty(&info).map_err(|e| e.to_string())?;
        write_private_file(&path, &bytes)
    }) {
        Ok(()) => {}
        Err(err) => {
            eprintln!("[memos-desktop] 写入 local-api.json 失败: {err}");
            return;
        }
    }

    let app_handle = app.clone();
    let token = Arc::new(token);
    std::thread::spawn(move || {
        for incoming in listener.incoming() {
            let Ok(stream) = incoming else {
                continue;
            };
            let app = app_handle.clone();
            let token = Arc::clone(&token);
            std::thread::spawn(move || {
                handle_connection(stream, &app, &token);
            });
        }
    });
}

pub fn cleanup(app: &AppHandle) {
    let Ok(path) = discovery_path(app) else {
        return;
    };
    let Ok(bytes) = fs::read(&path) else {
        return;
    };
    if let Ok(info) = serde_json::from_slice::<DiscoveryInfo>(&bytes) {
        if info.pid == std::process::id() {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn temp_journal() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "memos-local-api-test-{}-{}",
            std::process::id(),
            TEST_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let state = SyncQueueState::default();
        let records = serde_json::json!({
            "savedMemos": [],
            "todoItems": [],
            "planItems": [],
            "planTags": [],
        });
        sync_queue::initialize_at(
            &dir,
            &state,
            "test-device",
            "backup-fixture",
            records,
            Vec::new(),
            serde_json::json!([]),
        )
        .unwrap();
        dir
    }

    #[test]
    fn normalizes_xiaohongshu_and_rednote_urls_for_dedup() {
        let a = "https://www.xiaohongshu.com/explore/6aaa8b6f000000000d02691f?xsec_token=ABC&xsec_source=app_share";
        let b = "https://www.rednote.com/discovery/item/6aaa8b6f000000000d02691f?xsec_token=XYZ&utm_source=test#top";
        assert_eq!(normalize_url_for_match(a), normalize_url_for_match(b));
    }

    #[test]
    fn creates_searches_and_aggregates_taxonomy_in_journal() {
        let root = temp_journal();
        let state = SyncQueueState::default();

        let created = create_memo_at(
            &root,
            &state,
            CreateMemoRequest {
                body: "第一段原文\n\n第二段原文".into(),
                tags: vec!["#观察".into(), "写作".into(), "观察".into()],
                folder: Some("later".into()),
                source_title: Some("观察世界还需要练习吗？当然！".into()),
                source_url: Some("https://www.xiaohongshu.com/explore/6aaa8b6f000000000d02691f?xsec_token=AAA".into()),
                pinned: Some(false),
            },
        )
        .unwrap();

        assert_eq!(created.memo["folder"], "later");
        assert_eq!(created.memo["tags"], serde_json::json!(["观察", "写作"]));
        assert!(created.memo["path"].as_str().unwrap().ends_with(".md"));
        assert!(sync_queue::valid_timestamp(
            created.memo["savedAt"].as_str().unwrap()
        ));

        let taxonomy = taxonomy_at(&root, &state).unwrap();
        assert_eq!(taxonomy.total_memos, 1);
        assert_eq!(taxonomy.folders.len(), 1);
        assert_eq!(taxonomy.folders[0].name, "later");
        assert_eq!(taxonomy.folders[0].count, 1);
        assert_eq!(taxonomy.tags.len(), 2);

        let dup = search_memos_at(
            &root,
            &state,
            SearchRequest {
                source_url: Some("https://www.rednote.com/discovery/item/6aaa8b6f000000000d02691f?xsec_token=BBB".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(dup.total, 1);
        assert_eq!(dup.memos[0].id, created.memo["id"].as_str().unwrap());

        // Second memo created in the same second gets a deduplicated .md filename
        let second = create_memo_at(
            &root,
            &state,
            CreateMemoRequest {
                body: "另一篇播客原文".into(),
                tags: vec!["播客".into()],
                folder: Some("later/播客".into()),
                source_title: None,
                source_url: None,
                pinned: None,
            },
        )
        .unwrap();
        assert_ne!(second.memo["path"], created.memo["path"]);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_reserved_folder_and_empty_body() {
        let root = temp_journal();
        let state = SyncQueueState::default();

        assert!(create_memo_at(
            &root,
            &state,
            CreateMemoRequest {
                body: "   ".into(),
                tags: vec![],
                folder: Some("later".into()),
                source_title: None,
                source_url: None,
                pinned: None,
            },
        )
        .is_err());

        assert!(create_memo_at(
            &root,
            &state,
            CreateMemoRequest {
                body: "有效内容".into(),
                tags: vec![],
                folder: Some("未分类".into()),
                source_title: None,
                source_url: None,
                pinned: None,
            },
        )
        .is_err());

        let _ = fs::remove_dir_all(&root);
    }
}
