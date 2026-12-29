#![cfg_attr(not(target_os = "windows"), allow(dead_code))]
//! Device-local Windows Explorer/Desktop Spacebar Quick Look preview for Markdown files.
//!
//! Architecture:
//! - On Windows, a lightweight `WH_KEYBOARD_LL` hook runs on a dedicated message-loop thread
//!   only when enabled. The hook callback performs microsecond-scale checks (key, modifiers,
//!   foreground class) and never runs COM/UIA calls inline.
//! - A dedicated COM STA worker thread verifies focus (via `GetGUIThreadInfo` + UI Automation),
//!   resolves the active Explorer tab (Win10 & Win11 `ShellTabWindowClass`) or Desktop selection
//!   via `IShellWindows` / `IShellBrowser` / `IFolderView`, validates `.md`/`.markdown`, and opens
//!   or toggles a reusable Tauri preview window.

use std::{
    fs::{self, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

const CONFIG_FILENAME: &str = "windows-quicklook.json";
const MAX_PREVIEW_BYTES: usize = 1024 * 1024;
pub const QUICKLOOK_WINDOW_LABEL: &str = "quicklook-preview";
const QUICKLOOK_WINDOW_URL: &str = "index.html?view=quicklook-preview";
const QUICKLOOK_UPDATED_EVENT: &str = "memos_quicklook_preview_updated";

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuickLookTrigger {
    Space,
    AltSpace,
}

impl Default for QuickLookTrigger {
    fn default() -> Self {
        Self::Space
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WindowsQuickLookConfig {
    pub enabled: bool,
    pub trigger: QuickLookTrigger,
}

impl Default for WindowsQuickLookConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            trigger: QuickLookTrigger::Space,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowsQuickLookStatus {
    pub platform: &'static str,
    pub supported: bool,
    pub active: bool,
    pub detail: String,
    pub config: WindowsQuickLookConfig,
}

impl Default for WindowsQuickLookStatus {
    fn default() -> Self {
        let supported = cfg!(target_os = "windows");
        let config = WindowsQuickLookConfig::default();
        Self {
            platform: platform(),
            supported,
            active: false,
            detail: if supported {
                "正在初始化资源管理器空格预览…".into()
            } else {
                "macOS 请使用访达自带的空格快速查看".into()
            },
            config,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuickLookPreviewPayload {
    pub path: String,
    pub filename: String,
    pub directory: String,
    pub markdown: String,
    pub size_bytes: u64,
    pub error: Option<String>,
}

#[derive(Default)]
pub struct WindowsQuickLookState {
    status: Mutex<WindowsQuickLookStatus>,
    preview: Mutex<Option<QuickLookPreviewPayload>>,
    visible: Mutex<bool>,
    return_hwnd: Mutex<Option<isize>>,
    config_path: Mutex<Option<PathBuf>>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct PersistedConfig {
    version: u8,
    quicklook: WindowsQuickLookConfig,
}

fn platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "other"
    }
}

fn status_detail(config: WindowsQuickLookConfig, active: bool, error: Option<&str>) -> String {
    if !cfg!(target_os = "windows") {
        return "macOS 请使用访达自带的空格快速查看".into();
    }
    if let Some(error) = error {
        return format!("空格预览监听启动失败：{error}");
    }
    if !config.enabled {
        return "已停用".into();
    }
    if !active {
        return "监听未就绪，请尝试重新开启或重启应用".into();
    }
    match config.trigger {
        QuickLookTrigger::Space => {
            "已启用：在资源管理器或桌面选中 .md 按空格预览".into()
        }
        QuickLookTrigger::AltSpace => {
            "已启用：在资源管理器或桌面选中 .md 按 Alt + Space 预览".into()
        }
    }
}

pub fn is_markdown_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| {
            ext.eq_ignore_ascii_case("md") || ext.eq_ignore_ascii_case("markdown")
        })
}

pub fn is_explorer_or_desktop_class(class: &str) -> bool {
    matches!(
        class,
        "CabinetWClass" | "ExploreWClass" | "Progman" | "WorkerW"
    )
}

pub fn is_text_input_class(class: &str) -> bool {
    let lower = class.to_ascii_lowercase();
    lower.contains("edit")
        || lower.contains("textbox")
        || lower.contains("combobox")
        || lower.contains("autocomplete")
        || lower.contains("scintilla")
}

pub fn decode_markdown_bytes(bytes: &[u8]) -> Result<String, String> {
    if bytes.len() > MAX_PREVIEW_BYTES {
        return Err("文件超过 1 MB，请点击右上角「打开」使用默认应用查看".into());
    }
    let decoded = if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE {
        let rest = &bytes[2..];
        if rest.len() % 2 != 0 {
            return Err("文件编码无效，无法预览".into());
        }
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16(&units).map_err(|_| "文件编码无效，无法预览".to_string())?
    } else if bytes.len() >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF {
        let rest = &bytes[2..];
        if rest.len() % 2 != 0 {
            return Err("文件编码无效，无法预览".into());
        }
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        String::from_utf16(&units).map_err(|_| "文件编码无效，无法预览".to_string())?
    } else {
        String::from_utf8(bytes.to_vec())
            .map_err(|_| "文件不是有效的 UTF-8 / UTF-16 文本，无法预览".to_string())?
    };

    if decoded.contains('\0') {
        return Err("文件内容包含非文本字节，无法预览".into());
    }
    Ok(decoded)
}

/// Loads a Markdown file for Quick Look preview.
/// Returns `None` if the path is not a regular file (e.g., a folder named `notes.md`).
pub fn load_markdown_preview_file(path: &Path) -> Option<QuickLookPreviewPayload> {
    if !is_markdown_path(path) {
        return None;
    }
    let metadata = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(error) => {
            return Some(build_error_payload(
                path,
                0,
                format!("无法读取文件信息：{error}"),
            ));
        }
    };
    if !metadata.is_file() {
        return None;
    }

    let size_bytes = metadata.len();
    if size_bytes > MAX_PREVIEW_BYTES as u64 {
        return Some(build_error_payload(
            path,
            size_bytes,
            "文件超过 1 MB，请点击右上角「打开」使用默认应用查看".into(),
        ));
    }

    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) => {
            return Some(build_error_payload(
                path,
                size_bytes,
                format!("无法打开文件：{error}"),
            ));
        }
    };

    let mut buffer = Vec::with_capacity((size_bytes as usize).min(MAX_PREVIEW_BYTES + 1));
    if let Err(error) = file
        .take((MAX_PREVIEW_BYTES + 1) as u64)
        .read_to_end(&mut buffer)
    {
        return Some(build_error_payload(
            path,
            size_bytes,
            format!("读取文件失败：{error}"),
        ));
    }

    match decode_markdown_bytes(&buffer) {
        Ok(markdown) => Some(QuickLookPreviewPayload {
            path: path.to_string_lossy().into_owned(),
            filename: filename_for(path),
            directory: directory_for(path),
            markdown,
            size_bytes,
            error: None,
        }),
        Err(message) => Some(build_error_payload(path, size_bytes, message)),
    }
}

fn filename_for(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

fn directory_for(path: &Path) -> String {
    path.parent()
        .map(|parent| parent.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn build_error_payload(path: &Path, size_bytes: u64, error: String) -> QuickLookPreviewPayload {
    QuickLookPreviewPayload {
        path: path.to_string_lossy().into_owned(),
        filename: filename_for(path),
        directory: directory_for(path),
        markdown: String::new(),
        size_bytes,
        error: Some(error),
    }
}

fn load_config(path: &Path) -> WindowsQuickLookConfig {
    let Ok(bytes) = fs::read(path) else {
        return WindowsQuickLookConfig::default();
    };
    match serde_json::from_slice::<PersistedConfig>(&bytes) {
        Ok(saved) if saved.version == 1 => saved.quicklook,
        _ => WindowsQuickLookConfig::default(),
    }
}

fn persist_config(path: &Path, config: WindowsQuickLookConfig) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "空格预览配置目录无效".to_string())?;
    fs::create_dir_all(parent).map_err(|error| format!("无法创建配置目录：{error}"))?;
    let bytes = serde_json::to_vec(&PersistedConfig {
        version: 1,
        quicklook: config,
    })
    .map_err(|error| error.to_string())?;

    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let temporary = parent.join(format!(
        "windows-quicklook-{}-{stamp}-{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|error| format!("空格预览配置无法写入：{error}"))?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("空格预览配置无法写入：{error}"))?;
    drop(file);
    replace_file(&temporary, path).map_err(|error| format!("空格预览配置保存失败：{error}"))
}

#[cfg(not(target_os = "windows"))]
fn replace_file(from: &Path, to: &Path) -> Result<(), String> {
    fs::rename(from, to).map_err(|error| error.to_string())
}

#[cfg(target_os = "windows")]
fn replace_file(from: &Path, to: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(from: *const u16, to: *const u16, flags: u32) -> i32;
    }
    let from: Vec<u16> = from.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = to.as_os_str().encode_wide().chain(Some(0)).collect();
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 1 | 8) } == 0 {
        Err(std::io::Error::last_os_error().to_string())
    } else {
        Ok(())
    }
}

fn publish_status(app: &AppHandle, status: WindowsQuickLookStatus) {
    if let Ok(mut current) = app.state::<WindowsQuickLookState>().status.lock() {
        *current = status;
    }
}

fn show_or_update_preview(
    app: &AppHandle,
    payload: QuickLookPreviewPayload,
    return_hwnd: Option<isize>,
) {
    let state = app.state::<WindowsQuickLookState>();
    if let Ok(mut slot) = state.preview.lock() {
        *slot = Some(payload.clone());
    }
    if let Ok(mut visible) = state.visible.lock() {
        *visible = true;
    }
    if let Ok(mut hwnd_slot) = state.return_hwnd.lock() {
        *hwnd_slot = return_hwnd;
    }

    let app_for_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        let title = payload.filename.clone();
        let window = match app_for_main.get_webview_window(QUICKLOOK_WINDOW_LABEL) {
            Some(existing) => existing,
            None => {
                let builder = WebviewWindowBuilder::new(
                    &app_for_main,
                    QUICKLOOK_WINDOW_LABEL,
                    WebviewUrl::App(QUICKLOOK_WINDOW_URL.into()),
                )
                .disable_drag_drop_handler()
                .title(&title)
                .inner_size(780.0, 620.0)
                .min_inner_size(460.0, 360.0)
                .always_on_top(true)
                .skip_taskbar(true)
                .center();
                match builder.build() {
                    Ok(created) => {
                        let app_on_close = app_for_main.clone();
                        let window_on_close = created.clone();
                        created.on_window_event(move |event| {
                            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                                api.prevent_close();
                                let _ = window_on_close.hide();
                                mark_hidden_and_restore_focus(&app_on_close);
                            }
                        });
                        created
                    }
                    Err(error) => {
                        eprintln!("[memos-desktop] 创建空格预览窗口失败: {error}");
                        mark_hidden_and_restore_focus(&app_for_main);
                        return;
                    }
                }
            }
        };

        let _ = window.set_title(&title);
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        #[cfg(target_os = "windows")]
        if let Ok(hwnd) = window.hwnd() {
            platform_windows::set_preview_hwnd(hwnd.0 as isize);
        }
        let _ = app_for_main.emit_to(QUICKLOOK_WINDOW_LABEL, QUICKLOOK_UPDATED_EVENT, payload);
    });
}

fn mark_hidden_and_restore_focus(app: &AppHandle) {
    let state = app.state::<WindowsQuickLookState>();
    if let Ok(mut visible) = state.visible.lock() {
        *visible = false;
    }
    let previous_hwnd = state
        .return_hwnd
        .lock()
        .ok()
        .and_then(|mut slot| slot.take());

    #[cfg(target_os = "windows")]
    {
        platform_windows::set_preview_hwnd(0);
        if let Some(hwnd) = previous_hwnd {
            platform_windows::restore_foreground_window(hwnd);
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = previous_hwnd;
}

fn hide_preview_window(app: &AppHandle) {
    let app_for_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = app_for_main.get_webview_window(QUICKLOOK_WINDOW_LABEL) {
            let _ = window.hide();
        }
        mark_hidden_and_restore_focus(&app_for_main);
    });
}

fn is_showing_same_path(app: &AppHandle, path: &Path) -> bool {
    let state = app.state::<WindowsQuickLookState>();
    let visible = state.visible.lock().map(|v| *v).unwrap_or(false);
    if !visible {
        return false;
    }
    let target = path.to_string_lossy();
    state
        .preview
        .lock()
        .ok()
        .and_then(|slot| slot.as_ref().map(|payload| payload.path.eq_ignore_ascii_case(&target)))
        .unwrap_or(false)
}

pub fn init(app: &AppHandle) {
    let path = match app.path().app_data_dir() {
        Ok(directory) => directory.join(CONFIG_FILENAME),
        Err(error) => {
            publish_status(
                app,
                WindowsQuickLookStatus {
                    detail: format!("空格预览配置目录不可用：{error}"),
                    ..Default::default()
                },
            );
            return;
        }
    };
    if let Ok(mut slot) = app.state::<WindowsQuickLookState>().config_path.lock() {
        *slot = Some(path.clone());
    }
    let config = load_config(&path);

    #[cfg(target_os = "windows")]
    platform_windows::init(app, config);

    #[cfg(not(target_os = "windows"))]
    publish_status(
        app,
        WindowsQuickLookStatus {
            platform: platform(),
            supported: false,
            active: false,
            detail: status_detail(config, false, None),
            config,
        },
    );
}

pub fn cleanup() {
    #[cfg(target_os = "windows")]
    platform_windows::cleanup();
}

#[tauri::command]
pub fn get_windows_quicklook_status(
    state: State<'_, WindowsQuickLookState>,
) -> Result<WindowsQuickLookStatus, String> {
    state
        .status
        .lock()
        .map(|status| status.clone())
        .map_err(|_| "空格预览状态无法读取".into())
}

#[tauri::command]
pub async fn set_windows_quicklook_config(
    app: AppHandle,
    state: State<'_, WindowsQuickLookState>,
    config: WindowsQuickLookConfig,
) -> Result<WindowsQuickLookStatus, String> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, state, config);
        return Err("仅支持在 Windows 上配置资源管理器空格预览".into());
    }
    #[cfg(target_os = "windows")]
    {
        let path = state
            .config_path
            .lock()
            .map_err(|_| "空格预览配置路径不可用".to_string())?
            .clone()
            .ok_or_else(|| "空格预览配置路径尚未初始化".to_string())?;
        let previous = state
            .status
            .lock()
            .map(|status| status.config)
            .unwrap_or_default();

        // Apply runtime hook first; only persist when runtime reconfiguration succeeds.
        let runtime_result =
            tauri::async_runtime::spawn_blocking(move || platform_windows::reconfigure(config))
                .await
                .map_err(|error| error.to_string())?;
        let active = match runtime_result {
            Ok(active) => active,
            Err(error) => {
                let status = WindowsQuickLookStatus {
                    platform: platform(),
                    supported: true,
                    active: false,
                    detail: status_detail(config, false, Some(&error)),
                    config: previous,
                };
                publish_status(&app, status);
                return Err(error);
            }
        };

        if let Err(error) = persist_config(&path, config) {
            let _ = tauri::async_runtime::spawn_blocking(move || {
                platform_windows::reconfigure(previous)
            })
            .await;
            return Err(error);
        }

        let status = WindowsQuickLookStatus {
            platform: platform(),
            supported: true,
            active,
            detail: status_detail(config, active, None),
            config,
        };
        publish_status(&app, status.clone());
        Ok(status)
    }
}

#[tauri::command]
pub fn get_quicklook_preview_state(
    state: State<'_, WindowsQuickLookState>,
) -> Result<Option<QuickLookPreviewPayload>, String> {
    state
        .preview
        .lock()
        .map(|slot| slot.clone())
        .map_err(|_| "预览内容无法读取".into())
}

#[tauri::command]
pub fn close_quicklook_preview(app: AppHandle) -> Result<(), String> {
    hide_preview_window(&app);
    Ok(())
}

#[tauri::command]
pub fn open_quicklook_preview_external(
    app: AppHandle,
    state: State<'_, WindowsQuickLookState>,
) -> Result<(), String> {
    let path_str = state
        .preview
        .lock()
        .map_err(|_| "预览状态无法读取".to_string())?
        .as_ref()
        .map(|payload| payload.path.clone())
        .ok_or_else(|| "当前没有正在预览的文件".to_string())?;
    let path = PathBuf::from(&path_str);
    if !is_markdown_path(&path) || !path.is_file() {
        return Err("文件不存在或已移动".into());
    }

    #[cfg(target_os = "windows")]
    platform_windows::open_with_default_app(&path)?;
    #[cfg(target_os = "macos")]
    std::process::Command::new("open")
        .arg(&path)
        .spawn()
        .map_err(|error| error.to_string())?;
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    std::process::Command::new("xdg-open")
        .arg(&path)
        .spawn()
        .map_err(|error| error.to_string())?;

    hide_preview_window(&app);
    Ok(())
}

#[cfg(target_os = "windows")]
mod platform_windows {
    use super::*;
    use std::{
        ffi::c_void,
        os::windows::ffi::OsStrExt,
        sync::{
            atomic::{AtomicIsize, AtomicU32, AtomicU64, AtomicU8, Ordering},
            mpsc, OnceLock,
        },
        time::{Duration, Instant},
    };
    use windows::{
        core::{w, Interface, PCWSTR, PWSTR},
        Win32::{
            Foundation::{HWND, LPARAM, LRESULT, WPARAM},
            System::{
                Com::{
                    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
                    IServiceProvider, CLSCTX_ALL, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
                },
                Threading::GetCurrentThreadId,
                Variant::VARIANT,
            },
            UI::{
                Accessibility::{
                    CUIAutomation, IUIAutomation, UIA_ComboBoxControlTypeId,
                    UIA_DataItemControlTypeId, UIA_DocumentControlTypeId, UIA_EditControlTypeId,
                    UIA_ListItemControlTypeId, UIA_TextPatternId,
                },
                Input::KeyboardAndMouse::{
                    GetAsyncKeyState, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT, VK_SPACE,
                },
                Shell::{
                    IFolderView, IShellBrowser, IShellItem, IShellItemArray, IShellView,
                    IShellWindows, IWebBrowserApp, ShellExecuteW, ShellWindows, CSIDL_DESKTOP,
                    SID_STopLevelBrowser, SIGDN_FILESYSPATH, SVGIO_SELECTION, SWC_DESKTOP,
                    SWFO_NEEDDISPATCH,
                },
                WindowsAndMessaging::{
                    CallNextHookEx, FindWindowExW, GetClassNameW, GetForegroundWindow,
                    GetGUIThreadInfo, GetMessageW, GetWindowThreadProcessId, IsWindow,
                    PeekMessageW, PostThreadMessageW, SetForegroundWindow, SetWindowsHookExW,
                    UnhookWindowsHookEx, GUITHREADINFO, HC_ACTION, HHOOK, KBDLLHOOKSTRUCT,
                    LLKHF_INJECTED, MSG, PM_NOREMOVE, SW_SHOWNORMAL, WH_KEYBOARD_LL, WM_KEYDOWN,
                    WM_QUIT, WM_SYSKEYDOWN,
                },
            },
        },
    };

    const MODE_DISABLED: u8 = 0;
    const MODE_SPACE: u8 = 1;
    const MODE_ALT_SPACE: u8 = 2;
    const WM_RECONFIGURE: u32 = 0x040A;
    const DEBOUNCE_MS: u64 = 120;

    enum WorkerEvent {
        InspectForeground(isize),
        ToggleClose,
    }

    struct ReconfigureRequest {
        config: WindowsQuickLookConfig,
        reply: mpsc::Sender<Result<bool, String>>,
    }

    static HOOK_MODE: AtomicU8 = AtomicU8::new(MODE_DISABLED);
    static PREVIEW_HWND: AtomicIsize = AtomicIsize::new(0);
    static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);
    static LAST_TRIGGER_MS: AtomicU64 = AtomicU64::new(0);
    static EPOCH: OnceLock<Instant> = OnceLock::new();
    static WORKER_TX: OnceLock<mpsc::Sender<WorkerEvent>> = OnceLock::new();
    static RECONFIG_TX: OnceLock<mpsc::Sender<ReconfigureRequest>> = OnceLock::new();

    fn mode_for(config: WindowsQuickLookConfig) -> u8 {
        if !config.enabled {
            MODE_DISABLED
        } else {
            match config.trigger {
                QuickLookTrigger::Space => MODE_SPACE,
                QuickLookTrigger::AltSpace => MODE_ALT_SPACE,
            }
        }
    }

    fn elapsed_ms() -> u64 {
        EPOCH
            .get_or_init(Instant::now)
            .elapsed()
            .as_millis()
            .min(u64::MAX as u128) as u64
    }

    fn key_down(vk: u16) -> bool {
        unsafe { (GetAsyncKeyState(i32::from(vk)) as u16 & 0x8000) != 0 }
    }

    fn window_class(hwnd: HWND) -> String {
        let mut buffer = [0u16; 128];
        let len = unsafe { GetClassNameW(hwnd, &mut buffer) };
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buffer[..len as usize])
    }

    fn focused_control_class(foreground: HWND) -> Option<String> {
        let thread_id = unsafe { GetWindowThreadProcessId(foreground, None) };
        if thread_id == 0 {
            return None;
        }
        let mut info = GUITHREADINFO {
            cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        if unsafe { GetGUIThreadInfo(thread_id, &mut info) }.is_err() {
            return None;
        }
        if info.hwndFocus.is_invalid() {
            return None;
        }
        Some(window_class(info.hwndFocus))
    }

    pub fn set_preview_hwnd(hwnd: isize) {
        PREVIEW_HWND.store(hwnd, Ordering::Relaxed);
    }

    pub fn restore_foreground_window(hwnd_raw: isize) {
        if hwnd_raw == 0 {
            return;
        }
        let hwnd = HWND(hwnd_raw as *mut c_void);
        unsafe {
            if IsWindow(Some(hwnd)).as_bool() {
                let _ = SetForegroundWindow(hwnd);
            }
        }
    }

    pub fn open_with_default_app(path: &Path) -> Result<(), String> {
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        let result = unsafe {
            ShellExecuteW(
                None,
                w!("open"),
                PCWSTR(wide.as_ptr()),
                PCWSTR::null(),
                PCWSTR::null(),
                SW_SHOWNORMAL,
            )
        };
        if (result.0 as isize) <= 32 {
            Err(format!("默认应用打开失败（错误码 {}）", result.0 as isize))
        } else {
            Ok(())
        }
    }

    unsafe extern "system" fn low_level_keyboard_proc(
        code: i32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if code != HC_ACTION as i32 {
            return CallNextHookEx(None, code, wparam, lparam);
        }
        let message = wparam.0 as u32;
        if message != WM_KEYDOWN && message != WM_SYSKEYDOWN {
            return CallNextHookEx(None, code, wparam, lparam);
        }

        let kb = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        if kb.flags.contains(LLKHF_INJECTED) || kb.vkCode != u32::from(VK_SPACE.0) {
            return CallNextHookEx(None, code, wparam, lparam);
        }

        let mode = HOOK_MODE.load(Ordering::Relaxed);
        if mode == MODE_DISABLED {
            return CallNextHookEx(None, code, wparam, lparam);
        }

        let ctrl = key_down(VK_CONTROL.0);
        let shift = key_down(VK_SHIFT.0);
        let alt = key_down(VK_MENU.0);
        let win = key_down(VK_LWIN.0) || key_down(VK_RWIN.0);
        if ctrl || shift || win {
            return CallNextHookEx(None, code, wparam, lparam);
        }
        match mode {
            MODE_SPACE if alt => return CallNextHookEx(None, code, wparam, lparam),
            MODE_ALT_SPACE if !alt => return CallNextHookEx(None, code, wparam, lparam),
            _ => {}
        }

        let foreground = GetForegroundWindow();
        if foreground.is_invalid() {
            return CallNextHookEx(None, code, wparam, lparam);
        }

        let preview_hwnd = PREVIEW_HWND.load(Ordering::Relaxed);
        if mode == MODE_ALT_SPACE && preview_hwnd != 0 && preview_hwnd == foreground.0 as isize {
            let now = elapsed_ms();
            let prev = LAST_TRIGGER_MS.load(Ordering::Relaxed);
            if now.saturating_sub(prev) >= DEBOUNCE_MS {
                LAST_TRIGGER_MS.store(now, Ordering::Relaxed);
                if let Some(tx) = WORKER_TX.get() {
                    let _ = tx.send(WorkerEvent::ToggleClose);
                }
            }
            return LRESULT(1);
        }

        let class = window_class(foreground);
        if !is_explorer_or_desktop_class(&class) {
            return CallNextHookEx(None, code, wparam, lparam);
        }

        if let Some(focus_class) = focused_control_class(foreground) {
            if is_text_input_class(&focus_class) {
                return CallNextHookEx(None, code, wparam, lparam);
            }
        }

        let now = elapsed_ms();
        let prev = LAST_TRIGGER_MS.load(Ordering::Relaxed);
        if now.saturating_sub(prev) >= DEBOUNCE_MS {
            LAST_TRIGGER_MS.store(now, Ordering::Relaxed);
            if let Some(tx) = WORKER_TX.get() {
                let _ = tx.send(WorkerEvent::InspectForeground(foreground.0 as isize));
            }
        }

        if mode == MODE_ALT_SPACE {
            // Suppress Explorer's Alt+Space system menu popup.
            LRESULT(1)
        } else {
            // Never swallow plain Space in the hook so typing/other tools remain unaffected.
            CallNextHookEx(None, code, wparam, lparam)
        }
    }

    struct CoTaskMemGuard(PWSTR);
    impl Drop for CoTaskMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    CoTaskMemFree(Some(self.0 .0 as *const c_void));
                }
            }
        }
    }

    fn is_uia_text_input_focused(uia: Option<&IUIAutomation>) -> bool {
        let Some(uia) = uia else {
            return false;
        };
        let Ok(element) = (unsafe { uia.GetFocusedElement() }) else {
            return false;
        };
        let Ok(control_type) = (unsafe { element.CurrentControlType() }) else {
            return false;
        };
        if control_type == UIA_EditControlTypeId
            || control_type == UIA_DocumentControlTypeId
            || control_type == UIA_ComboBoxControlTypeId
        {
            return true;
        }
        if control_type != UIA_ListItemControlTypeId && control_type != UIA_DataItemControlTypeId {
            if unsafe { element.GetCurrentPattern(UIA_TextPatternId) }.is_ok() {
                return true;
            }
        }
        false
    }

    fn selected_single_path_from_browser(browser: &IShellBrowser) -> Option<PathBuf> {
        let view: IShellView = unsafe { browser.QueryActiveShellView() }.ok()?;
        let folder_view: IFolderView = view.cast().ok()?;
        let items: IShellItemArray = unsafe { folder_view.Items(SVGIO_SELECTION) }.ok()?;
        let count = unsafe { items.GetCount() }.ok()?;
        if count != 1 {
            return None;
        }
        let item: IShellItem = unsafe { items.GetItemAt(0) }.ok()?;
        let pwstr = unsafe { item.GetDisplayName(SIGDN_FILESYSPATH) }.ok()?;
        let _guard = CoTaskMemGuard(pwstr);
        let text = unsafe { pwstr.to_string() }.ok()?;
        if text.is_empty() {
            return None;
        }
        Some(PathBuf::from(text))
    }

    fn selected_path_from_desktop(shell_windows: &IShellWindows) -> Option<PathBuf> {
        let loc = VARIANT::from(CSIDL_DESKTOP as i32);
        let empty = VARIANT::default();
        let mut desktop_hwnd = 0i32;
        let dispatch = unsafe {
            shell_windows.FindWindowSW(
                &loc as *const VARIANT,
                &empty as *const VARIANT,
                SWC_DESKTOP,
                &mut desktop_hwnd,
                SWFO_NEEDDISPATCH,
            )
        }
        .ok()?;
        let service_provider: IServiceProvider = dispatch.cast().ok()?;
        let browser: IShellBrowser =
            unsafe { service_provider.QueryService(&SID_STopLevelBrowser) }.ok()?;
        selected_single_path_from_browser(&browser)
    }

    fn selected_path_from_explorer(
        shell_windows: &IShellWindows,
        foreground: HWND,
    ) -> Option<PathBuf> {
        // On Windows 11 tabbed File Explorer, the active tab's `ShellTabWindowClass` is first in Z-order.
        let active_tab = unsafe {
            FindWindowExW(
                Some(foreground),
                None,
                w!("ShellTabWindowClass"),
                PCWSTR::null(),
            )
        }
        .ok()
        .filter(|hwnd| !hwnd.is_invalid());

        let count = unsafe { shell_windows.Count() }.ok()?;
        let mut fallback: Option<IShellBrowser> = None;
        for index in 0..count {
            let Ok(dispatch) = (unsafe { shell_windows.Item(&VARIANT::from(index)) }) else {
                continue;
            };
            let Ok(web_app) = dispatch.cast::<IWebBrowserApp>() else {
                continue;
            };
            let Ok(hwnd_ptr) = (unsafe { web_app.HWND() }) else {
                continue;
            };
            if hwnd_ptr.0 != foreground.0 as isize {
                continue;
            }
            let Ok(service_provider) = dispatch.cast::<IServiceProvider>() else {
                continue;
            };
            let Ok(browser) =
                (unsafe { service_provider.QueryService::<IShellBrowser>(&SID_STopLevelBrowser) })
            else {
                continue;
            };
            if let Some(tab_hwnd) = active_tab {
                if unsafe { browser.GetWindow() }.ok() == Some(tab_hwnd) {
                    return selected_single_path_from_browser(&browser);
                }
                if fallback.is_none() {
                    fallback = Some(browser);
                }
            } else {
                return selected_single_path_from_browser(&browser);
            }
        }
        fallback
            .as_ref()
            .and_then(selected_single_path_from_browser)
    }

    fn resolve_selected_path(foreground: HWND, class: &str) -> Option<PathBuf> {
        if class == "WorkerW" {
            // Only treat WorkerW as Desktop when it hosts SHELLDLL_DefView.
            let has_defview = unsafe {
                FindWindowExW(
                    Some(foreground),
                    None,
                    w!("SHELLDLL_DefView"),
                    PCWSTR::null(),
                )
            }
            .ok()
            .is_some_and(|hwnd| !hwnd.is_invalid());
            if !has_defview {
                return None;
            }
        }

        let shell_windows: IShellWindows =
            unsafe { CoCreateInstance(&ShellWindows, None, CLSCTX_ALL) }.ok()?;
        if class == "Progman" || class == "WorkerW" {
            selected_path_from_desktop(&shell_windows)
        } else {
            selected_path_from_explorer(&shell_windows, foreground)
        }
    }

    fn apply_hook_state(hook: &mut Option<HHOOK>, config: WindowsQuickLookConfig) -> Result<bool, String> {
        if config.enabled {
            HOOK_MODE.store(mode_for(config), Ordering::Relaxed);
            if hook.is_none() {
                let installed = unsafe {
                    SetWindowsHookExW(WH_KEYBOARD_LL, Some(low_level_keyboard_proc), None, 0)
                }
                .map_err(|error| format!("无法安装键盘监听（{error}）"))?;
                *hook = Some(installed);
            }
            Ok(true)
        } else {
            HOOK_MODE.store(MODE_DISABLED, Ordering::Relaxed);
            if let Some(existing) = hook.take() {
                let _ = unsafe { UnhookWindowsHookEx(existing) };
            }
            Ok(false)
        }
    }

    pub fn init(app: &AppHandle, initial_config: WindowsQuickLookConfig) {
        let _ = EPOCH.set(Instant::now());

        // 1. Spawn COM STA worker thread for Shell / UIA queries.
        let (worker_tx, worker_rx) = mpsc::channel::<WorkerEvent>();
        if WORKER_TX.set(worker_tx).is_err() {
            return;
        }
        let app_for_worker = app.clone();
        std::thread::spawn(move || {
            let com_initialized =
                unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }.is_ok();
            let uia: Option<IUIAutomation> =
                unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok();

            for event in worker_rx {
                match event {
                    WorkerEvent::ToggleClose => {
                        hide_preview_window(&app_for_worker);
                    }
                    WorkerEvent::InspectForeground(hwnd_raw) => {
                        let foreground = HWND(hwnd_raw as *mut c_void);
                        if unsafe { GetForegroundWindow() } != foreground {
                            continue;
                        }
                        let class = window_class(foreground);
                        if !is_explorer_or_desktop_class(&class) {
                            continue;
                        }
                        if let Some(focus_class) = focused_control_class(foreground) {
                            if is_text_input_class(&focus_class) {
                                continue;
                            }
                        }
                        if is_uia_text_input_focused(uia.as_ref()) {
                            continue;
                        }
                        let Some(path) = resolve_selected_path(foreground, &class) else {
                            continue;
                        };
                        if !is_markdown_path(&path) {
                            continue;
                        }
                        if is_showing_same_path(&app_for_worker, &path) {
                            hide_preview_window(&app_for_worker);
                            continue;
                        }
                        if let Some(payload) = load_markdown_preview_file(&path) {
                            show_or_update_preview(&app_for_worker, payload, Some(hwnd_raw));
                        }
                    }
                }
            }

            drop(uia);
            if com_initialized {
                unsafe { CoUninitialize() };
            }
        });

        // 2. Spawn dedicated hook message-loop thread.
        let (reconfig_tx, reconfig_rx) = mpsc::channel::<ReconfigureRequest>();
        if RECONFIG_TX.set(reconfig_tx).is_err() {
            return;
        }
        let app_for_hook = app.clone();
        std::thread::spawn(move || {
            let mut msg = MSG::default();
            // Create the message queue before publishing thread ID.
            unsafe {
                let _ = PeekMessageW(&mut msg, None, 0x0400, 0x0400, PM_NOREMOVE);
            }
            let thread_id = unsafe { GetCurrentThreadId() };
            HOOK_THREAD_ID.store(thread_id, Ordering::Release);

            let mut hook: Option<HHOOK> = None;
            let initial_status = match apply_hook_state(&mut hook, initial_config) {
                Ok(active) => WindowsQuickLookStatus {
                    platform: platform(),
                    supported: true,
                    active,
                    detail: status_detail(initial_config, active, None),
                    config: initial_config,
                },
                Err(error) => WindowsQuickLookStatus {
                    platform: platform(),
                    supported: true,
                    active: false,
                    detail: status_detail(initial_config, false, Some(&error)),
                    config: initial_config,
                },
            };
            publish_status(&app_for_hook, initial_status);

            while unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 > 0 {
                if msg.message == WM_RECONFIGURE {
                    for request in reconfig_rx.try_iter() {
                        let result = apply_hook_state(&mut hook, request.config);
                        let _ = request.reply.send(result);
                    }
                }
            }

            HOOK_MODE.store(MODE_DISABLED, Ordering::Relaxed);
            if let Some(existing) = hook.take() {
                let _ = unsafe { UnhookWindowsHookEx(existing) };
            }
        });
    }

    pub fn reconfigure(config: WindowsQuickLookConfig) -> Result<bool, String> {
        let tx = RECONFIG_TX
            .get()
            .ok_or_else(|| "空格预览服务尚未就绪，请重启应用".to_string())?;
        let thread_id = HOOK_THREAD_ID.load(Ordering::Acquire);
        if thread_id == 0 {
            return Err("空格预览监听线程尚未就绪".into());
        }
        let (reply_tx, reply_rx) = mpsc::channel();
        tx.send(ReconfigureRequest {
            config,
            reply: reply_tx,
        })
        .map_err(|_| "空格预览监听服务已停止，请重启应用".to_string())?;
        unsafe {
            PostThreadMessageW(thread_id, WM_RECONFIGURE, WPARAM(0), LPARAM(0))
                .map_err(|error| format!("通知空格预览服务失败：{error}"))?;
        }
        reply_rx
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| "等待空格预览服务响应超时".to_string())?
    }

    pub fn cleanup() {
        HOOK_MODE.store(MODE_DISABLED, Ordering::Relaxed);
        let thread_id = HOOK_THREAD_ID.swap(0, Ordering::AcqRel);
        if thread_id != 0 {
            unsafe {
                let _ = PostThreadMessageW(thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "memos-win-quicklook-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn recognizes_markdown_extensions_case_insensitively() {
        assert!(is_markdown_path(Path::new("notes.md")));
        assert!(is_markdown_path(Path::new("README.MD")));
        assert!(is_markdown_path(Path::new("guide.Markdown")));
        assert!(!is_markdown_path(Path::new("notes.txt")));
        assert!(!is_markdown_path(Path::new("notes.mdx")));
        assert!(!is_markdown_path(Path::new("README")));
    }

    #[test]
    fn classifies_explorer_and_text_input_window_classes() {
        assert!(is_explorer_or_desktop_class("CabinetWClass"));
        assert!(is_explorer_or_desktop_class("ExploreWClass"));
        assert!(is_explorer_or_desktop_class("Progman"));
        assert!(is_explorer_or_desktop_class("WorkerW"));
        assert!(!is_explorer_or_desktop_class("Chrome_WidgetWin_1"));

        assert!(is_text_input_class("Edit"));
        assert!(is_text_input_class("RichEditD2DPT"));
        assert!(is_text_input_class("SearchEditBoxWrapperClass"));
        assert!(is_text_input_class("ComboBox"));
        assert!(!is_text_input_class("DirectUIHWND"));
        assert!(!is_text_input_class("SysListView32"));
    }

    #[test]
    fn decodes_utf8_utf16_and_rejects_binary_or_oversized_files() {
        assert_eq!(decode_markdown_bytes("# 标题\n正文".as_bytes()).unwrap(), "# 标题\n正文");

        let mut utf16_le = vec![0xFF, 0xFE];
        for unit in "你好".encode_utf16() {
            utf16_le.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(decode_markdown_bytes(&utf16_le).unwrap(), "你好");

        let mut utf16_be = vec![0xFE, 0xFF];
        for unit in "世界".encode_utf16() {
            utf16_be.extend_from_slice(&unit.to_be_bytes());
        }
        assert_eq!(decode_markdown_bytes(&utf16_be).unwrap(), "世界");

        assert!(decode_markdown_bytes(b"hello\0world").is_err());
        let oversized = vec![b'a'; MAX_PREVIEW_BYTES + 1];
        assert!(decode_markdown_bytes(&oversized).unwrap_err().contains("1 MB"));
    }

    #[test]
    fn skips_directories_named_like_markdown_and_loads_regular_files() {
        let dir = unique_temp_dir("files");
        let fake_folder = dir.join("folder.md");
        fs::create_dir(&fake_folder).unwrap();
        assert!(load_markdown_preview_file(&fake_folder).is_none());

        let md_file = dir.join("note.md");
        fs::write(&md_file, "# Hello\n\n- [x] done").unwrap();
        let payload = load_markdown_preview_file(&md_file).unwrap();
        assert_eq!(payload.filename, "note.md");
        assert_eq!(payload.error, None);
        assert_eq!(payload.markdown, "# Hello\n\n- [x] done");

        let big_file = dir.join("huge.md");
        fs::write(&big_file, vec![b'x'; MAX_PREVIEW_BYTES + 10]).unwrap();
        let big_payload = load_markdown_preview_file(&big_file).unwrap();
        assert!(big_payload.error.as_deref().unwrap().contains("1 MB"));

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn persists_and_reloads_quicklook_config_atomically() {
        let dir = unique_temp_dir("config");
        let path = dir.join(CONFIG_FILENAME);
        assert_eq!(load_config(&path), WindowsQuickLookConfig::default());

        let custom = WindowsQuickLookConfig {
            enabled: false,
            trigger: QuickLookTrigger::AltSpace,
        };
        persist_config(&path, custom).unwrap();
        assert_eq!(load_config(&path), custom);

        fs::remove_dir_all(dir).unwrap();
    }
}
