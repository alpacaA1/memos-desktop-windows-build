use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemoExportResult {
    pub path: String,
    pub dir: String,
    pub filename: String,
    pub format: String,
    pub engine: String,
}

struct TempDirGuard {
    path: PathBuf,
}

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn expected_extension(format: &str) -> Result<&'static str, String> {
    match format {
        "html" => Ok(".html"),
        "pdf" => Ok(".pdf"),
        "png" => Ok(".png"),
        "markdown" => Ok(".md"),
        _ => Err(format!("不支持的导出格式: {}", format)),
    }
}

fn validate_export_filename(filename: &str, format: &str) -> Result<(), String> {
    let trimmed = filename.trim();
    if trimmed.is_empty() || trimmed != filename {
        return Err("导出文件名无效".into());
    }
    let mut components = Path::new(filename).components();
    let is_single = matches!(components.next(), Some(Component::Normal(_)))
        && components.next().is_none();
    if !is_single || filename.contains('/') || filename.contains('\\') {
        return Err("导出文件名不能包含路径分隔符".into());
    }
    let ext = expected_extension(format)?;
    if !filename.to_ascii_lowercase().ends_with(ext) {
        return Err(format!("导出文件名必须以 {} 结尾", ext));
    }
    Ok(())
}

fn expand_home_dir(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        let home = std::env::var("HOME")
            .ok()
            .filter(|v| !v.is_empty())
            .or_else(|| std::env::var("USERPROFILE").ok().filter(|v| !v.is_empty()));
        if let Some(home) = home {
            return Path::new(&home).join(rest);
        }
    }
    PathBuf::from(trimmed)
}

fn resolve_export_dir(dir: Option<String>, local_memos_dir: Option<String>) -> PathBuf {
    if let Some(custom) = dir {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return expand_home_dir(trimmed);
        }
    }
    crate::resolve_memos_dir(local_memos_dir).join("Exports")
}

fn write_bytes_atomically(dest: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(dest) {
        if meta.file_type().is_symlink() {
            return Err("目标导出路径为符号链接，已拒绝写入".into());
        }
        if meta.is_dir() {
            return Err("目标导出路径是同名目录，无法写入文件".into());
        }
    }
    let parent = dest.parent().ok_or("无效的导出目标目录")?;
    fs::create_dir_all(parent).map_err(|e| format!("创建导出目录失败: {}", e))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let tmp = parent.join(format!(".memos-export-{}-{}.tmp", std::process::id(), stamp));
    let write_res = (|| -> Result<(), String> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|e| format!("创建临时导出文件失败: {}", e))?;
        file.write_all(bytes)
            .and_then(|_| file.sync_all())
            .map_err(|e| format!("写入导出文件失败: {}", e))?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    #[cfg(windows)]
    if dest.exists() {
        let _ = fs::remove_file(dest);
    }
    if let Err(err) = fs::rename(&tmp, dest) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("保存导出文件失败: {}", err));
    }
    Ok(())
}

fn find_chromium_binary() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(explicit) = std::env::var("MEMOS_EXPORT_CHROME_PATH") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }

    #[cfg(target_os = "macos")]
    {
        candidates.extend([
            PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
            PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium"),
            PathBuf::from("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
            PathBuf::from("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"),
            PathBuf::from("/Applications/Arc.app/Contents/MacOS/Arc"),
        ]);
        if let Ok(home) = std::env::var("HOME") {
            let apps = Path::new(&home).join("Applications");
            candidates.push(apps.join("Google Chrome.app/Contents/MacOS/Google Chrome"));
            candidates.push(apps.join("Chromium.app/Contents/MacOS/Chromium"));
            candidates.push(apps.join("Microsoft Edge.app/Contents/MacOS/Microsoft Edge"));
        }
    }

    #[cfg(target_os = "windows")]
    {
        for env_key in ["PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"] {
            if let Ok(base) = std::env::var(env_key) {
                let root = PathBuf::from(base);
                candidates.push(root.join("Google\\Chrome\\Application\\chrome.exe"));
                candidates.push(root.join("Microsoft\\Edge\\Application\\msedge.exe"));
                candidates.push(root.join("BraveSoftware\\Brave-Browser\\Application\\brave.exe"));
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        candidates.extend([
            PathBuf::from("/usr/bin/google-chrome"),
            PathBuf::from("/usr/bin/google-chrome-stable"),
            PathBuf::from("/usr/bin/chromium"),
            PathBuf::from("/usr/bin/chromium-browser"),
            PathBuf::from("/usr/bin/microsoft-edge"),
        ]);
    }

    for candidate in candidates {
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    if let Ok(path_env) = std::env::var("PATH") {
        let sep = if cfg!(windows) { ';' } else { ':' };
        let names: &[&str] = if cfg!(windows) {
            &["chrome.exe", "msedge.exe", "chromium.exe"]
        } else {
            &["google-chrome", "chromium", "chromium-browser", "microsoft-edge"]
        };
        for dir in path_env.split(sep) {
            for name in names {
                let candidate = Path::new(dir).join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    None
}

fn create_export_work_dir() -> Result<TempDirGuard, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("memos-export-{}-{}", std::process::id(), stamp));
    fs::create_dir_all(&dir).map_err(|e| format!("创建临时工作目录失败: {}", e))?;
    Ok(TempDirGuard { path: dir })
}

fn parse_render_height(dom_html: &str) -> Option<u32> {
    let marker = "data-render-height=\"";
    let start = dom_html.find(marker)? + marker.len();
    let rest = &dom_html[start..];
    let end = rest.find('"')?;
    let parsed = rest[..end].trim().parse::<u32>().ok()?;
    Some(parsed.saturating_add(4).clamp(320, 24_000))
}

fn build_chromium_cmd(binary: &Path, profile_dir: &Path) -> Command {
    let mut cmd = Command::new(binary);
    cmd.args([
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--metrics-recording-only",
        "--mute-audio",
    ]);
    cmd.arg(format!("--user-data-dir={}", profile_dir.to_string_lossy()));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd
}

fn render_with_chromium(format: &str, html: &str, dest: &Path, png_width: u32) -> Result<String, String> {
    let binary = find_chromium_binary().ok_or_else(|| {
        "未检测到本机 Chrome / Edge 浏览器，无法直接渲染 PDF 或长图。可先导出「阅读版 HTML」后在浏览器中打印存为 PDF。".to_string()
    })?;
    let work = create_export_work_dir()?;
    let html_path = work.path.join("source.html");
    let profile_dir = work.path.join("profile");
    fs::create_dir_all(&profile_dir).map_err(|e| format!("准备渲染配置目录失败: {}", e))?;
    fs::write(&html_path, html.as_bytes()).map_err(|e| format!("写入临时 HTML 失败: {}", e))?;

    let file_url = tauri::Url::from_file_path(&html_path)
        .map_err(|_| "生成临时文件 URL 失败".to_string())?
        .to_string();

    if format == "pdf" {
        let tmp_pdf = work.path.join("output.pdf");
        let output = build_chromium_cmd(&binary, &profile_dir)
            .arg("--no-pdf-header-footer")
            .arg("--print-to-pdf-no-header")
            .arg("--virtual-time-budget=1500")
            .arg(format!("--print-to-pdf={}", tmp_pdf.to_string_lossy()))
            .arg(&file_url)
            .output()
            .map_err(|e| format!("启动 PDF 渲染进程失败: {}", e))?;

        if !output.status.success() || !tmp_pdf.is_file() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            let detail = stderr.lines().last().unwrap_or("渲染进程异常退出");
            return Err(format!("生成 PDF 失败：{}", detail));
        }
        let bytes = fs::read(&tmp_pdf).map_err(|e| format!("读取生成的 PDF 失败: {}", e))?;
        if bytes.is_empty() {
            return Err("生成的 PDF 文件为空".into());
        }
        write_bytes_atomically(dest, &bytes)?;
    } else if format == "png" {
        let width = png_width.clamp(360, 1400);
        let measure_output = build_chromium_cmd(&binary, &profile_dir)
            .arg(format!("--window-size={},900", width))
            .arg("--virtual-time-budget=1500")
            .arg("--dump-dom")
            .arg(&file_url)
            .output()
            .map_err(|e| format!("测量长图高度失败: {}", e))?;

        let dom = String::from_utf8_lossy(&measure_output.stdout);
        let height = parse_render_height(&dom).unwrap_or(1400);

        let tmp_png = work.path.join("output.png");
        let shot_output = build_chromium_cmd(&binary, &profile_dir)
            .arg("--hide-scrollbars")
            .arg("--force-device-scale-factor=2")
            .arg(format!("--window-size={},{}", width, height))
            .arg("--virtual-time-budget=1500")
            .arg(format!("--screenshot={}", tmp_png.to_string_lossy()))
            .arg(&file_url)
            .output()
            .map_err(|e| format!("启动长图渲染进程失败: {}", e))?;

        if !shot_output.status.success() || !tmp_png.is_file() {
            let stderr = String::from_utf8_lossy(&shot_output.stderr);
            let detail = stderr.lines().last().unwrap_or("截图进程异常退出");
            return Err(format!("生成长图失败：{}", detail));
        }
        let bytes = fs::read(&tmp_png).map_err(|e| format!("读取生成的长图失败: {}", e))?;
        if bytes.is_empty() {
            return Err("生成的长图文件为空".into());
        }
        write_bytes_atomically(dest, &bytes)?;
    } else {
        return Err(format!("不支持的渲染格式: {}", format));
    }

    let engine = binary
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "chromium".to_string());
    Ok(engine)
}

fn validate_existing_exported_file(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("文件路径不能为空".into());
    }
    let file_path = PathBuf::from(trimmed);
    let meta = fs::symlink_metadata(&file_path).map_err(|_| "导出文件不存在或已被移动".to_string())?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err("目标路径不是有效的导出文件".into());
    }
    let ext = file_path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(ext.as_str(), "html" | "pdf" | "png" | "md") {
        return Err("仅支持打开或定位导出的 HTML、PDF、PNG 或 Markdown 文件".into());
    }
    Ok(file_path)
}

#[tauri::command]
pub async fn get_default_export_dir(local_memos_dir: Option<String>) -> Result<String, String> {
    let dir = resolve_export_dir(None, local_memos_dir);
    Ok(dir.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn pick_export_dir(initial_dir: Option<String>) -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let mut script = String::from("try\n");
            if let Some(dir) = initial_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let expanded = expand_home_dir(dir);
                if expanded.is_dir() {
                    let escaped = expanded
                        .to_string_lossy()
                        .replace('\\', "\\\\")
                        .replace('"', "\\\"");
                    script.push_str(&format!(
                        "set chosen to choose folder with prompt \"选择 Memo 导出目录\" default location (POSIX file \"{}\")\n",
                        escaped
                    ));
                } else {
                    script.push_str("set chosen to choose folder with prompt \"选择 Memo 导出目录\"\n");
                }
            } else {
                script.push_str("set chosen to choose folder with prompt \"选择 Memo 导出目录\"\n");
            }
            script.push_str("return POSIX path of chosen\non error number -128\nreturn \"\"\nend try");
            let output = Command::new("osascript")
                .arg("-e")
                .arg(script)
                .output()
                .map_err(|e| format!("打开文件夹选择器失败: {}", e))?;
            if !output.status.success() {
                return Err("打开文件夹选择器失败".into());
            }
            let picked = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if picked.is_empty() {
                Ok(None)
            } else {
                Ok(Some(picked.trim_end_matches('/').to_string()))
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(target_os = "windows")]
    {
        tauri::async_runtime::spawn_blocking(move || {
            use std::os::windows::process::CommandExt;
            let initial = initial_dir
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(expand_home_dir)
                .filter(|p| p.is_dir())
                .map(|p| p.to_string_lossy().replace('\'', "''"));
            let mut ps = String::from(
                "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; \
                 Add-Type -AssemblyName System.Windows.Forms; \
                 $d = New-Object System.Windows.Forms.FolderBrowserDialog; \
                 $d.Description = '选择 Memo 导出目录'; \
                 $d.UseDescriptionForTitle = $true; ",
            );
            if let Some(dir) = initial {
                ps.push_str(&format!("$d.SelectedPath = '{}'; ", dir));
            }
            ps.push_str(
                "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { \
                 Write-Output $d.SelectedPath }",
            );
            let output = Command::new("powershell")
                .creation_flags(0x08000000)
                .args(["-NoProfile", "-STA", "-Command", &ps])
                .output()
                .map_err(|e| format!("打开文件夹选择器失败: {}", e))?;
            if !output.status.success() {
                return Err("打开文件夹选择器失败".into());
            }
            let picked = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if picked.is_empty() {
                Ok(None)
            } else {
                Ok(Some(picked.trim_end_matches(['\\', '/']).to_string()))
            }
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let _ = initial_dir;
        Ok(None)
    }
}

#[tauri::command]
pub async fn export_memo_document(
    dir: Option<String>,
    local_memos_dir: Option<String>,
    filename: String,
    format: String,
    content: String,
    png_width: Option<u32>,
) -> Result<MemoExportResult, String> {
    validate_export_filename(&filename, &format)?;
    let target_dir = resolve_export_dir(dir, local_memos_dir);
    let dest = target_dir.join(&filename);
    let format_clone = format.clone();
    let filename_clone = filename.clone();
    let width = png_width.unwrap_or(680);

    tauri::async_runtime::spawn_blocking(move || {
        let engine = match format_clone.as_str() {
            "html" | "markdown" => {
                write_bytes_atomically(&dest, content.as_bytes())?;
                "native".to_string()
            }
            "pdf" | "png" => render_with_chromium(&format_clone, &content, &dest, width)?,
            other => return Err(format!("不支持的导出格式: {}", other)),
        };

        Ok(MemoExportResult {
            path: dest.to_string_lossy().to_string(),
            dir: target_dir.to_string_lossy().to_string(),
            filename: filename_clone,
            format: format_clone,
            engine,
        })
    })
    .await
    .map_err(|e| format!("导出任务异常: {}", e))?
}

#[tauri::command]
pub async fn reveal_exported_file(path: String) -> Result<(), String> {
    let file_path = validate_existing_exported_file(&path)?;
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg("-R")
            .arg(&file_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let escaped = file_path.to_string_lossy().replace('"', "");
        Command::new("explorer")
            .raw_arg(format!("/select,\"{}\"", escaped))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(parent) = file_path.parent() {
            Command::new("xdg-open")
                .arg(parent)
                .spawn()
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn open_exported_file(path: String) -> Result<(), String> {
    let file_path = validate_existing_exported_file(&path)?;
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&file_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "windows")]
    {
        Command::new("explorer")
            .arg(&file_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(&file_path)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_export_filenames_strictly() {
        assert!(validate_export_filename("浪漫生活.html", "html").is_ok());
        assert!(validate_export_filename("浪漫生活.pdf", "pdf").is_ok());
        assert!(validate_export_filename("浪漫生活.png", "png").is_ok());
        assert!(validate_export_filename("浪漫生活.md", "markdown").is_ok());

        assert!(validate_export_filename("../escape.html", "html").is_err());
        assert!(validate_export_filename("sub/file.html", "html").is_err());
        assert!(validate_export_filename("wrong.txt", "html").is_err());
        assert!(validate_export_filename("wrong.html", "pdf").is_err());
        assert!(validate_export_filename("", "html").is_err());
    }

    #[test]
    fn parses_and_clamps_render_height() {
        assert_eq!(
            parse_render_height("<html lang=\"zh-CN\" data-render-height=\"2480\">"),
            Some(2484)
        );
        assert_eq!(
            parse_render_height("<html data-render-height=\"100\">"),
            Some(320)
        );
        assert_eq!(
            parse_render_height("<html data-render-height=\"999999\">"),
            Some(24_000)
        );
        assert_eq!(parse_render_height("<html><body></body></html>"), None);
    }

    #[test]
    fn writes_html_atomically_without_leaving_temp_files() {
        let guard = create_export_work_dir().unwrap();
        let dest = guard.path.join("sample.html");
        write_bytes_atomically(&dest, b"<!DOCTYPE html><html></html>").unwrap();
        assert_eq!(
            fs::read_to_string(&dest).unwrap(),
            "<!DOCTYPE html><html></html>"
        );
        let leftovers: Vec<_> = fs::read_dir(&guard.path)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }
}
