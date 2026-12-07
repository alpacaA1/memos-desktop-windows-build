use serde::Serialize;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::AppHandle;
#[cfg(target_os = "windows")]
use tauri::Manager;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUpdateInfo {
    pub supported: bool,
    pub current_version: String,
    pub workspace_version: Option<String>,
    pub built_version: Option<String>,
    pub installed_version: Option<String>,
    pub project_dir: String,
    pub target_app_path: String,
    pub can_build: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUpdateResult {
    pub installed_version: String,
    pub target_app_path: String,
    pub relaunching: bool,
}

fn default_project_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")))
}

fn resolve_project_dir(project_dir: Option<String>) -> PathBuf {
    match project_dir {
        Some(value) if !value.trim().is_empty() => PathBuf::from(value.trim()),
        _ => default_project_dir(),
    }
}

fn built_app_path(project_dir: &Path) -> PathBuf {
    project_dir.join("src-tauri/target/release/bundle/macos/memos-desktop.app")
}

fn read_package_version(project_dir: &Path) -> Option<String> {
    let raw = fs::read_to_string(project_dir.join("package.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
    json.get("version")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

#[cfg(target_os = "macos")]
fn read_bundle_version(app_path: &Path) -> Option<String> {
    let plist = app_path.join("Contents/Info.plist");
    if !plist.exists() {
        return None;
    }
    let output = Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleShortVersionString", "raw", "-o", "-"])
        .arg(&plist)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if version.is_empty() { None } else { Some(version) }
}

#[cfg(not(target_os = "macos"))]
fn read_bundle_version(_app_path: &Path) -> Option<String> {
    None
}

fn resolve_target_app_path() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            if ancestor.extension().and_then(|e| e.to_str()) == Some("app") {
                let in_applications = ancestor
                    .parent()
                    .and_then(|p| p.file_name())
                    .and_then(|n| n.to_str())
                    == Some("Applications");
                if in_applications {
                    return ancestor.to_path_buf();
                }
                break;
            }
        }
    }
    PathBuf::from("/Applications/Memos Desktop.app")
}

#[tauri::command]
pub async fn check_local_update(
    app: AppHandle,
    project_dir: Option<String>,
) -> Result<LocalUpdateInfo, String> {
    let dir = resolve_project_dir(project_dir);
    let current_version = app.package_info().version.to_string();
    let target_app = resolve_target_app_path();
    let built_app = built_app_path(&dir);

    Ok(LocalUpdateInfo {
        supported: cfg!(target_os = "macos"),
        current_version,
        workspace_version: read_package_version(&dir),
        built_version: read_bundle_version(&built_app),
        installed_version: read_bundle_version(&target_app),
        project_dir: dir.to_string_lossy().to_string(),
        target_app_path: target_app.to_string_lossy().to_string(),
        can_build: dir.join("package.json").is_file(),
    })
}

#[cfg(target_os = "macos")]
fn run_desktop_build(project_dir: &Path) -> Result<(), String> {
    let output = Command::new("/bin/zsh")
        .args(["-l", "-c", "npm run desktop:build"])
        .current_dir(project_dir)
        .output()
        .map_err(|e| format!("无法启动构建命令: {e}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let detail = if !stderr.trim().is_empty() {
        stderr.trim()
    } else {
        stdout.trim()
    };
    let tail: String = detail
        .lines()
        .rev()
        .take(12)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join("\n");
    Err(format!("桌面端构建失败:\n{tail}"))
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn install_local_update(
    app: AppHandle,
    project_dir: Option<String>,
    rebuild: bool,
) -> Result<LocalUpdateResult, String> {
    let dir = resolve_project_dir(project_dir);
    let target_app = resolve_target_app_path();
    let target_app_for_task = target_app.clone();
    let built_app = built_app_path(&dir);

    let installed_version = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        if rebuild {
            if !dir.join("package.json").is_file() {
                return Err(format!("未找到项目目录: {}", dir.display()));
            }
            run_desktop_build(&dir)?;
        }
        if !built_app.exists() {
            return Err(format!(
                "未找到已构建的 .app 包: {}，请先点击「重新构建并更新」",
                built_app.display()
            ));
        }
        let version = read_bundle_version(&built_app)
            .ok_or_else(|| "无法读取新版本 .app 的版本号".to_string())?;

        let target_parent = target_app_for_task
            .parent()
            .ok_or_else(|| "目标应用路径无效".to_string())?;
        fs::create_dir_all(target_parent)
            .map_err(|e| format!("无法创建目标目录 {}: {e}", target_parent.display()))?;

        let staging_app = target_parent.join(".memos-desktop-update.app");
        if staging_app.exists() {
            fs::remove_dir_all(&staging_app)
                .map_err(|e| format!("清理旧暂存包失败: {e}"))?;
        }

        let copy_status = Command::new("/usr/bin/ditto")
            .arg(&built_app)
            .arg(&staging_app)
            .status()
            .map_err(|e| format!("无法执行 ditto 复制更新包: {e}"))?;
        if !copy_status.success() {
            let _ = fs::remove_dir_all(&staging_app);
            return Err("复制新版 .app 到 /Applications 失败，请检查目录权限".to_string());
        }

        let pid = std::process::id().to_string();
        let script = r#"
pid="$1"
target="$2"
staging="$3"
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 100 ]; do
  sleep 0.15
  i=$((i + 1))
done
rm -rf "$target" && mv "$staging" "$target" && open -n "$target"
"#;
        Command::new("/bin/sh")
            .args([
                "-c",
                script,
                "_",
                &pid,
                &target_app_for_task.to_string_lossy(),
                &staging_app.to_string_lossy(),
            ])
            .spawn()
            .map_err(|e| {
                let _ = fs::remove_dir_all(&staging_app);
                format!("启动替换重启脚本失败: {e}")
            })?;

        Ok(version)
    })
    .await
    .map_err(|e| format!("更新任务异常中止: {e}"))??;

    let app_handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(180));
        app_handle.exit(0);
    });

    Ok(LocalUpdateResult {
        installed_version,
        target_app_path: target_app.to_string_lossy().to_string(),
        relaunching: true,
    })
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub async fn install_local_update(
    _app: AppHandle,
    _project_dir: Option<String>,
    _rebuild: bool,
) -> Result<LocalUpdateResult, String> {
    Err("当前仅支持在 macOS 上自动替换 .app 更新".to_string())
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
const WINDOWS_RELEASE_BASE_URL: &str =
    "https://github.com/alpacaA1/memos-desktop-windows-build/releases/download";
#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
const MAX_WINDOWS_INSTALLER_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsUpdateResult {
    pub version: String,
    pub installer_path: String,
    pub launching: bool,
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
struct Sha256 {
    state: [u32; 8],
    block: [u8; 64],
    block_len: usize,
    total_bits: u64,
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
impl Sha256 {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];

    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
                0x1f83d9ab, 0x5be0cd19,
            ],
            block: [0; 64],
            block_len: 0,
            total_bits: 0,
        }
    }

    fn compress(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                block[i * 4],
                block[i * 4 + 1],
                block[i * 4 + 2],
                block[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = *state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    fn update(&mut self, mut data: &[u8]) {
        self.total_bits = self.total_bits.wrapping_add((data.len() as u64) * 8);
        if self.block_len > 0 {
            let take = (64 - self.block_len).min(data.len());
            self.block[self.block_len..self.block_len + take].copy_from_slice(&data[..take]);
            self.block_len += take;
            data = &data[take..];
            if self.block_len == 64 {
                let block = self.block;
                Self::compress(&mut self.state, &block);
                self.block_len = 0;
            }
        }
        while data.len() >= 64 {
            let mut block = [0u8; 64];
            block.copy_from_slice(&data[..64]);
            Self::compress(&mut self.state, &block);
            data = &data[64..];
        }
        if !data.is_empty() {
            self.block[..data.len()].copy_from_slice(data);
            self.block_len = data.len();
        }
    }

    fn finalize_hex(mut self) -> String {
        let bits = self.total_bits;
        self.block[self.block_len] = 0x80;
        self.block_len += 1;
        if self.block_len > 56 {
            for b in &mut self.block[self.block_len..] {
                *b = 0;
            }
            let block = self.block;
            Self::compress(&mut self.state, &block);
            self.block = [0; 64];
            self.block_len = 0;
        }
        for b in &mut self.block[self.block_len..56] {
            *b = 0;
        }
        self.block[56..64].copy_from_slice(&bits.to_be_bytes());
        let block = self.block;
        Self::compress(&mut self.state, &block);

        let mut hex = String::with_capacity(64);
        for word in self.state {
            use std::fmt::Write;
            let _ = write!(&mut hex, "{word:08x}");
        }
        hex
    }
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn file_sha256_hex(path: &Path) -> Result<(u64, String), String> {
    let mut file = fs::File::open(path).map_err(|e| format!("无法读取安装包文件: {e}"))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取安装包失败: {e}"))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > MAX_WINDOWS_INSTALLER_BYTES {
            return Err("安装包体积超出允许上限".into());
        }
        hasher.update(&buf[..n]);
    }
    Ok((total, hasher.finalize_hex()))
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn validate_stable_version(version: &str) -> Result<(), String> {
    let parts: Vec<&str> = version.split('.').collect();
    if parts.len() != 3 {
        return Err("版本号格式无效".into());
    }
    for part in parts {
        if part.is_empty()
            || !part.bytes().all(|b| b.is_ascii_digit())
            || (part.len() > 1 && part.starts_with('0'))
            || part.parse::<u64>().is_err()
        {
            return Err("版本号格式无效".into());
        }
    }
    Ok(())
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn validate_sha256_hex(value: &str) -> Result<(), String> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err("安装包 SHA-256 校验值格式无效".into());
    }
    Ok(())
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn windows_installer_filename(version: &str) -> Result<String, String> {
    validate_stable_version(version)?;
    Ok(format!("memos-desktop_{version}_x64-setup.exe"))
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn windows_installer_url(version: &str) -> Result<String, String> {
    let filename = windows_installer_filename(version)?;
    Ok(format!("{WINDOWS_RELEASE_BASE_URL}/v{version}/{filename}"))
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn verify_installer_file(
    path: &Path,
    expected_sha256: &str,
    expected_size: Option<u64>,
) -> Result<(), String> {
    let meta = fs::symlink_metadata(path).map_err(|e| format!("无法检查安装包文件: {e}"))?;
    if !meta.file_type().is_file() {
        return Err("安装包路径不是普通文件".into());
    }
    let (actual_size, actual_sha256) = file_sha256_hex(path)?;
    if actual_size == 0 {
        return Err("下载的安装包为空".into());
    }
    if let Some(expected) = expected_size {
        if actual_size != expected {
            return Err(format!(
                "安装包大小校验失败（期望 {expected} 字节，实际 {actual_size} 字节）"
            ));
        }
    }
    if actual_sha256 != expected_sha256 {
        return Err("安装包 SHA-256 校验失败，已自动删除异常文件".into());
    }
    Ok(())
}

#[cfg_attr(not(any(target_os = "windows", test)), allow(dead_code))]
fn download_and_verify_windows_installer(
    dest_dir: &Path,
    version: &str,
    expected_sha256: &str,
    expected_size: Option<u64>,
    downloader: impl FnOnce(&str, &Path) -> Result<(), String>,
) -> Result<PathBuf, String> {
    validate_stable_version(version)?;
    validate_sha256_hex(expected_sha256)?;
    if let Some(size) = expected_size {
        if size == 0 || size > MAX_WINDOWS_INSTALLER_BYTES {
            return Err("安装包体积信息无效".into());
        }
    }

    fs::create_dir_all(dest_dir).map_err(|e| format!("无法创建更新缓存目录: {e}"))?;
    let filename = windows_installer_filename(version)?;
    let final_path = dest_dir.join(&filename);

    if final_path.exists() {
        if verify_installer_file(&final_path, expected_sha256, expected_size).is_ok() {
            return Ok(final_path);
        }
        let _ = fs::remove_file(&final_path);
    }

    let part_path = dest_dir.join(format!("{filename}.{}.part", std::process::id()));
    let _ = fs::remove_file(&part_path);

    let url = windows_installer_url(version)?;
    if let Err(err) = downloader(&url, &part_path) {
        let _ = fs::remove_file(&part_path);
        return Err(err);
    }

    if let Err(err) = verify_installer_file(&part_path, expected_sha256, expected_size) {
        let _ = fs::remove_file(&part_path);
        return Err(err);
    }

    if final_path.exists() {
        let _ = fs::remove_file(&final_path);
    }
    if let Err(err) = fs::rename(&part_path, &final_path) {
        let _ = fs::remove_file(&part_path);
        return Err(format!("保存安装包失败: {err}"));
    }
    Ok(final_path)
}

#[cfg(target_os = "windows")]
fn download_installer_with_curl(url: &str, dest_path: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    let proxy = crate::webdav_proxy::system_proxy_for("github.com")?;
    let mut command = Command::new("curl");
    command.creation_flags(0x08000000);
    command.args([
        "-q",
        "--silent",
        "--show-error",
        "--fail",
        "--location",
        "--max-redirs",
        "5",
        "--connect-timeout",
        "15",
        "--max-time",
        "300",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--max-filesize",
        &MAX_WINDOWS_INSTALLER_BYTES.to_string(),
        "--write-out",
        "%{http_code}",
        "--output",
    ]);
    command.arg(dest_path);
    if let Some(proxy) = proxy {
        command.args(["--proxy", &proxy]);
    }
    command.args(["--url", url]);

    let output = command
        .output()
        .map_err(|e| format!("无法启动下载组件: {e}"))?;
    let http_code = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if output.status.success() {
        return Ok(());
    }
    if matches!(http_code.as_str(), "403" | "404") {
        return Err(
            "无法直接下载安装包（若发布仓库尚未设为公开，请先在 GitHub 将仓库改为 Public，或点击「浏览器前往下载」）"
                .into(),
        );
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if stderr.is_empty() {
        Err(format!("下载安装包失败（HTTP {http_code}），请重试"))
    } else {
        Err(format!("下载安装包失败: {stderr}"))
    }
}

#[cfg(target_os = "windows")]
#[tauri::command]
pub async fn download_and_launch_windows_update(
    app: AppHandle,
    version: String,
    sha256: String,
    expected_size: Option<u64>,
) -> Result<WindowsUpdateResult, String> {
    let dest_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?
        .join("updates");

    let version_for_task = version.clone();
    let installer_path = tauri::async_runtime::spawn_blocking(move || {
        download_and_verify_windows_installer(
            &dest_dir,
            &version_for_task,
            &sha256,
            expected_size,
            download_installer_with_curl,
        )
    })
    .await
    .map_err(|e| format!("下载更新任务异常中止: {e}"))??;

    Command::new(&installer_path)
        .spawn()
        .map_err(|e| format!("无法启动安装向导: {e}"))?;

    let app_handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(250));
        app_handle.exit(0);
    });

    Ok(WindowsUpdateResult {
        version,
        installer_path: installer_path.to_string_lossy().to_string(),
        launching: true,
    })
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
pub async fn download_and_launch_windows_update(
    _app: AppHandle,
    _version: String,
    _sha256: String,
    _expected_size: Option<u64>,
) -> Result<WindowsUpdateResult, String> {
    Err("当前仅支持在 Windows 上自动下载并启动安装向导".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sha256_bytes(input: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(input);
        h.finalize_hex()
    }

    #[test]
    fn sha256_matches_nist_vectors() {
        assert_eq!(
            sha256_bytes(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_bytes(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_bytes(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[test]
    fn validates_version_sha256_and_builds_official_url() {
        assert_eq!(
            windows_installer_url("0.3.1").unwrap(),
            "https://github.com/alpacaA1/memos-desktop-windows-build/releases/download/v0.3.1/memos-desktop_0.3.1_x64-setup.exe"
        );
        assert!(windows_installer_url("0.3.1-beta").is_err());
        assert!(windows_installer_url("../0.3.1").is_err());
        assert!(windows_installer_url("01.2.3").is_err());
        assert!(validate_sha256_hex("not-hex").is_err());
        assert!(validate_sha256_hex(&"A".repeat(64)).is_err());
        assert!(validate_sha256_hex(&"a".repeat(64)).is_ok());
    }

    #[test]
    fn downloads_verifies_and_reuses_cached_windows_installer() {
        let dir = std::env::temp_dir().join(format!(
            "memos-win-update-ok-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let payload = b"fake-nsis-installer-binary-payload-v0.3.2";
        let expected_sha = sha256_bytes(payload);
        let mut download_calls = 0usize;

        let path = download_and_verify_windows_installer(
            &dir,
            "0.3.2",
            &expected_sha,
            Some(payload.len() as u64),
            |url, part| {
                download_calls += 1;
                assert_eq!(
                    url,
                    "https://github.com/alpacaA1/memos-desktop-windows-build/releases/download/v0.3.2/memos-desktop_0.3.2_x64-setup.exe"
                );
                fs::write(part, payload).map_err(|e| e.to_string())
            },
        )
        .unwrap();

        assert_eq!(download_calls, 1);
        assert!(path.ends_with("memos-desktop_0.3.2_x64-setup.exe"));
        assert_eq!(fs::read(&path).unwrap(), payload);

        // Second call reuses the verified cached installer without re-downloading.
        let cached = download_and_verify_windows_installer(
            &dir,
            "0.3.2",
            &expected_sha,
            Some(payload.len() as u64),
            |_, _| {
                download_calls += 1;
                Err("should not download again".into())
            },
        )
        .unwrap();
        assert_eq!(download_calls, 1);
        assert_eq!(cached, path);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_checksum_or_size_mismatch_and_cleans_partial_file() {
        let dir = std::env::temp_dir().join(format!(
            "memos-win-update-bad-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let good_sha = sha256_bytes(b"expected-bytes");

        let err = download_and_verify_windows_installer(
            &dir,
            "0.3.2",
            &good_sha,
            None,
            |_, part| fs::write(part, b"tampered-bytes").map_err(|e| e.to_string()),
        )
        .unwrap_err();
        assert!(err.contains("SHA-256"));
        assert!(!dir.join("memos-desktop_0.3.2_x64-setup.exe").exists());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);

        let err_size = download_and_verify_windows_installer(
            &dir,
            "0.3.2",
            &good_sha,
            Some(999),
            |_, part| fs::write(part, b"expected-bytes").map_err(|e| e.to_string()),
        )
        .unwrap_err();
        assert!(err_size.contains("大小校验失败"));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);

        let _ = fs::remove_dir_all(&dir);
    }
}
