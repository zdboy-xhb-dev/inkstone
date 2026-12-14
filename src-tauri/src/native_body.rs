//! Experimental, UI-thread-only source viewport. The owner supplies a granted
//! session, a verified reading target, and the *same* full read. It must keep
//! the parent cloaked until show_page succeeds, and install its input, save and
//! close routes before set_editable(true). Never pass the HWND to a worker.
mod control;
mod edit;
mod events;
mod layout;
#[cfg(test)]
mod tests;
mod text;

pub use events::NativeEvent;
pub use text::Selection;

use crate::{
    startup_coordinator::{BodyRect, FrameKey},
    storage::{
        preview_eligible, DocumentData, DocumentPreview, DocumentViewState, PageLayout,
        VisibleLine, VisiblePage,
    },
};
use control::Control;
use layout::Row;
use serde::Serialize;
use std::{path::Path, sync::Arc};
use text::{Journal, Page};
use windows::Win32::Foundation::HWND;

const LARGE_TEXT: u64 = 1024 * 1024;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeSnapshot {
    pub generation: u32,
    pub sequence: u32,
    #[serde(serialize_with = "serialize_document")]
    pub document: Arc<DocumentData>,
    pub view: DocumentViewState,
    pub selection: Selection,
    pub dirty: bool,
    pub composing: bool,
}

impl NativeSnapshot {
    /// The Web mirror needs the complete body but JSON escaping and parsing a
    /// multi-MiB string on every synchronization delays initial input. Keep the
    /// header and raw LF UTF-8 bytes in one reply from the same immutable Arc.
    pub(crate) fn compact(self) -> Result<Vec<u8>, String> {
        let doc = self.document;
        let header = NativeSnapshot {
            document: Arc::new(DocumentData {
                markdown: String::new(),
                path: doc.path.clone(),
                name: doc.name.clone(),
                revision: doc.revision.clone(),
                encoding: doc.encoding.clone(),
                bom: doc.bom,
                encoding_guessed: doc.encoding_guessed,
                binary_base64: doc.binary_base64.clone(),
                invariant_ascii: doc.invariant_ascii.clone(),
            }),
            ..self
        };
        let mut bytes = Vec::with_capacity(1024 + doc.markdown.len());
        bytes.extend_from_slice(&[0; 4]);
        serde_json::to_writer(&mut bytes, &header).map_err(|e| e.to_string())?;
        let size = u32::try_from(bytes.len() - 4).map_err(|e| e.to_string())?;
        bytes[..4].copy_from_slice(&size.to_le_bytes());
        bytes.extend_from_slice(doc.markdown.as_bytes());
        Ok(bytes)
    }
}

fn serialize_document<S: serde::Serializer>(
    doc: &DocumentData,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    doc.serialize(serializer)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeChange {
    pub generation: u32,
    pub revision: String,
    pub sequence: u32,
    pub page_start: u64,
    pub from: u64,
    pub to: u64,
    pub text: String,
    pub selection: Selection,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeView {
    pub key: FrameKey,
    pub sequence: u32,
    pub view: DocumentViewState,
    pub selection: Selection,
    pub focused: bool,
}

struct Session {
    key: FrameKey,
    page: Page,
    path: String,
    encoding: String,
    bom: bool,
    guessed: bool,
    mode: String,
    document: Option<Arc<DocumentData>>,
    journal: Journal,
    changes: Vec<NativeChange>,
    selection: Selection,
    view: DocumentViewState,
}

impl Session {
    fn verify(&self, generation: u32) -> Result<(), String> {
        if self.key.generation != generation {
            return Err("stale native generation".into());
        }
        Ok(())
    }

    fn doc(&self) -> Result<&Arc<DocumentData>, String> {
        self.document
            .as_ref()
            .ok_or_else(|| "full native document not bound".into())
    }

    fn check_document(&self, doc: &DocumentData) -> Result<usize, String> {
        if doc.path != self.path
            || doc.binary_base64.is_some()
            || doc.encoding != self.encoding
            || doc.bom != self.bom
            || doc.encoding_guessed != self.guessed
            || !revision_valid(&doc.revision)
            || !text::valid_text(&doc.markdown)
            // A normalized UTF-8 scalar occupies at most three bytes per
            // UTF-16 unit. Avoid walking a million units on the UI thread
            // when the normalized buffer already proves the lower bound.
            || (doc.markdown.len() <= (3 * LARGE_TEXT) as usize
                && doc.markdown.encode_utf16().nth(LARGE_TEXT as usize).is_none())
        {
            return Err("native document identity, encoding or source mode changed".into());
        }
        self.page.check(&doc.markdown)
    }

    fn view_at(&self, control: &Control, row: Row) -> Result<DocumentViewState, String> {
        let at = text::byte(&self.page.text, row.start)?;
        let excerpt = self.page.text[at..].chars().take(80).collect::<String>();
        Ok(DocumentViewState {
            anchor: self.page.start + row.start,
            scroll_top: control.scroll().y.max(0) as f64 * 96.0 / control.dpi as f64,
            mode: self.mode.clone(),
            revision: self.document.as_ref().map(|doc| doc.revision.clone()),
            excerpt: (!excerpt.is_empty()).then_some(excerpt),
            page_offset: Some(self.page.start),
            page_inset: Some(row.y as f64 * 96.0 / control.dpi as f64),
            ..Default::default()
        })
    }

    fn update_view(&mut self, control: &Control) -> Result<(), String> {
        let row = control.rows(self.page.length)?[0];
        let view = self.view_at(control, row)?;
        if self.view.anchor != view.anchor
            || self.view.page_inset != view.page_inset
            || self.view.page_offset != view.page_offset
        {
            self.key.viewport = self
                .key
                .viewport
                .checked_add(1)
                .ok_or("native viewport sequence exhausted")?;
        }
        self.view = view;
        self.selection = control.selection(self.page.start, self.page.length)?;
        Ok(())
    }
}

fn revision_valid(revision: &str) -> bool {
    revision.len() == 64
        && revision
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

// Keep the editor's format capabilities separate from launch admission.
// Only this combination has passed the independent, paused-controller and
// paused-reader QA. Every other launch keeps the Web editor and its preview.
pub(crate) fn supports_startup(p: &DocumentPreview) -> bool {
    p.bom
        && p.encoding == "utf8"
        && !p.encoding_guessed
        && p.text_verified
        && Path::new(&p.path)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("txt"))
        && p.view_start.is_none()
        && p.view_anchor.is_none()
        && p.view_mode.is_none()
        && p.view_page_offset.is_none()
        && p.view_page_inset.is_none()
        && p.view_scroll_top.is_none()
        && page_mode(p, true).is_ok()
}

fn page_mode(p: &DocumentPreview, confirmed: bool) -> Result<String, String> {
    let path = Path::new(&p.path);
    let txt = path
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("txt"));
    let mode = p.view_mode.as_deref().unwrap_or("source");
    if !preview_eligible(path, p.total_bytes)
        || (mode != "source" && !(txt && mode == "reading"))
        || !matches!(p.encoding.as_str(), "utf8" | "utf16le" | "utf16be")
        || p.view_start.is_some() != p.view_anchor.is_some()
        || !crate::storage::has_document_text(&p.text)
        || p.view_start.unwrap_or(0) > p.total_bytes
        || p.text.encode_utf16().nth(64 * 1024).is_some()
        || (p.view_start.is_none() && !p.text.contains('\n'))
    {
        return Err("unsupported native document or unverified reading target".into());
    }
    // Normalized LF can consume four bytes of UTF-16 CRLF. No-BOM samples
    // cannot decide the encoding of an unread suffix. In either ambiguous
    // case callers must supply the authoritative read *before* first paint.
    let minimum = if p.encoding == "utf8" {
        3 + 3 * LARGE_TEXT
    } else {
        2 + 4 * LARGE_TEXT
    };
    if !confirmed && (!p.bom || p.encoding_guessed || p.total_bytes <= minimum) {
        return Err("native source needs full encoding and length confirmation".into());
    }
    Ok(mode.to_owned())
}

pub struct NativeBody {
    control: Control,
    session: Option<Session>,
}

impl NativeBody {
    pub fn new(parent: HWND, rect: BodyRect, dark: bool) -> Result<Self, String> {
        Ok(Self {
            control: Control::new(parent, rect, dark)?,
            session: None,
        })
    }

    /// Call before show_page, using the same preferences as the host geometry.
    pub fn configure(
        &mut self,
        face: &str,
        size: u32,
        line: u32,
        tabs: u32,
        wrap: bool,
    ) -> Result<(), String> {
        if self.session.is_some() {
            return Err("native layout already started".into());
        }
        self.control.style = control::Style {
            face: face.into(),
            size,
            line,
            tabs,
            wrap,
        };
        Ok(())
    }

    /// Only posts to this UI thread. The handler must drain on Update, route
    /// Shortcut through the host, and call advance on Boundary. The host owns
    /// the grant, draft and conflict checks and invalidates old generations.
    pub fn connect(&self, dispatch: impl Fn(u32, NativeEvent) + 'static) -> Result<(), String> {
        self.control.signals.connect(dispatch)
    }

    fn current(&self) -> Result<&Session, String> {
        self.control.live()?;
        if self.control.signals.failed_restore.get() {
            return Err("native control could not be restored, model retained".into());
        }
        self.session
            .as_ref()
            .ok_or_else(|| "native page not shown".into())
    }

    /// Host recovery after a failed control rollback. Retain the same HWND,
    /// use only the last committed Rust model, and require a fresh unlock.
    pub fn retry_restore(&mut self, generation: u32) -> Result<(), String> {
        let c = &self.control;
        let session = self.session.as_ref().ok_or("no native page to restore")?;
        session.verify(generation)?;
        if self.composing() || !c.signals.failed_restore.get() {
            return Err("native restore unavailable".into());
        }
        let page = &session.page;
        page.matches_at(&session.doc()?.markdown, page.byte_start)?;
        c.read_only(true)?;
        {
            let _guard = c.freeze()?;
            c.load(&page.text)?;
            c.select(page, session.selection)?;
        }
        c.align(
            page.local(session.view.anchor)?,
            layout::pixel(session.view.page_inset.unwrap_or(0.0), c.dpi)?,
        )?;
        c.rows(page.length)?;
        c.paint()?;
        if c.text()? != page.text || c.selection(page.start, page.length)? != session.selection {
            return Err("native restore did not preserve the committed page".into());
        }
        c.signals.failed_restore.set(false);
        c.signals.post(c.hwnd, NativeEvent::Update);
        Ok(())
    }

    pub fn show_page(&mut self, key: FrameKey, page: &VisiblePage) -> Result<bool, String> {
        self.show(key, page, None)
    }

    /// For unmarked and near-threshold text, use this instead of showing a
    /// speculative prefix. The still-read-only HWND is identical on both paths.
    pub fn show_verified(
        &mut self,
        key: FrameKey,
        page: &VisiblePage,
        document: Arc<DocumentData>,
    ) -> Result<bool, String> {
        self.show(key, page, Some(document))
    }

    fn show(
        &mut self,
        key: FrameKey,
        visible: &VisiblePage,
        document: Option<Arc<DocumentData>>,
    ) -> Result<bool, String> {
        if self.session.is_some() {
            return Err("native page already presented".into());
        }
        let p = &visible.preview;
        if !supports_startup(p) {
            return Err("native startup does not support this document or saved view".into());
        }
        let mode = page_mode(p, document.is_some())?;
        let page = Page::new(p.view_start.unwrap_or(0), p.text.clone())?;
        let local = p.view_anchor.unwrap_or(0);
        text::byte(&page.text, local)?;
        let selection = Selection::caret(page.start + local);
        let mut session = Session {
            key,
            page,
            path: p.path.clone(),
            encoding: p.encoding.clone(),
            bom: p.bom,
            guessed: p.encoding_guessed,
            mode,
            document,
            journal: Journal::default(),
            changes: Vec::new(),
            selection,
            view: DocumentViewState::default(),
        };
        if let Some(doc) = &session.document {
            session.page.byte_start = session.check_document(doc)?;
        }
        let c = &mut self.control;
        if session.mode == "reading" {
            c.style.wrap = true;
        }
        c.signals.reading.set(session.mode == "reading");
        c.signals.arrow_step.set(48);
        c.signals.line_dip.set(c.style.line);
        c.signals.generation.set(session.key.generation);
        startup_phase!("host.native_body.load.begin");
        c.set_font()?;
        c.load(&session.page.text)?;
        startup_phase!("host.native_body.load.end");
        c.select(&session.page, selection)?;
        let inset = layout::pixel(p.view_page_inset.unwrap_or(0.0), c.dpi)?;
        let adopted = visible.cache_hit
            && visible
                .layout
                .as_ref()
                .is_some_and(|l| c.try_layout(&session.page, local, inset, l).is_some());
        if !adopted {
            c.align(local, inset)?;
        }
        let rows = c.rows(session.page.length)?;
        if !rows.iter().any(|r| {
            r.start <= local && (local < r.end || (local == r.end && local == session.page.length))
        }) {
            return Err("reading target outside native viewport".into());
        }
        startup_phase!("host.native_body.layout.end");
        c.show_cloaked()?;
        c.verify_paint(&session.page, &rows)?;
        startup_phase!("host.native_body.paint.checked");
        session.view = session.view_at(c, rows[0])?;
        self.session = Some(session);
        Ok(adopted)
    }

    pub fn bind_full(
        &mut self,
        generation: u32,
        document: Arc<DocumentData>,
    ) -> Result<(), String> {
        let current = self.current()?;
        current.verify(generation)?;
        if current.document.is_some() || self.composing() {
            return Err("native model already bound or busy".into());
        }
        let byte_start = current.check_document(&document)?;
        if self.control.text()? != current.page.text {
            return Err("read-only native page changed".into());
        }
        let current = self.session.as_mut().unwrap();
        current.update_view(&self.control)?;
        current.page.byte_start = byte_start;
        current.view.revision = Some(document.revision.clone());
        current.document = Some(document);
        Ok(())
    }

    /// Only TXT has a reading mode. Leaving it never implicitly unlocks input.
    /// The host can supply its arrowScrollStep immediately after showing a page.
    pub fn set_reading(
        &mut self,
        generation: u32,
        reading: bool,
        arrow_step: u32,
    ) -> Result<(), String> {
        let current = self.current()?;
        current.verify(generation)?;
        if self.composing()
            || self.control.signals.modal.get()
            || !Path::new(&current.path)
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("txt"))
            || !(16..=240).contains(&arrow_step)
            || (reading && !self.control.style.wrap)
        {
            return Err("native reading mode unavailable".into());
        }
        self.synchronize()?;
        if reading {
            self.control.read_only(true)?;
        }
        let current = self.session.as_mut().unwrap();
        current.mode = if reading { "reading" } else { "source" }.into();
        current.view.mode.clone_from(&current.mode);
        self.control.signals.arrow_step.set(arrow_step);
        self.control.signals.reading.set(reading);
        self.control
            .signals
            .post(self.control.hwnd, NativeEvent::Update);
        Ok(())
    }

    /// Enabling is the host's acknowledgement that presentation, permission,
    /// pending-draft resolution, command routing and save/close hooks are ready.
    /// Never reload text, select, scroll, or request focus during this upgrade.
    pub fn set_editable(&mut self, generation: u32, enabled: bool) -> Result<(), String> {
        self.current()?.verify(generation)?;
        if self.composing() {
            return Err("native composition in progress".into());
        }
        self.synchronize()?;
        let c = &self.control;
        if !enabled {
            return c.read_only(true);
        }
        let current = self.current()?;
        let doc = current.doc()?;
        if !c.signals.connected() || c.signals.modal.get() || current.mode == "reading" {
            return Err("native edit route not available".into());
        }
        let page = &current.page;
        page.matches_at(&doc.markdown, page.byte_start)?;
        let rows = c.rows(page.length)?;
        let selected = c.selection(page.start, page.length)?;
        let was_focused = c.focused();
        c.read_only(false)?;
        let verified = c.rows(page.length).is_ok_and(|actual| actual == rows)
            && c.selection(page.start, page.length)
                .is_ok_and(|actual| actual == selected)
            && c.focused() == was_focused
            && c.text().is_ok_and(|actual| actual == page.text);
        if !verified {
            c.read_only(true)?;
            return Err("native edit unlock changed the viewport".into());
        }
        Ok(())
    }

    pub fn focused(&self) -> bool {
        self.control.focused()
    }
    pub fn composing(&self) -> bool {
        self.control.signals.composing.get()
    }
    pub fn focus(&self) -> Result<(), String> {
        self.current()?;
        self.control.focus()
    }

    pub fn set_modal(&mut self, enabled: bool) -> Result<(), String> {
        if self.composing() {
            return Err("native composition in progress".into());
        }
        self.synchronize()?;
        self.control.modal(enabled)
    }

    pub fn set_theme(&mut self, dark: bool) -> Result<(), String> {
        if self.composing() {
            return Err("cannot change theme during composition".into());
        }
        self.control.set_theme(dark)
    }

    pub fn resize(&mut self, rect: BodyRect) -> Result<(), String> {
        if self.composing() {
            return Err("cannot reflow during composition".into());
        }
        if self.session.is_none() {
            return self.control.resize(rect);
        }
        self.synchronize()?;
        let current = self.session.as_mut().unwrap();
        let c = &mut self.control;
        let layout = current
            .key
            .layout
            .checked_add(1)
            .ok_or("native layout exhausted")?;
        let local = current.view.anchor - current.page.start;
        let inset = current.view.page_inset.unwrap_or(0.0);
        {
            let _guard = c.freeze()?;
            c.resize(rect)?;
            c.align(local, layout::pixel(inset, c.dpi)?)?;
        }
        c.paint()?;
        current.key.layout = layout;
        current.update_view(c)?;
        c.signals.post(c.hwnd, NativeEvent::Update);
        Ok(())
    }

    /// Snapshot is read-only. A save/close caller must drain authoritative()
    /// first, and skip caching a discarded, unresolved or dirty version.
    pub fn snapshot(&self) -> Result<(DocumentViewState, Option<PageLayout>), String> {
        let current = self.current()?;
        let c = &self.control;
        if self.composing() || c.text()? != current.page.text {
            return Err("unmerged native input".into());
        }
        let rows = c.rows(current.page.length)?;
        let view = current.view_at(c, rows[0])?;
        let layout = if current.journal.dirty() {
            None
        } else {
            current
                .document
                .as_ref()
                .and_then(|doc| c.layout(&rows, &current.page, &doc.markdown))
        };
        Ok((view, layout))
    }

    /// Always re-read the live control, even when no event has been received.
    /// During composition the returned model is the last committed value;
    /// composing=true vetoes saving, closing, replacement and navigation.
    pub fn authoritative(&mut self) -> Result<NativeSnapshot, String> {
        self.synchronize()?;
        let current = self.current()?;
        Ok(NativeSnapshot {
            generation: current.key.generation,
            sequence: current.journal.sequence,
            document: current.doc()?.clone(),
            view: current.view.clone(),
            selection: current.selection,
            dirty: current.journal.dirty(),
            composing: self.composing(),
        })
    }

    /// Emit each change to main, then the final view. Dispatch after dropping
    /// the UI owner's temporary borrow. Never persist the receiving mirror.
    pub fn drain(&mut self) -> Result<(Vec<NativeChange>, NativeView), String> {
        self.synchronize()?;
        let current = self.session.as_mut().unwrap();
        let k = &current.key;
        let event = NativeView {
            key: FrameKey {
                generation: k.generation,
                viewport: k.viewport,
                layout: k.layout,
                paint: k.paint,
            },
            sequence: current.journal.sequence,
            view: current.view.clone(),
            selection: current.selection,
            focused: self.control.focused(),
        };
        Ok((std::mem::take(&mut current.changes), event))
    }
}
