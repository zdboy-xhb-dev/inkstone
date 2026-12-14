//! A watch can be armed before the application loads. A frame cannot be
//! accepted until the owner submits a target. Each observation owns its CDP
//! callbacks. Ending one observation never stops another one's frame stream.

use std::{
    io::Cursor,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, Weak,
    },
    time::Duration,
};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::json;
use tauri::WebviewWindow;
use tokio::sync::oneshot;
use webview2_com::{CallDevToolsProtocolMethodCompletedHandler, ContentLoadingEventHandler};
use windows::core::PCWSTR;

use crate::{
    startup_coordinator::{Candidate, Stage, Surface},
    startup_frame,
};

const FRAME_TIMEOUT: Duration = Duration::from_millis(550);
const MAX_PIXELS: u64 = 16 * 1024 * 1024;

// There is a single main WebView. Retain only the last requested badge's
// physical extent, never a document, screenshot, request path, or HWND.
#[derive(Clone, Copy, Default)]
struct Badge {
    generation: u32,
    paint: u32,
    rect: [i32; 4],
}

static LAST_BADGE: Mutex<Badge> = Mutex::new(Badge {
    generation: 0,
    paint: 0,
    rect: [0; 4],
});

fn previous_badge(c: &Candidate) -> Option<[i32; 4]> {
    let mut last = LAST_BADGE.lock().ok()?;
    if matches!(c.stage, Stage::Loading)
        && (c.key.generation, c.key.paint) >= (last.generation, last.paint)
    {
        let width = i32::try_from(c.rect.width).ok()?;
        let height = i32::try_from(c.rect.height).ok()?;
        *last = Badge {
            generation: c.key.generation,
            paint: c.key.paint,
            rect: [c.rect.x, c.rect.y, width, height],
        };
    }
    (matches!(c.stage, Stage::Body)
        && last.generation == c.key.generation
        && last.paint < c.key.paint
        && last.rect[2] > 0
        && last.rect[3] > 0)
        .then_some(last.rect)
}

struct Subscription {
    window: WebviewWindow,
    token: i64,
    navigation: Arc<AtomicU64>,
}

impl Drop for Subscription {
    fn drop(&mut self) {
        let token = self.token;
        let _ = self.window.with_webview(move |view| unsafe {
            if let Ok(core) = view.controller().CoreWebView2() {
                let _ = core.remove_ContentLoading(token);
            }
        });
    }
}

pub struct FrameWatch {
    subscription: oneshot::Receiver<Subscription>,
    work: Option<Weak<()>>,
}

fn still_needed(work: Option<&Weak<()>>) -> bool {
    work.is_none_or(|owner| owner.strong_count() != 0)
}

/// Subscribe only. An early screenshot of a previous document, shell, badge
/// or error screen must never satisfy a later document's receipt.
pub fn watch(window: &WebviewWindow) -> Option<FrameWatch> {
    let (registered, subscription) = oneshot::channel();
    let owner = window.clone();
    window
        .with_webview(move |view| unsafe {
            let Ok(core) = view.controller().CoreWebView2() else {
                return;
            };
            let navigation = Arc::new(AtomicU64::new(0));
            let changed = navigation.clone();
            let handler = ContentLoadingEventHandler::create(Box::new(move |_, _| {
                changed.fetch_add(1, Ordering::Release);
                Ok(())
            }));
            let mut token = 0;
            if let Err(_error) = core.add_ContentLoading(&handler, &mut token) {
                startup_phase!("host.composition.subscription.error", _error.code().0);
            } else {
                startup_phase!("host.composition.subscription.ready");
                let _ = registered.send(Subscription {
                    window: owner,
                    token,
                    navigation,
                });
            }
        })
        .ok()?;
    Some(FrameWatch {
        subscription,
        work: None,
    })
}

async fn within_deadline(
    limit: Duration,
    observe: impl std::future::Future<Output = Option<()>>,
) -> bool {
    match tokio::time::timeout(limit, observe).await {
        Ok(value) => value.is_some(),
        Err(_) => {
            startup_phase!("host.composition.timeout");
            false
        }
    }
}

fn current_document(start: u64, observed: u64, cancelled: bool) -> bool {
    !cancelled && start == observed
}

fn current_target(marker: Option<&str>, before: &Observation, after: &Observation) -> bool {
    before == after && marker.is_none_or(|key| before.frame.as_deref() == Some(key))
}

impl FrameWatch {
    pub fn for_submission(mut self, work: Weak<()>) -> Self {
        self.work = Some(work);
        self
    }

    pub async fn discard(self, _window: &WebviewWindow) {
        // Dropping a receiver before registration also drops a late subscription.
        drop(self);
    }

    /// Compatibility entry for an older renderer without candidate metadata.
    pub async fn finish(self, window: &WebviewWindow) -> bool {
        self.observe(window, None).await
    }

    pub async fn finish_recovery(self, window: &WebviewWindow) -> bool {
        // A timeout does not authorize switching to whatever happens to be on screen.
        self.observe_target(window, r#"{"stage":"recovery"}"#.to_owned(), None)
            .await
    }

    pub async fn finish_candidate(self, window: &WebviewWindow, candidate: &Candidate) -> bool {
        if !matches!(candidate.surface, Surface::Web)
            || candidate.rect.width == 0
            || candidate.rect.height == 0
        {
            return false;
        }
        self.observe(window, Some(candidate)).await
    }

    /// Native text is already visible. Check the web controls independently
    /// before the same native editor is unlocked for the first time.
    #[cfg(feature = "native-startup")]
    pub async fn finish_native_header(self, window: &WebviewWindow, name: &str) -> bool {
        let expected = json!({ "stage": "native-header", "name": name });
        self.observe_target(window, expected.to_string(), None)
            .await
    }

    /// Inspect WebView pixels before opening a modal island in the protected
    /// editor. The host rechecks its generation and modal token on UI return.
    #[cfg(feature = "native-startup")]
    pub async fn finish_modal(
        self,
        window: &WebviewWindow,
        rect: &crate::startup_coordinator::BodyRect,
    ) -> bool {
        let expected = json!({ "stage": "modal", "offset": 0,
            "rect": [rect.x, rect.y, rect.width, rect.height] });
        self.observe_target(window, expected.to_string(), None)
            .await
    }

    async fn observe(self, window: &WebviewWindow, candidate: Option<&Candidate>) -> bool {
        let expected = expected_target(candidate);
        let marker = candidate.map(|c| {
            format!(
                "{}.{}.{}.{}",
                c.key.generation, c.key.viewport, c.key.layout, c.key.paint
            )
        });
        self.observe_target(window, expected, marker).await
    }

    async fn observe_target(
        self,
        window: &WebviewWindow,
        expected: String,
        marker: Option<String>,
    ) -> bool {
        // Include the UI dispatch, subscription and both layout observations
        // in the *same* deadline. No grace period and no minimum display time.
        within_deadline(FRAME_TIMEOUT, async {
            startup_phase!("host.composition.subscription.wait");
            let subscription = self.subscription.await.ok()?;
            startup_phase!("host.composition.subscription.received");
            if subscription.window.label() != window.label() { return None; }
            let serial = subscription.navigation.load(Ordering::Acquire);
            let current = || still_needed(self.work.as_ref()) && current_document(serial, subscription.navigation.load(Ordering::Acquire), startup_frame::cancel_requested());
            // The host owns request, generation, layout and viewport arbitration.
            // A single callback pair below is dedicated to that one submission.
            for _ in 0..2 {
                if !current() { return None; }
                startup_phase!("host.composition.raf.begin");
                let before = inspect(window, &expected, true).await?;
                startup_phase!("host.composition.raf.end");
                startup_phase!("host.composition.viewport.width", before.width as i32);
                startup_phase!("host.composition.viewport.height", before.height as i32);
                if !current() || !before.valid() {
                    startup_phase!("host.composition.layout.invalid");
                    return None;
                }
                // A one-shot compositor copy has a request/response boundary.
                // Unlike Page.startScreencast it cannot return an event that was
                // queued during prewarming or consume a sibling's receipt.
                startup_phase!("host.composition.cdp.request");
                // With DWM cloaking and DirectComposition disabled a surface
                // copy can stall until *another* update. Request the WebView's
                // own view instead. Still require the full lossless viewport.
                let frame = protocol(window, "Page.captureScreenshot",
                    r#"{"format":"png","fromSurface":false,"captureBeyondViewport":false,"optimizeForSpeed":true}"#.to_owned()).await?;
                startup_phase!("host.composition.capture.bytes", frame.len() as i32);
                if !current() { return None; }
                let evidence = before.clone();
                // spawn_blocking survives a dropped JoinHandle. End obsolete
                // PNG work both on a new submission and on this watch's timeout.
                let watch_lifetime = Arc::new(());
                let observing = Arc::downgrade(&watch_lifetime);
                let owner = self.work.clone();
                let pixels = tauri::async_runtime::spawn_blocking(move || {
                    startup_phase!("host.composition.pixels.begin");
                    let result = verify_pixels(&frame, &evidence, || {
                        observing.strong_count() != 0 && still_needed(owner.as_ref())
                    });
                    startup_phase!("host.composition.pixels.end", result.as_ref().map_or(-1, |v| i32::from(v.accepted)));
                    result
                });
                let verified = pixels.await.ok()??;
                if !current() { return None; }
                startup_phase!("host.composition.layout.after.begin");
                let after = inspect(window, &expected, false).await?;
                if !current_target(marker.as_deref(), &before, &after) || !current() {
                    startup_phase!("host.composition.layout.changed");
                    return None;
                }
                startup_phase!("host.composition.layout.after.end");
                if verified.accepted {
                    #[cfg(all(windows, feature = "startup-diagnostic"))]
                    if let Some(image) = verified.trace {
                        crate::startup_trace::screencast(&image);
                    }
                    startup_phase!("host.composition.frame.accepted");
                    return Some(());
                }
                // A still-blank compositor can lag the first layout. Ask for
                // another real frame, never promote a blank by elapsed time.
            }
            None
        }).await
    }
}

fn expected_target(candidate: Option<&Candidate>) -> String {
    let Some(c) = candidate else {
        return "null".into();
    };
    let stage = match c.stage {
        Stage::Loading => "loading",
        Stage::Body => "body",
        Stage::Empty => "empty",
        Stage::Recovery => "recovery",
    };
    json!({
        "stage": stage, "rect": [c.rect.x,c.rect.y,c.rect.width,c.rect.height],
        "offset": c.view_start, "anchor": c.anchor, "badge": previous_badge(c),
        "key": [c.key.generation,c.key.viewport,c.key.layout,c.key.paint]
    })
    .to_string()
}

async fn protocol(window: &WebviewWindow, method: &'static str, params: String) -> Option<String> {
    // No COM object or raw pointer leaves the UI thread.
    let method: Vec<u16> = method.encode_utf16().chain([0]).collect();
    let (send, receive) = oneshot::channel();
    window
        .with_webview(move |view| unsafe {
            if send.is_closed() {
                return;
            }
            let Ok(core) = view.controller().CoreWebView2() else {
                return;
            };
            let params: Vec<u16> = params.encode_utf16().chain([0]).collect();
            let callback = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(
                move |status, response| {
                    startup_phase!("host.composition.cdp.callback", i32::from(status.is_ok()));
                    if let Err(_error) = status {
                        startup_phase!("host.composition.cdp.callback.error", _error.code().0);
                    } else {
                        let _ = send.send(response);
                    }
                    Ok(())
                },
            ));
            if let Err(_error) = core.CallDevToolsProtocolMethod(
                PCWSTR(method.as_ptr()),
                PCWSTR(params.as_ptr()),
                &callback,
            ) {
                startup_phase!("host.composition.cdp.dispatch.error", _error.code().0);
            }
        })
        .ok()?;
    receive.await.ok()
}

// Read-only inspection of the same elements used by startup-surface.ts. Never
// inject a visible probe or toggle the root. The only interpolated values are
// numbers and the closed set of stage names. No document text leaves the page.
const INSPECT: &str = r#"(expected => {
    const one = s => document.querySelector(s);
    const visible = el => {
        if (!el?.isConnected || !el.getClientRects().length) return false;
        if (el.checkVisibility) return el.checkVisibility({checkOpacity:true, checkVisibilityCSS:true});
        const s = getComputedStyle(el);
        return s.visibility === 'visible' && s.display !== 'none' && s.opacity !== '0';
    };
    const dpr = devicePixelRatio || 1, px = x => Math.round(x * dpr);
    const box = el => {
        const b = el.getBoundingClientRect();
        return [px(b.left), px(b.top), px(b.right) - px(b.left), px(b.bottom) - px(b.top)];
    };
    const badge = one('.document-transition__badge');
    const recovery = one('.startup-presentation-failed') || one('.startup-recovery .modal, .inkstone-bootstrap[role=alert]');
    const input = one('textarea.source-editor');
    const scroll = one('#document-scroll');
    const editor = visible(input) ? input : scroll;
    const stage = expected?.stage ?? (visible(recovery) ? 'recovery' : visible(badge) ? 'loading' : 'legacy');
    const modal = stage === 'modal' ? Array.from(document.querySelectorAll('dialog[open], [role="dialog"], .startup-recovery .modal')).filter(visible).at(-1) : null;
    let target = stage === 'modal' ? modal : stage === 'recovery' ? recovery : stage === 'loading' ? badge : editor;
    if (stage === 'native-header') {
        const title = one('.current-file-name');
        if (!visible(one('.native-source-slot')) || visible(input) || visible(badge) || title?.textContent !== expected.name) return null;
        target = visible(title) ? title : one('.exit-focus');
    }
    if (!visible(target)) return null;
    if (stage === 'modal' && !target.contains(document.activeElement)) return null;
    if (stage !== 'recovery' && stage !== 'modal' && (visible(recovery) || !document.documentElement.dataset.inkstoneReady)) return null;
    if (stage === 'loading' && !visible(badge.querySelector('.document-transition__indicator'))) return null;
    if ((stage === 'body' || stage === 'empty') && visible(badge)) return null;
    const rect = box(target), offset = Number(target.dataset.offset || 0);
    if (expected?.rect && (rect.some((v,i) => v !== expected.rect[i]) || expected.offset !== offset)) return null;
    if (stage === 'recovery') {
        const button = target.querySelector('button:not(:disabled)');
        if (!visible(button)) return null;
        const b = button.getBoundingClientRect();
        if (!button.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2))) return null;
    }
    const frame = target.dataset.inkstoneFrame ?? null;
    if (expected?.key && frame !== expected.key.join('.')) return null;
    const source = target instanceof HTMLTextAreaElement;
    const length = source ? target.textLength : 0;
    const anchor = (expected?.anchor ?? offset) - offset;
    if (source && stage === 'body' && (anchor < 0 || anchor > length || !length)) return null;
    const value = source ? target.value : target.textContent || '';
    // Match Rust char::is_whitespace and the renderer, including NEL + BOM.
    const visibleText = /[^\p{White_Space}\uFEFF]/u;
    if (source && stage === 'empty' && visibleText.test(value)) return null;
    const style = getComputedStyle(target);
    if (stage === 'body' && (style.color === 'transparent' || style.color === 'rgba(0, 0, 0, 0)')) return null;
    let hash = 2166136261;
    for (const start of [0, Math.max(0, anchor - 64), Math.max(0, value.length - 256)]) {
        const end = Math.min(value.length, start + 512);
        for (let i = start; i < end; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    }
    // An empty editor is intentionally flat. Check real shell text in addition
    // to the editor's background, never reinterpret a loading badge as empty.
    const empty = stage === 'empty' || (stage === 'legacy' && !visibleText.test(value));
    const header = visible(one('.document-header')) ? one('.document-header') : one('.exit-focus');
    let ink = empty && visible(header) ? box(header) : rect;
    let blank = null;
    // Document emptiness above follows Unicode White_Space + BOM. A nonempty
    // source can still have no ink in its current viewport, e.g. a zero-width
    // space or an unwrapped indented line. Require a real keyed text control.
    const blankSource = () => {
        if (!expected?.key || !source || !length || !target.clientHeight || !target.clientWidth) return false;
        const glyph = /[^\p{White_Space}\p{Bidi_Control}\uFEFF\u200B\u200C\u200D\u2060]/u;
        // Saved offsets and DOM ranges count UTF-16 units. Keep every layout
        // probe on scalar boundaries, even for an anchor between surrogates.
        const charStart = i => i > 0 && value.codePointAt(i - 1) > 0xffff ? i - 1 : i;
        const charEnd = start => start + (value.codePointAt(start) > 0xffff ? 2 : 1);
        if (!target.scrollTop && !target.scrollLeft && !anchor && glyph.test(value.slice(0, charEnd(0)))) return false;
        if (!glyph.test(value)) return true;
        // Use the textarea's own layout when Chromium can hit-test it. The
        // host still checks the compositor pixels before accepting the frame.
        if (document.caretPositionFromPoint && style.direction === 'ltr') {
            const b = target.getBoundingClientRect();
            const y = b.top + target.clientTop + target.clientHeight / 2;
            const x = b.left + target.clientLeft;
            const at = fraction => {
                const p = document.caretPositionFromPoint(x + target.clientWidth * fraction, y);
                return p?.offsetNode === target && p.offset <= length ? p : null;
            };
            const mid = at(0.5);
            if (mid) {
                const line = parseFloat(style.lineHeight);
                if (line >= 1 && value[mid.offset] === '\n') {
                    // Require more empty lines on each side than fit in the
                    // entire viewport. A missed hit never proves blankness.
                    const n = Math.ceil(target.clientHeight / line) + 2;
                    if (mid.offset >= n && mid.offset + n < length &&
                        !/[^\n]/.test(value.slice(mid.offset - n, mid.offset + n + 1))) return true;
                }
                const a = at(0.1), z = at(0.9);
                const l = a?.getClientRect?.(), r = z?.getClientRect?.();
                if (l?.height && r?.height && l.top === r.top && l.top >= b.top && r.bottom <= b.bottom &&
                    l.left >= x && r.right <= x + target.clientWidth && l.left < r.left && a.offset < z.offset &&
                    charStart(a.offset) === a.offset && charStart(z.offset) === z.offset &&
                    glyph.test(value.slice(a.offset, z.offset))) return false;
            }
        }
        const mirror = document.createElement('div');
        for (const prop of ['fontFamily','fontSize','fontStyle','fontWeight','fontVariant','letterSpacing',
            'lineHeight','wordSpacing','textIndent','textTransform','tabSize','whiteSpace','overflowWrap',
            'wordBreak','direction','paddingTop','paddingBottom','paddingLeft','paddingRight']) mirror.style[prop] = style[prop];
        Object.assign(mirror.style, {position:'fixed',visibility:'hidden',left:'-100000px',top:'0',
            boxSizing:'border-box',margin:'0',border:'0',width:target.clientWidth+'px',height:'auto'});
        const text = document.createTextNode(value);
        mirror.append(text);
        document.body.append(mirror);
        try {
            const range = document.createRange();
            const box = mirror.getBoundingClientRect();
            const top = box.top + target.scrollTop, left = box.left + target.scrollLeft;
            const bottom = top + target.clientHeight, right = left + target.clientWidth;
            // A restored anchor is a hint, never proof of a visible glyph.
            // Probe it first, then bisect by visual line in the same mirror.
            // Walking all preceding words using getClientRects made the last
            // page of a 108 KiB source exceed the compositor deadline.
            const runs = new RegExp(glyph.source + '+', 'gu');
            const visibleRun = run => {
                range.setStart(text, run.index);
                range.setEnd(text, run.index + run[0].length);
                for (const b of range.getClientRects()) {
                    if (b.top >= bottom) return 1;
                    if (b.bottom > top && b.left < right && b.right > left && b.width > 0) return 0;
                }
                return -1;
            };
            if (anchor > 0) {
                runs.lastIndex = charStart(Math.min(anchor, length - 1));
                const probe = runs.exec(value);
                if (probe && visibleRun(probe) === 0) return false;
            }
            let low = 0, high = length;
            while (top > box.top && low < high) {
                const mid = charStart((low + high) >>> 1), end = charEnd(mid);
                range.setStart(text, mid);
                range.setEnd(text, end);
                const bounds = range.getBoundingClientRect();
                // Some line breaks have no client rect. Fall back to the
                // proven lower bound, never skip text on an unknown result.
                if (!bounds.height) break;
                if (bounds.bottom <= top) low = end;
                else high = mid;
            }
            runs.lastIndex = low;
            for (let run; (run = runs.exec(value));) {
                const position = visibleRun(run);
                if (position >= 0) return position > 0;
            }
            return true;
        } finally { mirror.remove(); }
    };
    // Exclude gutter, footer, scrollbar and non-editor panes. A comparison
    // with the entire browser can otherwise succeed on chrome pixels alone.
    if (stage === 'body') {
        const text = source ? target : target.querySelector('.ProseMirror');
        if (visible(text)) {
            const b = text.getBoundingClientRect();
            const left = Math.max(rect[0], px(b.left + text.clientLeft));
            const top = Math.max(rect[1], px(b.top + text.clientTop));
            const right = Math.min(rect[0] + rect[2], px(b.left + text.clientLeft + text.clientWidth));
            const bottom = Math.min(rect[1] + rect[3], px(b.top + text.clientTop + text.clientHeight));
            ink = [left, top, right-left, bottom-top];
            if (blankSource()) {
                const title = visible(one('.current-file-name')) ? one('.current-file-name') : one('.exit-focus');
                if (!visible(title) || !visibleText.test(title.textContent)) return null;
                blank = ink;
                ink = box(title);
            }
        }
    }
    const state = [performance.timeOrigin, innerWidth, innerHeight, dpr, scrollX, scrollY,
        target.className, offset, value.length, hash, target.scrollLeft, target.scrollTop,
        target.scrollWidth, target.scrollHeight, style.font, style.lineHeight, style.whiteSpace,
        style.backgroundColor, style.color, document.documentElement.dataset.theme, stage];
    return { rect, ink, blank, frame, badge: expected?.badge ?? null, width:px(innerWidth), height:px(innerHeight),
        stamp: JSON.stringify(state), empty, body: stage === 'body',
        dark: document.documentElement.dataset.theme === 'dark' };
})"#;

#[derive(Deserialize, Clone, PartialEq, Eq, Debug)]
struct Observation {
    frame: Option<String>,
    rect: [i32; 4],
    ink: [i32; 4],
    blank: Option<[i32; 4]>,
    badge: Option<[i32; 4]>,
    width: u32,
    height: u32,
    stamp: String,
    empty: bool,
    body: bool,
    dark: bool,
}

impl Observation {
    fn valid(&self) -> bool {
        let inside = |[x, y, w, h]: [i32; 4]| {
            x >= 0
                && y >= 0
                && w > 0
                && h > 0
                && i64::from(x) + i64::from(w) <= i64::from(self.width) + 1
                && i64::from(y) + i64::from(h) <= i64::from(self.height) + 1
        };
        inside(self.rect)
            && inside(self.ink)
            && self
                .blank
                .is_none_or(|area| self.body && self.frame.is_some() && inside(area))
            && u64::from(self.width) * u64::from(self.height) <= MAX_PIXELS
    }
}

async fn inspect(window: &WebviewWindow, expected: &str, next: bool) -> Option<Observation> {
    let expression = if next {
        format!(
            "new Promise(resolve => requestAnimationFrame(() => resolve({INSPECT}({expected}))))"
        )
    } else {
        format!("{INSPECT}({expected})")
    };
    let params = json!({ "expression": expression, "returnByValue": true, "awaitPromise": true });
    let response = protocol(window, "Runtime.evaluate", params.to_string()).await?;
    #[derive(Deserialize)]
    struct Response {
        result: Value,
    }
    #[derive(Deserialize)]
    struct Value {
        value: Observation,
    }
    match serde_json::from_str::<Response>(&response) {
        Ok(value) => Some(value.result.value),
        Err(_) => {
            // Never trace the exception text, expression, or document.
            if response.contains("\"exceptionDetails\"") {
                startup_phase!("host.composition.script.exception");
            } else if next {
                startup_phase!("host.composition.layout.before.rejected");
            } else {
                startup_phase!("host.composition.layout.after.rejected");
            }
            None
        }
    }
}

#[derive(Deserialize)]
struct Screenshot<'a> {
    data: &'a str,
}

struct Verification {
    accepted: bool,
    #[cfg(all(windows, feature = "startup-diagnostic"))]
    trace: Option<String>,
}

// Retain the previous diagnostic trace's 480×360 upper bound. Even in
// diagnostic builds never store the full-resolution verification buffer.
#[cfg(all(windows, feature = "startup-diagnostic"))]
fn trace_image(rgb: &[u8], width: u32, height: u32) -> Option<String> {
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.write_header().ok()?.write_image_data(rgb).ok()?;
    Some(STANDARD.encode(bytes))
}

fn verify_pixels(
    frame: &str,
    target: &Observation,
    needed: impl Fn() -> bool,
) -> Option<Verification> {
    if !needed() {
        return None;
    }
    let image = serde_json::from_str::<Screenshot<'_>>(frame).ok()?;
    if image.data.len() as u64 > MAX_PIXELS * 6 {
        return None;
    }
    let png = STANDARD.decode(image.data).ok()?;
    let mut decoder = png::Decoder::new(Cursor::new(png));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut decoder = decoder.read_info().ok()?;
    let (width, height) = decoder.info().size();
    startup_phase!("host.composition.capture.width", width as i32);
    startup_phase!("host.composition.capture.height", height as i32);
    // Fractional display scaling can round the viewport origin by one pixel.
    if width.abs_diff(target.width) > 1
        || height.abs_diff(target.height) > 1
        || u64::from(width) * u64::from(height) > MAX_PIXELS
        || decoder.info().interlaced
    {
        return None;
    }
    let channels = decoder.output_color_type().0.samples();
    let mut evidence = Ink::default();
    #[cfg(all(windows, feature = "startup-diagnostic"))]
    let (stride, mut thumb) = (width.div_ceil(480).max(height.div_ceil(360)), Vec::new());
    let mut y = 0;
    while let Some(row) = decoder.next_row().ok()? {
        if y % 16 == 0 && !needed() {
            startup_phase!("host.composition.pixels.obsolete", y);
            return None;
        }
        evidence.scan(target, y, row.data(), channels);
        #[cfg(all(windows, feature = "startup-diagnostic"))]
        if crate::startup_trace::enabled() && (y as u32).is_multiple_of(stride) {
            for pixel in row.data().chunks_exact(channels).step_by(stride as usize) {
                if channels >= 3 {
                    thumb.extend_from_slice(&pixel[..3]);
                } else {
                    thumb.extend_from_slice(&[pixel[0]; 3]);
                }
            }
        }
        y += 1;
    }
    let accepted = y == height as i32 && evidence.accepted(target);
    if !accepted {
        startup_phase!("host.composition.rejected.rows", evidence.rows as i32);
        startup_phase!("host.composition.rejected.edges", evidence.edges as i32);
        startup_phase!("host.composition.rejected.opaque", evidence.opaque as i32);
        startup_phase!(
            "host.composition.rejected.dark",
            evidence.dark_pixels as i32
        );
        startup_phase!(
            "host.composition.rejected.blank",
            i32::from(evidence.blank_changed)
        );
    }
    Some(Verification {
        accepted,
        #[cfg(all(windows, feature = "startup-diagnostic"))]
        trace: if accepted && !thumb.is_empty() {
            trace_image(&thumb, width.div_ceil(stride), height.div_ceil(stride))
        } else {
            None
        },
    })
}

#[derive(Default)]
struct Ink {
    rows: usize,
    edges: usize,
    first_edge: Option<i32>,
    different_edge: bool,
    dark_pixels: usize,
    opaque: usize,
    blank_base: Option<[u8; 3]>,
    blank_line: Vec<u8>,
    blank_changed: bool,
}

impl Ink {
    fn scan(&mut self, target: &Observation, y: i32, row: &[u8], channels: usize) {
        // A confirmed empty text interval needs a painted title AND a clean
        // text area. Include the former badge area in this negative check so
        // an old loading frame or previous document cannot satisfy it.
        if let Some([x, top, width, height]) = target.blank {
            if !self.blank_changed && y > top + 1 && y < top + height - 2 {
                let left = (x + 2) as usize * channels;
                let n = width.saturating_sub(4).max(0) as usize * channels;
                let Some(area) = row.get(left..left + n) else {
                    self.blank_changed = true;
                    return;
                };
                // Compare every byte of every line. Most blank lines are
                // identical, so one fully checked line suffices as a reference.
                if self.blank_line.as_slice() != area {
                    for pixel in area.chunks_exact(channels) {
                        let rgb = if channels >= 3 {
                            [pixel[0], pixel[1], pixel[2]]
                        } else {
                            [pixel[0]; 3]
                        };
                        let base = self.blank_base.get_or_insert(rgb);
                        if (channels.is_multiple_of(2) && pixel[channels - 1] < 240)
                            || (0..3).any(|i| rgb[i].abs_diff(base[i]) >= 20)
                        {
                            self.blank_changed = true;
                            break;
                        }
                    }
                    if !self.blank_changed && self.blank_line.is_empty() {
                        self.blank_line.extend_from_slice(area);
                    }
                }
            }
        }
        let [x, top, w, h] = target.ink;
        let [bx, by, bw, bh] = target.rect;
        let check_background = y >= by && y < by + bh;
        // Edge evidence is monotonic. After it reaches the required level,
        // still decode every row and check every background sample, at the
        // original spacing, so a wrong theme or truncated image cannot pass.
        let check_ink = !self.has_ink() && y > top && y < top + h - 1;
        if !check_ink && !check_background {
            return;
        }
        let badge_interval = target.badge.and_then(|[left, top, width, height]| {
            (y >= top.saturating_sub(2) && y < top.saturating_add(height).saturating_add(2))
                .then_some(left.saturating_sub(2)..left.saturating_add(width).saturating_add(2))
        });
        let mut previous = None;
        let mut edges = 0;
        let stride = if check_ink { 1 } else { 16 };
        for (column, pixel) in row.chunks_exact(channels).enumerate().step_by(stride) {
            let column = column as i32;
            if badge_interval
                .as_ref()
                .is_some_and(|badge| badge.contains(&column))
            {
                previous = None;
                continue;
            }
            let in_ink = check_ink && column > x + 1 && column < x + w - 2;
            let background =
                check_background && column >= bx && column < bx + bw && column % 16 == 0;
            if !in_ink && !background {
                continue;
            }
            if channels.is_multiple_of(2) && pixel[channels - 1] < 240 {
                continue;
            }
            let level = if channels >= 3 {
                (u16::from(pixel[0]) * 54 + u16::from(pixel[1]) * 183 + u16::from(pixel[2]) * 19)
                    / 256
            } else {
                u16::from(pixel[0])
            };
            if background {
                self.opaque += 1;
                self.dark_pixels += usize::from(level < 128);
            }
            if in_ink {
                if previous.is_some_and(|last| level.abs_diff(last) >= 20) {
                    edges += 1;
                    let initial = self.first_edge.get_or_insert(column);
                    self.different_edge |= *initial != column;
                }
                previous = Some(level);
            }
        }
        if edges >= 2 {
            self.rows += 1;
        }
        self.edges += edges;
    }

    fn has_ink(&self) -> bool {
        self.rows >= 2 && self.edges >= 4 && self.different_edge
    }

    fn accepted(&self, target: &Observation) -> bool {
        // Ignore flat fills, single separator lines and the wrong theme. Badge
        // exclusion and content identity are checked separately by inspect().
        // Count actual pixels independently of the request. Compare against
        // the theme being acknowledged, even if it changed after capture.
        let matching = if target.dark {
            self.dark_pixels
        } else {
            self.opaque - self.dark_pixels
        };
        self.has_ink()
            && (target.blank.is_none() || (self.blank_base.is_some() && !self.blank_changed))
            && (!(target.body || target.empty) || (self.opaque > 0 && matching * 2 >= self.opaque))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn body() -> Observation {
        Observation {
            frame: Some("1.2.3.4".into()),
            rect: [16, 4, 40, 20],
            ink: [16, 4, 40, 20],
            blank: None,
            badge: None,
            width: 64,
            height: 28,
            stamp: String::new(),
            empty: false,
            body: true,
            dark: false,
        }
    }

    #[test]
    fn same_rectangle_still_requires_the_current_generation_viewport_layout_and_paint() {
        let before = body();
        assert!(current_target(Some("1.2.3.4"), &before, &before));
        for changed in ["2.2.3.4", "1.3.3.4", "1.2.4.4", "1.2.3.5"] {
            let mut after = before.clone();
            after.frame = Some(changed.to_string());
            assert!(!current_target(Some(changed), &before, &before));
            assert!(!current_target(Some("1.2.3.4"), &before, &after));
            assert!(current_target(Some(changed), &after, &after));
        }
        let mut after = before.clone();
        after.stamp = "different document or scroll".into();
        assert!(!current_target(Some("1.2.3.4"), &before, &after));
        after.frame = None;
        assert!(!current_target(Some("1.2.3.4"), &after, &after));
    }

    #[test]
    fn cancellation_and_reload_reject_a_late_copy() {
        assert!(current_document(3, 3, false));
        assert!(!current_document(3, 4, false));
        assert!(!current_document(3, 3, true));
        assert!(!current_document(3, 4, true));
    }

    #[test]
    fn timeout_drops_the_waiter_without_consuming_the_next_receipt() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        runtime.block_on(async {
            let (late, receiver) = oneshot::channel::<()>();
            assert!(!within_deadline(Duration::ZERO, async { receiver.await.ok() }).await);
            assert!(late.send(()).is_err());
            assert!(within_deadline(FRAME_TIMEOUT, async { Some(()) }).await);
        });
    }

    #[test]
    fn superseded_png_work_stops_even_if_early_rows_already_have_ink() {
        let mut bytes = Vec::new();
        let mut pixels = vec![248u8; 64 * 28];
        for y in 7..11 {
            pixels[y * 64 + 20..y * 64 + 24].fill(12);
        }
        png::Encoder::new(&mut bytes, 64, 28)
            .write_header()
            .unwrap()
            .write_image_data(&pixels)
            .unwrap();
        let frame = json!({"data": STANDARD.encode(bytes)}).to_string();
        assert!(verify_pixels(&frame, &body(), || true).unwrap().accepted);
        let calls = std::cell::Cell::new(0);
        let obsolete = verify_pixels(&frame, &body(), || {
            calls.set(calls.get() + 1);
            calls.get() < 3
        });
        assert_eq!(calls.get(), 3);
        assert!(obsolete.is_none());
    }

    #[test]
    fn toolbar_and_flat_body_do_not_prove_document_paint() {
        let target = body();
        let mut ink = Ink::default();
        for y in 0..28 {
            let mut row = [248u8; 64];
            if y < 4 {
                row[22..26].fill(20);
            }
            row[..10].fill(0);
            ink.scan(&target, y, &row, 1);
        }
        assert!(!ink.accepted(&target));
    }

    #[test]
    fn verified_blank_viewport_requires_title_and_rejects_stale_page_badge_or_wrong_theme() {
        let mut expected = body();
        expected.blank = Some(expected.rect);
        expected.ink = [2, 0, 12, 8];
        expected.badge = Some([25, 7, 20, 10]);
        let evidence = |title: bool, page: bool, badge: bool, dark: bool| {
            let mut ink = Ink::default();
            for y in 0..28 {
                let mut row = [if dark { 20u8 } else { 248 }; 64];
                let fg = if dark { 248 } else { 20 };
                if title && y < 6 {
                    row[6..9].fill(fg);
                }
                if badge && (9..13).contains(&y) {
                    row[30..35].fill(fg);
                }
                if page && (9..13).contains(&y) {
                    row[19..22].fill(fg);
                }
                ink.scan(&expected, y, &row, 1);
            }
            ink
        };
        assert!(expected.valid());
        assert!(evidence(true, false, false, false).accepted(&expected));
        assert!(!evidence(false, false, false, false).accepted(&expected));
        assert!(!evidence(true, true, false, false).accepted(&expected));
        assert!(!evidence(true, false, true, false).accepted(&expected));
        let dark = evidence(true, false, false, true);
        assert!(!dark.accepted(&expected));
        expected.dark = true;
        assert!(dark.accepted(&expected));
        expected.frame = None;
        assert!(!expected.valid());
    }

    #[test]
    fn a_single_late_non_green_channel_or_alpha_change_invalidates_repeated_blank_rows() {
        let mut target = body();
        target.blank = Some(target.rect);
        target.ink = [2, 0, 12, 8];
        for channel in [None, Some(0), Some(1), Some(2), Some(3)] {
            let mut evidence = Ink::default();
            for y in 0..28 {
                let mut row = [248u8; 64 * 4];
                if y < 6 {
                    row[6 * 4..9 * 4].fill(20);
                    for x in 6..9 {
                        row[x * 4 + 3] = 255;
                    }
                }
                if let Some(c) = channel.filter(|_| y == 21) {
                    row[53 * 4 + c] = 15;
                }
                evidence.scan(&target, y, &row, 4);
            }
            assert_eq!(evidence.accepted(&target), channel.is_none());
        }
    }

    #[test]
    fn a_late_badge_alone_cannot_prove_body_paint() {
        let mut target = body();
        target.badge = Some([25, 7, 20, 10]);
        let mut ink = Ink::default();
        for y in 0..28 {
            let mut row = [248u8; 64];
            if (7..17).contains(&y) {
                row[25..28].fill(20);
                row[36..38].fill(20);
                row[42..45].fill(20);
            }
            ink.scan(&target, y, &row, 1);
        }
        assert!(!ink.accepted(&target));
    }

    #[test]
    fn ink_must_be_inside_the_current_rect_with_matching_background() {
        let mut target = body();
        let mut ink = Ink::default();
        for y in 0..28 {
            let mut row = [248u8; 64];
            if (8..16).contains(&y) {
                row[22..26].fill(20);
            }
            ink.scan(&target, y, &row, 1);
        }
        assert!(ink.accepted(&target));
        target.dark = true;
        assert!(!ink.accepted(&target));
        target.rect[0] = i32::MAX;
        assert!(!target.valid());
    }
}
