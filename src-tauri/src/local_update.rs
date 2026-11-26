use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::AppHandle;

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
