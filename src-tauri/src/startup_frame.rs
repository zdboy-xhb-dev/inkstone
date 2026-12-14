//! Cold-start native feedback shown before the WebView2 host exists.
//!
//! The Tauri window cannot be created early enough to answer a launch click,
//! because its HWND appears only after the Tauri runtime has started. This
//! module creates a small, theme-correct Win32 frame before Tauri starts and
//! keeps it visible until the editor takes over. Its own thread pumps window
//! messages while the Tauri and WebView2 startup work runs.
//!
//! The frame is an ordinary top-level window with `WS_EX_TOOLWINDOW`, so it
//! never creates a taskbar button or an Alt+Tab entry. It is shown without
//! activation; closing it follows the same safe early-exit path as closing the
//! hidden Tauri window (there is no document surface yet, so no draft can be
//! overwritten).

use std::{
    fs,
    io::Read,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicIsize, Ordering},
        mpsc, Arc, Mutex, MutexGuard, OnceLock,
    },
    time::Instant,
};

use serde::Deserialize;
use tauri::WebviewWindow;
use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::{
            Dwm::{
                DwmFlush, DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_CAPTION_COLOR,
                DWMWA_CLOAK, DWMWA_CLOAKED, DWMWA_TEXT_COLOR, DWMWA_TRANSITIONS_FORCEDISABLED,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
            },
            Gdi::{
                Arc as DrawArc, BeginPaint, BitBlt, CreateCompatibleBitmap, CreateCompatibleDC,
                CreateFontW, CreatePen, CreateSolidBrush, DeleteDC, DeleteObject, DrawTextW,
                EndPaint, FillRect, GdiFlush, GetMonitorInfoW, GetSysColor, InvalidateRect,
                MonitorFromWindow, RedrawWindow, SelectObject, SetBkMode, SetTextColor,
                CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, COLOR_GRAYTEXT, COLOR_HIGHLIGHT,
                COLOR_WINDOW, COLOR_WINDOWTEXT, DEFAULT_CHARSET, DEFAULT_PITCH, DT_CALCRECT,
                DT_CENTER, DT_END_ELLIPSIS, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, FF_DONTCARE,
                FW_NORMAL, FW_SEMIBOLD, HBITMAP, HBRUSH, HDC, HFONT, HGDIOBJ, MONITORINFO,
                MONITOR_DEFAULTTONEAREST, MONITOR_DEFAULTTOPRIMARY, OUT_DEFAULT_PRECIS,
                PAINTSTRUCT, PS_SOLID, RDW_FRAME, RDW_INVALIDATE, RDW_UPDATENOW, SRCCOPY,
                TRANSPARENT,
            },
        },
        System::{
            LibraryLoader::GetModuleHandleW,
            Registry::{RegGetValueW, HKEY_CURRENT_USER, RRF_RT_REG_DWORD},
        },
        UI::{
            HiDpi::{
                GetDpiForMonitor, SetProcessDpiAwarenessContext,
                DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, MDT_EFFECTIVE_DPI,
            },
            WindowsAndMessaging::{
                CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect,
                GetForegroundWindow, GetMessageW, GetWindowLongPtrW, GetWindowRect,
                GetWindowThreadProcessId, IsWindowVisible, KillTimer, LoadCursorW, LoadIconW,
                PostMessageW, PostQuitMessage, RegisterClassExW, SetTimer, SetWindowLongPtrW,
                SetWindowPos, ShowWindow, SystemParametersInfoW, TranslateMessage, CREATESTRUCTW,
                GWLP_USERDATA, IDC_ARROW, MINMAXINFO, MSG, SC_MAXIMIZE,
                SC_MINIMIZE, SPI_GETCLIENTAREAANIMATION, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER,
                SW_SHOWNOACTIVATE, WM_CLOSE, WM_DESTROY, WM_DPICHANGED, WM_ENTERSIZEMOVE,
                WM_ERASEBKGND, WM_EXITSIZEMOVE, WM_GETMINMAXINFO, WM_NCCREATE, WM_NCDESTROY,
                WM_PAINT, WM_SETTINGCHANGE, WM_SYSCOMMAND, WM_TIMER, WNDCLASSEXW, WS_EX_TOOLWINDOW,
                WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_OVERLAPPEDWINDOW,
            },
        },
    },
};

use crate::i18n;

/// Window class used by the measurement harness.
pub const CLASS_NAME: &str = "InkstoneStartupFrame";
const WINDOW_TITLE_KEY: &str = "app.title";
const OPENING_DOCUMENT_KEY: &str = "startup.openingDocument";
const OPENING_APP_KEY: &str = "startup.openingApp";

const HINT_WIDTH: i32 = 440;
const HINT_HEIGHT: i32 = 250;
const FRAME_STYLE: u32 = WS_OVERLAPPEDWINDOW.0 & !WS_MAXIMIZEBOX.0 & !WS_MINIMIZEBOX.0;
const DISMISS_MESSAGE: u32 = 0x8000 + 0x51;
const SET_ANIMATING_MESSAGE: u32 = 0x8000 + 0x52;
const ANIMATION_TIMER: usize = 1;
const ANIMATION_INTERVAL_MS: u32 = 50;
const ANIMATION_CYCLE_MS: u128 = 850;

static MAIN_SHOWN: AtomicBool = AtomicBool::new(false);
static LAUNCH_FOREGROUND: OnceLock<(isize, u32)> = OnceLock::new();
static CANCEL_REQUESTED: AtomicBool = AtomicBool::new(false);
static HIGH_CONTRAST: OnceLock<bool> = OnceLock::new();
static SYSTEM_DARK: OnceLock<bool> = OnceLock::new();
static CLASS_REGISTERED: OnceLock<()> = OnceLock::new();

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StartupTheme {
    Light,
    Dark,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StartupHint {
    pub theme: StartupTheme,
    pub language: Option<i18n::Language>,
}

impl Default for StartupHint {
    fn default() -> Self {
        Self {
            theme: StartupTheme::Light,
            language: None,
        }
    }
}

/// Read only the few profile fields needed for the first frame. This must not
/// create the workspace, decode documents, or write anything: it runs on the
/// launch-critical path before the Tauri runtime starts.
pub fn read_hint(profile: &Path) -> StartupHint {
    const MAX_PROFILE_BYTES: u64 = 4 * 1024 * 1024;
    // Skip unrelated fields without materialising the settings tree. Bound the
    // actual read too, in case a writer replaces or grows the file concurrently.
    #[derive(Deserialize)]
    struct Profile {
        preferences: Option<Fields>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Fields {
        theme: Option<serde_json::Value>,
        ui_language: Option<serde_json::Value>,
    }
    let read = || {
        let file = fs::File::open(profile.join("preferences.json")).ok()?;
        let len = file.metadata().ok()?.len();
        if len > MAX_PROFILE_BYTES {
            return None;
        }
        let mut bytes = Vec::with_capacity(len as usize + 1);
        file.take(MAX_PROFILE_BYTES + 1)
            .read_to_end(&mut bytes)
            .ok()?;
        if bytes.len() > MAX_PROFILE_BYTES as usize {
            return None;
        }
        let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
        serde_json::from_slice::<Profile>(bytes).ok().or_else(|| {
            // Preserve the old-profile language fallback for valid JSON with
            // non-object preferences, distinct from a missing/corrupt profile.
            serde_json::from_slice::<serde::de::IgnoredAny>(bytes).ok()?;
            Some(Profile { preferences: None })
        })
    };
    let value = read();
    let parsed = value.is_some();
    let preferences = value.as_ref().and_then(|v| v.preferences.as_ref());
    let theme = preferences
        .and_then(|v| v.theme.as_ref()?.as_str())
        .unwrap_or("paper");
    let language = match preferences.and_then(|v| v.ui_language.as_ref()?.as_str()) {
        Some(setting) if i18n::SETTINGS.contains(&setting) => {
            Some(i18n::Language::resolve(Some(setting)))
        }
        _ if parsed => Some(i18n::Language::ZhCn),
        _ => None,
    };
    StartupHint {
        theme: resolve_theme(theme),
        language,
    }
}

pub(crate) fn resolve_theme(theme: &str) -> StartupTheme {
    // The registry and high-contrast probes are only relevant to "system".
    // Explicit themes must not pay for them on the launch path.
    theme_from_name(theme, theme == "system" && system_dark())
}

fn theme_from_name(theme: &str, system_dark: bool) -> StartupTheme {
    match theme {
        "night" => StartupTheme::Dark,
        "system" if system_dark => StartupTheme::Dark,
        _ => StartupTheme::Light,
    }
}

fn system_dark() -> bool {
    *SYSTEM_DARK.get_or_init(|| {
        if high_contrast() {
            return false;
        }
        let mut value = 1u32;
        let mut size = std::mem::size_of::<u32>() as u32;
        let result = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                w!(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"),
                w!("AppsUseLightTheme"),
                RRF_RT_REG_DWORD,
                None,
                Some((&mut value as *mut u32).cast()),
                Some(&mut size),
            )
        };
        result.is_ok() && value == 0
    })
}

fn high_contrast() -> bool {
    *HIGH_CONTRAST.get_or_init(|| {
        use windows::Win32::{
            UI::Accessibility::{HCF_HIGHCONTRASTON, HIGHCONTRASTW},
            UI::WindowsAndMessaging::{SystemParametersInfoW, SPI_GETHIGHCONTRAST},
        };
        let mut value = HIGHCONTRASTW {
            cbSize: std::mem::size_of::<HIGHCONTRASTW>() as u32,
            ..Default::default()
        };
        unsafe {
            SystemParametersInfoW(
                SPI_GETHIGHCONTRAST,
                value.cbSize,
                Some((&mut value as *mut HIGHCONTRASTW).cast()),
                Default::default(),
            )
        }
        .is_ok()
            && value.dwFlags.contains(HCF_HIGHCONTRASTON)
    })
}

struct Palette {
    background: COLORREF,
    text: COLORREF,
    muted: COLORREF,
    accent: COLORREF,
}

fn palette(theme: StartupTheme) -> Palette {
    if high_contrast() {
        return Palette {
            background: COLORREF(unsafe { GetSysColor(COLOR_WINDOW) }),
            text: COLORREF(unsafe { GetSysColor(COLOR_WINDOWTEXT) }),
            muted: COLORREF(unsafe { GetSysColor(COLOR_GRAYTEXT) }),
            accent: COLORREF(unsafe { GetSysColor(COLOR_HIGHLIGHT) }),
        };
    }
    match theme {
        StartupTheme::Light => Palette {
            background: COLORREF(0x00f9fcfd),
            text: COLORREF(0x002a2b29),
            muted: COLORREF(0x00636965),
            accent: COLORREF(0x00707c10),
        },
        StartupTheme::Dark => Palette {
            background: COLORREF(0x00222420),
            text: COLORREF(0x00dce5e4),
            muted: COLORREF(0x00a5ada5),
            accent: COLORREF(0x00c3dc72),
        },
    }
}

// Post only a wake-up. The latest intent wins even when the owner is still in
// CreateWindowExW, the queue is delayed, or an old WM_TIMER is already queued.
#[derive(Default)]
struct FrameIntent {
    hwnd: isize,
    animating: bool,
    dismissed: bool,
    moving: bool,
}

impl FrameIntent {
    fn set_animating(&mut self, enabled: bool) {
        self.animating = enabled && !self.dismissed;
    }

    fn dismiss(&mut self) {
        self.dismissed = true;
        self.animating = false;
    }

    fn post(&self, message: u32) {
        if self.hwnd != 0 {
            // Hold the registration lock only during the asynchronous post.
            // WM_NCDESTROY unregisters before Windows can reuse this HWND.
            unsafe {
                let _ = PostMessageW(Some(HWND(self.hwnd as _)), message, WPARAM(0), LPARAM(0));
            }
        }
    }
}

#[derive(Default)]
struct SharedFrame {
    intent: Mutex<FrameIntent>,
    main_hwnd: AtomicIsize,
}

impl SharedFrame {
    fn intent(&self) -> MutexGuard<'_, FrameIntent> {
        self.intent
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    fn animate(&self, enabled: bool) {
        let mut intent = self.intent();
        let enabled = enabled && !MAIN_SHOWN.load(Ordering::Acquire) && !cancel_requested();
        if !intent.dismissed && intent.animating != enabled {
            intent.set_animating(enabled);
            intent.post(SET_ANIMATING_MESSAGE);
        }
    }

    fn dismiss(&self) {
        let mut intent = self.intent();
        if !intent.dismissed {
            intent.dismiss();
            intent.post(DISMISS_MESSAGE);
        }
    }

    fn dismissed(&self) -> bool {
        self.intent().dismissed || cancel_requested() || MAIN_SHOWN.load(Ordering::Acquire)
    }
}

/// Only this thread accesses the memory DC. A frame is copied into the window
/// after all its elements have been drawn, including on a DPI change.
struct BackBuffer {
    dc: HDC,
    bitmap: HBITMAP,
    original: HGDIOBJ,
    size: (i32, i32),
}

impl BackBuffer {
    unsafe fn new(target: HDC, width: i32, height: i32) -> Option<Self> {
        let dc = CreateCompatibleDC(Some(target));
        if dc.is_invalid() {
            return None;
        }
        let bitmap = CreateCompatibleBitmap(target, width, height);
        let original = SelectObject(dc, bitmap.into());
        if bitmap.is_invalid() || original.is_invalid() {
            let _ = DeleteDC(dc);
            let _ = DeleteObject(bitmap.into());
            return None;
        }
        Some(Self {
            dc,
            bitmap,
            original,
            size: (width, height),
        })
    }
}

impl Drop for BackBuffer {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.original);
            let _ = DeleteDC(self.dc);
            let _ = DeleteObject(self.bitmap.into());
        }
    }
}

struct FrameState {
    shared: Arc<SharedFrame>,
    language: i18n::Language,
    animation_started: Option<Instant>,
    buffer: Option<BackBuffer>,
    painted: bool,
    accent_bounds: RECT,
    palette: Palette,
    background_brush: HBRUSH,
    accent_brush: HBRUSH,
    outer_width: i32,
    outer_height: i32,
    dpi: u32,
    wordmark: Vec<u16>,
    status: Vec<u16>,
    detail: Vec<u16>,
    wordmark_font: HFONT,
    status_font: HFONT,
    detail_font: HFONT,
}

impl FrameState {
    fn new(
        theme: StartupTheme,
        language: i18n::Language,
        detail: Option<&str>,
        dpi: u32,
        shared: Arc<SharedFrame>,
    ) -> Self {
        let status = language.text(if detail.is_some() {
            OPENING_DOCUMENT_KEY
        } else {
            OPENING_APP_KEY
        });
        let palette = palette(theme);
        let mut state = Self {
            shared,
            language,
            animation_started: None,
            buffer: None,
            painted: false,
            accent_bounds: RECT::default(),
            background_brush: unsafe { CreateSolidBrush(palette.background) },
            accent_brush: unsafe { CreateSolidBrush(palette.accent) },
            palette,
            outer_width: 0,
            outer_height: 0,
            dpi,
            wordmark: encode(language.text("app.name")),
            status: encode(status),
            detail: encode(detail.unwrap_or_default()),
            wordmark_font: HFONT::default(),
            status_font: HFONT::default(),
            detail_font: HFONT::default(),
        };
        state.scale(dpi);
        state
    }

    fn scale(&mut self, dpi: u32) {
        self.buffer = None;
        self.dpi = dpi;
        self.outer_width = (HINT_WIDTH * dpi as i32 + 48) / 96;
        self.outer_height = (HINT_HEIGHT * dpi as i32 + 48) / 96;
        let (face, status_face) = if self.language == i18n::Language::ZhCn {
            ("Microsoft YaHei", "Microsoft YaHei UI")
        } else {
            ("Georgia", "Segoe UI")
        };
        unsafe {
            for (slot, font) in [
                (
                    &mut self.wordmark_font,
                    create_font(22, dpi, FW_SEMIBOLD, face),
                ),
                (
                    &mut self.status_font,
                    create_font(11, dpi, FW_NORMAL, status_face),
                ),
                (
                    &mut self.detail_font,
                    create_font(10, dpi, FW_NORMAL, status_face),
                ),
            ] {
                if !font.is_invalid() {
                    let old = std::mem::replace(slot, font);
                    if !old.is_invalid() {
                        let _ = DeleteObject(old.into());
                    }
                }
            }
        }
    }
}

impl Drop for FrameState {
    fn drop(&mut self) {
        self.buffer = None;
        unsafe {
            let _ = DeleteObject(self.background_brush.into());
            let _ = DeleteObject(self.accent_brush.into());
            let _ = DeleteObject(self.wordmark_font.into());
            let _ = DeleteObject(self.status_font.into());
            let _ = DeleteObject(self.detail_font.into());
        }
    }
}

fn encode(value: &str) -> Vec<u16> {
    value.encode_utf16().collect()
}

fn encode_z(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn scaled_font_height(point_size: i32, dpi: u32) -> i32 {
    -((point_size * dpi as i32 + 36) / 72)
}

unsafe fn create_font(
    point_size: i32,
    dpi: u32,
    weight: windows::Win32::Graphics::Gdi::FONT_WEIGHT,
    face: &str,
) -> HFONT {
    let face = encode_z(face);
    CreateFontW(
        scaled_font_height(point_size, dpi),
        0,
        0,
        0,
        weight.0 as i32,
        0,
        0,
        0,
        DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,
        CLIP_DEFAULT_PRECIS,
        CLEARTYPE_QUALITY,
        DEFAULT_PITCH.0 as u32 | FF_DONTCARE.0 as u32,
        PCWSTR(face.as_ptr()),
    )
}

/// A worker waits for the first completed paint. Neither the pipe listener nor
/// Tauri setup needs to wait. Dropping either end still tears down the hint.
pub struct PendingFrame {
    shared: Arc<SharedFrame>,
    ready: mpsc::Receiver<RECT>,
    transferred: bool,
}

impl PendingFrame {
    pub fn set_animating(&self, enabled: bool) {
        self.shared.animate(enabled);
    }

    /// The prefetch worker can signal while another worker owns `finish`.
    pub fn animation_handle(&self) -> impl Fn(bool) + Send + Sync + 'static {
        let shared = self.shared.clone();
        move |enabled| shared.animate(enabled)
    }

    pub fn finish(mut self) -> Option<StartupFrame> {
        let initial_rect = self.ready.recv().ok()?;
        if self.shared.dismissed() {
            return None;
        }
        self.transferred = true;
        Some(StartupFrame {
            shared: self.shared.clone(),
            initial_rect,
            main_offset: OnceLock::new(),
        })
    }
}

impl Drop for PendingFrame {
    fn drop(&mut self) {
        if !self.transferred {
            self.shared.dismiss();
        }
    }
}

/// A native startup frame. Dropping it before handoff requests destruction.
pub struct StartupFrame {
    shared: Arc<SharedFrame>,
    initial_rect: RECT,
    main_offset: OnceLock<(i32, i32)>,
}

impl StartupFrame {
    /// Synchronous compatibility entry for the existing probes.
    pub fn show(theme: StartupTheme, detail: Option<&str>) -> Option<Self> {
        Self::spawn(theme, detail)?.finish()
    }

    pub fn spawn(theme: StartupTheme, detail: Option<&str>) -> Option<PendingFrame> {
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        }
        startup_phase!("host.hint.dpi_context.end");
        LAUNCH_FOREGROUND.get_or_init(foreground_identity);
        let shared = Arc::new(SharedFrame::default());
        let owner_shared = Arc::clone(&shared);
        let detail = detail.map(str::to_owned);
        let language = i18n::current();
        let (ready, receiver) = mpsc::sync_channel(1);
        if let Err(error) = std::thread::Builder::new()
            .name("startup-frame".into())
            .spawn(move || unsafe {
                run_frame(theme, language, detail.as_deref(), owner_shared, ready)
            })
        {
            eprintln!("无法启动原生启动反馈线程：{error}");
            return None;
        }
        Some(PendingFrame {
            shared,
            ready: receiver,
            transferred: false,
        })
    }

    pub fn set_animating(&self, enabled: bool) {
        self.shared.animate(enabled);
    }

    pub fn align_main(&self, window: &WebviewWindow) {
        if let Ok(hwnd) = window.hwnd() {
            self.align_hwnd(hwnd);
        }
    }

    pub fn align_hwnd(&self, hwnd: HWND) {
        let _ = self.align_for_paint(hwnd);
    }

    /// UI thread, before composition. A move or a drag invalidates any older
    /// evidence, including a candidate captured at the previous monitor's DPI.
    /// Do not hold the host's state lock while SetWindowPos dispatches messages.
    pub fn align_for_paint(&self, hwnd: HWND) -> Result<bool, String> {
        self.shared
            .main_hwnd
            .store(hwnd.0 as isize, Ordering::Release);
        let (hint, work, moving) = unsafe {
            let intent = self.shared.intent();
            if intent.dismissed || intent.hwnd == 0 {
                return Ok(false);
            }
            let handle = HWND(intent.hwnd as _);
            let mut rect = RECT::default();
            GetWindowRect(handle, &mut rect).map_err(|e| e.to_string())?;
            let mut info = MONITORINFO {
                cbSize: std::mem::size_of::<MONITORINFO>() as u32,
                ..Default::default()
            };
            let monitor = MonitorFromWindow(handle, MONITOR_DEFAULTTONEAREST);
            let work = GetMonitorInfoW(monitor, &mut info)
                .as_bool()
                .then_some(info.rcWork);
            (rect, work, intent.moving)
        };
        let mut main = RECT::default();
        unsafe { GetWindowRect(hwnd, &mut main) }.map_err(|e| e.to_string())?;
        let delta = self.main_offset.get_or_init(|| {
            let (x, y) = center(main);
            let (hx, hy) = center(self.initial_rect);
            (x - hx, y - hy)
        });
        let moved = hint != self.initial_rect;
        let (x, y) = aligned_position(main, hint, *delta, work.filter(|_| moved));
        if (main.left, main.top) == (x, y) {
            return Ok(moving);
        }
        unsafe {
            SetWindowPos(
                hwnd,
                None,
                x,
                y,
                0,
                0,
                SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOZORDER,
            )
        }
        .map_err(|e| e.to_string())?;
        Ok(true)
    }

    /// Retain the returned callback until the host has confirmed both DWM flushes.
    pub fn defer_dismissal(self) -> impl FnOnce() + Send + 'static {
        MAIN_SHOWN.store(true, Ordering::Release);
        self.shared.animate(false);
        move || drop(self)
    }
}

fn center(r: RECT) -> (i32, i32) {
    (
        r.left + (r.right - r.left) / 2,
        r.top + (r.bottom - r.top) / 2,
    )
}

fn aligned_position(main: RECT, hint: RECT, delta: (i32, i32), work: Option<RECT>) -> (i32, i32) {
    let (hx, hy) = center(hint);
    let (w, h) = (main.right - main.left, main.bottom - main.top);
    let (x, y) = (hx + delta.0 - w / 2, hy + delta.1 - h / 2);
    if let Some(area) = work {
        (
            x.clamp(area.left, (area.right - w).max(area.left)),
            y.clamp(area.top, (area.bottom - h).max(area.top)),
        )
    } else {
        (x, y)
    }
}

impl Drop for StartupFrame {
    fn drop(&mut self) {
        self.shared.dismiss();
    }
}

// FrameState remains on the owner thread until its HWND has been destroyed.
// The window procedure borrows it through GWLP_USERDATA and never frees it.
unsafe fn run_frame(
    theme: StartupTheme,
    language: i18n::Language,
    detail: Option<&str>,
    shared: Arc<SharedFrame>,
    ready: mpsc::SyncSender<RECT>,
) {
    if shared.dismissed() {
        return;
    }
    register_class();
    startup_phase!("host.hint.class.end");
    let mut state = Box::new(FrameState::new(
        theme,
        language,
        detail,
        primary_dpi(),
        Arc::clone(&shared),
    ));
    let (outer_width, outer_height) = (state.outer_width, state.outer_height);
    let (x, y) = centered_position(outer_width, outer_height);
    let state_ptr = state.as_mut() as *mut FrameState;
    let title = encode_z(language.text(WINDOW_TITLE_KEY));
    let class = encode_z(CLASS_NAME);
    let instance = match GetModuleHandleW(None) {
        Ok(module) => HINSTANCE(module.0),
        Err(_) => return,
    };
    startup_phase!("host.hint.create_window.begin");
    let hwnd = match CreateWindowExW(
        WS_EX_TOOLWINDOW,
        PCWSTR(class.as_ptr()),
        PCWSTR(title.as_ptr()),
        windows::Win32::UI::WindowsAndMessaging::WINDOW_STYLE(FRAME_STYLE),
        x,
        y,
        outer_width,
        outer_height,
        None,
        None,
        Some(instance),
        Some(state_ptr.cast()),
    ) {
        Ok(hwnd) => hwnd,
        Err(error) => {
            eprintln!("原生启动反馈窗口创建失败：{error}");
            return;
        }
    };
    startup_phase!("host.hint.create_window.end");
    apply_caption(hwnd, theme);
    startup_phase!("host.hint.caption.end");
    let mut rect = RECT::default();
    // Keep both the caption and the body off the desktop until Win32 has
    // painted them. Preserve the original cloak, redraw, flush, reveal order.
    let shown = (|| {
        GetWindowRect(hwnd, &mut rect).ok()?;
        if shared.dismissed() {
            return None;
        }
        let cloak =
            |value: u32| DwmSetWindowAttribute(hwnd, DWMWA_CLOAK, (&value as *const u32).cast(), 4);
        cloak(1).ok()?;
        let mut applied = 0u32;
        DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut applied as *mut u32).cast(), 4).ok()?;
        if applied & 1 == 0 {
            return None;
        }
        startup_phase!("host.hint.cloak.end");
        sync_animation(hwnd, &mut *state_ptr);
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        startup_phase!("host.hint.show_window.end");
        if !IsWindowVisible(hwnd).as_bool()
            || !RedrawWindow(
                Some(hwnd),
                None,
                None,
                RDW_FRAME | RDW_INVALIDATE | RDW_UPDATENOW,
            )
            .as_bool()
            || !(*state_ptr).painted
        {
            return None;
        }
        startup_phase!("host.hint.redraw.end");
        if !GdiFlush().as_bool() || shared.dismissed() || main_revealed(&shared) {
            return None;
        }
        startup_phase!("host.hint.gdi_flush.end");
        cloak(0).ok()?;
        DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut applied as *mut u32).cast(), 4).ok()?;
        if applied != 0 || !IsWindowVisible(hwnd).as_bool() {
            return None;
        }
        startup_phase!("host.hint.reveal.end");
        Some(())
    })();
    if shown.is_none() || shared.dismissed() || ready.send(rect).is_err() {
        if shared.intent().hwnd != 0 {
            let _ = DestroyWindow(hwnd);
        }
        return;
    }

    let mut message = MSG::default();
    loop {
        let result = GetMessageW(&mut message, None, 0, 0).0;
        if result <= 0 {
            break;
        }
        let _ = TranslateMessage(&message);
        DispatchMessageW(&message);
        // Also handle a full post queue without waiting for a timer.
        if shared.intent().dismissed {
            break;
        }
    }
    // A WM_QUIT or GetMessage error must not leave the borrowed state behind.
    let alive = shared.intent().hwnd != 0;
    if alive {
        let _ = DestroyWindow(hwnd);
    }
}

fn foreground_identity() -> (isize, u32) {
    let mut pid = 0;
    let foreground = unsafe { GetForegroundWindow() };
    if !foreground.is_invalid() {
        unsafe {
            GetWindowThreadProcessId(foreground, Some(&mut pid));
        }
    }
    (foreground.0 as isize, pid)
}

/// On the first reveal only. Never activate an old request over another app
/// the user selected while loading. Dragging the hint transfers focus to us.
pub fn activation_allowed() -> bool {
    #[cfg(all(feature = "qa", feature = "native-startup"))]
    if crate::startup_window::independence::active() {
        return false;
    }
    let current = foreground_identity();
    !cancel_requested()
        && (current.1 == std::process::id()
            || LAUNCH_FOREGROUND
                .get()
                .is_none_or(|initial| *initial == current))
}

/// Transfer close ownership when the parent becomes visible, retaining the
/// startup frame through the subsequent compositor and generation checks.
pub fn main_visible() {
    MAIN_SHOWN.store(true, Ordering::Release);
}

/// Worker only. Keep the guard in the host until *both* flushes succeed and
/// the UI confirms the candidate is still current. A failure must be retriable.
pub fn sync_presentation() -> Result<(), String> {
    startup_phase!("host.presentation.sync.begin");
    let result = sync_twice(|| unsafe { DwmFlush() }.map_err(|error| error.to_string()));
    startup_phase!("host.presentation.sync.end", i32::from(result.is_ok()));
    result
}

fn sync_twice(mut flush: impl FnMut() -> Result<(), String>) -> Result<(), String> {
    flush()?;
    flush()
}

/// True when the user closed the startup frame before the main window appeared.
/// Once the real document is visible, closing must use the host's normal
/// save/discard/cancel flow even if a presentation receipt is outstanding.
pub fn cancel_requested() -> bool {
    CANCEL_REQUESTED.load(Ordering::Acquire)
}

unsafe fn register_class() {
    CLASS_REGISTERED.get_or_init(|| {
        let instance = match GetModuleHandleW(None) {
            Ok(module) => HINSTANCE(module.0),
            Err(_) => return,
        };
        let class = encode_z(CLASS_NAME);
        let cursor = LoadCursorW(None, IDC_ARROW).unwrap_or_default();
        let icon = LoadIconW(
            Some(instance),
            PCWSTR(tauri::utils::platform::WINDOWS_APP_ICON_RESOURCE_ID as *const u16),
        )
        .unwrap_or_default();
        let window_class = WNDCLASSEXW {
            cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
            style: Default::default(),
            lpfnWndProc: Some(wndproc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: instance,
            hIcon: icon,
            hCursor: cursor,
            hbrBackground: Default::default(),
            lpszMenuName: PCWSTR::null(),
            lpszClassName: PCWSTR(class.as_ptr()),
            hIconSm: icon,
        };
        let _ = RegisterClassExW(&window_class);
    });
}

unsafe fn primary_dpi() -> u32 {
    let monitor = MonitorFromWindow(HWND(std::ptr::null_mut()), MONITOR_DEFAULTTOPRIMARY);
    let mut x = 96u32;
    let mut y = 96u32;
    if GetDpiForMonitor(monitor, MDT_EFFECTIVE_DPI, &mut x, &mut y).is_ok() {
        x.max(96)
    } else {
        windows::Win32::UI::HiDpi::GetDpiForSystem().max(96)
    }
}

unsafe fn centered_position(width: i32, height: i32) -> (i32, i32) {
    let monitor = MonitorFromWindow(HWND(std::ptr::null_mut()), MONITOR_DEFAULTTOPRIMARY);
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if GetMonitorInfoW(monitor, &mut info).as_bool() {
        let work = info.rcWork;
        let work_width = work.right - work.left;
        let work_height = work.bottom - work.top;
        (
            work.left + (work_width - width) / 2,
            work.top + (work_height - height) / 2,
        )
    } else {
        let screen = windows::Win32::UI::WindowsAndMessaging::GetSystemMetrics(
            windows::Win32::UI::WindowsAndMessaging::SM_CXSCREEN,
        );
        let screen_height = windows::Win32::UI::WindowsAndMessaging::GetSystemMetrics(
            windows::Win32::UI::WindowsAndMessaging::SM_CYSCREEN,
        );
        ((screen - width) / 2, (screen_height - height) / 2)
    }
}

unsafe fn apply_caption(hwnd: HWND, theme: StartupTheme) {
    let high_contrast = high_contrast();
    let (background, text) = match (theme, high_contrast) {
        (_, true) => (u32::MAX, u32::MAX),
        (StartupTheme::Dark, false) => (0x222420, 0xdce5e4),
        (StartupTheme::Light, false) => (0xf9fcfd, 0x2a2b29),
    };
    let dark = u32::from(!high_contrast && theme == StartupTheme::Dark);
    for (attribute, value) in [
        (DWMWA_CAPTION_COLOR, background),
        (DWMWA_TEXT_COLOR, text),
        (DWMWA_USE_IMMERSIVE_DARK_MODE, dark),
        // Keep the approved static first frame; do not let DWM fade or scale
        // the startup tool window in. This is scoped to this HWND only.
        (DWMWA_TRANSITIONS_FORCEDISABLED, 1),
    ] {
        let _ = DwmSetWindowAttribute(hwnd, attribute, (&value as *const u32).cast(), 4);
    }
}

unsafe extern "system" fn wndproc(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    let state = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut FrameState;
    match message {
        WM_NCCREATE => {
            let create = &*(lparam.0 as *const CREATESTRUCTW);
            if create.lpCreateParams.is_null() {
                return LRESULT(0);
            }
            let frame = &*(create.lpCreateParams as *const FrameState);
            let mut intent = frame.shared.intent();
            if intent.dismissed || cancel_requested() || MAIN_SHOWN.load(Ordering::Acquire) {
                return LRESULT(0);
            }
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, create.lpCreateParams as isize);
            intent.hwnd = hwnd.0 as isize;
            // run_frame replays the current intent before the first redraw.
            LRESULT(1)
        }
        WM_ENTERSIZEMOVE | WM_EXITSIZEMOVE if !state.is_null() => {
            (&(*state).shared).intent().moving = message == WM_ENTERSIZEMOVE;
            DefWindowProcW(hwnd, message, wparam, lparam)
        }
        WM_DPICHANGED if !state.is_null() && lparam.0 != 0 => {
            let dpi = (wparam.0 & 0xffff) as u32;
            if dpi != 0 {
                let target = *(lparam.0 as *const RECT);
                (*state).scale(dpi);
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    target.left,
                    target.top,
                    (*state).outer_width,
                    (*state).outer_height,
                    SWP_NOACTIVATE | SWP_NOZORDER,
                );
                let _ = InvalidateRect(Some(hwnd), None, false);
            }
            LRESULT(0)
        }
        WM_PAINT => {
            if !state.is_null() {
                paint(hwnd, &mut *state);
            }
            LRESULT(0)
        }
        WM_ERASEBKGND => {
            // WM_PAINT fills the whole client. Avoid a second large fill on
            // the launch-critical first paint.
            LRESULT(1)
        }
        WM_GETMINMAXINFO => {
            if !state.is_null() {
                let info = &mut *(lparam.0 as *mut MINMAXINFO);
                let width = (*state).outer_width;
                let height = (*state).outer_height;
                info.ptMinTrackSize = POINT {
                    x: width,
                    y: height,
                };
                info.ptMaxTrackSize = POINT {
                    x: width,
                    y: height,
                };
                info.ptMaxSize = POINT {
                    x: width,
                    y: height,
                };
            }
            LRESULT(0)
        }
        WM_SYSCOMMAND => {
            let command = wparam.0 as u32 & 0xfff0;
            if command == SC_MAXIMIZE || command == SC_MINIMIZE {
                return LRESULT(0);
            }
            DefWindowProcW(hwnd, message, wparam, lparam)
        }
        WM_CLOSE => {
            if !MAIN_SHOWN.load(Ordering::Acquire)
                && (state.is_null() || !main_revealed(&(*state).shared))
            {
                // The host observes cancellation at its safe startup points.
                CANCEL_REQUESTED.store(true, Ordering::Release);
            }
            let _ = DestroyWindow(hwnd);
            LRESULT(0)
        }
        SET_ANIMATING_MESSAGE | WM_SETTINGCHANGE if !state.is_null() => {
            sync_animation(hwnd, &mut *state);
            LRESULT(0)
        }
        WM_TIMER if wparam.0 == ANIMATION_TIMER && !state.is_null() => {
            let state = &mut *state;
            if state.animation_started.is_some() {
                if !animation_requested(state) {
                    stop_animation(hwnd, state);
                } else {
                    let _ = InvalidateRect(Some(hwnd), Some(&state.accent_bounds), false);
                }
            }
            LRESULT(0)
        }
        DISMISS_MESSAGE => {
            let dismissed = !state.is_null() && (&(*state).shared).intent().dismissed;
            if dismissed {
                let _ = DestroyWindow(hwnd);
            }
            LRESULT(0)
        }
        WM_DESTROY => {
            if !state.is_null() && (&mut (*state).animation_started).take().is_some() {
                let _ = KillTimer(Some(hwnd), ANIMATION_TIMER);
            }
            // This quits only the dedicated window thread, never Tauri's loop.
            PostQuitMessage(0);
            LRESULT(0)
        }
        WM_NCDESTROY => {
            if !state.is_null() {
                let mut intent = (&(*state).shared).intent();
                intent.dismiss();
                intent.hwnd = 0;
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
            }
            DefWindowProcW(hwnd, message, wparam, lparam)
        }
        _ => DefWindowProcW(hwnd, message, wparam, lparam),
    }
}

// MAIN_SHOWN is set by defer_dismissal, slightly after the host reveals the
// main window. Check its actual cloak in that interval without involving the
// Tauri thread or treating a visible-but-cloaked window as revealed.
unsafe fn main_revealed(shared: &SharedFrame) -> bool {
    let main = shared.main_hwnd.load(Ordering::Acquire);
    if main == 0 {
        return false;
    }
    let hwnd = HWND(main as *mut std::ffi::c_void);
    if !IsWindowVisible(hwnd).as_bool() {
        return false;
    }
    let mut cloaked = 0u32;
    DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut cloaked as *mut u32).cast(), 4).is_ok()
        && cloaked == 0
}

unsafe fn client_animations_enabled() -> bool {
    let mut enabled = windows::core::BOOL(1);
    SystemParametersInfoW(
        SPI_GETCLIENTAREAANIMATION,
        0,
        Some((&mut enabled as *mut windows::core::BOOL).cast()),
        Default::default(),
    )
    .is_err()
        || enabled.as_bool()
}

unsafe fn animation_requested(state: &FrameState) -> bool {
    let requested = state.shared.intent().animating;
    requested && !state.shared.dismissed() && !main_revealed(&state.shared)
}

unsafe fn sync_animation(hwnd: HWND, state: &mut FrameState) {
    if animation_requested(state) && client_animations_enabled() {
        if state.animation_started.is_none()
            && SetTimer(Some(hwnd), ANIMATION_TIMER, ANIMATION_INTERVAL_MS, None) != 0
        {
            state.animation_started = Some(Instant::now());
            let _ = InvalidateRect(Some(hwnd), Some(&state.accent_bounds), false);
        }
    } else if state.animation_started.is_some() {
        stop_animation(hwnd, state);
    }
}

unsafe fn stop_animation(hwnd: HWND, state: &mut FrameState) {
    let _ = KillTimer(Some(hwnd), ANIMATION_TIMER);
    state.animation_started = None;
    let _ = InvalidateRect(Some(hwnd), Some(&state.accent_bounds), false);
}

unsafe fn paint(hwnd: HWND, state: &mut FrameState) {
    let mut ps = PAINTSTRUCT::default();
    let target = BeginPaint(hwnd, &mut ps);
    if target.is_invalid() {
        return;
    }
    let painted = (|| {
        let mut client = RECT::default();
        GetClientRect(hwnd, &mut client).ok()?;
        let size = (client.right, client.bottom);
        if size.0 <= 0 || size.1 <= 0 {
            return None;
        }
        if state.buffer.as_ref().map(|b| b.size) != Some(size) {
            state.buffer = Some(BackBuffer::new(target, size.0, size.1)?);
            state.painted = false;
        }
        let dc = state.buffer.as_ref()?.dc;
        let dirty = ps.rcPaint;
        if state.painted && dirty == state.accent_bounds {
            draw_accent(dc, state)?;
        } else {
            render(dc, client, state)?;
        }
        BitBlt(
            target,
            dirty.left,
            dirty.top,
            dirty.right - dirty.left,
            dirty.bottom - dirty.top,
            Some(dc),
            dirty.left,
            dirty.top,
            SRCCOPY,
        )
        .ok()?;
        Some(())
    })();
    state.painted = EndPaint(hwnd, &ps).as_bool() && painted.is_some();
}

unsafe fn render(hdc: HDC, client: RECT, state: &mut FrameState) -> Option<()> {
    let (width, height) = (client.right, client.bottom);
    if FillRect(hdc, &client, state.background_brush) == 0 {
        return None;
    }

    let text_width = (width - 48).max(1);
    SetBkMode(hdc, TRANSPARENT);
    SetTextColor(hdc, state.palette.text);
    let word_height = measure(hdc, state.wordmark_font, &mut state.wordmark, text_width);
    let status_height = measure(hdc, state.status_font, &mut state.status, text_width);
    let detail_height = if state.detail.is_empty() {
        0
    } else {
        measure(hdc, state.detail_font, &mut state.detail, text_width)
    };
    let gap_word = (18.0 * state.dpi as f32 / 96.0).round() as i32;
    let gap_accent = (10.0 * state.dpi as f32 / 96.0).round() as i32;
    let gap_detail = (6.0 * state.dpi as f32 / 96.0).round() as i32;
    let accent_height = (2.0 * state.dpi as f32 / 96.0).round().max(1.0) as i32;
    let total = word_height
        + gap_word
        + accent_height
        + gap_accent
        + status_height
        + if state.detail.is_empty() {
            0
        } else {
            gap_detail + detail_height
        };
    let mut y = (height - total).max(0) / 2;

    let mut rect = RECT {
        left: 24,
        top: y,
        right: width - 24,
        bottom: y + word_height,
    };
    SelectObject(hdc, state.wordmark_font.into());
    SetTextColor(hdc, state.palette.text);
    draw(
        hdc,
        &mut state.wordmark,
        &mut rect,
        DT_CENTER | DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX,
    )?;
    y += word_height + gap_word;

    let accent_width = (28.0 * state.dpi as f32 / 96.0).round().max(1.0) as i32;
    let accent = RECT {
        left: (width - accent_width) / 2,
        top: y,
        right: (width + accent_width) / 2,
        bottom: y + accent_height,
    };
    let padding = (7.0 * state.dpi as f32 / 96.0).round().max(1.0) as i32;
    state.accent_bounds = RECT {
        left: accent.left,
        top: accent.top - padding,
        right: accent.right,
        bottom: accent.bottom + padding,
    };
    draw_accent(hdc, state)?;
    y += accent_height + gap_accent;

    SelectObject(hdc, state.status_font.into());
    SetTextColor(hdc, state.palette.muted);
    let mut rect = RECT {
        left: 24,
        top: y,
        right: width - 24,
        bottom: y + status_height,
    };
    draw(
        hdc,
        &mut state.status,
        &mut rect,
        DT_CENTER | DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX,
    )?;
    y += status_height;

    if !state.detail.is_empty() {
        y += gap_detail;
        SelectObject(hdc, state.detail_font.into());
        SetTextColor(hdc, state.palette.muted);
        let mut rect = RECT {
            left: 24,
            top: y,
            right: width - 24,
            bottom: y + detail_height,
        };
        draw(
            hdc,
            &mut state.detail,
            &mut rect,
            DT_CENTER | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX,
        )?;
    }
    Some(())
}

unsafe fn draw_accent(dc: HDC, state: &FrameState) -> Option<()> {
    let bounds = state.accent_bounds;
    if FillRect(dc, &bounds, state.background_brush) == 0 {
        return None;
    }
    let scale = state.dpi as f64 / 96.0;
    let stroke = (2.0 * scale).round().max(1.0) as i32;
    let (cx, cy) = center(bounds);
    let Some(started) = state.animation_started else {
        let top = cy - stroke / 2;
        let line = RECT {
            top,
            bottom: top + stroke,
            ..bounds
        };
        return (FillRect(dc, &line, state.accent_brush) != 0).then_some(());
    };
    let phase =
        (started.elapsed().as_millis() % ANIMATION_CYCLE_MS) as f64 / ANIMATION_CYCLE_MS as f64;
    let radius = (5.5 * scale).round().max(1.0) as i32;
    let endpoint = |p: f64| {
        let (sin, cos) = (p * std::f64::consts::TAU).sin_cos();
        (
            cx + (cos * radius as f64).round() as i32,
            cy + (sin * radius as f64).round() as i32,
        )
    };
    let (x1, y1) = endpoint(phase);
    let (x2, y2) = endpoint(phase + 0.25);
    let pen = CreatePen(PS_SOLID, stroke, state.palette.accent);
    if pen.is_invalid() {
        return None;
    }
    let old = SelectObject(dc, pen.into());
    let drawn = !old.is_invalid()
        && DrawArc(
            dc,
            cx - radius,
            cy - radius,
            cx + radius,
            cy + radius,
            x1,
            y1,
            x2,
            y2,
        )
        .as_bool();
    SelectObject(dc, old);
    let _ = DeleteObject(pen.into());
    drawn.then_some(())
}

unsafe fn measure(hdc: HDC, font: HFONT, text: &mut [u16], width: i32) -> i32 {
    SelectObject(hdc, font.into());
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: width,
        bottom: 0,
    };
    let _ = draw(
        hdc,
        text,
        &mut rect,
        DT_CALCRECT | DT_SINGLELINE | DT_CENTER | DT_NOPREFIX,
    );
    (rect.bottom - rect.top).max(1)
}

unsafe fn draw(
    hdc: HDC,
    text: &mut [u16],
    rect: &mut RECT,
    format: windows::Win32::Graphics::Gdi::DRAW_TEXT_FORMAT,
) -> Option<()> {
    (!text.is_empty() && DrawTextW(hdc, text, rect, format) > 0).then_some(())
}

/// Stable window class and logical outer size used by startup measurement.
#[cfg(test)]
pub fn measurement_contract() -> (&'static str, i32, i32) {
    (CLASS_NAME, HINT_WIDTH, HINT_HEIGHT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn neither_flush_failure_confirms_presentation() {
        for fail in [Some(1), Some(2), None] {
            let mut calls = 0;
            let result = sync_twice(|| {
                calls += 1;
                if fail == Some(calls) {
                    Err("DwmFlush".into())
                } else {
                    Ok(())
                }
            });
            assert_eq!(result.is_ok(), fail.is_none());
            assert_eq!(calls, fail.unwrap_or(2));
        }
    }

    #[test]
    fn animation_before_registration_is_replayed_unless_dismissed() {
        let shared = Arc::new(SharedFrame::default());
        let (ready, receiver) = mpsc::sync_channel(1);
        let pending = PendingFrame {
            shared: shared.clone(),
            ready: receiver,
            transferred: false,
        };
        let animate = pending.animation_handle();
        pending.set_animating(true);
        assert!(shared.intent().animating);
        animate(false);
        assert!(!shared.intent().animating);
        animate(true);
        drop(pending);
        assert!(ready.send(RECT::default()).is_err());
        animate(true);
        assert!(shared.intent().dismissed);
        assert!(!shared.intent().animating);
    }

    #[test]
    fn ready_transfers_the_only_dismissal_guard_or_cleans_up_on_error() {
        for success in [false, true] {
            let shared = Arc::new(SharedFrame::default());
            let (ready, receiver) = mpsc::sync_channel(1);
            let pending = PendingFrame {
                shared: shared.clone(),
                ready: receiver,
                transferred: false,
            };
            if success {
                ready.send(RECT::default()).unwrap();
            }
            drop(ready);
            let frame = pending.finish();
            assert_eq!(frame.is_some(), success);
            assert_eq!(shared.intent().dismissed, !success);
            drop(frame);
            assert!(shared.intent().dismissed);
        }
    }

    #[test]
    fn realignment_is_idempotent_after_drag_and_dpi_change() {
        let hint = RECT {
            left: -1450,
            top: 180,
            right: -790,
            bottom: 555,
        };
        let work = RECT {
            left: -1920,
            top: 0,
            right: 0,
            bottom: 1040,
        };
        let main = RECT {
            left: 0,
            top: 0,
            right: 1300,
            bottom: 900,
        };
        let (x, y) = aligned_position(main, hint, (0, 0), Some(work));
        assert_eq!((x, y), (-1770, 0));
        let moved = RECT {
            left: x,
            top: y,
            right: x + 1300,
            bottom: y + 900,
        };
        assert_eq!(aligned_position(moved, hint, (0, 0), Some(work)), (x, y));
        let scaled = RECT {
            right: x + 1950,
            bottom: y + 1350,
            ..moved
        };
        assert_eq!(
            aligned_position(scaled, hint, (0, 0), Some(work)),
            (-1920, 0)
        );
    }

    #[test]
    fn maps_saved_theme_names_to_native_palette_choice() {
        assert_eq!(theme_from_name("night", false), StartupTheme::Dark);
        assert_eq!(theme_from_name("night", true), StartupTheme::Dark);
        assert_eq!(theme_from_name("system", true), StartupTheme::Dark);
        assert_eq!(theme_from_name("system", false), StartupTheme::Light);
        assert_eq!(theme_from_name("paper", true), StartupTheme::Light);
        assert_eq!(theme_from_name("github", true), StartupTheme::Light);
        assert_eq!(theme_from_name("", false), StartupTheme::Light);
    }

    #[test]
    fn reads_only_valid_language_values_and_keeps_old_profile_default() {
        let directory = tempfile::tempdir().unwrap();
        let file = directory.path().join("preferences.json");
        fs::write(
            &file,
            br#"{"version":1,"preferences":{"theme":"night","uiLanguage":"en"}}"#,
        )
        .unwrap();
        let hint = read_hint(directory.path());
        assert_eq!(hint.theme, StartupTheme::Dark);
        assert_eq!(hint.language, Some(i18n::Language::En));

        fs::write(
            &file,
            br#"{"version":1,"preferences":{"theme":"paper","uiLanguage":"fr"}}"#,
        )
        .unwrap();
        let hint = read_hint(directory.path());
        assert_eq!(hint.theme, StartupTheme::Light);
        assert_eq!(hint.language, Some(i18n::Language::ZhCn));
    }

    #[test]
    fn missing_profile_does_not_override_system_language() {
        let directory = tempfile::tempdir().unwrap();
        let hint = read_hint(directory.path());
        assert_eq!(hint.theme, StartupTheme::Light);
        assert_eq!(hint.language, None);
    }

    #[test]
    fn measurement_contract_names_the_native_class_and_hint_size() {
        let (class, width, height) = measurement_contract();
        assert_eq!(class, "InkstoneStartupFrame");
        assert_eq!((width, height), (440, 250));
    }
}
