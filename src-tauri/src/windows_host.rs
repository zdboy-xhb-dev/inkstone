use std::{
    ffi::OsStr,
    fs, io,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::Duration,
};

use tauri::{
    webview::{NewWindowResponse, PermissionResponse, PlatformWebview},
    window::Color,
    AppHandle, Emitter, EventTarget, Manager, Theme, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use tokio::sync::oneshot;
use url::Url;
use webview2_com::{
    take_pwstr, CallDevToolsProtocolMethodCompletedHandler, Microsoft::Web::WebView2::Win32::*,
    NavigationStartingEventHandler, WebResourceRequestedEventHandler,
};
use windows::{
    core::{w, Interface, PCWSTR, PWSTR},
    Win32::{
        Graphics::{
            Dwm::{
                DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_CLOAK, DWMWA_CLOAKED,
                DWMWA_TRANSITIONS_FORCEDISABLED,
            },
            Gdi::{GdiFlush, RedrawWindow, RDW_FRAME, RDW_INVALIDATE, RDW_UPDATENOW},
        },
        Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT,
        System::Com::{CoTaskMemFree, IStream},
        UI::{
            Shell::{
                Common::ITEMIDLIST, SHOpenFolderAndSelectItems, SHParseDisplayName, ShellExecuteW,
            },
            WindowsAndMessaging::{
                DrawMenuBar, GetForegroundWindow, GetGUIThreadInfo, GetWindowLongPtrW,
                SetForegroundWindow, SetWindowLongPtrW, SetWindowPos, ShowWindow, GUITHREADINFO,
                GWL_STYLE, HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_SHOWNOACTIVATE,
                SW_SHOWNORMAL, WS_CLIPCHILDREN,
            },
        },
    },
};

use crate::{
    activation::{self, OpenRequests},
    commands, dialogs, export, i18n,
    menus::Menus,
    startup_composition,
    startup_coordinator::{Candidate, Coordinator, PickerRead, Receipt, Status},
    startup_frame::{self, StartupFrame},
    storage::{DocumentBodyProgress, DocumentData, ReadProof, Storage, VisiblePage},
};

#[cfg(all(feature = "qa", feature = "native-startup"))]
use crate::startup_window::independence;

pub type HostResult<T> = Result<T, String>;

/// Must match `identifier` in tauri.conf.json. The early startup path needs the
/// profile directory before `generate_context!` is expanded, so the identifier
/// is kept here as a constant and checked once the context exists.
const APP_IDENTIFIER: &str = "local.inkstone.tauri";

pub struct Host {
    pub storage: Arc<Storage>,
    pub requests: OpenRequests,
    pub menus: Mutex<Option<Menus>>,
    pub native_updates: tokio::sync::Mutex<()>,
    pub document_name: Mutex<String>,
    pub renderer_ready: AtomicBool,
    pub recents: commands::Recents,
    pub startup_theme: Mutex<String>,
    pub shell_painted: AtomicBool,
    pub startup_frame: Arc<Mutex<Option<StartupFrame>>>,
    hint_ready: tokio::sync::watch::Receiver<bool>,
    pub flow: Coordinator,
    pub picker: Mutex<Option<PickerRead>>,
    pub native_active: AtomicBool,
    #[cfg(feature = "native-startup")]
    pub native: crate::native_host::Route,
    pub startup_presentation: tokio::sync::Mutex<()>,
    startup_frame_watch: Mutex<StartupFrameWatch>,
    startup_preview: StartupPreview,
    startup_read: Mutex<Option<StartupRead>>,
    pub(crate) window_shown: AtomicBool,
    startup_cloaked: AtomicBool,
    focus_pending: AtomicBool,
    pub(crate) close_requested: AtomicBool,
    allow_close: AtomicBool,
    pub browser_data: PathBuf,
    pub browser_arguments: String,
    pub output_pages: export::OutputPages,
    #[cfg(feature = "qa")]
    pub qa: Option<Arc<crate::qa::Qa>>,
}

enum StartupFrameWatch {
    Unarmed,
    Armed(Option<startup_composition::FrameWatch>),
    Claimed,
}

struct StartupPreview {
    request_id: Option<String>,
    page: tokio::sync::watch::Receiver<Option<Arc<PreparedPage>>>,
}

struct PreparedPage {
    page: Option<VisiblePage>,
    session: Option<commands::SegmentIdentity>,
    name: Option<String>,
    proof: ReadProof,
    native_eligible: bool,
}

impl PreparedPage {
    fn web_page(&self) -> Option<commands::SessionPage> {
        self.page.as_ref().map(|page| commands::SessionPage {
            page: page.preview.clone(),
            session: self.session.clone(),
        })
    }
}

pub(crate) struct StartupRead {
    request_id: Option<String>,
    page: tokio::sync::watch::Receiver<Option<Arc<PreparedPage>>>,
    segment: Option<oneshot::Receiver<(ReadProof, commands::DocumentSegment)>>,
    result: oneshot::Receiver<Option<PrefetchedDocument>>,
}
struct PrefetchedDocument {
    document: DocumentData,
    proof: ReadProof,
}

async fn prepared_page(
    mut page: tokio::sync::watch::Receiver<Option<Arc<PreparedPage>>>,
) -> Option<Arc<PreparedPage>> {
    // Closure of the sender is also the terminal no-page/error state. An
    // unconsumed publication survives closure for both independent readers.
    loop {
        if let Some(ready) = page.borrow_and_update().clone() {
            return Some(ready);
        }
        page.changed().await.ok()?;
    }
}

impl StartupRead {
    pub(crate) async fn document(
        self,
        progress: Option<DocumentBodyProgress>,
        channel: Option<tauri::ipc::Channel<commands::DocumentSegment>>,
    ) -> Option<DocumentData> {
        if let Some(notify) = progress {
            if let Some(name) = prepared_page(self.page).await.and_then(|r| r.name.clone()) {
                notify(name);
            }
        }
        // The first page has its own replay slot. A late browser can still
        // consume this one bounded suffix while the third block is pending.
        if let (Some(channel), Some(receiver)) = (channel, self.segment) {
            if let Ok((proof, segment)) = receiver.await {
                if let Ok(Some(segment)) =
                    blocking(move || Ok(proof.valid().then_some(segment))).await
                {
                    if channel.send(segment).is_ok() {
                        startup_phase!("host.prefetch.second_block.sent");
                    }
                }
            }
        }
        let ready = self.result.await.ok()??;
        blocking(move || Ok(ready.proof.valid().then_some(ready.document)))
            .await
            .ok()
            .flatten()
    }
}

impl Host {
    pub(crate) fn take_startup_read(&self, request_id: Option<&str>) -> Option<StartupRead> {
        let mut slot = self.startup_read.lock().unwrap();
        if slot
            .as_ref()
            .is_some_and(|item| item.request_id.as_deref() == request_id)
        {
            slot.take()
        } else {
            None
        }
    }
    pub(crate) fn startup_snapshot(
        &self,
        request_id: Option<&str>,
    ) -> (Option<commands::SessionPage>, Option<String>, bool) {
        if self.flow.generation() != 0 || self.startup_preview.request_id.as_deref() != request_id {
            return (None, None, false);
        }
        // Read sender liveness first. A worker may publish and drop its only
        // sender immediately, between this check and borrowing the value.
        let pending = self.startup_preview.page.has_changed().is_ok();
        let ready = self.startup_preview.page.borrow().clone();
        match ready {
            Some(ready) if ready.proof.valid() => (ready.web_page(), ready.name.clone(), false),
            Some(_) => (None, None, false),
            None => (None, None, pending),
        }
    }
    pub(crate) async fn shared_preview(
        &self,
        request_id: Option<&str>,
    ) -> Option<Option<commands::SessionPage>> {
        if self.flow.generation() > 1 || self.startup_preview.request_id.as_deref() != request_id {
            return None;
        }
        let Some(ready) = prepared_page(self.startup_preview.page.clone()).await else {
            return Some(None);
        };
        Some(
            blocking(move || {
                Ok(if ready.proof.valid() {
                    ready.web_page()
                } else {
                    None
                })
            })
            .await
            .ok()
            .flatten(),
        )
    }
    pub(crate) async fn hint_ready(&self) {
        let mut ready = self.hint_ready.clone();
        let _ = ready.wait_for(|v| *v).await;
    }
}

pub async fn on_ui<T: Send + 'static>(
    app: &AppHandle,
    perform: impl FnOnce() -> HostResult<T> + Send + 'static,
) -> HostResult<T> {
    let (sender, receiver) = oneshot::channel();
    app.run_on_main_thread(move || {
        let _ = sender.send(perform());
    })
    .map_err(|e| e.to_string())?;
    receiver.await.map_err(|_| "窗口服务已结束。".to_owned())?
}

pub async fn blocking<T: Send + 'static>(
    perform: impl FnOnce() -> HostResult<T> + Send + 'static,
) -> HostResult<T> {
    tauri::async_runtime::spawn_blocking(perform)
        .await
        .map_err(|e| format!("本地任务未完成：{e}"))?
}

pub fn emit_action(app: &AppHandle, action: &str) -> HostResult<()> {
    app.emit_to(EventTarget::webview_window("main"), "menu:action", action)
        .map_err(|e| e.to_string())
}

fn set_startup_transition(window: &WebviewWindow, disabled: bool) {
    if let Ok(hwnd) = window.hwnd() {
        let value = u32::from(disabled);
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_TRANSITIONS_FORCEDISABLED,
                (&value as *const u32).cast(),
                std::mem::size_of_val(&value) as u32,
            );
        }
    }
}

fn set_startup_cloak(window: &WebviewWindow, cloaked: bool) -> HostResult<()> {
    let hwnd = window.hwnd().map_err(|error| error.to_string())?;
    let value = u32::from(cloaked);
    unsafe { DwmSetWindowAttribute(hwnd, DWMWA_CLOAK, (&value as *const u32).cast(), 4) }
        .map_err(|error| error.to_string())
}

fn prepare_main_surface(window: &WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else { return };
    unsafe {
        // Tao erases the native parent with its background brush. Clip the
        // WebView child out of that paint so the document pixels remain intact.
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        let _ = SetWindowLongPtrW(hwnd, GWL_STYLE, style | WS_CLIPCHILDREN.0 as isize);
    }
    if set_startup_cloak(window, true).is_ok() {
        let mut applied = 0u32;
        let known = unsafe {
            DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut applied as *mut u32).cast(), 4)
        };
        if known.is_err() || applied == 0 {
            let _ = set_startup_cloak(window, false);
            return;
        }
        set_startup_transition(window, true);
        window
            .state::<Host>()
            .startup_cloaked
            .store(true, Ordering::Release);
        unsafe {
            // Make the real-size WebView available for layout without presenting
            // its loading shell or taking focus from the startup hint.
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = DrawMenuBar(hwnd);
        }
        let _ = window.with_webview(|view| unsafe {
            let _ = view.controller().SetIsVisible(true);
        });
    }
}

fn take_watch(window: &WebviewWindow) -> Option<startup_composition::FrameWatch> {
    let state = window.state::<Host>();
    let armed = {
        let mut slot = state.startup_frame_watch.lock().unwrap();
        match std::mem::replace(&mut *slot, StartupFrameWatch::Claimed) {
            StartupFrameWatch::Armed(watch) => watch,
            _ => None,
        }
    };
    armed.or_else(|| startup_composition::watch(window))
}

fn align_before_paint(window: &WebviewWindow) -> HostResult<bool> {
    let state = window.state::<Host>();
    if state.window_shown.load(Ordering::Acquire) {
        return Ok(false);
    }
    let hwnd = window.hwnd().map_err(|e| e.to_string())?;
    let frame = state.startup_frame.lock().unwrap().take();
    let result = frame
        .as_ref()
        .map_or(Ok(false), |frame| frame.align_for_paint(hwnd));
    *state.startup_frame.lock().unwrap() = frame;
    result
}

pub(crate) fn retire_hint(app: &AppHandle) {
    let state = app.state::<Host>();
    if let Some(frame) = state.startup_frame.lock().unwrap().take() {
        frame.defer_dismissal()();
    }
    if let Some(window) = app.get_webview_window("main") {
        set_startup_transition(&window, false);
    }
    state.recents.start(app);
    startup_phase!("host.presentation.flush_complete");
}

pub async fn present_web(
    window: WebviewWindow,
    candidate: Option<Candidate>,
    name: Option<String>,
    _painted: bool,
    recovery: bool,
) -> HostResult<Option<Receipt>> {
    let app = window.app_handle().clone();
    let host = app.state::<Host>();
    let reply = |status| Ok(candidate.as_ref().map(|c| c.receipt(status)));
    if host.native_active.load(Ordering::Acquire) {
        return reply(Status::Superseded);
    }
    if let Some(c) = &candidate {
        if !host.flow.register(c) {
            return reply(Status::Superseded);
        }
    } else if host.flow.generation() > 0 && !recovery {
        return Err("启动画面缺少当前代次。".into());
    }
    host.hint_ready().await;
    let before = window.clone();
    on_ui(&app, move || align_before_paint(&before)).await?;
    let current = || candidate.as_ref().is_none_or(|c| host.flow.current(c));
    if !current() {
        return reply(Status::Superseded);
    }
    startup_phase!("host.composition.watch.begin");
    // Each submission takes its own post-commit image. Do not serialize slow
    // screenshot acquisition ahead of a body which supersedes a loading ring.
    let accepted = if let Some(watch) = take_watch(&window) {
        startup_phase!("host.composition.watch.subscribed");
        match &candidate {
            Some(c) => {
                watch
                    .for_submission(host.flow.work(c))
                    .finish_candidate(&window, c)
                    .await
            }
            None if recovery => watch.finish_recovery(&window).await,
            None => watch.finish(&window).await,
        }
    } else {
        false
    };
    startup_phase!("host.composition.watch.end", i32::from(accepted));
    let _presentation = host.startup_presentation.lock().await;
    if startup_frame::cancel_requested() {
        app.exit(0);
        return reply(Status::Cancelled);
    }
    if !current() {
        return reply(Status::Superseded);
    }
    if !accepted {
        return if candidate.is_some() {
            reply(Status::Failed)
        } else {
            Err("主窗口尚未绘制完成。".into())
        };
    }
    let check = candidate.clone();
    let visible = on_ui(&app, move || {
        let state = window.state::<Host>();
        if (recovery && state.window_shown.load(Ordering::Acquire))
            || check.as_ref().is_some_and(|c| !state.flow.current(c))
            || align_before_paint(&window)?
        {
            return Ok(false);
        }
        if let Some(name) = name {
            let name = dialogs::display_name(&name);
            if *state.document_name.lock().unwrap() != name {
                window
                    .set_title(&i18n::window_title(&name, false))
                    .map_err(|e| e.to_string())?;
            }
        }
        show_main(&window)?;
        Ok(true)
    })
    .await?;
    if !visible {
        return reply(Status::Superseded);
    }
    let flushed = tokio::time::timeout(
        Duration::from_millis(250),
        blocking(startup_frame::sync_presentation),
    )
    .await;
    startup_phase!(
        "host.presentation.reply",
        i32::from(matches!(&flushed, Ok(Ok(()))))
    );
    let status = match flushed {
        Err(_) => Status::Timeout,
        Ok(Err(_)) => Status::Failed,
        Ok(Ok(())) => {
            let check = candidate.clone();
            let handle = app.clone();
            on_ui(&app, move || {
                let state = handle.state::<Host>();
                if startup_frame::cancel_requested() {
                    return Ok(Status::Cancelled);
                }
                if check.as_ref().is_some_and(|c| !state.flow.commit(c)) {
                    return Ok(Status::Superseded);
                }
                retire_hint(&handle);
                Ok(Status::Presented)
            })
            .await?
        }
    };
    if candidate.is_none() && status != Status::Presented {
        return Err("窗口呈现未确认。".into());
    }
    reply(status)
}

/// Reveal the assembled editor or an actionable recovery screen, once.
fn show_main(window: &WebviewWindow) -> HostResult<()> {
    let state = window.state::<Host>();
    if startup_frame::cancel_requested() {
        let _ = window.app_handle().exit(0);
        return Ok(());
    }
    let may_activate = startup_frame::activation_allowed();
    let mut activated = false;
    let first = !state.window_shown.swap(true, Ordering::AcqRel);
    if first {
        startup_phase!("host.main.show.begin");
        set_startup_transition(window, true);
        let cloaked = state.startup_cloaked.load(Ordering::Acquire);
        let hwnd = window.hwnd().ok();
        #[cfg(all(windows, feature = "startup-diagnostic"))]
        let activate_after_reveal = !std::env::var("INKSTONE_STARTUP_ACTIVATE_AFTER_REVEAL")
            .is_ok_and(|value| value == "0");
        #[cfg(not(all(windows, feature = "startup-diagnostic")))]
        let activate_after_reveal = true;
        if let Some(hwnd) = hwnd {
            unsafe {
                if cloaked {
                    // Keep the prepared main window above the hint when the cloak lifts.
                    let _ = SetWindowPos(
                        hwnd,
                        Some(HWND_TOP),
                        0,
                        0,
                        0,
                        0,
                        SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                    );
                    startup_phase!("host.main.z_order.end");
                    if may_activate && !activate_after_reveal {
                        startup_phase!("host.main.activation.begin");
                        activated = SetForegroundWindow(hwnd).as_bool();
                        startup_phase!("host.main.activation.end", i32::from(activated));
                    }
                }
                let _ = DrawMenuBar(hwnd);
                startup_phase!("host.main.menu_draw.end");
                let _ = RedrawWindow(
                    Some(hwnd),
                    None,
                    None,
                    RDW_FRAME | RDW_INVALIDATE | RDW_UPDATENOW,
                );
                let _ = GdiFlush();
                startup_phase!("host.main.redraw.end");
            }
        }
        startup_phase!("host.main.reveal.begin");
        let reveal = if cloaked {
            set_startup_cloak(window, false)
        } else {
            window.show().map_err(|error| error.to_string())
        };
        if let Err(error) = reveal {
            set_startup_transition(window, false);
            state.window_shown.store(false, Ordering::Release);
            return Err(error.to_string());
        }
        startup_frame::main_visible();
        startup_phase!("host.main.reveal_requested", i32::from(activated));
        if startup_frame::cancel_requested() {
            let _ = window.app_handle().exit(0);
            return Ok(());
        }
        // Windows may synchronously wait for foreground activation. Let the
        // verified document become visible before that wait, then dismiss the hint
        // after activation and the existing compositor flushes.
        if may_activate && cloaked && activate_after_reveal && startup_frame::activation_allowed() {
            if let Some(hwnd) = hwnd {
                startup_phase!("host.main.activation.begin");
                activated = unsafe { SetForegroundWindow(hwnd) }.as_bool();
                startup_phase!("host.main.activation.end", i32::from(activated));
            }
        }
    }
    let pending_focus = state.focus_pending.swap(false, Ordering::AcqRel);
    if !activated && may_activate && (first || pending_focus) && startup_frame::activation_allowed()
    {
        let _ = window.set_focus();
    }
    // Activating the top-level HWND can leave keyboard focus on its empty
    // frame. Forward only that initial focus, never a child or another app's.
    if first && may_activate {
        if let Ok(hwnd) = window.hwnd() {
            let mut gui = GUITHREADINFO {
                cbSize: std::mem::size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            if unsafe { GetGUIThreadInfo(0, &mut gui) }.is_ok()
                && gui.hwndActive == hwnd
                && gui.hwndFocus == hwnd
                && gui.hwndMenuOwner.0.is_null()
                && unsafe { GetForegroundWindow() } == hwnd
            {
                let _ = window.as_ref().set_focus();
            }
        }
    }
    Ok(())
}

pub fn mark_shell_painted(window: &WebviewWindow) {
    let state = window.state::<Host>();
    let already_painted = state.shell_painted.swap(true, Ordering::AcqRel);
    if !already_painted
        && state.startup_cloaked.load(Ordering::Acquire)
        && !state.window_shown.load(Ordering::Acquire)
    {
        // The bootstrap hides the editor until the requested page is committed.
        // Subscribe now so the first useful frame can arrive alongside FCP.
        let mut slot = state.startup_frame_watch.lock().unwrap();
        if matches!(*slot, StartupFrameWatch::Unarmed) {
            startup_phase!("host.composition.watch.arm");
            *slot = StartupFrameWatch::Armed(startup_composition::watch(window));
        }
    }
}

/// A second-instance activation arriving while the window is still hidden is
/// only queued; show_main performs the focus immediately after the first show.
pub fn focus_or_queue(window: &WebviewWindow) {
    let state = window.state::<Host>();
    if state.window_shown.load(Ordering::Acquire) {
        let _ = window.set_focus();
    } else {
        state.focus_pending.store(true, Ordering::Release);
    }
}

fn schedule_show_fallback(window: WebviewWindow) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(8)).await;
        let state = window.state::<Host>();
        if state.window_shown.load(Ordering::Acquire) || startup_frame::cancel_requested() {
            return;
        }
        let _ = window.eval(r#"(() => {
            const root = document.getElementById('root');
            const html = document.documentElement;
            if (!root || html.dataset.inkstonePresented === 'true') return;
            const failed = '.startup-recovery .modal, .startup-presentation-failed, .inkstone-bootstrap[role=alert]';
            if (!document.querySelector(failed)) {
                const en = html.lang.toLowerCase().startsWith('en');
                const recovery = document.createElement('main');
                recovery.className = 'inkstone-bootstrap';
                recovery.dataset.startupTimeout = 'true';
                recovery.setAttribute('role', 'alert');
                const message = document.createElement('p');
                message.textContent = en ? 'Inkstone is taking longer than expected to open.' : '墨页打开超时。';
                const retry = document.createElement('button');
                retry.textContent = en ? 'Retry' : '重试';
                retry.onclick = () => {
                    const live = document.querySelector('.startup-presentation-failed button');
                    if (live) { recovery.remove(); live.click(); }
                    else location.reload();
                };
                recovery.append(message, retry);
                root.after(recovery);
            }
            // A live renderer already has a retry tied to the current document.
            // Never cover it with a second dialog, or reveal an unverified shell.
            requestAnimationFrame(() => {
                if (document.querySelector(failed) && html.dataset.inkstonePresented !== 'true') {
                    window.__TAURI_INTERNALS__?.invoke('window_ready', { recovery: true }).catch(console.error);
                }
            });
        })();"#);
    });
}

pub fn finish_close(window: &WebviewWindow) -> HostResult<()> {
    let state = window.state::<Host>();
    if !state.close_requested.swap(false, Ordering::AcqRel) {
        return Err(i18n::text("error.closePending").into());
    }
    state.allow_close.store(true, Ordering::Release);
    if let Err(error) = window.close() {
        state.allow_close.store(false, Ordering::Release);
        return Err(error.to_string());
    }
    Ok(())
}

pub fn check_no_reparse(path: &Path) -> HostResult<()> {
    for ancestor in path.ancestors() {
        if ancestor.as_os_str().is_empty() {
            continue;
        }
        match fs::symlink_metadata(ancestor) {
            Ok(meta) if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 => {
                return Err(format!("本地路径经过重解析点：{}", ancestor.display()))
            }
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("无法检查本地路径“{}”：{error}", ancestor.display())),
        }
    }
    Ok(())
}

fn prepare_directory(path: &Path) -> HostResult<PathBuf> {
    let path = std::path::absolute(path).map_err(|e| e.to_string())?;
    check_no_reparse(&path)?;
    fs::create_dir_all(&path).map_err(|e| format!("无法创建用户数据目录：{e}"))?;
    check_no_reparse(&path)?;
    dunce::canonicalize(path).map_err(|e| e.to_string())
}

fn allowed_main_origin(url: &Url) -> bool {
    url.username().is_empty()
        && url.password().is_none()
        && match (url.scheme(), url.host_str(), url.port()) {
            ("https", Some("tauri.localhost"), None) => !tauri::is_dev(),
            ("http", Some("127.0.0.1"), Some(5173)) => tauri::is_dev(),
            _ => false,
        }
}

fn main_navigation(url: &Url) -> bool {
    allowed_main_origin(url) && matches!(url.path(), "/" | "/index.html") && url.query().is_none()
}

fn main_resource(url: &Url) -> bool {
    allowed_main_origin(url)
        || (url.scheme() == "https"
            && url.host_str() == Some("ipc.localhost")
            && url.port().is_none())
        || matches!(url.scheme(), "data" | "blob")
}

fn allowed_frame_navigation(editor: bool, uri: &str) -> bool {
    if !editor {
        return false;
    }
    let Ok(url) = Url::parse(uri) else {
        return false;
    };
    if url.scheme() != "blob" || url.query().is_some() || url.fragment().is_some() {
        return false;
    }
    url.as_str()
        .strip_prefix("blob:")
        .and_then(|inner| Url::parse(inner).ok())
        .is_some_and(|inner| allowed_main_origin(&inner))
}

pub fn browser_profile(view: &PlatformWebview) -> HostResult<PathBuf> {
    let environment = view
        .environment()
        .cast::<ICoreWebView2Environment7>()
        .map_err(|e| e.to_string())?;
    let mut folder = PWSTR::null();
    unsafe { environment.UserDataFolder(&mut folder) }.map_err(|e| e.to_string())?;
    dunce::canonicalize(take_pwstr(folder))
        .map_err(|e| format!("读取 WebView2 用户数据目录失败：{e}"))
}

pub fn configure_webview(
    view: &PlatformWebview,
    editor: bool,
    browser_data: &Path,
    allow_resource: impl Fn(&Url) -> bool + 'static,
) -> HostResult<ICoreWebView2> {
    if browser_profile(view)? != browser_data {
        return Err("WebView2 策略改变了墨页的用户数据目录。".into());
    }
    let result = unsafe { configure_core(view, editor, allow_resource) };
    result.map_err(|e| format!("无法配置 WebView2：{e}"))
}

// Keep all COM objects and event handlers on the WebView2 UI thread.
unsafe fn configure_core(
    view: &PlatformWebview,
    editor: bool,
    allow_resource: impl Fn(&Url) -> bool + 'static,
) -> windows::core::Result<ICoreWebView2> {
    let controller = view.controller();
    let core = controller.CoreWebView2()?;
    let settings = core.Settings()?;
    settings.SetAreHostObjectsAllowed(false)?;
    settings.SetAreDefaultScriptDialogsEnabled(false)?;
    settings.SetAreDefaultContextMenusEnabled(false)?;
    settings.SetAreDevToolsEnabled(false)?;
    settings.SetIsStatusBarEnabled(false)?;
    settings.SetIsZoomControlEnabled(false)?;
    settings.SetIsScriptEnabled(editor)?;
    settings.SetIsWebMessageEnabled(editor)?;
    settings
        .cast::<ICoreWebView2Settings3>()?
        .SetAreBrowserAcceleratorKeysEnabled(false)?;
    let autofill = settings.cast::<ICoreWebView2Settings4>()?;
    autofill.SetIsPasswordAutosaveEnabled(false)?;
    autofill.SetIsGeneralAutofillEnabled(false)?;
    settings
        .cast::<ICoreWebView2Settings6>()?
        .SetIsSwipeNavigationEnabled(false)?;
    controller
        .cast::<ICoreWebView2Controller4>()?
        .SetAllowExternalDrop(false)?;

    let mut token = 0;
    core.add_FrameNavigationStarting(
        &NavigationStartingEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let mut uri = PWSTR::null();
                args.Uri(&mut uri)?;
                if !allowed_frame_navigation(editor, &take_pwstr(uri)) {
                    args.SetCancel(true)?;
                }
            }
            Ok(())
        })),
        &mut token,
    )?;
    core.cast::<ICoreWebView2_22>()?
        .AddWebResourceRequestedFilterWithRequestSourceKinds(
            w!("*"),
            COREWEBVIEW2_WEB_RESOURCE_CONTEXT_ALL,
            COREWEBVIEW2_WEB_RESOURCE_REQUEST_SOURCE_KINDS_ALL,
        )?;
    let environment = view.environment();
    core.add_WebResourceRequested(
        &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
            if let Some(args) = args {
                let request = args.Request()?;
                let mut uri = PWSTR::null();
                request.Uri(&mut uri)?;
                if !Url::parse(&take_pwstr(uri))
                    .ok()
                    .as_ref()
                    .is_some_and(&allow_resource)
                {
                    let response = environment.CreateWebResourceResponse(
                        None::<&IStream>,
                        403,
                        w!("Blocked"),
                        w!("Content-Type: text/plain"),
                    )?;
                    args.SetResponse(&response)?;
                }
            }
            Ok(())
        })),
        &mut token,
    )?;
    Ok(core)
}

pub fn browser_edit(window: &WebviewWindow, id: &str) -> HostResult<()> {
    #[cfg(feature = "qa")]
    if crate::qa::active(window) && matches!(id, "cut" | "copy" | "paste") {
        return Ok(());
    }
    let (letter, shift) = match id {
        "undo" => ('Z', false),
        "redo" => ('Z', true),
        "cut" => ('X', false),
        "copy" => ('C', false),
        "paste" => ('V', false),
        _ => return Err(i18n::text("error.unknownEdit").into()),
    };
    // Use WebView2's in-process input command so the focused control receives
    // the same editing transaction as a keyboard shortcut.
    window.with_webview(move |view| {
        let result = unsafe {
            (|| -> windows::core::Result<()> {
                let controller = view.controller();
                controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)?;
                let core = controller.CoreWebView2()?;
                for kind in ["keyDown", "keyUp"] {
                    let packet = serde_json::json!({
                        "type": kind, "key": if shift { letter } else { letter.to_ascii_lowercase() },
                        "code": format!("Key{letter}"), "windowsVirtualKeyCode": letter as u32,
                        "nativeVirtualKeyCode": letter as u32, "modifiers": if shift { 10 } else { 2 },
                    });
                    let body = dialogs::wide(OsStr::new(&packet.to_string()));
                    let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(|status, _| {
                        if let Err(error) = status { eprintln!("WebView2 编辑命令失败：{error}"); }
                        Ok(())
                    }));
                    core.CallDevToolsProtocolMethod(w!("Input.dispatchKeyEvent"), PCWSTR(body.as_ptr()), &handler)?;
                }
                Ok(())
            })()
        };
        if let Err(error) = result { eprintln!("无法执行 WebView2 编辑操作：{error}"); }
    }).map_err(|e| e.to_string())
}

pub fn reveal(path: &Path) -> HostResult<()> {
    let encoded = dialogs::wide(path.as_os_str());
    let mut item: *mut ITEMIDLIST = std::ptr::null_mut();
    unsafe {
        SHParseDisplayName(PCWSTR(encoded.as_ptr()), None, &mut item, 0, None).map_err(
            |error| {
                let error = error.to_string();
                i18n::format("error.revealLocate", &[("error", &error)])
            },
        )?;
        let result = SHOpenFolderAndSelectItems(item, None, 0);
        CoTaskMemFree(Some(item.cast()));
        result.map_err(|error| {
            let error = error.to_string();
            i18n::format("error.revealOpen", &[("error", &error)])
        })
    }
}

pub fn open_export(path: &Path) -> HostResult<()> {
    let encoded = dialogs::wide(path.as_os_str());
    let result = unsafe {
        ShellExecuteW(
            None,
            w!("open"),
            PCWSTR(encoded.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if result.0 as isize <= 32 {
        return Err(i18n::text("error.openExport").into());
    }
    Ok(())
}

pub fn run() -> HostResult<()> {
    let result = run_host();
    // The isolated driver receives the error via stderr even if validating
    // its image or gate configuration failed before the reporter could start.
    // Do not put a modal startup-error dialog on a shared test desktop.
    #[cfg(all(feature = "qa", feature = "native-startup"))]
    if let Err(reason) = &result {
        if std::env::var_os("INKSTONE_QA_INDEPENDENCE").is_some()
            && std::env::var_os("INKSTONE_QA_ROOT").is_some()
        {
            independence::failure(reason);
            eprintln!("原生独立验证启动失败：{reason}");
            std::process::exit(1);
        }
    }
    result
}

fn run_host() -> HostResult<()> {
    #[cfg(all(feature = "qa", feature = "native-startup"))]
    let started = std::time::Instant::now();
    let override_profile = std::env::var_os("INKSTONE_USER_DATA").map(PathBuf::from);
    let workspace = std::env::var_os("INKSTONE_WORKSPACE").map(PathBuf::from);
    let user_data = match &override_profile {
        Some(path) => path.to_owned(),
        None => std::env::var_os("LOCALAPPDATA")
            .map(PathBuf::from)
            .ok_or("无法定位 Windows 本地应用数据目录。")?
            .join(APP_IDENTIFIER),
    };
    #[cfg(feature = "qa")]
    let qa =
        crate::qa::Qa::discover(override_profile.as_deref(), workspace.as_deref())?.map(Arc::new);
    let profile = prepare_directory(&user_data)?;
    startup_phase!("host.profile.ready");
    let name = activation::pipe_name(&profile);
    let cwd = activation::launch_directory().map_err(|e| e.to_string())?;
    #[allow(unused_mut)]
    let mut paths = activation::launch_paths(std::env::args_os().skip(1), &cwd);
    #[cfg(feature = "qa")]
    if let Some(qa) = &qa {
        paths.retain(|path| qa.path(Path::new(path)).is_ok());
    }
    #[cfg(all(feature = "qa", feature = "native-startup"))]
    independence::init(
        started,
        qa.as_deref(),
        &profile,
        workspace.as_deref(),
        &paths,
    )?;
    // Claim the single-instance pipe before starting the frame or runtime.
    let Some(first_pipe) =
        activation::claim_first(&name).map_err(|error| format!("无法建立本地打开通道：{error}"))?
    else {
        tauri::async_runtime::block_on(activation::forward_to_existing(&name, &paths))?;
        return Ok(());
    };
    startup_phase!("host.pipe.claimed");
    // Answer the launch before the Tauri runtime and WebView2 profile exist.
    // The hint reads only the small preferences file; it never scans a
    // workspace or reads the requested document.
    let hint = startup_frame::read_hint(&profile);
    if let Some(language) = hint.language {
        i18n::set_language(language);
    }
    let startup_detail = paths
        .first()
        .and_then(|path| Path::new(path).file_name())
        .and_then(|name| name.to_str())
        .map(str::to_owned);
    startup_phase!("host.hint.show.begin");
    let pending_frame = StartupFrame::spawn(hint.theme, startup_detail.as_deref());
    let animate = pending_frame.as_ref().map(|frame| frame.animation_handle());
    let native_startup_frame = Arc::new(Mutex::new(None));
    let frame_slot = native_startup_frame.clone();
    let (hint_done, hint_ready) = tokio::sync::watch::channel(false);
    std::thread::Builder::new()
        .name("startup-hint-ready".into())
        .spawn(move || {
            let frame = pending_frame.and_then(|frame| frame.finish());
            startup_phase!("host.hint.show.end", i32::from(frame.is_some()));
            *frame_slot.lock().unwrap() = frame;
            let _ = hint_done.send(true);
        })
        .map_err(|e| e.to_string())?;
    // Runtime setup overlaps the first native paint. The handoff alone joins it.
    let pipe = tauri::async_runtime::block_on(async move { activation::into_server(first_pipe) })
        .map_err(|error| format!("无法注册本地打开通道：{error}"))?;
    let requests = OpenRequests::default();
    requests.add_launch(paths);
    let window_for_listener = Arc::new(OnceLock::<WebviewWindow>::new());
    let pending = requests.clone();
    let listener_window = window_for_listener.clone();
    #[cfg(feature = "qa")]
    let listener_qa = qa.clone();
    // Receive shell activations while the browser profile and React start up.
    tauri::async_runtime::spawn(activation::listen(pipe, name, move |paths| {
        #[allow(unused_mut)]
        let mut paths = paths;
        #[cfg(feature = "qa")]
        if let Some(qa) = &listener_qa {
            paths.retain(|path| qa.path(Path::new(path)).is_ok());
        }
        let changed = !paths.is_empty();
        pending.add(paths);
        if let Some(window) = listener_window.get().cloned() {
            let handle = window.app_handle().clone();
            let _ = handle.run_on_main_thread(move || {
                if changed {
                    let _ = window.emit_to(
                        EventTarget::webview_window("main"),
                        "document:open-requests-changed",
                        (),
                    );
                }
                if window.is_minimized().unwrap_or(false) {
                    let _ = window.unminimize();
                }
                focus_or_queue(&window);
            });
        }
    }));
    let storage =
        Arc::new(Storage::open(&profile, workspace.as_deref()).map_err(|e| e.to_string())?);
    startup_phase!("host.storage.ready");
    if let Ok(preferences) = storage.preferences() {
        i18n::set_language(i18n::Language::resolve(
            preferences
                .get("uiLanguage")
                .and_then(serde_json::Value::as_str),
        ));
    }
    if let Some(snapshot) = std::env::var_os("INKSTONE_LEGACY_SNAPSHOT").map(PathBuf::from) {
        #[cfg(feature = "qa")]
        if let Some(qa) = &qa {
            qa.path(&snapshot)?;
        }
        match crate::legacy::import(&storage, &snapshot) {
            Ok(report) => eprintln!(
                "旧版快照导入：{}",
                serde_json::to_string(&report).unwrap_or_default()
            ),
            Err(error) => eprintln!("旧版快照导入失败：{error}"),
        }
    }
    let initial_request = requests.list().into_iter().next();
    let request_id = initial_request.as_ref().map(|request| request.id.clone());
    let (publish, page) = tokio::sync::watch::channel(None);
    let startup_preview = StartupPreview {
        request_id: request_id.clone(),
        page: page.clone(),
    };
    let (startup_sender, startup_receiver) = oneshot::channel();
    let (segment_sender, segment_receiver) = oneshot::channel();
    #[cfg(feature = "qa")]
    let startup_qa = qa.clone();
    let startup_read = StartupRead {
        segment: Some(segment_receiver),
        request_id,
        page,
        result: startup_receiver,
    };
    let service = storage.clone();
    #[cfg(feature = "native-startup")]
    let native = crate::native_host::Route::from_env();
    #[cfg(feature = "native-startup")]
    let (attempt_native, use_cache, use_layout) =
        (native.enabled(), native.cache(), native.layout());
    #[cfg(not(feature = "native-startup"))]
    let (attempt_native, use_cache, use_layout) = (false, false, false);
    let launch_requests = requests.clone();
    let launch_id = startup_preview.request_id.clone();
    std::thread::Builder::new()
        .name("startup-document".into())
        .spawn(move || {
            startup_phase!("host.prefetch.begin");
            let load = || {
                let target = initial_request.map(|request| request.path).or_else(|| {
                    service
                        .startup_document()
                        .ok()
                        .flatten()
                        .map(|document| document.path)
                })?;
                let path = service.grant_file(Path::new(&target)).ok()?;
                let native_eligible =
                    attempt_native && matches!(service.load_draft(Some(&path)), Ok(None));
                let ticket = (native_eligible && use_cache)
                    .then(|| service.page_ticket())
                    .flatten();
                let (mut session, page) = service
                    .begin_visible_document_read(&path, ticket.as_ref())
                    .ok()?;
                // A history slice can also exist on a small file. It alone
                // does not make that file eligible for a startup preview.
                let mut page =
                    page.filter(|p| crate::storage::preview_eligible(&path, p.preview.total_bytes));
                if let Some(page) = &mut page {
                    if let Some(id) = &launch_id {
                        launch_requests.mark_preview_eligible(id);
                    }
                    if !use_layout {
                        page.layout = None;
                    }
                    startup_phase!("host.prefetch.cache_verified", i32::from(page.cache_hit));
                }
                let name = session
                    .has_body()
                    .then(|| path.file_name()?.to_str().map(str::to_owned))
                    .flatten();
                if name.is_some() {
                    if let Some(animate) = animate {
                        animate(true);
                    }
                }
                if let Some(candidate) = &mut page {
                    if session.verify_text(&mut candidate.preview).ok()? {
                        startup_phase!("host.prefetch.preview_ready");
                    } else {
                        page = None;
                    }
                }
                #[cfg(feature = "native-startup")]
                let native_eligible = native_eligible
                    && page
                        .as_ref()
                        .is_some_and(|p| crate::native_body::supports_startup(&p.preview));
                let proof = session.proof();
                let stream = (page.is_some() && !native_eligible && session.can_stream_prefix())
                    .then(|| commands::SegmentIdentity {
                        session_id: uuid::Uuid::new_v4().to_string(),
                        source_version: session.source_version(),
                    });
                #[cfg(all(feature = "qa", feature = "native-startup"))]
                if let Err(reason) = independence::after_prefix(&session) {
                    independence::failure(&reason);
                    return None;
                }
                publish.send_replace(Some(Arc::new(PreparedPage {
                    session: stream.clone(),
                    page,
                    name,
                    proof: proof.clone(),
                    native_eligible,
                })));
                drop(publish);
                #[cfg(all(feature = "qa", feature = "native-startup"))]
                if let Err(reason) = independence::before_continue() {
                    independence::failure(&reason);
                    return None;
                }
                let stream_id = stream.as_ref().map(|s| s.session_id.clone());
                if let Some(identity) = stream {
                    session
                        .publish_second_block(|start, text, _bytes| {
                            let end = start + text.encode_utf16().count() as u64;
                            let segment = commands::DocumentSegment {
                                session: identity,
                                start,
                                end,
                                text,
                            };
                            if segment_sender.send((proof.clone(), segment)).is_ok() {
                                startup_phase!("host.prefetch.second_block.ready");
                                #[cfg(feature = "qa")]
                                if let Some(qa) = startup_qa {
                                    qa.after_segment(&path, _bytes);
                                }
                            }
                        })
                        .ok()?;
                } else {
                    drop(segment_sender);
                }
                let document = service
                    .finish_streamed_document_read(session, stream_id)
                    .ok()?;
                #[cfg(all(feature = "qa", feature = "native-startup"))]
                independence::mark("read-complete");
                Some(PrefetchedDocument { document, proof })
            };
            let loaded = load();
            startup_phase!("host.prefetch.end", i32::from(loaded.is_some()));
            let _ = startup_sender.send(loaded);
        })
        .map_err(|e| e.to_string())?;
    // Expanding the context builds the compressed asset map. Keep it after the
    // first native frame and the pipe listener so neither waits for it.
    startup_phase!("host.context.begin");
    let context = tauri::generate_context!();
    debug_assert_eq!(context.config().identifier, APP_IDENTIFIER);
    startup_phase!("host.context.end");
    let browser_data = prepare_directory(&profile.join("webview2"))?;
    // The default DirectComposition path can briefly clear the editor client
    // area when WebView2 presents updates just after the startup handoff.
    #[allow(unused_mut)]
    let mut browser_arguments = "--disable-extensions --disable-background-networking --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-direct-composition --disable-features=msWebOOUI,msPdfOOUI,CalculateNativeWinOcclusion".to_owned();
    #[cfg(feature = "qa")]
    if let Some(qa) = &qa {
        #[cfg(feature = "native-startup")]
        let debug_port = !independence::active();
        #[cfg(not(feature = "native-startup"))]
        let debug_port = true;
        if debug_port {
            browser_arguments.push_str(&qa.browser_arguments());
        }
    }
    let initial_theme = storage
        .preferences()
        .ok()
        .and_then(|preferences| {
            preferences
                .get("theme")
                .and_then(serde_json::Value::as_str)
                .map(|theme| {
                    let dark =
                        startup_frame::resolve_theme(theme) == startup_frame::StartupTheme::Dark;
                    if dark {
                        "dark"
                    } else {
                        "light"
                    }
                })
        })
        .unwrap_or("light");
    // WebView2 reads this before creating its first compositor surface. The
    // controller background alone can take effect after its first visible frame.
    std::env::set_var(
        "WEBVIEW2_DEFAULT_BACKGROUND_COLOR",
        if initial_theme == "dark" {
            "FF202422"
        } else {
            "FFFDFCF9"
        },
    );
    startup_phase!("host.webview_options.ready");
    let host = Host {
        storage,
        requests: requests.clone(),
        menus: Mutex::new(None),
        native_updates: tokio::sync::Mutex::new(()),
        document_name: Mutex::new(i18n::app_untitled().into()),
        renderer_ready: AtomicBool::new(false),
        recents: commands::Recents::new(),
        startup_theme: Mutex::new(initial_theme.into()),
        shell_painted: AtomicBool::new(false),
        startup_frame: native_startup_frame,
        hint_ready,
        flow: Coordinator::default(),
        picker: Mutex::new(None),
        native_active: AtomicBool::new(false),
        #[cfg(feature = "native-startup")]
        native,
        startup_presentation: tokio::sync::Mutex::new(()),
        startup_frame_watch: Mutex::new(StartupFrameWatch::Unarmed),
        startup_preview,
        startup_read: Mutex::new(Some(startup_read)),
        window_shown: AtomicBool::new(false),
        startup_cloaked: AtomicBool::new(false),
        focus_pending: AtomicBool::new(false),
        close_requested: AtomicBool::new(false),
        allow_close: AtomicBool::new(false),
        browser_data,
        browser_arguments,
        output_pages: export::OutputPages::default(),
        #[cfg(feature = "qa")]
        qa,
    };
    tauri::Builder::default()
        .manage(host)
        .register_uri_scheme_protocol(export::PROTOCOL, export::serve)
        .on_permission_request(|_, _| PermissionResponse::Deny)
        .on_menu_event(|app, event| {
            if let Err(error) = crate::menus::dispatch(app, event.id().as_ref(), false) {
                eprintln!("菜单操作失败：{error}");
            }
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            let state = window.state::<Host>();
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    if state.allow_close.swap(false, Ordering::AcqRel) {
                        return;
                    }
                    if !state.renderer_ready.load(Ordering::Acquire) {
                        // A pending close while the native page is still read-only must
                        // not race the renderer attaching and enabling edits.
                        #[cfg(feature = "native-startup")]
                        if state.native_active.load(Ordering::Acquire)
                            && state.native.connected.load(Ordering::Acquire)
                        {
                            api.prevent_close();
                            state.close_requested.store(true, Ordering::Release);
                            let _ = emit_action(window.app_handle(), "close-request");
                            return;
                        }
                        // The page never signalled readiness, so there is no
                        // unsaved-close handshake to run. Still flush the
                        // ordered recent-document queue before exiting.
                        api.prevent_close();
                        if state.close_requested.swap(true, Ordering::AcqRel) {
                            return;
                        }
                        let window = window.clone();
                        let app = window.app_handle().clone();
                        tauri::async_runtime::spawn(async move {
                            let _ = commands::flush_recents(&app).await;
                            window
                                .state::<Host>()
                                .allow_close
                                .store(true, Ordering::Release);
                            let _ = window.close();
                        });
                        return;
                    }
                    api.prevent_close();
                    state.close_requested.store(true, Ordering::Release);
                    if let Err(error) = emit_action(window.app_handle(), "close-request") {
                        eprintln!("关闭预检失败：{error}");
                    }
                }
                WindowEvent::Destroyed => {
                    #[cfg(feature = "native-startup")]
                    crate::native_host::destroy();
                    window.app_handle().exit(0);
                }
                #[cfg(feature = "native-startup")]
                WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. }
                    if state.native_active.load(Ordering::Acquire) =>
                {
                    crate::native_host::refresh_region(window.app_handle());
                }
                _ => {}
            }
        })
        .setup(move |app| {
            #[cfg(feature = "qa")]
            if app.state::<Host>().qa.is_some() {
                app.add_capability(crate::qa::CAPABILITY)?;
            }
            #[cfg(all(windows, feature = "startup-diagnostic"))]
            if crate::startup_trace::enabled() {
                app.add_capability(crate::startup_trace::CAPABILITY)?;
            }
            startup_phase!("host.main.create.begin");
            let result = create_main(
                app.handle(),
                #[cfg(feature = "native-startup")]
                window_for_listener.clone(),
            );
            startup_phase!("host.main.create.end", i32::from(result.is_ok()));
            #[cfg(all(windows, feature = "startup-diagnostic"))]
            crate::startup_trace::export();
            let window = result.map_err(io::Error::other)?;
            // The startup frame can be closed from WebView2's nested setup
            // message loop. create_main has now returned, so requesting a
            // normal exit here cannot cancel CreateCoreWebView2Controller.
            if startup_frame::cancel_requested() {
                app.handle().exit(0);
                return Ok(());
            }
            if let Some(window) = window {
                schedule_show_fallback(window.clone());
                let _ = window_for_listener.set(window);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_open_requests,
            commands::open_requested_file,
            commands::dismiss_open_request,
            commands::get_workspace,
            commands::refresh_workspace,
            commands::startup_state,
            commands::get_workspace_tree,
            commands::restore_last_document,
            commands::shell_painted,
            commands::window_ready,
            commands::startup_candidate,
            #[cfg(feature = "native-startup")]
            crate::native_host::native_command,
            commands::choose_workspace,
            commands::commit_workspace_selection,
            commands::open_file,
            commands::open_file_progressively,
            commands::read_file,
            commands::read_document_preview,
            commands::get_document_view,
            commands::set_document_view,
            commands::list_document_siblings,
            commands::open_sibling_document,
            commands::open_recent_file,
            commands::reveal_file,
            commands::save_file,
            commands::create_file,
            commands::get_preferences,
            commands::get_system_ui_language,
            commands::save_preferences,
            commands::reset_preferences,
            commands::sync_menu_state,
            commands::dispatch_shortcut,
            commands::write_clipboard,
            commands::read_clipboard,
            commands::get_reference,
            commands::resolve_image,
            commands::pick_image,
            commands::export_file,
            commands::confirm_unsaved,
            commands::set_dirty,
            commands::finish_close,
            commands::load_draft,
            commands::save_draft,
            commands::remove_draft,
            #[cfg(all(windows, feature = "startup-diagnostic"))]
            crate::startup_trace::startup_trace_clock,
            #[cfg(all(windows, feature = "startup-diagnostic"))]
            crate::startup_trace::startup_trace_submit,
            #[cfg(feature = "qa")]
            crate::qa::qa_snapshot,
            #[cfg(feature = "qa")]
            crate::qa::qa_enqueue,
            #[cfg(feature = "qa")]
            crate::qa::qa_menu_action,
            #[cfg(feature = "qa")]
            crate::qa::qa_segment_barrier,
            #[cfg(feature = "qa")]
            crate::qa::qa_close_window,
        ])
        .run(context)
        .map_err(|error| error.to_string())
}

fn create_main(
    app: &AppHandle,
    #[cfg(feature = "native-startup")] listener: Arc<OnceLock<WebviewWindow>>,
) -> HostResult<Option<WebviewWindow>> {
    let host = app.state::<Host>();
    let preferences = host.storage.preferences().map_err(|e| e.to_string())?;
    let theme_preference = preferences
        .get("theme")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("paper")
        .to_owned();
    let saved_dark = host.startup_theme.lock().unwrap().as_str() == "dark";
    let native_theme = match theme_preference.as_str() {
        "night" => Some(Theme::Dark),
        "system" => None,
        _ => Some(Theme::Light),
    };
    let early_color = if saved_dark {
        Color(32, 36, 34, 255)
    } else {
        Color(253, 252, 249, 255)
    };
    let early_theme = if saved_dark { "dark" } else { "light" };
    let theme_script = format!(
        "(() => {{
            const apply = () => {{
                document.documentElement.dataset.theme = '{early_theme}';
                document.documentElement.dataset.inkstoneStarting = 'true';
            }};
            if (document.documentElement) {{ apply(); return; }}
            const observer = new MutationObserver(() => {{
                if (document.documentElement) {{ observer.disconnect(); apply(); }}
            }});
            observer.observe(document, {{ childList: true }});
        }})();"
    );
    #[cfg(all(windows, feature = "startup-diagnostic"))]
    let theme_script = if crate::startup_trace::enabled() {
        format!("window.__INKSTONE_STARTUP_TRACE__ = true;\n{theme_script}")
    } else {
        theme_script
    };
    macro_rules! with_browser_policy {
        ($base:expr, $state:expr) => {
            $base
                .initialization_script(theme_script.clone())
                .background_color(early_color)
                .focused(false)
                .use_https_scheme(true)
                .data_directory($state.browser_data.clone())
                .additional_browser_args(&$state.browser_arguments)
                .browser_extensions_enabled(false)
                .zoom_hotkeys_enabled(false)
                .devtools(false)
                .on_navigation(main_navigation)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .on_download(|_, _| false)
        };
    }
    #[cfg(feature = "native-startup")]
    if host.native.enabled() {
        let parent = crate::startup_window::create(app, saved_dark)?;
        #[cfg(feature = "qa")]
        independence::mark("parent-created");
        let builder = move |state: &Host| {
            with_browser_policy!(
                tauri::WebviewBuilder::new("main", WebviewUrl::App("index.html".into()))
                    .disable_drag_drop_handler(),
                state
            )
        };
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let result = start_attached(
                parent.clone(),
                builder,
                preferences,
                theme_preference,
                saved_dark,
                listener,
            )
            .await;
            app.state::<Host>()
                .native
                .attached
                .send_replace(Some(result.clone()));
            if let Err(reason) = result {
                #[cfg(feature = "qa")]
                if independence::active() {
                    independence::failure(&reason);
                    app.exit(1);
                    return;
                }
                if startup_frame::cancel_requested() {
                    app.exit(0);
                    return;
                }
                if app.state::<Host>().close_requested.load(Ordering::Acquire) {
                    // The close handler owns the recent-file flush and exit.
                    return;
                }
                eprintln!("原生启动未完成：{reason}");
                let retry = app.clone();
                let _ = on_ui(&app, move || {
                    // The editor is read-only until its browser and save path
                    // are connected. Never discard user input during recovery.
                    if !retry.state::<Host>().renderer_ready.load(Ordering::Acquire) {
                        let hwnd = parent.hwnd().map_err(|e| e.to_string())?;
                        dialogs::info(
                            hwnd,
                            i18n::app_title(),
                            &format!(
                                "{reason}
请关闭后重新打开文稿。"
                            ),
                        );
                        retry.exit(0);
                    }
                    Ok(())
                })
                .await;
            }
        });
        return Ok(None);
    }
    let builder = with_browser_policy!(
        WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
            .title(i18n::app_title())
            .inner_size(1440.0, 960.0)
            .min_inner_size(720.0, 600.0)
            .center()
            .theme(native_theme)
            .visible(false)
            .drag_and_drop(false),
        host
    );
    startup_phase!("host.main.builder.begin");
    let window = builder
        .build()
        .map_err(|error| format!("WebView2 主窗口初始化失败：{error}"))?;
    startup_phase!("host.main.builder.end");
    configure_browser(&window)?;
    finish_browser(&window, theme_preference)?;
    prepare_main_surface(&window);
    Ok(Some(window))
}

#[cfg(feature = "native-startup")]
fn check_native_startup(app: &AppHandle) -> HostResult<()> {
    let state = app.state::<Host>();
    if !state.native_active.load(Ordering::Acquire)
        || state.flow.generation() != 1
        || state.close_requested.load(Ordering::Acquire)
        || startup_frame::cancel_requested()
    {
        return Err("原生文稿已关闭或更换。".into());
    }
    Ok(())
}

#[cfg(feature = "native-startup")]
async fn start_attached(
    parent: tauri::Window,
    builder: impl Fn(&Host) -> tauri::WebviewBuilder<tauri::Wry> + Send,
    preferences: crate::storage::Preferences,
    theme: String,
    dark: bool,
    listener: Arc<OnceLock<WebviewWindow>>,
) -> HostResult<()> {
    use crate::{native_host, startup_window};
    let app = parent.app_handle().clone();
    let state = app.state::<Host>();
    state.hint_ready().await;
    let prepared = prepared_page(state.startup_preview.page.clone()).await;
    let mut body = None;
    let mut binding = None;
    if let Some(prepared) = prepared.filter(|r| r.native_eligible && r.page.is_some()) {
        let page = prepared.page.clone().unwrap();
        let service = state.storage.clone();
        let page = blocking(move || {
            let path = Path::new(&page.preview.path);
            if !prepared.proof.valid()
                || service.authorize_file(path).is_err()
                || !matches!(service.load_draft(Some(path)), Ok(None))
            {
                return Ok(None);
            }
            if !crate::native_body::supports_startup(&page.preview)
                || !matches!(service.document_view_state(Some(path)), Ok(None))
            {
                return Ok(None);
            }
            Ok(Some(page))
        })
        .await?;
        if let Some(page) = page {
            let request_id = state.startup_preview.request_id.clone();
            // Only BOM UTF-8 passes supports_startup. Smaller candidates
            // still need the normalized UTF-16 length from the full read.
            let early = page.preview.total_bytes > 3 + 3 * 1024 * 1024;
            let mut pending = state.take_startup_read(request_id.as_deref());
            let full = if early {
                None
            } else if let Some(read) = pending.take() {
                read.document(None, None).await.map(Arc::new)
            } else {
                None
            };
            if pending.is_some() || full.is_some() {
                let initial = parent.clone();
                let verified = full.clone();
                let result = on_ui(&app, move || {
                    if initial
                        .state::<Host>()
                        .close_requested
                        .load(Ordering::Acquire)
                        || startup_frame::cancel_requested()
                    {
                        return Err("启动已取消。".into());
                    }
                    let hide_menu = preferences
                        .get("autoHideMenuBar")
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(false);
                    Menus::stage(&initial, hide_menu).map_err(|e| e.to_string())?;
                    native_host::install(&initial, &preferences, dark, &page, verified)
                })
                .await;
                match result {
                    Ok(rect) => {
                        state.flow.begin(request_id.as_deref(), true, false);
                        state.native_active.store(true, Ordering::Release);
                        state.window_shown.store(true, Ordering::Release);
                        startup_frame::main_visible();
                        let handle = app.clone();
                        blocking(startup_frame::sync_presentation).await?;
                        on_ui(&app, move || {
                            check_native_startup(&handle)?;
                            retire_hint(&handle);
                            Ok(())
                        })
                        .await?;
                        body = Some(rect);
                        #[cfg(feature = "qa")]
                        independence::inspect_body(&parent).await?;
                        // The verified page is visible and owns selection/scroll.
                        // Never await a long read before beginning add_child, or
                        // wait for WebView2 to finish before binding a ready model.
                        let handle = app.clone();
                        binding = Some(tauri::async_runtime::spawn(async move {
                            let document = if let Some(read) = pending {
                                let doc = Arc::new(
                                    read.document(None, None)
                                        .await
                                        .ok_or("文稿在读取期间发生变化，请重新打开。")?,
                                );
                                let bound = doc.clone();
                                let current = handle.clone();
                                on_ui(&handle, move || {
                                    check_native_startup(&current)?;
                                    native_host::bind(bound)
                                })
                                .await?;
                                doc
                            } else {
                                full.ok_or("文稿未就绪。")?
                            };
                            check_native_startup(&handle)?;
                            startup_phase!("host.native_body.bound");
                            #[cfg(feature = "qa")]
                            independence::mark("model-bound");
                            commands::remember_document(&handle, document.path.clone()).await;
                            *handle.state::<Host>().document_name.lock().unwrap() =
                                document.name.clone();
                            Ok::<_, String>(())
                        }));
                    }
                    Err(error) => {
                        eprintln!("使用网页编辑器：{error}");
                        if let Some(pending) = pending {
                            *state.startup_read.lock().unwrap() = Some(pending);
                        } else if let Some(document) = full {
                            if let Some(page) = state.startup_preview.page.borrow().clone() {
                                let (tx, result) = oneshot::channel();
                                let _ = tx.send(Some(PrefetchedDocument {
                                    document: Arc::unwrap_or_clone(document),
                                    proof: page.proof.clone(),
                                }));
                                *state.startup_read.lock().unwrap() = Some(StartupRead {
                                    segment: None,
                                    request_id,
                                    page: state.startup_preview.page.clone(),
                                    result,
                                });
                            }
                        }
                    }
                }
            }
        }
    }
    #[cfg(feature = "qa")]
    if independence::active() {
        if body.is_none() {
            return Err("预期的原生正文未能独立呈现。".into());
        }
        independence::before_controller().await?;
    }
    if body.is_none() {
        state.startup_cloaked.store(true, Ordering::Release);
    }
    startup_phase!("host.main.builder.begin");
    let window = loop {
        if state.close_requested.load(Ordering::Acquire) || startup_frame::cancel_requested() {
            return Err("主窗正在关闭。".into());
        }
        if body.is_some() {
            check_native_startup(&app)?;
        }
        match startup_window::attach(parent.clone(), builder(&state), body).await {
            Ok(window) => break window,
            #[cfg(feature = "qa")]
            Err(error) if independence::active() => return Err(error),
            Err(error)
                if !startup_frame::cancel_requested() && app.get_webview("main").is_none() =>
            {
                // Never recreate the parent or discard the read-only editor.
                // Retry only a failed child creation, with the same restrictions.
                let target = parent.clone();
                let retry = on_ui(&app, move || {
                    use windows::{
                        core::HSTRING,
                        Win32::UI::WindowsAndMessaging::{
                            MessageBoxW, IDRETRY, MB_ICONERROR, MB_RETRYCANCEL,
                        },
                    };
                    let hwnd = target.hwnd().map_err(|e| e.to_string())?;
                    let message = i18n::format("app.startupError", &[("error", &error)]);
                    Ok(unsafe {
                        MessageBoxW(
                            Some(hwnd),
                            &HSTRING::from(message),
                            &HSTRING::from(i18n::app_title()),
                            MB_RETRYCANCEL | MB_ICONERROR,
                        )
                    } == IDRETRY)
                })
                .await?;
                if !retry || startup_frame::cancel_requested() {
                    app.exit(0);
                    return Ok(());
                }
            }
            Err(error) => return Err(error),
        }
    };
    startup_phase!("host.main.builder.end");
    let child = window.clone();
    on_ui(&app, move || configure_browser(&child)).await?;
    #[cfg(feature = "qa")]
    independence::mark("controller-ready");
    if let Some(binding) = binding {
        binding.await.map_err(|e| e.to_string())??;
    }
    let attached = window.clone();
    on_ui(&app, move || {
        if body.is_some() {
            check_native_startup(attached.app_handle())?;
        }
        finish_browser(&attached, theme)?;
        if let Some(rect) = body {
            check_native_startup(attached.app_handle())?;
            startup_window::set_body_region(&attached, Some(rect), None)?;
            let state = attached.state::<Host>();
            let name = state.document_name.lock().unwrap().clone();
            attached
                .set_title(&i18n::window_title(&name, false))
                .map_err(|e| e.to_string())?;
            set_startup_transition(&attached, false);
            state.native.connected.store(true, Ordering::Release);
        } else {
            prepare_main_surface(&attached);
        }
        Ok(())
    })
    .await?;
    if body.is_none() {
        schedule_show_fallback(window.clone());
    }
    let _ = listener.set(window);
    Ok(())
}

fn configure_browser(window: &WebviewWindow) -> HostResult<()> {
    let host = window.state::<Host>();
    let result = Arc::new(Mutex::new(None));
    let configured = result.clone();
    let profile = host.browser_data.clone();
    window
        .with_webview(move |view| {
            *configured.lock().unwrap() =
                Some(configure_webview(&view, true, &profile, main_resource).map(|_| ()));
        })
        .map_err(|e| e.to_string())?;
    let config_result = result
        .lock()
        .unwrap()
        .take()
        .ok_or("WebView2 未返回初始化状态。")?;
    config_result
}

fn finish_browser(window: &WebviewWindow, theme_preference: String) -> HostResult<()> {
    let host = window.state::<Host>();
    let preferences = host.storage.preferences().map_err(|e| e.to_string())?;
    let recent = host.storage.recent_files().map_err(|e| e.to_string())?;
    let menus = Menus::build(
        &window,
        serde_json::to_value(preferences).map_err(|e| e.to_string())?,
        recent,
    )?;
    *host.menus.lock().unwrap() = Some(menus);
    // Menus::apply_window follows the system theme for `system`. Resolve the
    // same value here so the native window and WebView background match the
    // first CSS frame instead of flashing paper white.
    let resolved_dark = match theme_preference.as_str() {
        "night" => true,
        "system" => window.theme().ok() == Some(Theme::Dark),
        _ => false,
    };
    let resolved_color = if resolved_dark {
        Color(32, 36, 34, 255)
    } else {
        Color(253, 252, 249, 255)
    };
    let _ = window.set_background_color(Some(resolved_color));
    *host.startup_theme.lock().unwrap() = if resolved_dark { "dark" } else { "light" }.to_owned();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_editor_frames_may_navigate_to_blobs_from_the_main_origin() {
        let origin = if tauri::is_dev() {
            "http://127.0.0.1:5173"
        } else {
            "https://tauri.localhost"
        };
        let blob = format!("blob:{origin}/12345678-1234-1234-1234-123456789abc");
        assert!(allowed_frame_navigation(true, &blob));
        assert!(!allowed_frame_navigation(false, &blob));
        let other_origin = if tauri::is_dev() {
            "https://tauri.localhost"
        } else {
            "http://127.0.0.1:5173"
        };
        assert!(!allowed_frame_navigation(
            true,
            &format!("blob:{other_origin}/12345678-1234-1234-1234-123456789abc")
        ));
        for uri in [
            "about:blank",
            "data:text/html,test",
            "https://tauri.localhost/index.html",
            "blob:null/12345678-1234-1234-1234-123456789abc",
            "blob:https://tauri.localhost.example/12345678-1234-1234-1234-123456789abc",
            "blob:https://tauri.localhost@evil.example/12345678-1234-1234-1234-123456789abc",
            "not a url",
        ] {
            assert!(!allowed_frame_navigation(true, uri), "{uri}");
        }
        assert!(!allowed_frame_navigation(true, &format!("{blob}#fragment")));
        assert!(!allowed_frame_navigation(true, &format!("{blob}?query")));
    }
}
