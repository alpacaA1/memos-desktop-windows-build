//! Device-local capture shortcuts. Registration changes are staged before replacing preferences.
use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::{mpsc, Mutex},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KeyBinding {
    // macOS uses ANSI positions; Windows receives normalized virtual-key identifiers from WebView2.
    code: String,
    ctrl: bool,
    alt: bool,
    shift: bool,
    meta: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ShortcutConfig {
    memo: Option<KeyBinding>,
    todo: Option<KeyBinding>,
}
impl ShortcutConfig {
    fn defaults(platform: &str) -> Self {
        let binding = |code: &str| {
            Some(KeyBinding {
                code: code.into(),
                ctrl: platform != "macos",
                alt: false,
                shift: true,
                meta: platform == "macos",
            })
        };
        Self {
            memo: binding("KeyM"),
            todo: binding("KeyT"),
        }
    }
    fn bindings(&self) -> impl Iterator<Item = (&'static str, &KeyBinding)> {
        [("Memo", self.memo.as_ref()), ("Todo", self.todo.as_ref())]
            .into_iter()
            .filter_map(|(mode, binding)| binding.map(|binding| (mode, binding)))
    }
    fn validate(&self, platform: &str) -> Result<(), String> {
        if self.memo.is_some() && self.memo == self.todo {
            return Err("Memo 和 Todo 不能使用相同的快捷键".into());
        }
        for (mode, binding) in self.bindings() {
            let supported = binding
                .code
                .strip_prefix("Key")
                .is_some_and(|key| key.len() == 1 && key.as_bytes()[0].is_ascii_uppercase())
                || binding
                    .code
                    .strip_prefix("Digit")
                    .is_some_and(|key| key.len() == 1 && key.as_bytes()[0].is_ascii_digit())
                || ["Space", "Enter", "Backquote"].contains(&binding.code.as_str())
                || (1..=12).any(|number| binding.code == format!("F{number}"));
            if !supported || !(binding.ctrl || binding.alt || binding.meta) {
                return Err(format!("{mode} 请使用 Ctrl、Alt 或 ⌘ 加字母、数字、空格、Enter、反引号或 F1–F12，可同时使用 Shift"));
            }
            if platform == "windows" && (binding.meta || binding.code == "F12") {
                return Err(format!(
                    "{mode}：Windows 的 Win 组合键和 F12 由系统保留，请换一个组合"
                ));
            }
            if binding.code == "KeyK"
                && (binding.ctrl || binding.meta)
                && !binding.alt
                && !binding.shift
            {
                return Err("⌘ / Ctrl K 已用于统一搜索，请换一个组合".into());
            }
        }
        Ok(())
    }
}
fn platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "other"
    }
}
#[derive(Clone, serde::Serialize)]
pub struct ShortcutStatus {
    memo: bool,
    todo: bool,
    detail: String,
    config: ShortcutConfig,
    defaults: ShortcutConfig,
    platform: &'static str,
    editable: bool,
}
impl Default for ShortcutStatus {
    fn default() -> Self {
        Self {
            memo: false,
            todo: false,
            detail: "快捷键尚未注册".into(),
            config: ShortcutConfig::defaults(platform()),
            defaults: ShortcutConfig::defaults(platform()),
            platform: platform(),
            editable: false,
        }
    }
}
#[derive(Clone)]
struct RecordingTarget {
    window: String,
    token: String,
}
#[derive(Default)]
pub struct ShortcutState {
    status: Mutex<ShortcutStatus>,
    recording: Mutex<Option<RecordingTarget>>,
}
#[tauri::command]
pub fn get_capture_shortcut_status(
    state: State<'_, ShortcutState>,
) -> Result<ShortcutStatus, String> {
    state
        .status
        .lock()
        .map(|status| status.clone())
        .map_err(|_| "快捷键状态无法读取".into())
}
#[tauri::command]
pub fn set_capture_shortcut_recording(
    window: WebviewWindow,
    state: State<'_, ShortcutState>,
    token: String,
    active: bool,
) -> Result<(), String> {
    if token.is_empty() || token.len() > 64 {
        return Err("无效的快捷键录入会话".into());
    }
    let mut recording = state
        .recording
        .lock()
        .map_err(|_| "快捷键录入状态无法读取")?;
    if active {
        if !window.is_focused().map_err(|error| error.to_string())? {
            return Err("请在当前窗口录入快捷键".into());
        }
        *recording = Some(RecordingTarget {
            window: window.label().into(),
            token,
        });
    } else if recording
        .as_ref()
        .is_some_and(|target| target.window == window.label() && target.token == token)
    {
        *recording = None;
    }
    Ok(())
}
#[tauri::command]
pub async fn set_capture_shortcuts(
    app: AppHandle,
    config: ShortcutConfig,
) -> Result<ShortcutStatus, String> {
    config.validate(platform())?;
    let (reply, receive) = mpsc::channel();
    #[cfg(target_os = "macos")]
    macos::update(&app, config, reply)?;
    #[cfg(target_os = "windows")]
    windows::update(config, reply)?;
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, config, reply);
        return Err("此平台尚不支持全局快捷键".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        receive
            .recv()
            .map_err(|_| "快捷键服务已停止，请重启应用".to_string())?
    })
    .await
    .map_err(|error| error.to_string())?
}
fn publish(app: &AppHandle, status: ShortcutStatus) {
    if let Ok(mut current) = app.state::<ShortcutState>().status.lock() {
        *current = status;
    }
}
#[derive(Clone, serde::Serialize)]
struct RecordedBinding {
    token: String,
    binding: KeyBinding,
}
fn capture(app: &AppHandle, mode: &'static str, binding: KeyBinding) {
    let app = app.clone();
    let dispatcher = app.clone();
    let _ = dispatcher.run_on_main_thread(move || {
        let target = app
            .state::<ShortcutState>()
            .recording
            .lock()
            .ok()
            .and_then(|recording| recording.clone());
        if let Some(target) = target {
            if let Some(window) = app
                .get_webview_window(&target.window)
                .filter(|window| window.is_focused().unwrap_or(false))
            {
                let _ = window.emit(
                    "memos_capture_shortcut_recorded",
                    RecordedBinding {
                        token: target.token,
                        binding,
                    },
                );
                return;
            }
        }
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
            let _ = app.emit_to("main", "memos_capture_shortcut", mode);
        }
    });
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Preferences {
    version: u32,
    shortcuts: ShortcutConfig,
}
fn read_preferences(path: &Path, platform: &str) -> Result<ShortcutConfig, String> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ShortcutConfig::defaults(platform))
        }
        Err(error) => return Err(format!("快捷键配置读取失败：{error}")),
    };
    let value: Preferences = serde_json::from_slice(&bytes)
        .map_err(|error| format!("快捷键配置损坏，原文件保留：{error}"))?;
    if value.version != 1 {
        return Err("快捷键配置版本不支持，原文件保留".into());
    }
    value.shortcuts.validate(platform)?;
    Ok(value.shortcuts)
}
fn write_preferences(path: &Path, config: &ShortcutConfig) -> Result<(), String> {
    let parent = path.parent().ok_or("快捷键配置目录无效")?;
    fs::create_dir_all(parent).map_err(|error| format!("快捷键配置目录无法创建：{error}"))?;
    let bytes = serde_json::to_vec(&Preferences {
        version: 1,
        shortcuts: config.clone(),
    })
    .map_err(|error| error.to_string())?;
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let temporary = parent.join(format!(
        "capture-shortcuts-{}-{stamp}-{}.tmp",
        std::process::id(),
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|error| format!("快捷键配置无法写入：{error}"))?;
    file.write_all(&bytes)
        .and_then(|_| file.sync_all())
        .map_err(|error| format!("快捷键配置无法写入：{error}"))?;
    drop(file);
    replace_preferences(&temporary, path)
        .map_err(|error| format!("快捷键配置保存失败，原快捷键保留：{error}"))
}
#[cfg(not(target_os = "windows"))]
fn replace_preferences(from: &Path, to: &Path) -> Result<(), String> {
    fs::rename(from, to).map_err(|error| error.to_string())
}
#[cfg(target_os = "windows")]
fn replace_preferences(from: &Path, to: &Path) -> Result<(), String> {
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
trait Backend {
    type Handle: Copy;
    fn register(&mut self, id: u32, binding: &KeyBinding) -> Result<Self::Handle, String>;
    fn unregister(&mut self, handle: Self::Handle) -> Result<(), String>;
}
struct Registration<H> {
    id: u32,
    binding: KeyBinding,
    handle: H,
}
struct Runtime<B: Backend> {
    backend: B,
    config: ShortcutConfig,
    registrations: Vec<Registration<B::Handle>>,
    next_id: u32,
    path: PathBuf,
    read_error: Option<String>,
    cleanup_error: Option<String>,
}
impl<B: Backend> Runtime<B> {
    fn new(backend: B, path: PathBuf) -> Self {
        let loaded = read_preferences(&path, platform());
        let (config, read_error) = match loaded {
            Ok(config) => (config, None),
            Err(error) => (ShortcutConfig::defaults(platform()), Some(error)),
        };
        let mut runtime = Self {
            backend,
            config,
            registrations: vec![],
            next_id: 1,
            path,
            read_error,
            cleanup_error: None,
        };
        for binding in [runtime.config.memo.clone(), runtime.config.todo.clone()]
            .into_iter()
            .flatten()
        {
            let id = runtime.allocate_id().expect("initial registration ID");
            if let Ok(handle) = runtime.backend.register(id, &binding) {
                runtime.registrations.push(Registration {
                    id,
                    binding,
                    handle,
                });
            }
        }
        runtime
    }
    fn allocate_id(&mut self) -> Result<u32, String> {
        if self.next_id > 0xBFFF {
            return Err("快捷键更改次数过多，请重启应用".into());
        }
        let id = self.next_id;
        self.next_id += 1;
        Ok(id)
    }
    fn status(&self) -> ShortcutStatus {
        let registered = |binding: &Option<KeyBinding>| {
            binding.as_ref().is_some_and(|binding| {
                self.registrations
                    .iter()
                    .any(|current| &current.binding == binding)
            })
        };
        let memo = registered(&self.config.memo);
        let todo = registered(&self.config.todo);
        let missing = self.config.memo.is_some() && !memo || self.config.todo.is_some() && !todo;
        ShortcutStatus {
            memo,
            todo,
            config: self.config.clone(),
            defaults: ShortcutConfig::defaults(platform()),
            platform: platform(),
            editable: self.read_error.is_none(),
            detail: self
                .read_error
                .clone()
                .or_else(|| self.cleanup_error.clone())
                .unwrap_or_else(|| {
                    if missing {
                        "快捷键注册失败或已被占用，请更换组合后保存".into()
                    } else {
                        "快捷键设置已保存，在这台电脑生效".into()
                    }
                }),
        }
    }
    fn route(&self, id: u32) -> Option<(&'static str, KeyBinding)> {
        let registration = self
            .registrations
            .iter()
            .find(|registration| registration.id == id)?;
        if self.config.memo.as_ref() == Some(&registration.binding) {
            Some(("memo", registration.binding.clone()))
        } else if self.config.todo.as_ref() == Some(&registration.binding) {
            Some(("todo", registration.binding.clone()))
        } else {
            None
        }
    }
    fn discard(&mut self, registrations: Vec<Registration<B::Handle>>) {
        for registration in registrations {
            if let Err(error) = self.backend.unregister(registration.handle) {
                // Keep the handle for a later cleanup attempt; no event routes to an obsolete binding.
                self.cleanup_error = Some(format!("旧快捷键取消失败，请重启应用：{error}"));
                self.registrations.push(registration);
            }
        }
    }
    fn apply(
        &mut self,
        config: ShortcutConfig,
        persist: impl FnOnce(&Path, &ShortcutConfig) -> Result<(), String>,
    ) -> Result<ShortcutStatus, String> {
        if let Some(error) = &self.read_error {
            return Err(error.clone());
        }
        config.validate(platform())?;
        let mut staged = vec![];
        for (mode, binding) in config.bindings() {
            if self
                .registrations
                .iter()
                .any(|registration| &registration.binding == binding)
            {
                continue;
            }
            let registration = self.allocate_id().and_then(|id| {
                self.backend
                    .register(id, binding)
                    .map(|handle| Registration {
                        id,
                        binding: binding.clone(),
                        handle,
                    })
            });
            match registration {
                Ok(registration) => staged.push(registration),
                Err(error) => {
                    self.discard(staged);
                    return Err(format!(
                        "{mode} 快捷键被占用或无法注册：{error}；原快捷键保留"
                    ));
                }
            }
        }
        if let Err(error) = persist(&self.path, &config) {
            self.discard(staged);
            return Err(error);
        }
        self.config = config;
        self.registrations.extend(staged);
        self.cleanup_error = None;
        let all = std::mem::take(&mut self.registrations);
        let (keep, obsolete) = all.into_iter().partition(|registration| {
            self.config
                .bindings()
                .any(|(_, binding)| binding == &registration.binding)
        });
        self.registrations = keep;
        self.discard(obsolete);
        Ok(self.status())
    }
}
pub fn init(app: &AppHandle) {
    let path = match app.path().app_data_dir() {
        Ok(directory) => directory.join("capture-shortcuts.json"),
        Err(error) => {
            publish(
                app,
                ShortcutStatus {
                    detail: format!("快捷键配置目录不可用：{error}"),
                    ..Default::default()
                },
            );
            return;
        }
    };
    #[cfg(target_os = "macos")]
    macos::init(app, path);
    #[cfg(target_os = "windows")]
    windows::init(app, path);
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = path;
        publish(
            app,
            ShortcutStatus {
                detail: "此平台尚不支持全局快捷键".into(),
                ..Default::default()
            },
        );
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::*;
    use std::{ffi::c_void, ptr, sync::OnceLock};
    static APP: OnceLock<AppHandle> = OnceLock::new();
    static RUNTIME: OnceLock<Mutex<Runtime<MacBackend>>> = OnceLock::new();
    const SIGNATURE: u32 = u32::from_be_bytes(*b"memo");
    #[repr(C)]
    struct HotKeyId {
        signature: u32,
        id: u32,
    }
    #[repr(C)]
    struct EventType {
        class: u32,
        kind: u32,
    }
    type Ref = *mut c_void;
    #[link(name = "Carbon", kind = "framework")]
    extern "C" {
        fn GetApplicationEventTarget() -> Ref;
        fn InstallEventHandler(
            target: Ref,
            handler: unsafe extern "C" fn(Ref, Ref, Ref) -> i32,
            count: usize,
            types: *const EventType,
            data: Ref,
            out: *mut Ref,
        ) -> i32;
        fn RegisterEventHotKey(
            key: u32,
            modifiers: u32,
            id: HotKeyId,
            target: Ref,
            options: u32,
            out: *mut Ref,
        ) -> i32;
        fn UnregisterEventHotKey(handle: Ref) -> i32;
        fn GetEventParameter(
            event: Ref,
            name: u32,
            expected: u32,
            actual: *mut u32,
            size: usize,
            actual_size: *mut usize,
            data: Ref,
        ) -> i32;
    }
    pub(super) struct MacBackend;
    pub(super) fn key_code(code: &str) -> Option<u32> {
        // ANSI physical key positions from the macOS SDK Events.h (matches KeyboardEvent.code).
        let letters = [
            0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32, 9, 13, 7,
            16, 6,
        ];
        let digits = [29, 18, 19, 20, 21, 23, 22, 26, 28, 25];
        match code {
            "Space" => return Some(49),
            "Enter" => return Some(36),
            "Backquote" => return Some(50),
            _ => {}
        }
        if let Some(key) = code.strip_prefix("Key").filter(|key| key.len() == 1) {
            return letters
                .get(usize::from(key.as_bytes()[0].checked_sub(b'A')?))
                .copied();
        }
        if let Some(key) = code.strip_prefix("Digit").filter(|key| key.len() == 1) {
            return digits
                .get(usize::from(key.as_bytes()[0].checked_sub(b'0')?))
                .copied();
        }
        let function = [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111];
        let index = code
            .strip_prefix('F')?
            .parse::<usize>()
            .ok()?
            .checked_sub(1)?;
        function.get(index).copied()
    }
    impl Backend for MacBackend {
        type Handle = usize;
        fn register(&mut self, id: u32, binding: &KeyBinding) -> Result<usize, String> {
            let key = key_code(&binding.code).ok_or("不支持的按键")?;
            let modifiers = (u32::from(binding.meta) << 8)
                | (u32::from(binding.shift) << 9)
                | (u32::from(binding.alt) << 11)
                | (u32::from(binding.ctrl) << 12);
            let mut handle = ptr::null_mut();
            let result = unsafe {
                RegisterEventHotKey(
                    key,
                    modifiers,
                    HotKeyId {
                        signature: SIGNATURE,
                        id,
                    },
                    GetApplicationEventTarget(),
                    0,
                    &mut handle,
                )
            };
            if result == 0 {
                Ok(handle as usize)
            } else {
                Err(format!("系统错误 {result}"))
            }
        }
        fn unregister(&mut self, handle: usize) -> Result<(), String> {
            let result = unsafe { UnregisterEventHotKey(handle as Ref) };
            if result == 0 {
                Ok(())
            } else {
                Err(format!("系统错误 {result}"))
            }
        }
    }
    unsafe extern "C" fn pressed(_: Ref, event: Ref, _: Ref) -> i32 {
        let mut id = HotKeyId {
            signature: 0,
            id: 0,
        };
        let result = GetEventParameter(
            event,
            u32::from_be_bytes(*b"----"),
            u32::from_be_bytes(*b"hkid"),
            ptr::null_mut(),
            std::mem::size_of::<HotKeyId>(),
            ptr::null_mut(),
            (&mut id as *mut HotKeyId).cast(),
        );
        if result == 0 && id.signature == SIGNATURE {
            let routed = RUNTIME
                .get()
                .and_then(|runtime| runtime.lock().ok().and_then(|runtime| runtime.route(id.id)));
            if let (Some(app), Some((mode, binding))) = (APP.get(), routed) {
                capture(app, mode, binding);
            }
            return 0;
        }
        -9874
    }
    pub fn init(app: &AppHandle, path: PathBuf) {
        if APP.set(app.clone()).is_err() {
            return;
        }
        let types = EventType {
            class: u32::from_be_bytes(*b"keyb"),
            kind: 5,
        };
        let mut handler = ptr::null_mut();
        if unsafe {
            InstallEventHandler(
                GetApplicationEventTarget(),
                pressed,
                1,
                &types,
                ptr::null_mut(),
                &mut handler,
            )
        } != 0
        {
            publish(
                app,
                ShortcutStatus {
                    detail: "全局快捷键监听注册失败，请重启应用".into(),
                    ..Default::default()
                },
            );
            return;
        }
        let runtime = Runtime::new(MacBackend, path);
        publish(app, runtime.status());
        let _ = RUNTIME.set(Mutex::new(runtime));
    }
    pub fn update(
        app: &AppHandle,
        config: ShortcutConfig,
        reply: mpsc::Sender<Result<ShortcutStatus, String>>,
    ) -> Result<(), String> {
        let app_for_main = app.clone();
        app.run_on_main_thread(move || {
            let result = RUNTIME
                .get()
                .ok_or_else(|| "快捷键服务尚未就绪".to_string())
                .and_then(|runtime| {
                    runtime
                        .lock()
                        .map_err(|_| "快捷键服务不可用".to_string())
                        .and_then(|mut runtime| runtime.apply(config, write_preferences))
                });
            if let Some(runtime) = RUNTIME.get() {
                if let Ok(runtime) = runtime.lock() {
                    publish(&app_for_main, runtime.status());
                }
            }
            let _ = reply.send(result);
        })
        .map_err(|error| error.to_string())
    }
}

#[cfg(target_os = "windows")]
mod windows {
    use super::*;
    use std::{
        ffi::c_void,
        ptr,
        sync::{Arc, OnceLock},
    };
    const UPDATE: u32 = 0x8001;
    struct Request {
        config: ShortcutConfig,
        reply: mpsc::Sender<Result<ShortcutStatus, String>>,
        approved: Arc<Mutex<bool>>,
    }
    struct Worker {
        sender: mpsc::Sender<Request>,
        thread: u32,
    }
    static WORKER: OnceLock<Worker> = OnceLock::new();
    #[repr(C)]
    #[derive(Default)]
    struct Point {
        x: i32,
        y: i32,
    }
    #[repr(C)]
    struct Message {
        hwnd: *mut c_void,
        message: u32,
        wparam: usize,
        lparam: isize,
        time: u32,
        point: Point,
        private: u32,
    }
    #[link(name = "user32")]
    extern "system" {
        fn RegisterHotKey(hwnd: *mut c_void, id: i32, modifiers: u32, key: u32) -> i32;
        fn UnregisterHotKey(hwnd: *mut c_void, id: i32) -> i32;
        fn GetMessageW(message: *mut Message, hwnd: *mut c_void, min: u32, max: u32) -> i32;
        fn PeekMessageW(
            message: *mut Message,
            hwnd: *mut c_void,
            min: u32,
            max: u32,
            flags: u32,
        ) -> i32;
        fn PostThreadMessageW(thread: u32, message: u32, wparam: usize, lparam: isize) -> i32;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThreadId() -> u32;
    }
    struct WindowsBackend;
    impl Backend for WindowsBackend {
        type Handle = i32;
        fn register(&mut self, id: u32, binding: &KeyBinding) -> Result<i32, String> {
            let key = if binding.code == "Space" {
                0x20
            } else if binding.code == "Enter" {
                0x0D
            } else if binding.code == "Backquote" {
                0xC0
            } else if let Some(key) = binding
                .code
                .strip_prefix("Key")
                .or_else(|| binding.code.strip_prefix("Digit"))
            {
                u32::from(key.as_bytes()[0])
            } else {
                0x70 + binding
                    .code
                    .strip_prefix('F')
                    .ok_or("不支持的按键")?
                    .parse::<u32>()
                    .map_err(|_| "不支持的按键")?
                    - 1
            };
            let modifiers = u32::from(binding.alt)
                | (u32::from(binding.ctrl) << 1)
                | (u32::from(binding.shift) << 2)
                | 0x4000;
            if unsafe { RegisterHotKey(ptr::null_mut(), id as i32, modifiers, key) } != 0 {
                Ok(id as i32)
            } else {
                Err(std::io::Error::last_os_error().to_string())
            }
        }
        fn unregister(&mut self, handle: i32) -> Result<(), String> {
            if unsafe { UnregisterHotKey(ptr::null_mut(), handle) } != 0 {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error().to_string())
            }
        }
    }
    pub fn init(app: &AppHandle, path: PathBuf) {
        let app = app.clone();
        std::thread::spawn(move || unsafe {
            let mut message: Message = std::mem::zeroed();
            // Create the message queue before making the worker available to commands.
            PeekMessageW(&mut message, ptr::null_mut(), 0x0400, 0x0400, 0);
            let (sender, receiver) = mpsc::channel::<Request>();
            let mut runtime = Runtime::new(WindowsBackend, path);
            if WORKER
                .set(Worker {
                    sender,
                    thread: GetCurrentThreadId(),
                })
                .is_err()
            {
                return;
            }
            publish(&app, runtime.status());
            while GetMessageW(&mut message, ptr::null_mut(), 0, 0) > 0 {
                if message.message == UPDATE {
                    for request in receiver.try_iter() {
                        if !request
                            .approved
                            .lock()
                            .map(|approved| *approved)
                            .unwrap_or(false)
                        {
                            continue;
                        }
                        let result = runtime.apply(request.config, write_preferences);
                        publish(&app, runtime.status());
                        let _ = request.reply.send(result);
                    }
                } else if message.message == 0x0312 {
                    if let Some((mode, binding)) = runtime.route(message.wparam as u32) {
                        capture(&app, mode, binding);
                    }
                }
            }
            let registrations = std::mem::take(&mut runtime.registrations);
            runtime.discard(registrations);
            publish(
                &app,
                ShortcutStatus {
                    detail: "快捷键服务已停止，请重启应用".into(),
                    ..Default::default()
                },
            );
        });
    }
    pub fn update(
        config: ShortcutConfig,
        reply: mpsc::Sender<Result<ShortcutStatus, String>>,
    ) -> Result<(), String> {
        let worker = WORKER.get().ok_or("快捷键服务尚未就绪")?;
        let approved = Arc::new(Mutex::new(false));
        // A queued wakeup must not apply this request before posting succeeds.
        let mut permit = approved.lock().map_err(|_| "快捷键请求不可用")?;
        worker
            .sender
            .send(Request {
                config,
                reply,
                approved: approved.clone(),
            })
            .map_err(|_| "快捷键服务已停止")?;
        if unsafe { PostThreadMessageW(worker.thread, UPDATE, 0, 0) } == 0 {
            return Err("快捷键服务无法响应，请重启应用".into());
        }
        *permit = true;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    #[derive(Default)]
    struct FakeBackend {
        active: HashMap<u32, KeyBinding>,
        occupied: Vec<KeyBinding>,
    }
    impl Backend for FakeBackend {
        type Handle = u32;
        fn register(&mut self, id: u32, binding: &KeyBinding) -> Result<u32, String> {
            if self.occupied.contains(binding) || self.active.values().any(|value| value == binding)
            {
                return Err("occupied".into());
            }
            self.active.insert(id, binding.clone());
            Ok(id)
        }
        fn unregister(&mut self, handle: u32) -> Result<(), String> {
            self.active.remove(&handle);
            Ok(())
        }
    }
    fn directory() -> PathBuf {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "memos-shortcuts-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }
    fn changed(code: &str) -> KeyBinding {
        KeyBinding {
            code: code.into(),
            ctrl: true,
            alt: true,
            shift: false,
            meta: false,
        }
    }
    #[test]
    fn rejects_duplicate_unmodified_and_reserved_bindings() {
        let mut config = ShortcutConfig::defaults("macos");
        config.todo = config.memo.clone();
        assert!(config.validate("macos").is_err());
        config.todo = None;
        config.memo.as_mut().unwrap().meta = false;
        assert!(config.validate("macos").is_err());
        config.memo = Some(changed("KeyK"));
        assert!(config.validate("windows").is_ok());
        config.memo.as_mut().unwrap().alt = false;
        assert!(config.validate("windows").is_err());
        config.memo = Some(changed("F12"));
        assert!(config.validate("windows").is_err());
        config.memo = Some(changed("KeyA"));
        assert!(config.validate("windows").is_ok());
    }
    #[test]
    fn swaps_roles_without_re_registering_and_disables_both() {
        let dir = directory();
        let mut runtime = Runtime::new(FakeBackend::default(), dir.join("keys.json"));
        let memo_id = runtime.registrations[0].id;
        let todo_id = runtime.registrations[1].id;
        let config = ShortcutConfig {
            memo: runtime.config.todo.clone(),
            todo: runtime.config.memo.clone(),
        };
        runtime.apply(config, |_, _| Ok(())).unwrap();
        assert_eq!(runtime.backend.active.len(), 2);
        assert_eq!(runtime.route(memo_id).unwrap().0, "todo");
        assert_eq!(runtime.route(todo_id).unwrap().0, "memo");
        runtime
            .apply(
                ShortcutConfig {
                    memo: None,
                    todo: None,
                },
                |_, _| Ok(()),
            )
            .unwrap();
        assert!(runtime.backend.active.is_empty());
        assert!(runtime.route(memo_id).is_none());
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn occupied_second_binding_rolls_back_staged_registration_and_does_not_save() {
        let dir = directory();
        let mut runtime = Runtime::new(FakeBackend::default(), dir.join("keys.json"));
        let original = runtime.config.clone();
        let config = ShortcutConfig {
            memo: Some(changed("KeyA")),
            todo: Some(changed("KeyB")),
        };
        runtime.backend.occupied.push(config.todo.clone().unwrap());
        assert!(runtime
            .apply(config, |_, _| panic!("must not persist"))
            .is_err());
        assert_eq!(runtime.config, original);
        assert_eq!(runtime.backend.active.len(), 2);
        assert_eq!(runtime.route(1).unwrap().0, "memo");
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn disk_failure_keeps_previous_routes_and_registrations() {
        let dir = directory();
        let mut runtime = Runtime::new(FakeBackend::default(), dir.join("keys.json"));
        let original = runtime.config.clone();
        let config = ShortcutConfig {
            memo: Some(changed("KeyA")),
            todo: None,
        };
        assert!(runtime
            .apply(config, |_, _| Err("disk full".into()))
            .is_err());
        assert_eq!(runtime.config, original);
        assert_eq!(runtime.backend.active.len(), 2);
        assert_eq!(runtime.route(2).unwrap().0, "todo");
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn replaces_preferences_and_loads_after_restart_without_old_bindings() {
        let dir = directory();
        let path = dir.join("keys.json");
        let mut runtime = Runtime::new(FakeBackend::default(), path.clone());
        let config = ShortcutConfig {
            memo: Some(changed("Digit2")),
            todo: None,
        };
        runtime.apply(config.clone(), write_preferences).unwrap();
        assert_eq!(runtime.backend.active.len(), 1);
        assert!(runtime.route(1).is_none());
        let mut next = config.clone();
        next.todo = Some(changed("F10"));
        runtime.apply(next.clone(), write_preferences).unwrap();
        assert_eq!(read_preferences(&path, platform()).unwrap(), next);
        let restarted = Runtime::new(FakeBackend::default(), path);
        assert_eq!(restarted.config, next);
        assert_eq!(restarted.backend.active.len(), 2);
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn corrupt_preferences_are_reported_and_never_overwritten() {
        let dir = directory();
        let path = dir.join("keys.json");
        fs::write(&path, b"broken").unwrap();
        let mut runtime = Runtime::new(FakeBackend::default(), path.clone());
        assert!(!runtime.status().editable);
        assert!(runtime
            .apply(ShortcutConfig::defaults(platform()), write_preferences)
            .is_err());
        assert_eq!(fs::read(path).unwrap(), b"broken");
        fs::remove_dir_all(dir).unwrap();
    }
    #[cfg(target_os = "macos")]
    #[test]
    fn mac_physical_key_codes_match_capture_defaults() {
        assert_eq!(macos::key_code("KeyM"), Some(46));
        assert_eq!(macos::key_code("KeyT"), Some(17));
        assert_eq!(macos::key_code("F0"), None);
    }
}
