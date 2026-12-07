//! Safe allowlisted network helpers for Footprint Stage 3:
//! 1. Expand known map short links (Amap, Baidu, Tencent, Google, Apple Maps) without WebView CORS issues.
//! 2. Proxy optional user-supplied Amap Web Service POI search (sending only keyword + city, never user records).

#[cfg(not(target_os = "android"))]
use std::process::Command;

const ALLOWED_MAP_HOSTS: &[&str] = &[
    "surl.amap.com",
    "wb.amap.com",
    "uri.amap.com",
    "ditu.amap.com",
    "m.amap.com",
    "www.amap.com",
    "amap.com",
    "maps.app.goo.gl",
    "goo.gl",
    "maps.apple.com",
    "j.map.baidu.com",
    "map.baidu.com",
    "map.qq.com",
    "apis.map.qq.com",
];

pub(crate) fn validate_map_url(raw: &str) -> Result<tauri::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(|c| c.is_control()) {
        return Err("地图链接格式无效".into());
    }
    let parsed = tauri::Url::parse(trimmed).map_err(|_| "地图链接格式无效".to_string())?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err("仅支持 http/https 地图链接".into());
    }
    let host = parsed
        .host_str()
        .map(str::to_ascii_lowercase)
        .ok_or("地图链接缺少域名")?;
    if !ALLOWED_MAP_HOSTS.contains(&host.as_str()) {
        return Err("仅允许展开高德、百度、腾讯、苹果或 Google 地图链接".into());
    }
    Ok(parsed)
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 3);
    for byte in input.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char);
            }
            _ => {
                out.push_str(&format!("%{:02X}", byte));
            }
        }
    }
    out
}

/// Extract an embedded redirect/coordinate URL from HTML if a map shortener redirects via JS/meta.
pub(crate) fn extract_embedded_map_url(html: &str) -> Option<String> {
    for needle in [
        "https://uri.amap.com/",
        "https://ditu.amap.com/",
        "https://www.amap.com/",
        "https://m.amap.com/",
        "https://www.google.com/maps",
        "https://maps.google.com/",
        "https://map.baidu.com/",
        "https://api.map.baidu.com/",
        "https://map.qq.com/",
        "https://apis.map.qq.com/",
    ] {
        if let Some(start) = html.find(needle) {
            let tail = &html[start..];
            let end = tail
                .find(|ch: char| ch.is_whitespace() || matches!(ch, '"' | '\'' | '<' | '>' | '\\'))
                .unwrap_or(tail.len());
            let candidate = &tail[..end];
            if candidate.len() > needle.len() + 4 && candidate.len() <= 2048 {
                return Some(candidate.replace("&amp;", "&"));
            }
        }
    }
    None
}

#[tauri::command]
pub async fn expand_map_short_url(url: String) -> Result<String, String> {
    let parsed = validate_map_url(&url)?;
    let target = parsed.to_string();

    #[cfg(target_os = "android")]
    {
        let _ = target;
        return Err("手机端暂不支持自动展开短链接，请粘贴完整链接或直接手选位置".into());
    }

    #[cfg(not(target_os = "android"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let proxy = crate::webdav_proxy::system_proxy_for(
                parsed.host_str().unwrap_or_default(),
            )?;
            let mut command = Command::new("curl");
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x08000000);
            }
            command.args([
                "-q",
                "--silent",
                "--show-error",
                "--location",
                "--max-redirs",
                "6",
                "--connect-timeout",
                "8",
                "--max-time",
                "12",
                "--proto",
                "=http,https",
                "--max-filesize",
                "262144",
                "--user-agent",
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
                "--write-out",
                "\n__MEMOS_FINAL_URL__:%{url_effective}",
                "--url",
                &target,
            ]);
            if let Some(proxy) = proxy {
                command.args(["--proxy", &proxy]);
            }
            let output = command
                .output()
                .map_err(|error| format!("展开地图链接失败: {error}"))?;
            if !output.status.success() {
                return Err("无法访问地图短链接，请检查网络或改用完整链接".into());
            }
            let stdout = String::from_utf8_lossy(&output.stdout);
            let marker = "\n__MEMOS_FINAL_URL__:";
            let (body, effective) = match stdout.rfind(marker) {
                Some(idx) => (&stdout[..idx], stdout[idx + marker.len()..].trim()),
                None => (stdout.as_ref(), target.as_str()),
            };
            if effective != target && effective.starts_with("http") {
                return Ok(effective.to_string());
            }
            if let Some(embedded) = extract_embedded_map_url(body) {
                return Ok(embedded);
            }
            Ok(effective.to_string())
        })
        .await
        .map_err(|error| format!("展开地图链接任务异常: {error}"))?
    }
}

#[tauri::command]
pub async fn search_amap_poi(
    key: String,
    keywords: String,
    city: String,
) -> Result<serde_json::Value, String> {
    let key = key.trim().to_string();
    let keywords = keywords.trim().to_string();
    let city = city.trim().to_string();
    if key.is_empty() || key.len() > 128 || !key.bytes().all(|b| b.is_ascii_alphanumeric()) {
        return Err("高德 Key 格式无效".into());
    }
    if keywords.is_empty() || keywords.len() > 120 {
        return Err("搜索关键词无效".into());
    }
    let city = if city.is_empty() { "苏州".to_string() } else { city };

    #[cfg(target_os = "android")]
    {
        let _ = (key, keywords, city);
        return Err("ANDROID_FETCH_FALLBACK".into());
    }

    #[cfg(not(target_os = "android"))]
    {
        tauri::async_runtime::spawn_blocking(move || {
            let url = format!(
                "https://restapi.amap.com/v3/place/text?key={}&keywords={}&city={}&citylimit=true&offset=8&page=1&extensions=base",
                percent_encode(&key),
                percent_encode(&keywords),
                percent_encode(&city),
            );
            let proxy = crate::webdav_proxy::system_proxy_for("restapi.amap.com")?;
            let mut command = Command::new("curl");
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x08000000);
            }
            command.args([
                "-q",
                "--silent",
                "--show-error",
                "--connect-timeout",
                "8",
                "--max-time",
                "12",
                "--max-redirs",
                "0",
                "--proto",
                "=https",
                "--max-filesize",
                "262144",
                "--url",
                &url,
            ]);
            if let Some(proxy) = proxy {
                command.args(["--proxy", &proxy]);
            }
            let output = command
                .output()
                .map_err(|error| format!("高德搜索请求失败: {error}"))?;
            if !output.status.success() {
                return Err("无法连接高德搜索服务，请检查网络".into());
            }
            serde_json::from_slice::<serde_json::Value>(&output.stdout)
                .map_err(|error| format!("高德搜索返回数据无效: {error}"))
        })
        .await
        .map_err(|error| format!("高德搜索任务异常: {error}"))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowlists_only_known_map_hosts() {
        assert!(validate_map_url("https://surl.amap.com/abc123").is_ok());
        assert!(validate_map_url("https://maps.app.goo.gl/xyz").is_ok());
        assert!(validate_map_url("https://j.map.baidu.com/99/abc").is_ok());
        assert!(validate_map_url("https://maps.apple.com/?ll=31.32,120.71").is_ok());
        assert!(validate_map_url("http://127.0.0.1:8080/secret").is_err());
        assert!(validate_map_url("https://example.com/map").is_err());
        assert!(validate_map_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn extracts_embedded_amap_url_from_html() {
        let html = r#"<script>location.href="https://uri.amap.com/marker?position=120.7135,31.3204&amp;name=Eslite";</script>"#;
        assert_eq!(
            extract_embedded_map_url(html).as_deref(),
            Some("https://uri.amap.com/marker?position=120.7135,31.3204&name=Eslite")
        );
    }
}
