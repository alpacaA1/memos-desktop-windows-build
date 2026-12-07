use std::collections::HashSet;
use std::process::Command;
use std::sync::{Mutex, OnceLock};

static FONT_CACHE: OnceLock<Mutex<Option<Vec<String>>>> = OnceLock::new();

fn font_cache() -> &'static Mutex<Option<Vec<String>>> {
    FONT_CACHE.get_or_init(|| Mutex::new(None))
}

pub(crate) fn is_usable_font_name(name: &str) -> bool {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.len() > 120 {
        return false;
    }
    if trimmed.starts_with('.') || trimmed.starts_with('@') {
        return false;
    }
    !trimmed
        .chars()
        .any(|ch| ch.is_control() || matches!(ch, ';' | '{' | '}' | '<' | '>'))
}

pub(crate) fn normalize_font_list<I>(raw: I) -> Vec<String>
where
    I: IntoIterator<Item = String>,
{
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for entry in raw {
        let trimmed = entry.trim();
        if !is_usable_font_name(trimmed) {
            continue;
        }
        let key = trimmed.to_lowercase();
        if seen.insert(key) {
            result.push(trimmed.to_string());
        }
    }
    result.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()).then_with(|| a.cmp(b)));
    result
}

#[cfg(target_os = "macos")]
fn collect_system_fonts_uncached() -> Result<Vec<String>, String> {
    let script = r#"
ObjC.import("AppKit");
var families = $.NSFontManager.sharedFontManager.availableFontFamilies;
var list = [];
for (var i = 0; i < families.count; i++) {
  list.push(ObjC.unwrap(families.objectAtIndex(i)));
}
JSON.stringify(list);
"#;
    let output = Command::new("/usr/bin/osascript")
        .args(["-l", "JavaScript", "-e", script])
        .output()
        .map_err(|error| format!("无法读取 macOS 本机字体列表: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "读取 macOS 本机字体列表失败".into()
        } else {
            format!("读取 macOS 本机字体列表失败: {stderr}")
        });
    }
    let parsed: Vec<String> = serde_json::from_slice(&output.stdout)
        .map_err(|error| format!("解析 macOS 字体列表失败: {error}"))?;
    Ok(normalize_font_list(parsed))
}

#[cfg(target_os = "windows")]
fn collect_system_fonts_uncached() -> Result<Vec<String>, String> {
    use std::os::windows::process::CommandExt;

    let script = "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Add-Type -AssemblyName System.Drawing; (New-Object System.Drawing.Text.InstalledFontCollection).Families | ForEach-Object { $_.Name }";
    let mut command = Command::new("powershell.exe");
    command.creation_flags(0x08000000);
    command.args(["-NoProfile", "-NonInteractive", "-Command", script]);
    let output = command
        .output()
        .map_err(|error| format!("无法读取 Windows 本机字体列表: {error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "读取 Windows 本机字体列表失败".into()
        } else {
            format!("读取 Windows 本机字体列表失败: {stderr}")
        });
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed = stdout.lines().map(|line| line.trim().to_string());
    Ok(normalize_font_list(parsed))
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn collect_system_fonts_uncached() -> Result<Vec<String>, String> {
    let output = Command::new("fc-list")
        .args([":", "family"])
        .output()
        .map_err(|error| format!("无法读取本机字体列表: {error}"))?;
    if !output.status.success() {
        return Err("读取本机字体列表失败".into());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let parsed = stdout
        .lines()
        .flat_map(|line| line.split(','))
        .map(|item| item.trim().to_string());
    Ok(normalize_font_list(parsed))
}

#[tauri::command]
pub async fn list_system_fonts(refresh: Option<bool>) -> Result<Vec<String>, String> {
    let force_refresh = refresh.unwrap_or(false);
    if !force_refresh {
        if let Ok(cache) = font_cache().lock() {
            if let Some(fonts) = cache.as_ref() {
                return Ok(fonts.clone());
            }
        }
    }

    let fonts = tauri::async_runtime::spawn_blocking(collect_system_fonts_uncached)
        .await
        .map_err(|error| format!("读取本机字体任务异常: {error}"))??;

    if let Ok(mut cache) = font_cache().lock() {
        *cache = Some(fonts.clone());
    }
    Ok(fonts)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_filters_and_deduplicates_font_names() {
        let raw = vec![
            "  PingFang SC  ".to_string(),
            ".SF NS".to_string(),
            "@SimSun".to_string(),
            "pingfang sc".to_string(),
            "LXGW WenKai".to_string(),
            "Bad;Font".to_string(),
            "".to_string(),
            "Arial".to_string(),
            "微软雅黑".to_string(),
        ];
        assert_eq!(
            normalize_font_list(raw),
            vec![
                "Arial".to_string(),
                "LXGW WenKai".to_string(),
                "PingFang SC".to_string(),
                "微软雅黑".to_string(),
            ]
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn reads_installed_macos_fonts() {
        let fonts = collect_system_fonts_uncached().unwrap();
        assert!(!fonts.is_empty());
        assert!(fonts.iter().all(|name| is_usable_font_name(name)));
    }
}
