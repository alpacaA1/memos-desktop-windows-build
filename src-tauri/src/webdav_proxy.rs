//! curl does not inherit macOS or Windows manual network proxy settings.
//! Resolve the existing system proxy once per sync batch without changing those settings.

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn has_explicit_proxy_env() -> bool {
    ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY"]
        .iter()
        .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()))
}

#[cfg(target_os = "macos")]
pub(crate) fn system_proxy() -> Result<Option<String>, String> {
    system_proxy_for("dav.jianguoyun.com")
}

#[cfg(target_os = "macos")]
pub(crate) fn system_proxy_for(host: &str) -> Result<Option<String>, String> {
    // Explicit curl environment settings retain priority, including NO_PROXY.
    if has_explicit_proxy_env() {
        return Ok(None);
    }
    let output = std::process::Command::new("/usr/sbin/scutil")
        .arg("--proxy")
        .output()
        .map_err(|_| "无法读取 macOS 系统代理设置".to_string())?;
    if !output.status.success() {
        return Err("无法读取 macOS 系统代理设置".into());
    }
    let settings = std::str::from_utf8(&output.stdout)
        .map_err(|_| "macOS 系统代理设置格式无效".to_string())?;
    proxy_for_settings(settings, host)
}

#[cfg(target_os = "windows")]
pub(crate) fn system_proxy() -> Result<Option<String>, String> {
    system_proxy_for("dav.jianguoyun.com")
}

#[cfg(target_os = "windows")]
pub(crate) fn system_proxy_for(host: &str) -> Result<Option<String>, String> {
    if has_explicit_proxy_env() {
        return Ok(None);
    }
    let enabled = windows_reg::read_dword("ProxyEnable")?.unwrap_or(0) == 1;
    let auto_config = windows_reg::read_string("AutoConfigURL")?
        .is_some_and(|value| !value.trim().is_empty());
    let server = windows_reg::read_string("ProxyServer")?.unwrap_or_default();
    let override_list = windows_reg::read_string("ProxyOverride")?;
    windows_proxy_for_settings(enabled, &server, override_list.as_deref(), auto_config, host)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub(crate) fn system_proxy() -> Result<Option<String>, String> {
    Ok(None)
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub(crate) fn system_proxy_for(_host: &str) -> Result<Option<String>, String> {
    Ok(None)
}

#[cfg(target_os = "windows")]
mod windows_reg {
    use std::ffi::c_void;
    use std::ptr;

    // Win32 HKEY_CURRENT_USER is sign-extended from LONG (0xFFFFFFFF80000001 on 64-bit).
    const HKEY_CURRENT_USER: isize = 0x8000_0001_u32 as i32 as isize;
    const RRF_RT_REG_SZ: u32 = 0x0000_0002;
    const RRF_RT_REG_DWORD: u32 = 0x0000_0010;
    const ERROR_SUCCESS: i32 = 0;
    const ERROR_FILE_NOT_FOUND: i32 = 2;
    const SUBKEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";

    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: isize,
            subkey: *const u16,
            value: *const u16,
            flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut c_void,
            pcb_data: *mut u32,
        ) -> i32;
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub(super) fn read_dword(name: &str) -> Result<Option<u32>, String> {
        let subkey = wide(SUBKEY);
        let value_name = wide(name);
        let mut data: u32 = 0;
        let mut size = std::mem::size_of::<u32>() as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                value_name.as_ptr(),
                RRF_RT_REG_DWORD,
                ptr::null_mut(),
                (&mut data as *mut u32).cast(),
                &mut size,
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS {
            return Err("无法读取 Windows 系统代理设置".into());
        }
        Ok(Some(data))
    }

    pub(super) fn read_string(name: &str) -> Result<Option<String>, String> {
        let subkey = wide(SUBKEY);
        let value_name = wide(name);
        let mut size: u32 = 0;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                value_name.as_ptr(),
                RRF_RT_REG_SZ,
                ptr::null_mut(),
                ptr::null_mut(),
                &mut size,
            )
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS || size == 0 || size > 64 * 1024 {
            return if size == 0 && status == ERROR_SUCCESS {
                Ok(Some(String::new()))
            } else {
                Err("无法读取 Windows 系统代理设置".into())
            };
        }
        let mut buf = vec![0u16; (size as usize).div_ceil(2)];
        let mut buf_size = (buf.len() * 2) as u32;
        let status = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                value_name.as_ptr(),
                RRF_RT_REG_SZ,
                ptr::null_mut(),
                buf.as_mut_ptr().cast(),
                &mut buf_size,
            )
        };
        if status != ERROR_SUCCESS {
            return Err("无法读取 Windows 系统代理设置".into());
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16(&buf[..len])
            .map(Some)
            .map_err(|_| "Windows 系统代理设置格式无效".into())
    }
}

#[cfg(any(target_os = "macos", test))]
fn setting<'a>(source: &'a str, key: &str) -> Option<&'a str> {
    source.lines().find_map(|line| {
        let (name, value) = line.trim().split_once(" : ")?;
        (name == key).then_some(value.trim())
    })
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn matches_exception(pattern: &str, host: &str) -> bool {
    let pattern = pattern.to_ascii_lowercase();
    let host = host.to_ascii_lowercase();
    let (pattern, host) = (pattern.as_bytes(), host.as_bytes());
    let (mut p, mut h, mut star, mut retry) = (0, 0, None, 0);
    while h < host.len() {
        if p < pattern.len() && (pattern[p] == b'?' || pattern[p] == host[h]) {
            p += 1;
            h += 1;
        } else if p < pattern.len() && pattern[p] == b'*' {
            star = Some(p);
            p += 1;
            retry = h;
        } else if let Some(index) = star {
            retry += 1;
            h = retry;
            p = index + 1;
        } else {
            return false;
        }
    }
    while p < pattern.len() && pattern[p] == b'*' {
        p += 1;
    }
    p == pattern.len()
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn validate_proxy_host(raw_host: &str, label: &str) -> Result<String, String> {
    if raw_host.is_empty() || raw_host.len() > 253 {
        return Err(format!("{label}地址无效"));
    }
    if let Ok(address) = raw_host
        .trim_matches(['[', ']'])
        .parse::<std::net::Ipv6Addr>()
    {
        Ok(format!("[{address}]"))
    } else if raw_host
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        Ok(raw_host.to_string())
    } else {
        Err(format!("{label}地址无效"))
    }
}

#[cfg(any(target_os = "windows", test))]
fn parse_windows_host_port(raw: &str) -> Result<(String, u16), String> {
    let trimmed = raw
        .trim()
        .strip_prefix("http://")
        .or_else(|| raw.trim().strip_prefix("https://"))
        .or_else(|| raw.trim().strip_prefix("socks5://"))
        .or_else(|| raw.trim().strip_prefix("socks5h://"))
        .or_else(|| raw.trim().strip_prefix("socks://"))
        .unwrap_or(raw.trim());
    let (host_part, port_part) = if let Some(rest) = trimmed.strip_prefix('[') {
        let (addr, after) = rest.split_once("]:").ok_or("Windows 系统代理地址无效")?;
        (addr, after)
    } else {
        trimmed.rsplit_once(':').ok_or("Windows 系统代理端口无效")?
    };
    let host = validate_proxy_host(host_part, "Windows 系统代理")?;
    let port = port_part
        .parse::<u16>()
        .ok()
        .filter(|port| *port > 0)
        .ok_or("Windows 系统代理端口无效")?;
    Ok((host, port))
}

#[cfg(any(target_os = "windows", test))]
fn windows_proxy_for_settings(
    enabled: bool,
    server: &str,
    override_list: Option<&str>,
    auto_config: bool,
    host: &str,
) -> Result<Option<String>, String> {
    if !enabled || auto_config {
        return Ok(None);
    }
    let server = server.trim();
    if server.is_empty() {
        return Ok(None);
    }
    if let Some(overrides) = override_list {
        for entry in overrides.split(';').map(str::trim).filter(|s| !s.is_empty()) {
            if entry.eq_ignore_ascii_case("<local>") {
                if !host.contains('.') {
                    return Ok(None);
                }
            } else if matches_exception(entry, host) {
                return Ok(None);
            }
        }
    }
    let (scheme, target) = if server.contains('=') {
        let mut https_target = None;
        let mut socks_target = None;
        for part in server.split(';').map(str::trim).filter(|s| !s.is_empty()) {
            if let Some((proto, addr)) = part.split_once('=') {
                let proto = proto.trim().to_ascii_lowercase();
                let addr = addr.trim();
                if proto == "https" && !addr.is_empty() {
                    https_target = Some(addr);
                } else if proto == "socks" && !addr.is_empty() {
                    socks_target = Some(addr);
                }
            }
        }
        if let Some(addr) = https_target {
            ("http", addr)
        } else if let Some(addr) = socks_target {
            ("socks5h", addr)
        } else {
            return Ok(None);
        }
    } else if server.to_ascii_lowercase().starts_with("socks") {
        ("socks5h", server)
    } else {
        ("http", server)
    };
    let (proxy_host, port) = parse_windows_host_port(target)?;
    Ok(Some(format!("{scheme}://{proxy_host}:{port}")))
}

#[cfg(any(target_os = "macos", test))]
fn proxy_for_settings(source: &str, host: &str) -> Result<Option<String>, String> {
    // PAC execution needs an OS URL resolver; keep the existing curl behavior
    // for automatic configurations rather than interpreting their scripts.
    if setting(source, "ProxyAutoConfigEnable") == Some("1")
        || setting(source, "ProxyAutoDiscoveryEnable") == Some("1")
        || (setting(source, "ExcludeSimpleHostnames") == Some("1") && !host.contains('.'))
    {
        return Ok(None);
    }
    let mut exceptions = false;
    for line in source.lines().map(str::trim) {
        if line.starts_with("ExceptionsList : <array>") {
            exceptions = true;
        } else if exceptions && line == "}" {
            exceptions = false;
        } else if exceptions {
            if let Some((_, patterns)) = line.split_once(" : ") {
                if patterns
                    .split(',')
                    .any(|pattern| matches_exception(pattern.trim(), host))
                {
                    return Ok(None);
                }
            }
        }
    }
    let (prefix, scheme) = if setting(source, "HTTPSEnable") == Some("1") {
        ("HTTPS", "http") // A macOS Secure Web Proxy is an HTTP CONNECT proxy.
    } else if setting(source, "SOCKSEnable") == Some("1") {
        ("SOCKS", "socks5h")
    } else {
        return Ok(None);
    };
    let proxy_host = setting(source, &format!("{prefix}Proxy"))
        .ok_or("macOS 系统代理地址无效")?;
    let proxy_host = validate_proxy_host(proxy_host, "macOS 系统代理")?;
    let port = setting(source, &format!("{prefix}Port"))
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|port| *port > 0)
        .ok_or("macOS 系统代理端口无效")?;
    Ok(Some(format!("{scheme}://{proxy_host}:{port}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MANUAL: &str = "<dictionary> {\nHTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7890\nSOCKSEnable : 1\nSOCKSProxy : 127.0.0.1\nSOCKSPort : 7890\nProxyAutoConfigEnable : 0\n}";

    #[test]
    fn manual_secure_web_proxy_uses_connect_and_socks_resolves_remote_dns() {
        assert_eq!(
            proxy_for_settings(MANUAL, "dav.jianguoyun.com").unwrap(),
            Some("http://127.0.0.1:7890".into())
        );
        assert_eq!(
            proxy_for_settings(
                &MANUAL.replace("HTTPSEnable : 1", "HTTPSEnable : 0"),
                "dav.jianguoyun.com"
            )
            .unwrap(),
            Some("socks5h://127.0.0.1:7890".into())
        );
        assert_eq!(
            proxy_for_settings(&MANUAL.replace("127.0.0.1", "::1"), "dav.jianguoyun.com").unwrap(),
            Some("http://[::1]:7890".into())
        );
    }

    #[test]
    fn disabled_automatic_and_bypassed_proxies_keep_existing_route() {
        assert_eq!(
            proxy_for_settings(
                "HTTPEnable : 1\nHTTPProxy : 127.0.0.1\nHTTPPort : 7890",
                "dav.jianguoyun.com"
            )
            .unwrap(),
            None
        );
        for key in ["ProxyAutoConfigEnable", "ProxyAutoDiscoveryEnable"] {
            let settings = format!("{key} : 1\n{MANUAL}");
            assert_eq!(
                proxy_for_settings(&settings, "dav.jianguoyun.com").unwrap(),
                None
            );
        }
        for pattern in [
            "*.jianguoyun.com",
            "DAV.JIANGUOYUN.COM",
            "*",
            "localhost,*.jianguoyun.com",
        ] {
            let settings = format!("ExceptionsList : <array> {{\n0 : {pattern}\n}}\n{MANUAL}");
            assert_eq!(
                proxy_for_settings(&settings, "dav.jianguoyun.com").unwrap(),
                None
            );
        }
        let settings = format!(
            "ExceptionsList : <array> {{\n0 : localhost,*.local,127.*,192.168.*\n}}\n{MANUAL}"
        );
        assert_eq!(
            proxy_for_settings(&settings, "dav.jianguoyun.com").unwrap(),
            Some("http://127.0.0.1:7890".into())
        );
    }

    #[test]
    fn malformed_enabled_proxy_does_not_fall_back_to_direct_or_expose_values() {
        for (old, new) in [
            ("7890", "0"),
            ("7890", "65536"),
            ("127.0.0.1", "private:password@proxy.invalid"),
            ("127.0.0.1", "proxy.invalid/path"),
        ] {
            let error =
                proxy_for_settings(&MANUAL.replace(old, new), "dav.jianguoyun.com").unwrap_err();
            assert!(error.starts_with("macOS 系统代理"));
            assert!(!error.contains(new));
        }
    }

    #[test]
    fn exception_patterns_do_not_match_unrelated_domains() {
        assert!(!matches_exception(
            "*.jianguoyun.com",
            "dav.jianguoyun.com.invalid"
        ));
        assert!(!matches_exception("*.local", "dav.jianguoyun.com"));
        assert!(matches_exception(
            "dav.?ianguoyun.com",
            "dav.jianguoyun.com"
        ));
    }

    #[test]
    fn windows_manual_proxy_supports_single_per_protocol_socks_and_ipv6() {
        assert_eq!(
            windows_proxy_for_settings(true, "127.0.0.1:7890", None, false, "sync.example.workers.dev").unwrap(),
            Some("http://127.0.0.1:7890".into())
        );
        assert_eq!(
            windows_proxy_for_settings(true, "http://127.0.0.1:7890", None, false, "sync.example.workers.dev").unwrap(),
            Some("http://127.0.0.1:7890".into())
        );
        assert_eq!(
            windows_proxy_for_settings(
                true,
                "http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892",
                None,
                false,
                "sync.example.workers.dev"
            )
            .unwrap(),
            Some("http://127.0.0.1:7891".into())
        );
        assert_eq!(
            windows_proxy_for_settings(
                true,
                "http=127.0.0.1:7890;socks=127.0.0.1:1080",
                None,
                false,
                "sync.example.workers.dev"
            )
            .unwrap(),
            Some("socks5h://127.0.0.1:1080".into())
        );
        assert_eq!(
            windows_proxy_for_settings(true, "[::1]:7890", None, false, "sync.example.workers.dev").unwrap(),
            Some("http://[::1]:7890".into())
        );
    }

    #[test]
    fn windows_disabled_pac_and_bypassed_proxies_keep_direct_route() {
        assert_eq!(
            windows_proxy_for_settings(false, "127.0.0.1:7890", None, false, "sync.example.workers.dev").unwrap(),
            None
        );
        assert_eq!(
            windows_proxy_for_settings(true, "127.0.0.1:7890", None, true, "sync.example.workers.dev").unwrap(),
            None
        );
        assert_eq!(
            windows_proxy_for_settings(true, "http=127.0.0.1:7890", None, false, "sync.example.workers.dev").unwrap(),
            None
        );
        assert_eq!(
            windows_proxy_for_settings(
                true,
                "127.0.0.1:7890",
                Some("localhost;*.workers.dev;<local>"),
                false,
                "sync.example.workers.dev"
            )
            .unwrap(),
            None
        );
        assert_eq!(
            windows_proxy_for_settings(
                true,
                "127.0.0.1:7890",
                Some("localhost;127.*;<local>"),
                false,
                "intranet"
            )
            .unwrap(),
            None
        );
        assert_eq!(
            windows_proxy_for_settings(
                true,
                "127.0.0.1:7890",
                Some("localhost;127.*;<local>"),
                false,
                "sync.example.workers.dev"
            )
            .unwrap(),
            Some("http://127.0.0.1:7890".into())
        );
    }

    #[test]
    fn windows_malformed_proxy_does_not_leak_value() {
        for bad in [
            "127.0.0.1:0",
            "127.0.0.1:70000",
            "private:secret@proxy.invalid:7890",
            "proxy.invalid/path:7890",
        ] {
            let error = windows_proxy_for_settings(true, bad, None, false, "sync.example.workers.dev").unwrap_err();
            assert!(error.starts_with("Windows 系统代理"));
            assert!(!error.contains("secret"));
            assert!(!error.contains("proxy.invalid"));
        }
    }
}
