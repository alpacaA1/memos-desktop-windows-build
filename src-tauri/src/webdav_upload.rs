//! Upload one bounded batch of immutable local events. The cloud may be unavailable;
//! only a matching GET after PUT permits the local acknowledgement.
use crate::sync_queue::{self, SyncQueueState};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "android"))]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

const BASE: &str = "https://dav.jianguoyun.com/dav/";
const MAX_BATCH: usize = 25;
static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
static UPLOAD_LOCK: Mutex<()> = Mutex::new(());

#[cfg(not(target_os = "android"))]
const CURL_WRITE_OUT: &str = "\n%{http_code}|%{time_namelookup}|%{time_connect}|%{time_appconnect}|%{time_starttransfer}|%{time_total}";

#[cfg(not(target_os = "android"))]
fn curl_metadata(output: &[u8]) -> Result<(usize, &str), String> {
    let split = output.iter().rposition(|byte| *byte == b'\n')
        .ok_or("WebDAV 响应状态缺失")?;
    let metadata = std::str::from_utf8(&output[split + 1..])
        .map_err(|_| "WebDAV 响应状态无效")?;
    Ok((split, metadata))
}

#[cfg(not(target_os = "android"))]
fn curl_network_error(method: &str, code: i32, output: &[u8]) -> String {
    let operation = match method {
        "MKCOL" => "创建云端目录",
        "GET" => "读取云端文件",
        "PUT" => "上传云端文件",
        "PROPFIND" => "读取云端目录",
        _ => "访问云端",
    };
    let detail = curl_metadata(output).ok().and_then(|(_, metadata)| {
        let fields: Vec<_> = metadata.split('|').collect();
        if fields.len() != 6 { return None; }
        let times: Option<Vec<f64>> = fields[1..].iter().map(|field| {
            field.parse::<f64>().ok().filter(|time| time.is_finite() && *time >= 0.0)
        }).collect();
        let times = times?;
        let phase = if times[3] > 0.0 {
            "读取响应内容阶段"
        } else if times[0] == 0.0 {
            "域名解析阶段"
        } else if times[1] == 0.0 {
            "建立网络连接阶段"
        } else if times[2] == 0.0 {
            "代理隧道或 TLS 握手阶段"
        } else {
            "等待坚果云响应阶段"
        };
        Some(format!("；{phase}；已等待 {:.1} 秒", times[4]))
    }).unwrap_or_default();
    let failure = if code == 28 { "请求超时" } else { "网络请求失败" };
    // Only curl's numeric timing trailer enters diagnostics. Response bodies and
    // stderr can contain private content, URLs or credentials and stay private.
    format!("WebDAV {failure}（{operation}{detail}；curl 状态 {code}）")
}

pub(crate) struct Response {
    pub(crate) status: u16,
    pub(crate) body: Vec<u8>,
}

pub(crate) trait Dav {
    fn request(
        &mut self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
        create_only: bool,
    ) -> Result<Response, String>;
}

fn basic_auth(username: &str, password: &str) -> Result<String, String> {
    if username.trim().is_empty() || username.contains(':') || password.is_empty() {
        return Err("请输入坚果云账号和应用密码".into());
    }
    let bytes = format!("{}:{password}", username.trim()).into_bytes();
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let value = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        encoded.push(ALPHABET[((value >> 18) & 63) as usize] as char);
        encoded.push(ALPHABET[((value >> 12) & 63) as usize] as char);
        encoded.push(if chunk.len() > 1 {
            ALPHABET[((value >> 6) & 63) as usize] as char
        } else {
            '='
        });
        encoded.push(if chunk.len() > 2 {
            ALPHABET[(value & 63) as usize] as char
        } else {
            '='
        });
    }
    Ok(encoded)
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

pub(crate) struct CurlDav {
    base: String,
    authorization: String,
    scratch: PathBuf,
    #[cfg(not(target_os = "android"))]
    proxy: Option<String>,
}

impl CurlDav {
    pub(crate) fn new(username: &str, password: &str, journal: &Path) -> Result<Self, String> {
        let authorization = basic_auth(username, password)?;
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
        Ok(Self {
            base: BASE.into(),
            authorization,
            scratch,
            #[cfg(not(target_os = "android"))]
            proxy: crate::webdav_proxy::system_proxy()?,
        })
    }
}

impl Dav for CurlDav {
    fn request(
        &mut self,
        method: &str,
        path: &str,
        body: Option<&[u8]>,
        create_only: bool,
    ) -> Result<Response, String> {
        if !matches!(method, "MKCOL" | "GET" | "PUT" | "PROPFIND")
            || !path
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"/_-.".contains(&byte))
            || path.starts_with('/')
            || path.contains("..")
        {
            return Err("WebDAV 路径无效".into());
        }
        let file = body
            .map(|bytes| BodyFile::new(&self.scratch, bytes))
            .transpose()?;
        #[cfg(target_os = "android")]
        {
            let output = BodyFile::new(&self.scratch, &[])?;
            let status = crate::android::request(method, path, &self.authorization,
                file.as_ref().map(|file| file.0.as_path()), &output.0, create_only)?;
            return Ok(Response { status, body: fs::read(&output.0).map_err(|error| error.to_string())? });
        }
        #[cfg(not(target_os = "android"))]
        {
        let mut command = Command::new("curl");
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        #[cfg(test)]
        let protocol = if self.base.starts_with("http://127.0.0.1:") {
            "=http"
        } else {
            "=https"
        };
        #[cfg(not(test))]
        let protocol = "=https";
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
            &format!("{}{path}", self.base),
            "--output",
            "-",
            "--write-out",
            CURL_WRITE_OUT,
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
        }
        if create_only {
            command.args(["--header", "If-None-Match: *"]);
        }
        if method == "PUT" {
            command.args(["--header", "Content-Type: application/json"]);
        }
        if method == "PROPFIND" {
            command.args([
                "--header",
                "Depth: 1",
                "--header",
                "Content-Type: application/xml",
            ]);
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| "无法启动系统 curl，请检查系统环境".to_string())?;
        let configuration = format!("header = \"Authorization: Basic {}\"\n", self.authorization);
        child
            .stdin
            .take()
            .ok_or("无法连接 WebDAV 请求")?
            .write_all(configuration.as_bytes())
            .map_err(|_| "无法传递 WebDAV 认证信息".to_string())?;
        let output = child
            .wait_with_output()
            .map_err(|_| "WebDAV 请求未完成".to_string())?;
        if !output.status.success() {
            return Err(curl_network_error(method, output.status.code().unwrap_or(-1), &output.stdout));
        }
        let (split, metadata) = curl_metadata(&output.stdout)?;
        let status = metadata.split('|').next()
            .and_then(|value| value.parse::<u16>().ok())
            .ok_or("WebDAV 响应状态无效")?;
        Ok(Response {
            status,
            body: output.stdout[..split].to_vec(),
        })
        }
    }
}

fn status_error(status: u16) -> String {
    let detail = match status {
        401 => "账号或应用密码无效",
        403 => "账号没有访问权限",
        429 => "请求过于频繁，请稍后重试",
        507 => "云端空间或流量不足",
        _ => "请求未成功",
    };
    format!("WebDAV HTTP {status}：{detail}")
}

fn collection(client: &mut impl Dav, path: &str) -> Result<(), String> {
    let response = client.request("MKCOL", path, None, false)?;
    match response.status {
        201 | 405 => Ok(()),
        other => Err(status_error(other)),
    }
}

pub(crate) fn ensure_collections(
    client: &mut impl Dav,
    path: &str,
    created: &mut HashSet<String>,
) -> Result<(), String> {
    let directory = path.rsplit_once('/').ok_or("远端路径无效")?.0;
    let mut current = String::new();
    for segment in directory.split('/') {
        current.push_str(segment);
        current.push('/');
        if created.insert(current.clone()) {
            collection(client, &current)?;
        }
    }
    Ok(())
}

pub(crate) fn put_verified(
    client: &mut impl Dav,
    path: &str,
    expected: &[u8],
) -> Result<(), String> {
    let found = client.request("GET", path, None, false)?;
    match found.status {
        200 if found.body == expected => return Ok(()),
        200 => return Err("云端同名文件内容不同，已停止上传以防覆盖".into()),
        404 => {}
        other => return Err(status_error(other)),
    }
    let put = client.request("PUT", path, Some(expected), true)?;
    if !matches!(put.status, 201 | 204 | 412) {
        return Err(status_error(put.status));
    }
    let verified = client.request("GET", path, None, false)?;
    if verified.status != 200 || verified.body != expected {
        return Err("云端文件未通过读回校验，本地仍保留待上传状态".into());
    }
    Ok(())
}

fn event_path(event: &serde_json::Value) -> Result<String, String> {
    let device = event["deviceId"].as_str().ok_or("设备 ID 无效")?;
    let change = event["changeId"].as_str().ok_or("变更 ID 无效")?;
    let sequence = event["sequence"].as_u64().ok_or("变更序号无效")?;
    if sequence == 0
        || sequence > 9_007_199_254_740_991
        || ![device, change].iter().all(|id| {
            !id.is_empty()
                && id.len() <= 128
                && id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        })
        || change != format!("{device}-{sequence}")
    {
        return Err("远端变更路径无效".into());
    }
    Ok(format!(
        "MemosDesktop/v1/events/{device}/{:08}/{sequence:020}-{change}.json",
        (sequence - 1) / 500
    ))
}

pub(crate) fn upload_at(
    root: &Path,
    state: &SyncQueueState,
    client: &mut impl Dav,
    photo_root: Option<&Path>,
    same_active_root: impl Fn() -> Result<bool, String>,
) -> Result<UploadReport, String> {
    let pending = sync_queue::pending_at(root)?;
    let mut uploaded = 0;
    let mut collections = HashSet::new();
    for event in pending.iter().take(MAX_BATCH) {
        if matches!(event["kind"].as_str(), Some("plan" | "memo")) && event["operation"] == "put" {
            if event["kind"] == "plan" || event["value"].get("photoIds").is_some() {
                for id in event["value"]["photoIds"]
                    .as_array()
                    .ok_or("照片列表无效")?
                {
                    let photo_root = photo_root.ok_or("此记录引用了照片，须先完成原图上传与校验")?;
                    crate::webdav_photos::upload_original(
                        client,
                        photo_root,
                        id.as_str().ok_or("照片 ID 无效")?,
                        &mut collections,
                    )?;
                }
            }
        }
        let path = event_path(event)?;
        ensure_collections(client, &path, &mut collections)?;
        let expected = serde_json::to_vec(event).map_err(|error| error.to_string())?;
        put_verified(client, &path, &expected)?;
        let _guard = state.0.lock().map_err(|error| error.to_string())?;
        if !same_active_root()?
            || !sync_queue::pending_at(root)?
                .iter()
                .any(|current| current == event)
        {
            return Err("上传期间本地记录目录或事件已变化，请重试".into());
        }
        sync_queue::mark_uploaded_at(root, event["changeId"].as_str().ok_or("变更 ID 无效")?)?;
        uploaded += 1;
    }
    let remaining = sync_queue::pending_at(root)?.len();
    if remaining == 0 {
        let _guard = state.0.lock().map_err(|error| error.to_string())?;
        if !same_active_root()? {
            return Err("发布批次期间活动记录目录已切换".into());
        }
        let view = sync_queue::view_at(root)?;
        if view.sequence > 0 {
            let device = sync_queue::local_device_id_at(root)?.ok_or("本地设备 ID 缺失")?;
            let path = format!(
                "MemosDesktop/v1/events/{device}/heads/{:08}/commit-{:020}.json",
                (view.sequence - 1) / 500,
                view.sequence
            );
            let marker =
                serde_json::json!({"version":1,"deviceId":device,"sequence":view.sequence});
            let bytes = serde_json::to_vec(&marker).map_err(|error| error.to_string())?;
            drop(_guard);
            ensure_collections(client, &path, &mut collections)?;
            put_verified(client, &path, &bytes)?;
        }
    }
    Ok(UploadReport {
        uploaded,
        remaining,
    })
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadReport {
    uploaded: usize,
    remaining: usize,
}

#[tauri::command]
pub async fn upload_pending_webdav_changes(
    app: AppHandle,
    username: Option<String>,
    app_password: Option<String>,
) -> Result<UploadReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let credentials = crate::webdav_credentials::resolve(&app, username, app_password)?;
        let _upload_guard = UPLOAD_LOCK.lock().map_err(|error| error.to_string())?;
        let root = sync_queue::queue_root(&app)?;
        if !sync_queue::view_at(&root)?.initialized {
            return Ok(UploadReport {
                uploaded: 0,
                remaining: 0,
            });
        }
        let state = app.state::<SyncQueueState>();
        let mut client = CurlDav::new(&credentials.username, &credentials.app_password, &root)?;
        let photos = crate::photo_store::photo_root(&app)?;
        upload_at(&root, &state, &mut client, Some(&photos), || {
            Ok(sync_queue::queue_root(&app)? == root)
        })
    })
    .await
    .map_err(|error| format!("WebDAV 上传任务异常: {error}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync_queue::SyncDraft;
    use std::collections::HashMap;
    use std::io::Read;
    use std::net::TcpListener;
    use std::time::{Duration, Instant};

    #[derive(Default)]
    struct FakeDav {
        files: HashMap<String, Vec<u8>>,
        puts: usize,
        corrupt_read: bool,
        fail_put: bool,
    }

    impl Dav for FakeDav {
        fn request(
            &mut self,
            method: &str,
            path: &str,
            body: Option<&[u8]>,
            create_only: bool,
        ) -> Result<Response, String> {
            match method {
                "MKCOL" => Ok(Response {
                    status: 201,
                    body: vec![],
                }),
                "GET" => match self.files.get(path) {
                    Some(bytes) => Ok(Response {
                        status: 200,
                        body: if self.corrupt_read {
                            b"changed".to_vec()
                        } else {
                            bytes.clone()
                        },
                    }),
                    None => Ok(Response {
                        status: 404,
                        body: vec![],
                    }),
                },
                "PUT" if self.fail_put => Err("offline".into()),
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
                _ => unreachable!(),
            }
        }
    }

    fn fixture(name: &str) -> (PathBuf, SyncQueueState) {
        let root = std::env::temp_dir().join(format!(
            "memos-upload-{name}-{}-{}",
            std::process::id(),
            NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
        ));
        let state = SyncQueueState::default();
        let tag = serde_json::json!({"id":"tag-one","name":"测试","hue":120});
        sync_queue::initialize_at(
            &root,
            &state,
            "device-a",
            "backup-test",
            serde_json::json!({"savedMemos":[],"todoItems":[],"planItems":[],"planTags":[tag]}),
            vec![SyncDraft {
                kind: "tag".into(),
                record_id: "tag-one".into(),
                parents: vec![],
                operation: "put".into(),
                value: Some(tag),
            }],
            serde_json::json!([]),
        )
        .unwrap();
        (root, state)
    }

    #[test]
    fn upload_ack_requires_matching_remote_bytes_and_retry_is_idempotent() {
        let (root, state) = fixture("retry");
        let mut remote = FakeDav::default();
        remote.fail_put = true;
        assert!(upload_at(&root, &state, &mut remote, None, || Ok(true)).is_err());
        assert_eq!(sync_queue::pending_at(&root).unwrap().len(), 1);
        remote.fail_put = false;
        remote.corrupt_read = true;
        assert!(upload_at(&root, &state, &mut remote, None, || Ok(true)).is_err());
        assert_eq!(sync_queue::pending_at(&root).unwrap().len(), 1);
        remote.corrupt_read = false;
        assert_eq!(
            upload_at(&root, &state, &mut remote, None, || Ok(true))
                .unwrap()
                .uploaded,
            1
        );
        assert_eq!(remote.puts, 2);
        assert_eq!(
            upload_at(&root, &state, &mut remote, None, || Ok(true))
                .unwrap()
                .uploaded,
            0
        );
        assert!(sync_queue::pending_at(&root).unwrap().is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn remote_collision_and_local_root_switch_keep_event_pending() {
        let (root, state) = fixture("collision");
        let path = event_path(&sync_queue::pending_at(&root).unwrap()[0]).unwrap();
        let mut remote = FakeDav::default();
        remote.files.insert(path.clone(), b"different".to_vec());
        assert!(upload_at(&root, &state, &mut remote, None, || Ok(true))
            .unwrap_err()
            .contains("同名"));
        assert_eq!(remote.files[&path], b"different");
        remote.files.clear();
        assert!(upload_at(&root, &state, &mut remote, None, || Ok(false))
            .unwrap_err()
            .contains("目录或事件已变化"));
        assert_eq!(sync_queue::pending_at(&root).unwrap().len(), 1);
        assert_eq!(remote.puts, 1);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn photo_references_wait_for_original_upload() {
        let root = std::env::temp_dir().join(format!(
            "memos-upload-photo-{}-{}",
            std::process::id(),
            NEXT_TEMP.fetch_add(1, Ordering::Relaxed)
        ));
        let state = SyncQueueState::default();
        let plan = serde_json::json!({
            "id":"plan-one", "title":"出行", "note":"", "reflection":"",
            "companion":"solo", "completed":false, "photoIds":["photo-one"],
            "tagIds":[], "createdAt":"2026-09-30T00:00:00Z", "updatedAt":"2026-09-30T00:00:00Z"
        });
        sync_queue::initialize_at(
            &root,
            &state,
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
        let mut remote = FakeDav::default();
        assert!(upload_at(&root, &state, &mut remote, None, || Ok(true))
            .unwrap_err()
            .contains("原图"));
        assert_eq!(sync_queue::pending_at(&root).unwrap().len(), 1);
        assert!(remote.files.is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn basic_auth_encodes_credentials() {
        assert_eq!(
            basic_auth(" a@example.com ", "secret").unwrap(),
            "YUBleGFtcGxlLmNvbTpzZWNyZXQ="
        );
        assert!(basic_auth("a:b", "secret").is_err());
    }

    #[test]
    fn timeout_diagnostics_distinguish_connection_and_response_phases() {
        for (metadata, phase) in [
            ("000|0|0|0|0|10.001", "域名解析阶段"),
            ("000|0.002|0|0|0|10.001", "建立网络连接阶段"),
            ("000|0.002|0.003|0|0|10.001", "代理隧道或 TLS 握手阶段"),
            ("000|0.002|0.003|0.04|0|30.001", "等待坚果云响应阶段"),
            ("200|0.002|0.003|0.04|0.06|30.001", "读取响应内容阶段"),
        ] {
            let output = format!("private response body\n{metadata}");
            let error = curl_network_error("GET", 28, output.as_bytes());
            assert!(error.contains("请求超时") && error.contains("读取云端文件"));
            assert!(error.contains(phase), "{error}");
            assert!(error.contains("curl 状态 28") && error.contains("已等待"));
            assert!(!error.contains("private response body"));
        }
        for output in [
            "private response body",
            "private response body\n000|NaN|0|0|0|30",
            "private response body\n000|0|0|0|0|-1",
        ] {
            let error = curl_network_error("PUT", 28, output.as_bytes());
            assert_eq!(error, "WebDAV 请求超时（上传云端文件；curl 状态 28）");
        }
    }

    #[test]
    fn curl_metadata_preserves_binary_body_and_uses_only_final_trailer() {
        let output = b"\xff\0private\n200|fake\n000|0.002|0.003|0.04|0|30.001";
        let (split, metadata) = curl_metadata(output).unwrap();
        assert_eq!(&output[..split], b"\xff\0private\n200|fake");
        assert_eq!(metadata, "000|0.002|0.003|0.04|0|30.001");
        assert!(curl_metadata(b"missing trailer").is_err());
    }

    #[test]
    fn real_curl_response_timeout_reports_phase_without_exposing_body() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let (release, released) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock
                        && Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => panic!("本机超时测试服务未收到请求: {error}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = [0u8; 4096];
            assert!(stream.read(&mut request).unwrap() > 0);
            // Send headers and a private partial body, then leave the transfer open.
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nprivate").unwrap();
            let _ = released.recv_timeout(Duration::from_secs(5));
        });
        let output = Command::new("curl").args([
            "-q", "--silent", "--show-error", "--noproxy", "*", "--max-time", "1",
            "--write-out", CURL_WRITE_OUT, &format!("http://127.0.0.1:{port}/probe"),
        ]).output().unwrap();
        let _ = release.send(());
        server.join().unwrap();
        assert_eq!(output.status.code(), Some(28));
        let error = curl_network_error("GET", 28, &output.stdout);
        assert!(error.contains("读取响应内容阶段") && error.contains("1.0 秒"), "{error}");
        assert!(!error.contains("private"));
    }

    #[test]
    fn curl_adapter_sends_auth_from_pipe_and_reads_http_status() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => panic!("本机测试服务未收到请求: {error}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 1024];
            while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                let length = stream.read(&mut chunk).unwrap();
                assert!(length > 0 && request.len() < 16 * 1024);
                request.extend_from_slice(&chunk[..length]);
            }
            let text = String::from_utf8(request).unwrap();
            assert!(text.starts_with("GET /probe HTTP/1.1\r\n"));
            assert!(text.contains("Authorization: Basic YUBleGFtcGxlLmNvbTpzZWNyZXQ="));
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc")
                .unwrap();
        });
        let mut client = CurlDav {
            base: format!("http://127.0.0.1:{port}/"),
            authorization: basic_auth("a@example.com", "secret").unwrap(),
            scratch: std::env::temp_dir(),
            proxy: None,
        };
        let response = client.request("GET", "probe", None, false).unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.body, b"abc");
        server.join().unwrap();
    }

    #[test]
    fn curl_adapter_puts_exact_bytes_with_create_only_header() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && Instant::now() < deadline =>
                    {
                        std::thread::sleep(Duration::from_millis(10))
                    }
                    Err(error) => panic!("本机测试服务未收到 PUT: {error}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 1024];
            loop {
                let length = stream.read(&mut chunk).unwrap();
                assert!(length > 0 && request.len() < 16 * 1024);
                request.extend_from_slice(&chunk[..length]);
                if let Some(split) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                    let headers = String::from_utf8(request[..split].to_vec()).unwrap();
                    if request.len() >= split + 4 + b"{\"hello\":true}".len() {
                        assert!(headers.starts_with("PUT /record.json HTTP/1.1"));
                        assert!(headers.to_ascii_lowercase().contains("if-none-match: *"));
                        assert!(headers
                            .to_ascii_lowercase()
                            .contains("content-type: application/json"));
                        assert_eq!(&request[split + 4..], b"{\"hello\":true}");
                        break;
                    }
                }
            }
            stream
                .write_all(
                    b"HTTP/1.1 201 Created\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .unwrap();
        });
        let mut client = CurlDav {
            base: format!("http://127.0.0.1:{port}/"),
            authorization: basic_auth("a@example.com", "secret").unwrap(),
            scratch: std::env::temp_dir(),
            proxy: None,
        };
        let response = client
            .request("PUT", "record.json", Some(b"{\"hello\":true}"), true)
            .unwrap();
        assert_eq!(response.status, 201);
        server.join().unwrap();
    }

    #[test]
    fn curl_adapter_routes_through_configured_proxy() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut stream = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock
                        && Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => panic!("本机代理测试服务未收到请求: {error}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut request = Vec::new();
            let mut chunk = [0u8; 1024];
            while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                let length = stream.read(&mut chunk).unwrap();
                assert!(length > 0 && request.len() < 16 * 1024);
                request.extend_from_slice(&chunk[..length]);
            }
            assert!(String::from_utf8(request).unwrap().starts_with(
                "GET http://127.0.0.1:9/proxy-probe HTTP/1.1\r\n"
            ));
            stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nabc").unwrap();
        });
        let mut client = CurlDav {
            base: "http://127.0.0.1:9/".into(),
            authorization: basic_auth("a@example.com", "secret").unwrap(),
            scratch: std::env::temp_dir(),
            proxy: Some(format!("http://127.0.0.1:{port}")),
        };
        let response = client.request("GET", "proxy-probe", None, false).unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.body, b"abc");
        server.join().unwrap();
    }
}
