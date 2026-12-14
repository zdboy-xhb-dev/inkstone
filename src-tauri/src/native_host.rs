//! Opt-in native startup. All calls touching the editor run on the parent UI
//! thread. The async command boundary carries immutable documents, never HWNDs.
use crate::{
    native_body::{NativeBody, NativeEvent, NativeSnapshot, Selection},
    startup_composition,
    startup_coordinator::{BodyRect, Candidate, CloseInput, FrameKey, Stage, Surface},
    startup_frame, startup_window,
    storage::{DocumentData, DocumentViewState, PageLayout, Preferences, VisiblePage},
    windows_host::{blocking, on_ui, Host, HostResult},
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};
use tauri::{AppHandle, Emitter, EventTarget, Manager, WebviewWindow, Window};

#[derive(Clone, Copy, PartialEq)]
enum Mode {
    Web,
    Native,
    Text,
    Layout,
}

pub struct Route {
    mode: Mode,
    pub connected: AtomicBool,
    // Wry can process startup_state from its nested creation loop. Never let
    // this renderer unlock a partially configured controller or read stale state.
    pub attached: tokio::sync::watch::Sender<Option<HostResult<()>>>,
    pub serial: tokio::sync::Mutex<()>,
}
impl Route {
    pub fn from_env() -> Self {
        let mode = match std::env::var("INKSTONE_STARTUP_MODE").as_deref() {
            Ok("native") => Mode::Native,
            Ok("text") => Mode::Text,
            Ok("layout") => Mode::Layout,
            _ => Mode::Web,
        };
        Self {
            mode,
            connected: AtomicBool::new(false),
            attached: tokio::sync::watch::channel(None).0,
            serial: tokio::sync::Mutex::new(()),
        }
    }
    pub fn enabled(&self) -> bool {
        self.mode != Mode::Web
    }
    pub fn cache(&self) -> bool {
        matches!(self.mode, Mode::Text | Mode::Layout)
    }
    pub fn layout(&self) -> bool {
        self.mode == Mode::Layout
    }
}

struct Owner {
    editor: NativeBody,
    rect: BodyRect,
    modal: Option<BodyRect>,
    arrow_step: u32,
    editable: bool,
    closing: bool,
    connected: bool,
}
thread_local! {
    static OWNER: RefCell<Option<Owner>> = const { RefCell::new(None) };
    static SWITCH: RefCell<Option<Switch>> = const { RefCell::new(None) };
}
fn with_owner<T>(f: impl FnOnce(&mut Owner) -> HostResult<T>) -> HostResult<T> {
    OWNER.with(|cell| {
        let mut guard = cell.try_borrow_mut().map_err(|_| "原生输入正在处理。")?;
        f(guard.as_mut().ok_or("原生正文已关闭。")?)
    })
}
pub fn destroy() {
    OWNER.with(|cell| {
        if let Ok(mut owner) = cell.try_borrow_mut() {
            owner.take();
        }
    });
}
fn dispatch(app: &AppHandle, generation: u32, event: NativeEvent) -> HostResult<()> {
    if generation != 1 {
        return Ok(());
    }
    match event {
        NativeEvent::Boundary(direction) => with_owner(|o| o.editor.advance(generation, direction)),
        NativeEvent::Update => {
            let (changes, view) = with_owner(|o| o.editor.drain())?;
            // Wry pumps window messages while creating the controller. During
            // that interval the editor is read-only. Drain its live selection
            // and scroll, but never synchronously call back into the unfinished
            // WebView. The initial native snapshot includes those changes.
            let state = app.state::<Host>();
            if !state.native_active.load(Ordering::Acquire)
                || !state.native.connected.load(Ordering::Acquire)
            {
                return Ok(());
            }
            for change in changes {
                app.emit_to(
                    EventTarget::webview_window("main"),
                    "native:change",
                    &change,
                )
                .map_err(|e| e.to_string())?;
            }
            app.emit_to(EventTarget::webview_window("main"), "native:view", &view)
                .map_err(|e| e.to_string())
        }
        NativeEvent::Shortcut(id) => {
            if edit_command(id) {
                return Ok(());
            }
            // Reading mode deliberately never requests editable(true), but
            // still receives F8 and navigation once the shell is attached.
            if app.state::<Host>().native.connected.load(Ordering::Acquire)
                && !switching()
                && with_owner(|o| Ok(o.editor.focused() && !o.closing))?
            {
                crate::menus::dispatch(app, id, true)?;
            }
            Ok(())
        }
    }
}
pub fn edit_command(id: &str) -> bool {
    with_owner(|o| Ok(o.editor.edit_command(id))).unwrap_or(false)
}
fn focus_on_startup(editor: &NativeBody) {
    #[cfg(feature = "qa")]
    if startup_window::independence::active() {
        return;
    }
    let _ = editor.focus(); // internally requires the actual foreground parent
}

pub fn install(
    parent: &Window,
    preferences: &Preferences,
    dark: bool,
    page: &VisiblePage,
    full: Option<Arc<DocumentData>>,
) -> HostResult<BodyRect> {
    let state = parent.state::<Host>();
    let hwnd = parent.hwnd().map_err(|e| e.to_string())?;
    let frame = state.startup_frame.lock().unwrap().take();
    let aligned = frame
        .as_ref()
        .map_or(Ok(false), |f| f.align_for_paint(hwnd));
    *state.startup_frame.lock().unwrap() = frame;
    aligned?;
    let rect = startup_window::body_rect(parent)?;
    let mut editor = NativeBody::new(hwnd, rect, dark)?;
    let number = |name: &str, default: f64| {
        preferences
            .get(name)
            .and_then(Value::as_f64)
            .unwrap_or(default)
    };
    let size = number("sourceFontSize", 14.0);
    let arrow_step = number("arrowScrollStep", 48.0) as u32;
    editor.configure(
        preferences
            .get("codeFontFamily")
            .and_then(Value::as_str)
            .unwrap_or("Cascadia Code"),
        size as u32,
        (size * number("lineHeight", 1.9)).round() as u32,
        number("tabSize", 2.0) as u32,
        preferences
            .get("sourceWordWrap")
            .and_then(Value::as_bool)
            .unwrap_or(true),
    )?;
    let app = parent.app_handle().clone();
    editor.connect(move |generation, event| {
        if let Err(error) = dispatch(&app, generation, event) {
            eprintln!("正文命令未完成：{error}");
        }
    })?;
    let key = FrameKey {
        generation: 1,
        viewport: 1,
        layout: 1,
        paint: 1,
    };
    let _adopted = match full {
        Some(doc) => editor.show_verified(key, page, doc)?,
        None => editor.show_page(key, page)?,
    };
    if page.preview.view_mode.as_deref() == Some("reading") {
        editor.set_reading(1, true, arrow_step)?;
    }
    let aligned = state.startup_frame.lock().unwrap().take();
    let moved = aligned
        .as_ref()
        .map_or(Ok(false), |f| f.align_for_paint(hwnd));
    *state.startup_frame.lock().unwrap() = aligned;
    if moved? || startup_window::body_rect(parent)? != rect || startup_frame::cancel_requested() {
        return Err("阅读位置需要重新测量。".into());
    }
    #[cfg(feature = "qa")]
    startup_window::independence::mark("native-paint-checked");
    startup_window::reveal(parent, startup_frame::activation_allowed())?;
    #[cfg(feature = "qa")]
    startup_window::independence::mark("parent-revealed");
    startup_phase!("host.main.reveal_requested", 1);
    startup_phase!("host.native_body.cache_adopted", i32::from(page.cache_hit));
    startup_phase!("host.native_body.layout_adopted", i32::from(_adopted));
    focus_on_startup(&editor);
    OWNER.with(|cell| {
        cell.replace(Some(Owner {
            editor,
            rect,
            modal: None,
            arrow_step,
            editable: false,
            closing: false,
            connected: false,
        }))
    });
    Ok(rect)
}
pub fn bind(document: Arc<DocumentData>) -> HostResult<()> {
    with_owner(|o| o.editor.bind_full(1, document))
}
fn region(window: &WebviewWindow, rect: BodyRect, modal: Option<BodyRect>) -> HostResult<()> {
    startup_window::set_body_region(window, Some(rect), modal)
}
pub fn refresh_region(app: &AppHandle) {
    if !app.state::<Host>().native.connected.load(Ordering::Acquire) {
        return;
    }
    if let Some(w) = app.get_webview_window("main") {
        if let Ok((r, m)) = with_owner(|o| Ok((o.rect, o.modal))) {
            let _ = region(&w, r, m);
        }
    }
}
fn resize(window: &WebviewWindow, rect: BodyRect) -> HostResult<()> {
    let (old, modal) = with_owner(|o| Ok((o.rect, o.modal)))?;
    if old == rect {
        return region(window, rect, modal);
    }
    let x = old.x.min(rect.x);
    let y = old.y.min(rect.y);
    let width = (i64::from(old.x) + i64::from(old.width))
        .max(i64::from(rect.x) + i64::from(rect.width))
        - i64::from(x);
    let height = (i64::from(old.y) + i64::from(old.height))
        .max(i64::from(rect.y) + i64::from(rect.height))
        - i64::from(y);
    let union = BodyRect {
        x,
        y,
        width: u32::try_from(width).map_err(|_| "正文宽度错误。")?,
        height: u32::try_from(height).map_err(|_| "正文高度错误。")?,
    };
    region(window, union, modal)?;
    if let Err(error) = with_owner(|o| o.editor.resize(rect)) {
        let _ = region(window, old, modal);
        return Err(error);
    }
    with_owner(|o| {
        o.rect = rect;
        Ok(())
    })?;
    region(window, rect, modal)
}

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Target {
    request_id: String,
    path: Option<String>,
    revision: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    action: String,
    compact: Option<bool>,
    generation: u32,
    sequence: u32,
    revision: Option<String>,
    from: Option<u64>,
    to: Option<u64>,
    text: Option<String>,
    selection: Option<Selection>,
    view: Option<DocumentViewState>,
    rect: Option<BodyRect>,
    enabled: Option<bool>,
    dark: Option<bool>,
    switch_id: Option<String>,
    target: Option<Target>,
    candidate: Option<Candidate>,
    discarded: Option<bool>,
}
struct Switch {
    id: String,
    generation: u32,
    sequence: u32,
    revision: String,
    target: Target,
    discarded: bool,
    editable: bool,
    result: Value,
}
fn response(s: &NativeSnapshot) -> Value {
    json!({"generation":s.generation,"sequence":s.sequence,"selection":s.selection,"view":s.view,"dirty":s.dirty,"composing":s.composing})
}
fn switching() -> bool {
    SWITCH.with(|s| {
        // HWND operations during commit can pump a nested keyboard message.
        let Ok(slot) = s.try_borrow() else {
            return true;
        };
        slot.as_ref()
            .is_some_and(|t| t.result["switchStatus"] == "pending")
    })
}
fn begin(input: &Input) -> HostResult<Value> {
    if switching() {
        return Err("正在切换文稿。".into());
    }
    let target = input.target.clone().ok_or("缺少切换目标。")?;
    let discarded = input.discarded.unwrap_or(false);
    let (snap, editable) = with_owner(|o| {
        let snap = o.editor.authoritative()?;
        if o.closing
            || o.modal.is_some()
            || snap.composing
            || (snap.dirty && !discarded)
            || snap.sequence != input.sequence
            || snap.generation != input.generation
            || input.revision.as_ref() != Some(&snap.document.revision)
        {
            return Err("原生文稿已有更新。".into());
        }
        o.editor.set_editable(snap.generation, false)?;
        Ok((snap, o.editable))
    })?;
    let id = uuid::Uuid::new_v4().to_string();
    let mut result = response(&snap);
    result["switchId"] = json!(id);
    result["targetGeneration"] = json!(snap.generation + 1);
    result["switchStatus"] = json!("pending");
    SWITCH.with(|s| {
        s.replace(Some(Switch {
            id,
            generation: snap.generation,
            sequence: snap.sequence,
            revision: snap.document.revision.clone(),
            target,
            discarded,
            editable,
            result: result.clone(),
        }))
    });
    Ok(result)
}
fn transaction(window: &WebviewWindow, input: &Input) -> HostResult<Value> {
    SWITCH.with(|cell| {
        let mut slot = cell.try_borrow_mut().map_err(|_| "切换尚未完成。")?;
        let t = slot.as_mut().ok_or("切换已过期。")?;
        if Some(&t.id) != input.switch_id.as_ref()
            || Some(&t.target) != input.target.as_ref()
            || t.generation != input.generation
            || t.sequence != input.sequence
            || Some(&t.revision) != input.revision.as_ref()
            || t.discarded != input.discarded.unwrap_or(false)
        {
            return Err("切换请求不匹配。".into());
        }
        if t.result["switchStatus"] != "pending" || input.action == "snapshot" {
            return Ok(t.result.clone());
        }
        if input.action == "cancelSwitch" {
            with_owner(|o| {
                o.editor.set_modal(false)?;
                if t.editable {
                    o.editor.set_editable(t.generation, true)?;
                }
                Ok(())
            })?;
            t.result["switchStatus"] = json!("cancelled");
            return Ok(t.result.clone());
        }
        let candidate = input.candidate.as_ref().ok_or("缺少目标画面。")?;
        if input.action != "commitSwitch"
            || candidate.key.generation != t.generation + 1
            || candidate.surface != Surface::Web
            || candidate.request_id.as_ref() != Some(&t.target.request_id)
            || !matches!(candidate.stage, Stage::Body | Stage::Empty)
        {
            return Err("目标画面不匹配。".into());
        }
        let rect = with_owner(|o| {
            let snap = o.editor.authoritative()?;
            if o.closing
                || snap.composing
                || snap.sequence != t.sequence
                || snap.document.revision != t.revision
            {
                return Err("源文稿发生变化。".into());
            }
            o.editor.set_modal(true)?;
            Ok(o.rect)
        })?;
        // The full target was sampled while clipped. Cover the disabled editor
        // with the verified WebView before retiring it, so no parent erase can
        // be inserted between those two operations.
        if let Err(e) = region(window, rect, Some(rect)) {
            let _ = region(window, rect, None);
            let _ = with_owner(|o| o.editor.set_modal(false));
            return Err(e);
        }
        let state = window.state::<Host>();
        state.native_active.store(false, Ordering::Release);
        state.flow.begin(Some(&t.target.request_id), false, false);
        t.result["switchStatus"] = json!("committed");
        destroy();
        if let Err(e) = startup_window::set_body_region(window, None, None) {
            eprintln!("切档后自动布局未恢复：{e}");
        }
        Ok(t.result.clone())
    })
}
async fn validate_target(app: &AppHandle, target: Target) -> HostResult<()> {
    if target.request_id.is_empty() {
        return Err("无效的切换请求。".into());
    }
    if let Some(path) = target.path {
        let service = app.state::<Host>().storage.clone();
        blocking(move || {
            service
                .verify_target(Path::new(&path), &target.revision)
                .map_err(|e| e.to_string())
        })
        .await?;
    } else if !target.revision.is_empty() {
        return Err("未授权的切换目标。".into());
    }
    Ok(())
}

pub async fn snapshot(app: &AppHandle) -> HostResult<NativeSnapshot> {
    on_ui(app, || with_owner(|o| o.editor.authoritative())).await
}

#[tauri::command]
pub async fn native_command(
    window: WebviewWindow,
    input: Input,
) -> HostResult<tauri::ipc::InvokeResponseBody> {
    use tauri::ipc::InvokeResponseBody;
    let app = window.app_handle().clone();
    let state = app.state::<Host>();
    let _serial = state.native.serial.lock().await;
    if !state.native.connected.load(Ordering::Acquire) || window.label() != "main" {
        return Err("原生输入通道未就绪。".into());
    }
    if input.switch_id.is_none() {
        if !state.native_active.load(Ordering::Acquire)
            || state.flow.generation() != input.generation
        {
            return Err("原生文稿已更换。".into());
        }
        if input.action == "snapshot" {
            startup_phase!("host.native.snapshot.begin");
            let snap = snapshot(&app).await?;
            let result = blocking(move || {
                if input.compact == Some(true) {
                    snap.compact().map(InvokeResponseBody::Raw)
                } else {
                    serde_json::to_string(&snap)
                        .map(InvokeResponseBody::Json)
                        .map_err(|e| e.to_string())
                }
            })
            .await;
            startup_phase!("host.native.snapshot.reply");
            return result;
        }
    }
    let result = native_action(window, input).await?;
    serde_json::to_string(&result)
        .map(InvokeResponseBody::Json)
        .map_err(|e| e.to_string())
}

async fn native_action(window: WebviewWindow, input: Input) -> HostResult<Value> {
    let app = window.app_handle().clone();
    let state = app.state::<Host>();
    if input.switch_id.is_some() {
        if input.action == "commitSwitch" {
            let c = input.candidate.as_ref().ok_or("缺少目标画面。")?;
            let watch = startup_composition::watch(&window).ok_or("无法观察切换画面。")?;
            if !watch.finish_candidate(&window, c).await {
                return Err("目标画面尚未呈现。".into());
            }
            validate_target(&app, input.target.clone().ok_or("缺少切换目标。")?).await?;
        }
        return on_ui(&app, move || transaction(&window, &input)).await;
    }
    if input.action == "beginSwitch" {
        validate_target(&app, input.target.clone().ok_or("缺少切换目标。")?).await?;
        return on_ui(&app, move || begin(&input)).await;
    }
    if input.action == "editable" && input.enabled == Some(true) {
        let initial = on_ui(&app, || with_owner(|o| Ok(!o.connected))).await?;
        if initial {
            let doc = snapshot(&app).await?.document;
            let service = state.storage.clone();
            // The native page remains readable throughout. Check the disk and
            // the first browser paint in parallel, only on the initial unlock.
            let header = startup_composition::watch(&window).ok_or("无法确认文稿工具栏。")?;
            let name = doc.name.clone();
            let verified = tauri::async_runtime::spawn_blocking(move || -> HostResult<()> {
                let path = Path::new(&doc.path);
                service
                    .verify_target(path, &doc.revision)
                    .map_err(|e| e.to_string())?;
                if !matches!(service.load_draft(Some(path)), Ok(None)) {
                    return Err("有待恢复的草稿。".into());
                }
                Ok(())
            });
            let painted = header.finish_native_header(&window, &name).await;
            verified.await.map_err(|e| e.to_string())??;
            if !painted {
                // An initial resize can invalidate the first copy. A fresh
                // observation must still match the live document and title.
                if startup_frame::cancel_requested() || state.flow.generation() != input.generation
                {
                    return Err("原生文稿已更换。".into());
                }
                let retry = startup_composition::watch(&window).ok_or("无法确认文稿工具栏。")?;
                if !retry.finish_native_header(&window, &name).await {
                    return Err("文稿工具栏尚未完成绘制。".into());
                }
            }
            blocking(startup_frame::sync_presentation).await?;
        }
    }
    if input.action == "modal" && input.enabled == Some(true) {
        on_ui(&app, || with_owner(|o| o.editor.set_modal(true))).await?;
        if let Some(rect) = input.rect {
            let watch = startup_composition::watch(&window).ok_or("无法观察对话框。")?;
            if !watch.finish_modal(&window, &rect).await {
                return Err("对话框尚未完成绘制。".into());
            }
        }
    }
    on_ui(&app, move || {
        if switching() {
            return Err("正在切换文稿。".into());
        }
        let generation = input.generation;
        let sequence = input.sequence;
        if input.action == "navigate" {
            if let Some(rect) = input.rect {
                with_owner(|o| {
                    let snapshot = o.editor.authoritative()?;
                    if snapshot.generation != generation
                        || sequence > snapshot.sequence
                        || snapshot.composing
                        || o.closing
                    {
                        return Err("原生文稿尚未同步。".into());
                    }
                    Ok(())
                })?;
                resize(&window, rect)?;
                #[cfg(feature = "qa")]
                startup_window::independence::first_layout(rect);
            }
        }
        if input.action == "modal" {
            let enabled = input.enabled.unwrap_or(false);
            let rect = with_owner(|o| Ok(o.rect))?;
            let modal = input.rect.filter(|_| enabled);
            region(&window, rect, modal)?;
            with_owner(|o| {
                o.modal = modal;
                o.editor.set_modal(enabled)
            })?;
        }
        with_owner(|o| {
            if o.closing {
                return Err("文稿正在关闭。".into());
            }
            let current = o.editor.authoritative()?;
            if current.composing || current.generation != generation || sequence > current.sequence
            {
                return Err("原生文稿尚未同步。".into());
            }
            match input.action.as_str() {
                "editable" => {
                    let enabled = input.enabled.unwrap_or(false);
                    o.editor.set_editable(generation, enabled)?;
                    o.editable = enabled;
                    if enabled {
                        let first = !o.connected;
                        o.connected = true;
                        window
                            .state::<Host>()
                            .renderer_ready
                            .store(true, Ordering::Release);
                        if first {
                            #[cfg(feature = "qa")]
                            startup_window::independence::mark("edit-enabled");
                            if !o.editor.focused() {
                                focus_on_startup(&o.editor);
                            }
                        }
                    }
                }
                "replace" if input.revision.as_ref() == Some(&current.document.revision) => {
                    o.editor.replace(
                        generation,
                        sequence,
                        input.from.ok_or("替换起点无效。")?,
                        input.to.ok_or("替换终点无效。")?,
                        input.text.as_deref().ok_or("替换内容无效。")?,
                        input.selection,
                    )?;
                }
                "navigate" => {
                    if let Some(dark) = input.dark {
                        o.editor.set_theme(dark)?;
                    }
                    if let Some(view) = input.view {
                        if view.mode != current.view.mode {
                            o.editor.set_reading(
                                generation,
                                view.mode == "reading",
                                o.arrow_step,
                            )?;
                            o.editable = false;
                        }
                        o.editor.navigate(
                            generation,
                            sequence,
                            view.anchor,
                            view.page_inset.unwrap_or(0.0),
                            input.selection,
                        )?;
                        if input.enabled == Some(true) {
                            let _ = o.editor.focus();
                        }
                    }
                }
                "focus" => o.editor.focus()?,
                "undo" | "redo" => o
                    .editor
                    .undo(generation, sequence, input.action == "redo")?,
                "modal" => (),
                _ => return Err("原生操作或修订无效。".into()),
            }
            Ok(response(&o.editor.authoritative()?))
        })
    })
    .await
}

pub async fn accept_save(
    app: &AppHandle,
    sent: NativeSnapshot,
    saved: DocumentData,
) -> HostResult<DocumentData> {
    on_ui(app, move || {
        with_owner(|o| o.editor.accept_saved(&sent, &saved))?;
        Ok(saved)
    })
    .await
}
pub async fn lock_close(
    app: &AppHandle,
    request: CloseInput,
) -> HostResult<(CloseInput, Option<PageLayout>)> {
    on_ui(app, move || {
        with_owner(|o| {
            let mut request = request;
            let snap = o.editor.authoritative()?;
            if switching()
                || snap.composing
                || snap.generation != request.generation
                || snap.sequence != request.sequence
                || request.path.as_ref() != Some(&snap.document.path)
                || request.revision != snap.document.revision
                || (snap.dirty && !request.discarded)
            {
                return Err("原生输入或文稿状态已变化，请重新确认关闭。".into());
            }
            let (view, layout) = o.editor.snapshot()?;
            o.editor.set_editable(snap.generation, false)?;
            o.closing = true;
            request.view = request.view.filter(|_| !request.discarded).map(|_| view);
            Ok((request, layout))
        })
    })
    .await
}
pub async fn unlock_close(app: &AppHandle) -> HostResult<()> {
    on_ui(app, || {
        with_owner(|o| {
            o.closing = false;
            if o.editable {
                o.editor.set_editable(1, true)?;
            }
            Ok(())
        })
    })
    .await
}
