//! Cloudflare Workers + D1 (SQL) sync transport.
//! Preserves the exact same local journal, photo integrity, and non-overwrite invariants as WebDAV.
use crate::photo_store::{self, PhotoInfo};
use crate::remote_journal;
use crate::sync_queue::{self, SyncQueueState};
use crate::webdav_credentials::{platform, Credentials};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "android"))]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

const MAX_BATCH: usize = 100;
const PHOTO_CHUNK_BYTES: usize = 256 * 1024;
static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
static UPLOAD_LOCK: Mutex<()> = Mutex::new(());

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudflareCredentialStatus {
    configured: bool,
    endpoint: Option<String>,
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadReport {
    uploaded: usize,
    remaining: usize,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullReport {
    imported: usize,
    total_remote: usize,
    memo_ids: Vec<String>,
}

pub(crate) struct Response {
    pub(crate) status: u16,
    pub(crate) body: Vec<u8>,
}

pub(crate) trait CloudflareTransport {
    fn request(
        &mut self,
        method: &str,
        path_and_query: &str,
        body: Option<&[u8]>,
        content_type: &str,
    ) -> Result<Response, String>;
}

fn service(app: &AppHandle) -> String {
    format!("{}.cloudflare", app.config().identifier)
}

pub(crate) fn normalize_endpoint(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = tauri::Url::parse(trimmed).map_err(|_| "Worker 服务地址无效".to_string())?;
    let is_local_test = cfg!(test)
        && parsed.scheme() == "http"
        && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost"));
    if (parsed.scheme() != "https" && !is_local_test)
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("Worker 服务地址必须是有效的 https:// 地址，且不能包含账号或查询参数".into());
    }
    Ok(trimmed.to_string())
}

fn input_credentials(endpoint: String, token: String) -> Result<Credentials, String> {
    let endpoint = normalize_endpoint(&endpoint)?;
    let token = token.trim();
    if token.is_empty() || token.chars().any(|ch| ch.is_control()) {
        return Err("请输入有效的 Cloudflare 同步密钥".into());
    }
    Ok(Credentials {
        username: endpoint,
        app_password: token.to_string(),
    })
}

fn resolve(
    app: &AppHandle,
    endpoint: Option<String>,
    token: Option<String>,
) -> Result<Credentials, String> {
    match (endpoint, token) {
        (Some(endpoint), Some(token)) => input_credentials(endpoint, token),
        (None, None) => platform::read(&service(app))?
            .ok_or("尚未开启 Cloudflare 自动同步，请先在设置中保存服务地址和密钥".into()),
        _ => Err("请输入 Worker 服务地址和同步密钥".into()),
    }
}

struct BodyFile(PathBuf);

impl BodyFile {
    fn new(directory: &Path, bytes: &[u8]) -> Result<Self, String> {
        let sequence = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
        let path = directory.join(format!(
            "memos-webdav-{}-{sequence}.tmp",
            std::process::id()
        ));
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&path).map_err(|error| error.to_string())?;
        let body = Self(path);
        file.write_all(bytes).map_err(|error| error.to_string())?;
        Ok(body)
    }
}

impl Drop for BodyFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub(crate) struct CurlCloudflare {
    base: String,
    token: String,
    scratch: PathBuf,
    #[cfg(not(target_os = "android"))]
    proxy: Option<String>,
}

impl CurlCloudflare {
    pub(crate) fn new(endpoint: &str, token: &str, journal: &Path) -> Result<Self, String> {
        let base = normalize_endpoint(endpoint)?;
        if token.trim().is_empty() || token.chars().any(|ch| ch.is_control()) {
            return Err("请输入有效的 Cloudflare 同步密钥".into());
        }
        crate::photo_store::regular(journal, true)?;
        let scratch = journal.join("upload-temp");
        match fs::symlink_metadata(&scratch) {
            Ok(_) => crate::photo_store::regular(&scratch, true)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                match fs::create_dir(&scratch) {
                    Ok(()) => {}
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(error.to_string()),
                }
                crate::photo_store::regular(&scratch, true)?;
            }
            Err(error) => return Err(error.to_string()),
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&scratch, fs::Permissions::from_mode(0o700))
                .map_err(|error| error.to_string())?;
        }
        #[cfg(not(target_os = "android"))]
        let proxy = {
            let parsed = tauri::Url::parse(&base).map_err(|_| "Worker 服务地址无效".to_string())?;
            crate::webdav_proxy::system_proxy_for(parsed.host_str().unwrap_or_default())?
        };
        Ok(Self {
            base,
            token: token.trim().to_string(),
            scratch,
            #[cfg(not(target_os = "android"))]
            proxy,
        })
    }
}

impl CloudflareTransport for CurlCloudflare {
    fn request(
        &mut self,
        method: &str,
        path_and_query: &str,
        body: Option<&[u8]>,
        content_type: &str,
    ) -> Result<Response, String> {
        if !matches!(method, "GET" | "PUT" | "POST")
            || !path_and_query.starts_with('/')
            || path_and_query.contains("..")
        {
            return Err("Cloudflare 请求路径无效".into());
        }
        let url = format!("{}{}", self.base, path_and_query);
        let file = body
            .map(|bytes| BodyFile::new(&self.scratch, bytes))
            .transpose()?;
        #[cfg(target_os = "android")]
        {
            let output = BodyFile::new(&self.scratch, &[])?;
            let status = crate::android::cf_request(
                method,
                &url,
                &self.token,
                file.as_ref().map(|file| file.0.as_path()),
                &output.0,
                content_type,
            )?;
            return Ok(Response {
                status,
                body: fs::read(&output.0).map_err(|error| error.to_string())?,
            });
        }
        #[cfg(not(target_os = "android"))]
        {
            let mut command = Command::new("curl");
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x08000000);
            }
            let protocol = if self.base.starts_with("http://") {
                "=http"
            } else {
                "=https"
            };
            command.args([
                "-q",
                "--silent",
                "--show-error",
                "--connect-timeout",
                "10",
                "--max-time",
                "30",
                "--max-redirs",
                "0",
                "--proto",
                protocol,
                "--max-filesize",
                "67108864",
                "--request",
                method,
                "--url",
                &url,
                "--output",
                "-",
                "--write-out",
                "\n%{http_code}",
                "--config",
                "-",
            ]);
            if let Some(proxy) = &self.proxy {
                command.args(["--proxy", proxy]);
            }
            if let Some(file) = &file {
                command
                    .arg("--data-binary")
                    .arg(format!("@{}", file.0.display()));
                command.args(["--header", &format!("Content-Type: {content_type}")]);
            }
            let mut child = command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|_| "无法启动系统 curl，请检查系统环境".to_string())?;
            let configuration = format!("header = \"Authorization: Bearer {}\"\n", self.token);
            child
                .stdin
                .take()
                .ok_or("无法连接 Cloudflare 同步请求")?
                .write_all(configuration.as_bytes())
                .map_err(|_| "无法传递 Cloudflare 同步密钥".to_string())?;
            let output = child
                .wait_with_output()
                .map_err(|_| "Cloudflare 同步请求未完成".to_string())?;
            if !output.status.success() {
                return Err(format!(
                    "Cloudflare 网络请求失败（curl 状态 {}）",
                    output.status.code().unwrap_or(-1)
                ));
            }
            if output.stdout.len() < 4 {
                return Err("Cloudflare 响应状态缺失".into());
            }
            let split = output.stdout.len() - 4;
            let status = std::str::from_utf8(&output.stdout[split + 1..])
                .ok()
                .and_then(|value| value.parse::<u16>().ok())
                .filter(|_| output.stdout[split] == b'\n')
                .ok_or("Cloudflare 响应状态无效")?;
            Ok(Response {
                status,
                body: output.stdout[..split].to_vec(),
            })
        }
    }
}

fn status_error(status: u16) -> String {
    let detail = match status {
        401 => "同步密钥无效（HTTP 401）",
        403 => "没有访问权限（HTTP 403）",
        409 => "远端存在冲突或同名异内容数据（HTTP 409）",
        429 => "请求过于频繁（HTTP 429），请稍后重试",
        500..=599 => "Cloudflare Worker 或 D1 服务暂不可用",
        _ => "请求未成功",
    };
    format!("Cloudflare HTTP {status}：{detail}")
}

fn verify_connection(client: &mut impl CloudflareTransport) -> Result<(), String> {
    let response = client.request("GET", "/v1/health", None, "application/json")?;
    if response.status != 200 {
        return Err(status_error(response.status));
    }
    let parsed: serde_json::Value =
        serde_json::from_slice(&response.body).map_err(|_| "Worker 响应格式无效".to_string())?;
    if parsed.get("ok").and_then(serde_json::Value::as_bool) != Some(true) {
        return Err("Worker 健康检查未通过".into());
    }
    Ok(())
}

fn upload_photo(
    client: &mut impl CloudflareTransport,
    photo_root: &Path,
    id: &str,
) -> Result<(), String> {
    let (info, bytes) = photo_store::original_bytes_at(photo_root, id)?;
    let meta_path = format!("/v1/photos/{id}/meta");
    let found = client.request("GET", &meta_path, None, "application/json")?;
    match found.status {
        200 => {
            let remote: serde_json::Value = serde_json::from_slice(&found.body)
                .map_err(|_| "远端照片元数据无效".to_string())?;
            if remote["id"] == info.id
                && remote["size"].as_u64() == Some(info.size)
                && remote["mimeType"].as_str() == Some(info.mime_type.as_str())
                && remote["checksum"].as_str() == Some(info.checksum.as_str())
            {
                return Ok(());
            }
            return Err("云端同名照片内容不一致，已停止上传以防覆盖".into());
        }
        404 => {}
        other => return Err(status_error(other)),
    }
    let chunk_count = if bytes.is_empty() {
        0
    } else {
        bytes.len().div_ceil(PHOTO_CHUNK_BYTES)
    };
    for (index, chunk) in bytes.chunks(PHOTO_CHUNK_BYTES).enumerate() {
        let put = client.request(
            "PUT",
            &format!("/v1/photos/{id}/chunks/{index}"),
            Some(chunk),
            "application/octet-stream",
        )?;
        if !matches!(put.status, 200 | 201) {
            return Err(status_error(put.status));
        }
    }
    let commit_body = serde_json::to_vec(&serde_json::json!({
        "id": info.id,
        "size": info.size,
        "mimeType": info.mime_type,
        "checksum": info.checksum,
        "chunkBytes": PHOTO_CHUNK_BYTES,
        "chunkCount": chunk_count,
    }))
    .map_err(|error| error.to_string())?;
    let commit = client.request(
        "POST",
        &format!("/v1/photos/{id}/commit"),
        Some(&commit_body),
        "application/json",
    )?;
    if !matches!(commit.status, 200 | 201) {
        return Err(status_error(commit.status));
    }
    Ok(())
}

fn download_photo(
    client: &mut impl CloudflareTransport,
    photo_root: &Path,
    id: &str,
) -> Result<(), String> {
    if photo_store::original_bytes_at(photo_root, id).is_ok() {
        return Ok(());
    }
    let response = client.request("GET", &format!("/v1/photos/{id}/meta"), None, "application/json")?;
    if response.status != 200 {
        return Err(status_error(response.status));
    }
    let meta: serde_json::Value = serde_json::from_slice(&response.body)
        .map_err(|_| "远端照片清单无效".to_string())?;
    let info = PhotoInfo {
        id: meta["id"].as_str().ok_or("远端照片 ID 无效")?.to_string(),
        size: meta["size"].as_u64().ok_or("远端照片大小无效")?,
        mime_type: meta["mimeType"].as_str().ok_or("远端照片类型无效")?.to_string(),
        checksum: meta["checksum"].as_str().ok_or("远端照片校验和无效")?.to_string(),
    };
    let chunk_count = meta["chunkCount"].as_u64().ok_or("远端照片分块数无效")? as usize;
    if info.id != id {
        return Err("远端照片清单 ID 与引用不一致".into());
    }
    let mut bytes = Vec::with_capacity(info.size as usize);
    for index in 0..chunk_count {
        let chunk = client.request(
            "GET",
            &format!("/v1/photos/{id}/chunks/{index}"),
            None,
            "application/octet-stream",
        )?;
        if chunk.status != 200 {
            return Err(status_error(chunk.status));
        }
        bytes.extend_from_slice(&chunk.body);
    }
    if bytes.len() as u64 != info.size {
        return Err("远端照片原图大小不一致".into());
    }
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in &bytes {
        hash = (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3);
    }
    if format!("{hash:016x}") != info.checksum {
        return Err("远端照片原图内容校验失败".into());
    }
    photo_store::import_remote_original_at(photo_root, &info, &bytes)
}

fn cf_remote_heads_path(root: &Path) -> PathBuf {
    root.join("uploaded-cf-remote-heads.json")
}

fn read_cf_remote_heads(root: &Path) -> HashMap<String, u64> {
    let path = cf_remote_heads_path(root);
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<HashMap<String, u64>>(&bytes).ok())
        .unwrap_or_default()
}

fn write_cf_remote_heads(root: &Path, heads: &HashMap<String, u64>) -> Result<(), String> {
    let bytes = serde_json::to_vec(heads).map_err(|error| error.to_string())?;
    let path = cf_remote_heads_path(root);
    let tmp = root.join(format!("uploaded-cf-remote-heads.{}.tmp", NEXT_TEMP.fetch_add(1, Ordering::Relaxed)));
    fs::write(&tmp, bytes).map_err(|error| error.to_string())?;
    fs::rename(&tmp, &path).map_err(|error| error.to_string())
}

fn upload_event_photos(
    client: &mut impl CloudflareTransport,
    photo_root: Option<&Path>,
    event: &serde_json::Value,
) -> Result<(), String> {
    for id in sync_queue::event_photo_ids(event)? {
        let photo_root = photo_root.ok_or("此记录引用了照片，须先完成原图上传与校验")?;
        upload_photo(client, photo_root, id)?;
    }
    Ok(())
}

/// Ensures any previously imported external device events (e.g. from WebDAV) are also present in D1
/// so fresh devices pulling only from Cloudflare have a complete parent graph.
fn backfill_committed_remote_events_at(
    root: &Path,
    state: &SyncQueueState,
    client: &mut impl CloudflareTransport,
    photo_root: Option<&Path>,
    same_active_root: &impl Fn() -> Result<bool, String>,
) -> Result<(), String> {
    let committed = {
        let _guard = state.0.lock().map_err(|error| error.to_string())?;
        if !same_active_root()? {
            return Err("上传期间活动记录目录已切换，请重试".into());
        }
        remote_journal::committed_events_at(root)?
    };
    if committed.is_empty() {
        return Ok(());
    }
    let mut by_device: BTreeMap<String, Vec<(u64, serde_json::Value)>> = BTreeMap::new();
    for event in committed {
        let device = event["deviceId"].as_str().ok_or("设备 ID 无效")?.to_string();
        let seq = event["sequence"].as_u64().ok_or("变更序号无效")?;
        by_device.entry(device).or_default().push((seq, event));
    }
    let mut cached_heads = read_cf_remote_heads(root);
    let needs_check = by_device.iter().any(|(device, items)| {
        let max_seq = items.iter().map(|(seq, _)| *seq).max().unwrap_or(0);
        cached_heads.get(device).copied().unwrap_or(0) < max_seq
    });
    if !needs_check {
        return Ok(());
    }

    let local_device = sync_queue::local_device_id_at(root)?.ok_or("本地设备 ID 缺失")?;
    let response = client.request(
        "GET",
        &format!("/v1/events?excludeDevice={local_device}"),
        None,
        "application/json",
    )?;
    if response.status != 200 {
        return Err(status_error(response.status));
    }
    let parsed: serde_json::Value = serde_json::from_slice(&response.body)
        .map_err(|_| "Cloudflare 事件响应不是有效 JSON".to_string())?;
    let remote_heads = parsed["heads"]
        .as_object()
        .ok_or("Cloudflare 设备水位格式无效")?;

    for (device, mut items) in by_device {
        items.sort_by_key(|(seq, _)| *seq);
        let max_seq = items.last().map(|(seq, _)| *seq).unwrap_or(0);
        let remote_head = remote_heads
            .get(&device)
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        if remote_head >= max_seq {
            cached_heads.insert(device, remote_head);
            continue;
        }
        for (sequence, event) in items {
            if sequence <= remote_head {
                continue;
            }
            upload_event_photos(client, photo_root, &event)?;
            let payload = serde_json::to_vec(&event).map_err(|error| error.to_string())?;
            let put = client.request(
                "PUT",
                &format!("/v1/events/{device}/{sequence}"),
                Some(&payload),
                "application/json",
            )?;
            if !matches!(put.status, 200 | 201) {
                return Err(status_error(put.status));
            }
        }
        let body = serde_json::to_vec(&serde_json::json!({ "sequence": max_seq }))
            .map_err(|error| error.to_string())?;
        let head = client.request(
            "POST",
            &format!("/v1/heads/{device}"),
            Some(&body),
            "application/json",
        )?;
        if !matches!(head.status, 200 | 201) {
            return Err(status_error(head.status));
        }
        cached_heads.insert(device, max_seq);
    }
    write_cf_remote_heads(root, &cached_heads)?;
    Ok(())
}

pub(crate) fn upload_at(
    root: &Path,
    state: &SyncQueueState,
    client: &mut impl CloudflareTransport,
    photo_root: Option<&Path>,
    same_active_root: impl Fn() -> Result<bool, String>,
) -> Result<UploadReport, String> {
    backfill_committed_remote_events_at(root, state, client, photo_root, &same_active_root)?;
    let pending = sync_queue::pending_cf_at(root)?;
    let mut uploaded = 0;
    for event in pending.iter().take(MAX_BATCH) {
        upload_event_photos(client, photo_root, event)?;
        let device = event["deviceId"].as_str().ok_or("设备 ID 无效")?;
        let sequence = event["sequence"].as_u64().ok_or("变更序号无效")?;
        let payload = serde_json::to_vec(event).map_err(|error| error.to_string())?;
        let put = client.request(
            "PUT",
            &format!("/v1/events/{device}/{sequence}"),
            Some(&payload),
            "application/json",
        )?;
        if !matches!(put.status, 200 | 201) {
            return Err(status_error(put.status));
        }
        let _guard = state.0.lock().map_err(|error| error.to_string())?;
        if !same_active_root()?
            || !sync_queue::pending_cf_at(root)?
                .iter()
                .any(|current| current == event)
        {
            return Err("上传期间本地记录目录或事件已变化，请重试".into());
        }
        sync_queue::mark_uploaded_cf_at(root, event["changeId"].as_str().ok_or("变更 ID 无效")?)?;
        uploaded += 1;
    }
    let remaining = sync_queue::pending_cf_at(root)?.len();
    if remaining == 0 {
        let _guard = state.0.lock().map_err(|error| error.to_string())?;
        if !same_active_root()? {
            return Err("发布批次期间活动记录目录已切换".into());
        }
        let view = sync_queue::view_at(root)?;
        if view.sequence > 0 {
            let device = sync_queue::local_device_id_at(root)?.ok_or("本地设备 ID 缺失")?;
            let body = serde_json::to_vec(&serde_json::json!({ "sequence": view.sequence }))
                .map_err(|error| error.to_string())?;
            drop(_guard);
            let head = client.request(
                "POST",
                &format!("/v1/heads/{device}"),
                Some(&body),
                "application/json",
            )?;
            if !matches!(head.status, 200 | 201) {
                return Err(status_error(head.status));
            }
        }
    }
    Ok(UploadReport {
        uploaded,
        remaining,
    })
}

pub(crate) fn pull_at(
    queue: &Path,
    state: &SyncQueueState,
    client: &mut impl CloudflareTransport,
    photos_root: &Path,
    same_active_root: impl FnOnce() -> Result<bool, String>,
) -> Result<PullReport, String> {
    let local_device = sync_queue::local_device_id_at(queue)?.ok_or("本地设备 ID 缺失")?;
    let old = remote_journal::committed_events_at(queue)?;
    let response = client.request(
        "GET",
        &format!("/v1/events?excludeDevice={local_device}"),
        None,
        "application/json",
    )?;
    if response.status != 200 {
        return Err(status_error(response.status));
    }
    let parsed: serde_json::Value = serde_json::from_slice(&response.body)
        .map_err(|_| "Cloudflare 事件响应不是有效 JSON".to_string())?;
    let heads = parsed["heads"]
        .as_object()
        .ok_or("Cloudflare 设备水位格式无效")?;
    let downloaded = parsed["events"]
        .as_array()
        .ok_or("Cloudflare 事件列表格式无效")?
        .clone();

    let mut per_device: HashMap<String, Vec<u64>> = HashMap::new();
    for event in &downloaded {
        let (device, sequence) = remote_journal::validate_event(event)?;
        if device == local_device {
            return Err("远端返回了本机设备事件".into());
        }
        per_device.entry(device).or_default().push(sequence);
    }
    for (device, expected_head) in heads {
        let expected = expected_head.as_u64().ok_or("远端设备序号无效")?;
        let mut seqs = per_device.remove(device).unwrap_or_default();
        seqs.sort_unstable();
        if seqs.len() as u64 != expected
            || seqs
                .iter()
                .enumerate()
                .any(|(i, s)| *s != i as u64 + 1)
        {
            return Err("Cloudflare 已提交的设备事件序号缺页".into());
        }
    }
    if !per_device.is_empty() {
        return Err("Cloudflare 返回了未提交水位的设备事件".into());
    }

    let by_id: HashMap<_, _> = downloaded
        .iter()
        .map(|event| (event["changeId"].as_str().unwrap(), event))
        .collect();
    for previous in &old {
        if let Some(event) = by_id.get(previous["changeId"].as_str().unwrap()) {
            if **event != *previous {
                return Err("云端列表缺少已下载事件或内容已变化，保留本机记录".into());
            }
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

    let mut seen = HashSet::new();
    for event in &downloaded {
        for id in sync_queue::event_photo_ids(event)? {
            if seen.insert(id.to_string()) {
                download_photo(client, photos_root, id)?;
            }
        }
    }
    let total_remote = downloaded.len();
    let imported =
        remote_journal::publish_at(queue, state, downloaded, Some(photos_root), same_active_root)?;
    let mut cached_heads = read_cf_remote_heads(queue);
    for (device, expected_head) in heads {
        if let Some(seq) = expected_head.as_u64() {
            let entry = cached_heads.entry(device.clone()).or_insert(0);
            *entry = (*entry).max(seq);
        }
    }
    let _ = write_cf_remote_heads(queue, &cached_heads);
    Ok(PullReport {
        imported,
        total_remote,
        memo_ids,
    })
}

#[tauri::command]
pub async fn get_cloudflare_credential_status(
    app: AppHandle,
) -> Result<CloudflareCredentialStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let saved = platform::read(&service(&app))?;
        Ok(CloudflareCredentialStatus {
            configured: saved.is_some(),
            endpoint: saved.map(|value| value.username),
        })
    })
    .await
    .map_err(|error| format!("读取 Cloudflare 凭据状态失败: {error}"))?
}

#[tauri::command]
pub async fn save_cloudflare_credentials(
    app: AppHandle,
    endpoint: String,
    token: String,
) -> Result<CloudflareCredentialStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let credentials = input_credentials(endpoint, token)?;
        platform::save(&service(&app), &credentials)?;
        Ok(CloudflareCredentialStatus {
            configured: true,
            endpoint: Some(credentials.username),
        })
    })
    .await
    .map_err(|error| format!("保存 Cloudflare 凭据失败: {error}"))?
}

#[tauri::command]
pub async fn clear_cloudflare_credentials(
    app: AppHandle,
) -> Result<CloudflareCredentialStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        platform::delete(&service(&app))?;
        Ok(CloudflareCredentialStatus {
            configured: false,
            endpoint: None,
        })
    })
    .await
    .map_err(|error| format!("移除 Cloudflare 凭据失败: {error}"))?
}

#[tauri::command]
pub async fn verify_cloudflare_credentials(
    app: AppHandle,
    endpoint: Option<String>,
    token: Option<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let credentials = resolve(&app, endpoint, token)?;
        let root = app
            .path()
            .app_data_dir()
            .map_err(|_| "无法读取应用数据目录".to_string())?
            .join("cloudflare-connection-check");
        crate::photo_store::mkdir(&root)?;
        let mut client = CurlCloudflare::new(&credentials.username, &credentials.app_password, &root)?;
        verify_connection(&mut client)
    })
    .await
    .map_err(|error| format!("Cloudflare 连接验证任务异常: {error}"))?
}

#[tauri::command]
pub async fn upload_pending_cloudflare_changes(
    app: AppHandle,
    endpoint: Option<String>,
    token: Option<String>,
) -> Result<UploadReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let credentials = resolve(&app, endpoint, token)?;
        let _upload_guard = UPLOAD_LOCK.lock().map_err(|error| error.to_string())?;
        let root = sync_queue::queue_root(&app)?;
        if !sync_queue::view_at(&root)?.initialized {
            return Ok(UploadReport {
                uploaded: 0,
                remaining: 0,
            });
        }
        let state = app.state::<SyncQueueState>();
        let mut client = CurlCloudflare::new(&credentials.username, &credentials.app_password, &root)?;
        let photo_root = crate::photo_store::photo_root(&app)?;
        upload_at(&root, &state, &mut client, Some(&photo_root), || {
            Ok(sync_queue::queue_root(&app)? == root)
        })
    })
    .await
    .map_err(|error| format!("Cloudflare 上传任务异常: {error}"))?
}

#[tauri::command]
pub async fn pull_cloudflare_changes(
    app: AppHandle,
    endpoint: Option<String>,
    token: Option<String>,
) -> Result<PullReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let credentials = resolve(&app, endpoint, token)?;
        let queue = sync_queue::queue_root(&app)?;
        if !sync_queue::view_at(&queue)?.initialized {
            return Err("本地记录日志尚未完成迁移".into());
        }
        let mut client = CurlCloudflare::new(&credentials.username, &credentials.app_password, &queue)?;
        let photos = crate::photo_store::photo_root(&app)?;
        let state = app.state::<SyncQueueState>();
        pull_at(&queue, &state, &mut client, &photos, || {
            Ok(sync_queue::queue_root(&app)? == queue)
        })
    })
    .await
    .map_err(|error| format!("Cloudflare 下载任务异常: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync_queue::SyncDraft;

    #[derive(Default)]
    struct MockWorker {
        events: HashMap<(String, u64), Vec<u8>>,
        heads: HashMap<String, u64>,
        photos: HashMap<String, serde_json::Value>,
        chunks: HashMap<(String, usize), Vec<u8>>,
    }

    impl CloudflareTransport for MockWorker {
        fn request(
            &mut self,
            method: &str,
            path_and_query: &str,
            body: Option<&[u8]>,
            _content_type: &str,
        ) -> Result<Response, String> {
            if method == "GET" && path_and_query == "/v1/health" {
                return Ok(Response { status: 200, body: br#"{"ok":true}"#.to_vec() });
            }
            if let Some(rest) = path_and_query.strip_prefix("/v1/events?excludeDevice=") {
                let mut events = Vec::new();
                let mut heads = serde_json::Map::new();
                for (device, head) in &self.heads {
                    if device == rest { continue; }
                    heads.insert(device.clone(), serde_json::json!(head));
                    for seq in 1..=*head {
                        let bytes = self.events.get(&(device.clone(), seq)).ok_or("missing")?;
                        events.push(serde_json::from_slice::<serde_json::Value>(bytes).unwrap());
                    }
                }
                return Ok(Response {
                    status: 200,
                    body: serde_json::to_vec(&serde_json::json!({ "heads": heads, "events": events })).unwrap(),
                });
            }
            if method == "PUT" && path_and_query.starts_with("/v1/events/") {
                let mut parts = path_and_query.trim_start_matches("/v1/events/").split('/');
                let device = parts.next().unwrap().to_string();
                let seq: u64 = parts.next().unwrap().parse().unwrap();
                let bytes = body.unwrap().to_vec();
                if let Some(existing) = self.events.get(&(device.clone(), seq)) {
                    return Ok(Response { status: if *existing == bytes { 200 } else { 409 }, body: vec![] });
                }
                self.events.insert((device, seq), bytes);
                return Ok(Response { status: 201, body: vec![] });
            }
            if method == "POST" && path_and_query.starts_with("/v1/heads/") {
                let device = path_and_query.trim_start_matches("/v1/heads/").to_string();
                let val: serde_json::Value = serde_json::from_slice(body.unwrap()).unwrap();
                self.heads.insert(device, val["sequence"].as_u64().unwrap());
                return Ok(Response { status: 200, body: vec![] });
            }
            if method == "GET" && path_and_query.starts_with("/v1/photos/") && path_and_query.ends_with("/meta") {
                let id = path_and_query.trim_start_matches("/v1/photos/").trim_end_matches("/meta");
                return match self.photos.get(id) {
                    Some(meta) => Ok(Response { status: 200, body: serde_json::to_vec(meta).unwrap() }),
                    None => Ok(Response { status: 404, body: vec![] }),
                };
            }
            if let Some(rest) = path_and_query.strip_prefix("/v1/photos/") {
                if let Some((id, idx_str)) = rest.split_once("/chunks/") {
                    let idx: usize = idx_str.parse().unwrap();
                    if method == "PUT" {
                        self.chunks.insert((id.to_string(), idx), body.unwrap().to_vec());
                        return Ok(Response { status: 201, body: vec![] });
                    }
                    if method == "GET" {
                        return match self.chunks.get(&(id.to_string(), idx)) {
                            Some(bytes) => Ok(Response { status: 200, body: bytes.clone() }),
                            None => Ok(Response { status: 404, body: vec![] }),
                        };
                    }
                }
                if let Some(id) = rest.strip_suffix("/commit") {
                    let meta: serde_json::Value = serde_json::from_slice(body.unwrap()).unwrap();
                    self.photos.insert(id.to_string(), meta);
                    return Ok(Response { status: 201, body: vec![] });
                }
            }
            Ok(Response { status: 404, body: vec![] })
        }
    }

    #[test]
    fn validates_cloudflare_endpoint_strictly() {
        assert_eq!(normalize_endpoint("https://sync.example.workers.dev/").unwrap(), "https://sync.example.workers.dev");
        assert!(normalize_endpoint("http://sync.example.workers.dev").is_err());
        assert!(normalize_endpoint("https://user:pass@sync.example.workers.dev").is_err());
        assert!(normalize_endpoint("https://sync.example.workers.dev?a=1").is_err());
    }

    #[test]
    fn roundtrip_syncs_events_and_photos_through_d1_worker_transport() {
        let base = std::env::temp_dir().join(format!(
            "memos-cf-roundtrip-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let q1 = base.join("q1");
        let p1 = base.join("p1");
        let q2 = base.join("q2");
        let p2 = base.join("p2");
        let b1 = base.join("b1");
        let b2 = base.join("b2");
        let empty = serde_json::json!({"savedMemos":[],"todoItems":[],"planItems":[],"planTags":[]});
        let s1 = SyncQueueState::default();
        let s2 = SyncQueueState::default();
        sync_queue::initialize_at(&q1, &s1, "device-one", "backup-1", empty.clone(), vec![], serde_json::json!([])).unwrap();
        sync_queue::initialize_at(&q2, &s2, "device-two", "backup-2", empty, vec![], serde_json::json!([])).unwrap();

        // Prepare empty photo migration on both sides
        let snap = serde_json::json!({"format":"memos-local-backup-v1","createdAt":"2026-11-13T00:00:00Z","savedMemos":[],"todoItems":[],"planItems":[],"planTags":[],"photos":[]});
        let bid1 = crate::begin_backup_at(&b1, &base.join("src1"), snap.clone()).unwrap();
        crate::finish_backup_at(&b1, &bid1).unwrap();
        photo_store::import_backup_at(&p1, &b1, &bid1).unwrap();
        let bid2 = crate::begin_backup_at(&b2, &base.join("src2"), snap).unwrap();
        crate::finish_backup_at(&b2, &bid2).unwrap();
        photo_store::import_backup_at(&p2, &b2, &bid2).unwrap();

        // Add a photo + plan on device-one
        let photo_bytes = vec![42_u8; 300_000];
        let mut h = 0xcbf29ce484222325_u64;
        for b in &photo_bytes { h = (h ^ u64::from(*b)).wrapping_mul(0x100000001b3); }
        let checksum = format!("{h:016x}");
        photo_store::import_remote_original_at(&p1, &PhotoInfo {
            id: "photo-cf-1".into(), size: photo_bytes.len() as u64, mime_type: "image/jpeg".into(), checksum: checksum.clone(),
        }, &photo_bytes).unwrap();

        let draft = SyncDraft {
            kind: "plan".into(),
            record_id: "plan-cf-1".into(),
            parents: vec![],
            operation: "put".into(),
            value: Some(serde_json::json!({
                "id": "plan-cf-1", "title": "去海边", "note": "", "reflection": "",
                "companion": "solo", "completed": true, "photoIds": ["photo-cf-1"], "tagIds": [],
                "createdAt": "2026-11-13T00:00:00Z", "updatedAt": "2026-11-13T00:00:00Z"
            })),
        };
        sync_queue::commit_at_checked(&q1, &s1, 0, "device-one", vec![draft], |_| Ok(())).unwrap();

        let mut worker = MockWorker::default();
        let up = upload_at(&q1, &s1, &mut worker, Some(&p1), || Ok(true)).unwrap();
        assert_eq!(up.uploaded, 1);
        assert_eq!(up.remaining, 0);

        let pull = pull_at(&q2, &s2, &mut worker, &p2, || Ok(true)).unwrap();
        assert_eq!(pull.imported, 1);
        assert_eq!(pull.total_remote, 1);
        let (_, downloaded_bytes) = photo_store::original_bytes_at(&p2, "photo-cf-1").unwrap();
        assert_eq!(downloaded_bytes, photo_bytes);

        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn backfills_historical_remote_events_so_fresh_device_has_parents() {
        let base = std::env::temp_dir().join(format!(
            "memos-cf-backfill-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        let q1 = base.join("q1");
        let p1 = base.join("p1");
        let q2 = base.join("q2");
        let p2 = base.join("p2");
        let b1 = base.join("b1");
        let b2 = base.join("b2");
        let empty = serde_json::json!({"savedMemos":[],"todoItems":[],"planItems":[],"planTags":[]});
        let s1 = SyncQueueState::default();
        let s2 = SyncQueueState::default();
        sync_queue::initialize_at(&q1, &s1, "device-one", "backup-1", empty.clone(), vec![], serde_json::json!([])).unwrap();
        sync_queue::initialize_at(&q2, &s2, "device-two", "backup-2", empty, vec![], serde_json::json!([])).unwrap();

        let snap = serde_json::json!({"format":"memos-local-backup-v1","createdAt":"2026-11-13T00:00:00Z","savedMemos":[],"todoItems":[],"planItems":[],"planTags":[],"photos":[]});
        let bid1 = crate::begin_backup_at(&b1, &base.join("src1"), snap.clone()).unwrap();
        crate::finish_backup_at(&b1, &bid1).unwrap();
        photo_store::import_backup_at(&p1, &b1, &bid1).unwrap();
        let bid2 = crate::begin_backup_at(&b2, &base.join("src2"), snap).unwrap();
        crate::finish_backup_at(&b2, &bid2).unwrap();
        photo_store::import_backup_at(&p2, &b2, &bid2).unwrap();

        // Simulate a historical WebDAV event from legacy device-old imported into device-one
        let legacy_event = serde_json::json!({
            "version": 1,
            "deviceId": "device-old",
            "sequence": 1,
            "changeId": "device-old-1",
            "kind": "memo",
            "recordId": "memo-legacy-1",
            "parents": [],
            "operation": "put",
            "value": {
                "id": "memo-legacy-1",
                "path": "memo-legacy-1.md",
                "body": "旧设备笔记\n正文",
                "tags": [],
                "savedAt": "2026-11-01T00:00:00Z"
            }
        });
        remote_journal::publish_at(&q1, &s1, vec![legacy_event], Some(&p1), || Ok(true)).unwrap();

        // Now device-one updates that memo, referencing device-old-1 as parent
        let update_draft = SyncDraft {
            kind: "memo".into(),
            record_id: "memo-legacy-1".into(),
            parents: vec!["device-old-1".into()],
            operation: "put".into(),
            value: Some(serde_json::json!({
                "id": "memo-legacy-1",
                "path": "memo-legacy-1.md",
                "body": "旧设备笔记\n电脑修改后",
                "tags": [],
                "savedAt": "2026-11-01T00:00:00Z",
                "updatedAt": "2026-11-17T00:00:00Z"
            })),
        };
        sync_queue::commit_at_checked(&q1, &s1, 0, "device-one", vec![update_draft], |_| Ok(())).unwrap();

        let mut worker = MockWorker::default();
        let up = upload_at(&q1, &s1, &mut worker, Some(&p1), || Ok(true)).unwrap();
        assert_eq!(up.uploaded, 1);
        assert_eq!(up.remaining, 0);

        // Fresh device-two pulling only from Cloudflare should receive both device-old-1 and device-one-1 without missing parent error
        let pull = pull_at(&q2, &s2, &mut worker, &p2, || Ok(true)).unwrap();
        assert_eq!(pull.imported, 2);

        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn stage0_preserves_and_backfills_unknown_record_kinds_with_photos() {
        let base = std::env::temp_dir().join(format!(
            "memos-cf-stage0-unknown-{}-{}",
            std::process::id(),
            NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
        ));
        let q_old = base.join("q_old");
        let p_old = base.join("p_old");
        let q_fresh = base.join("q_fresh");
        let p_fresh = base.join("p_fresh");
        let b1 = base.join("b1");
        let b2 = base.join("b2");
        let empty = serde_json::json!({"savedMemos":[],"todoItems":[],"planItems":[],"planTags":[]});
        let s_old = SyncQueueState::default();
        let s_fresh = SyncQueueState::default();
        sync_queue::initialize_at(&q_old, &s_old, "device-stage0", "backup-1", empty.clone(), vec![], serde_json::json!([])).unwrap();
        sync_queue::initialize_at(&q_fresh, &s_fresh, "device-fresh", "backup-2", empty, vec![], serde_json::json!([])).unwrap();

        let snap = serde_json::json!({"format":"memos-local-backup-v1","createdAt":"2026-12-05T00:00:00Z","savedMemos":[],"todoItems":[],"planItems":[],"planTags":[],"photos":[]});
        let bid1 = crate::begin_backup_at(&b1, &base.join("src1"), snap.clone()).unwrap();
        crate::finish_backup_at(&b1, &bid1).unwrap();
        photo_store::import_backup_at(&p_old, &b1, &bid1).unwrap();
        let bid2 = crate::begin_backup_at(&b2, &base.join("src2"), snap).unwrap();
        crate::finish_backup_at(&b2, &bid2).unwrap();
        photo_store::import_backup_at(&p_fresh, &b2, &bid2).unwrap();

        // Stage 0 client still blocks creating unknown record kinds locally.
        let forbidden_local = SyncDraft {
            kind: "future_item".into(),
            record_id: "future-local".into(),
            parents: vec![],
            operation: "put".into(),
            value: Some(serde_json::json!({"id": "future-local", "title": "未来类型"})),
        };
        assert!(sync_queue::validate_draft(&forbidden_local).is_err());
        assert!(sync_queue::validate_journal_draft(&forbidden_local).is_ok());
        assert!(sync_queue::validate_journal_draft(&SyncDraft {
            kind: "../evil".into(),
            ..forbidden_local.clone()
        }).is_err());
        assert!(sync_queue::validate_journal_draft(&SyncDraft {
            kind: "future_visit".into(),
            record_id: "v-bad".into(),
            parents: vec![],
            operation: "put".into(),
            value: Some(serde_json::json!({"id": "v-bad", "photoIds": ["../bad"]})),
        }).is_err());

        // Simulate a newer client uploading place + visit (with a photo) + memo to Cloudflare.
        let mut worker = MockWorker::default();
        let photo_bytes = b"suzhou-visit-photo-bytes".to_vec();
        let mut h = 0xcbf29ce484222325_u64;
        for b in &photo_bytes {
            h = (h ^ u64::from(*b)).wrapping_mul(0x100000001b3);
        }
        let chunk_resp = worker
            .request(
                "PUT",
                "/v1/photos/photo-visit-1/chunks/0",
                Some(&photo_bytes),
                "application/octet-stream",
            )
            .unwrap();
        assert_eq!(chunk_resp.status, 201);
        let photo_meta = serde_json::json!({
            "id": "photo-visit-1",
            "mimeType": "image/jpeg",
            "size": photo_bytes.len(),
            "chunkCount": 1,
            "checksum": format!("{h:016x}"),
        });
        let commit_photo = worker
            .request(
                "POST",
                "/v1/photos/photo-visit-1/commit",
                Some(&serde_json::to_vec(&photo_meta).unwrap()),
                "application/json",
            )
            .unwrap();
        assert_eq!(commit_photo.status, 201);

        let place_event = serde_json::json!({
            "version": 1,
            "deviceId": "device-v2",
            "sequence": 1,
            "changeId": "device-v2-1",
            "kind": "place",
            "recordId": "place-sz-1",
            "parents": [],
            "operation": "put",
            "value": {
                "id": "place-sz-1",
                "name": "苏州博物馆",
                "city": "suzhou",
                "area": "姑苏区",
                "lat": 31.323123,
                "lng": 120.627890,
                "source": "gps",
                "tagIds": [],
                "createdAt": "2026-12-05T10:00:00Z",
                "updatedAt": "2026-12-05T10:00:00Z"
            }
        });
        let visit_event = serde_json::json!({
            "version": 1,
            "deviceId": "device-v2",
            "sequence": 2,
            "changeId": "device-v2-2",
            "kind": "visit",
            "recordId": "visit-sz-1",
            "parents": [],
            "operation": "put",
            "value": {
                "id": "visit-sz-1",
                "placeId": "place-sz-1",
                "date": "2026-12-05",
                "text": "冬日午后看片石假山",
                "photoIds": ["photo-visit-1"],
                "companion": "solo",
                "createdAt": "2026-12-05T10:05:00Z",
                "updatedAt": "2026-12-05T10:05:00Z"
            }
        });
        let memo_event = serde_json::json!({
            "version": 1,
            "deviceId": "device-v2",
            "sequence": 3,
            "changeId": "device-v2-3",
            "kind": "memo",
            "recordId": "memo-sz-1",
            "parents": [],
            "operation": "put",
            "value": {
                "id": "memo-sz-1",
                "path": "memo-sz-1.md",
                "body": "在苏州散步",
                "tags": [],
                "savedAt": "2026-12-05T10:10:00Z"
            }
        });
        for (seq, event) in [(1, &place_event), (2, &visit_event), (3, &memo_event)] {
            let put_resp = worker
                .request(
                    "PUT",
                    &format!("/v1/events/device-v2/{seq}"),
                    Some(&serde_json::to_vec(event).unwrap()),
                    "application/json",
                )
                .unwrap();
            assert_eq!(put_resp.status, 201);
        }
        let head_resp = worker
            .request(
                "POST",
                "/v1/heads/device-v2",
                Some(&serde_json::to_vec(&serde_json::json!({"sequence": 3})).unwrap()),
                "application/json",
            )
            .unwrap();
        assert_eq!(head_resp.status, 200);

        // Stage 0 client pulls all 3 events + the visit photo without error.
        let pull = pull_at(&q_old, &s_old, &mut worker, &p_old, || Ok(true)).unwrap();
        assert_eq!(pull.imported, 3);
        assert_eq!(pull.memo_ids, vec!["memo-sz-1".to_string()]);
        assert_eq!(
            photo_store::original_bytes_at(&p_old, "photo-visit-1").unwrap().1,
            photo_bytes
        );

        // Committed remote events keep place & visit verbatim, and weekly snapshot projection includes placeItems & visitItems.
        let committed = remote_journal::committed_events_at(&q_old).unwrap();
        assert_eq!(committed, vec![place_event.clone(), visit_event.clone(), memo_event.clone()]);
        let view = sync_queue::view_at(&q_old).unwrap();
        let snapshot_records = crate::periodic_backup::records_at(&view).unwrap();
        assert_eq!(snapshot_records["savedMemos"].as_array().unwrap().len(), 1);
        assert_eq!(snapshot_records["placeItems"].as_array().unwrap().len(), 1);
        assert_eq!(snapshot_records["visitItems"].as_array().unwrap().len(), 1);

        // Backfilling from Stage 0 client to a fresh Cloudflare worker preserves unknown events & photo verbatim.
        let mut fresh_worker = MockWorker::default();
        // Clear cached remote heads on q_old so backfill checks the new worker.
        let _ = fs::remove_file(cf_remote_heads_path(&q_old));
        upload_at(&q_old, &s_old, &mut fresh_worker, Some(&p_old), || Ok(true)).unwrap();
        let pull_fresh = pull_at(&q_fresh, &s_fresh, &mut fresh_worker, &p_fresh, || Ok(true)).unwrap();
        assert_eq!(pull_fresh.imported, 3);
        assert_eq!(
            remote_journal::committed_events_at(&q_fresh).unwrap(),
            vec![place_event, visit_event, memo_event]
        );
        assert_eq!(
            photo_store::original_bytes_at(&p_fresh, "photo-visit-1").unwrap().1,
            photo_bytes
        );

        let _ = fs::remove_dir_all(base);
    }
}
