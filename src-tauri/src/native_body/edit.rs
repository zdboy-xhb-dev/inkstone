use super::{
    control::Control,
    layout, revision_valid,
    text::{self, Edit, Operation, Page, Selection},
    DocumentData, NativeBody, NativeChange, NativeEvent, NativeSnapshot, Session,
};
use std::sync::Arc;

impl Session {
    fn commit(&mut self, edit: Edit, op: Operation, page: Page) {
        let change = NativeChange {
            generation: self.key.generation,
            revision: self.document.as_ref().unwrap().revision.clone(),
            sequence: self.journal.sequence + 1,
            page_start: self.page.start,
            from: edit.from,
            to: edit.end(),
            text: edit.new.clone(),
            selection: edit.after,
        };
        self.changes.push(change);
        self.page = page;
        self.selection = edit.after;
        self.journal.commit(edit, op);
    }
}

/// Freeze only while replacing a bounded page in the existing HWND. Restore
/// the last verified page and its direction/anchor on a failed load. The full
/// model is committed only if the entire visible operation succeeded.
fn install(
    c: &Control,
    current: &Session,
    next: &Page,
    selection: Selection,
    anchor: u64,
    y: i32,
) -> Result<(), String> {
    let local = next.local(anchor)?;
    next.local(selection.anchor)?;
    next.local(selection.head)?;
    let replace = next.text != current.page.text;
    let result = (|| {
        {
            let _guard = c.freeze()?;
            if replace {
                c.load(&next.text)?;
            }
            c.select(next, selection)?;
        }
        // TOM defers rebuilding the line table until Unfreeze. Align and
        // verify synchronously before returning to the window message loop.
        c.align(local, y)?;
        if !c.rows(next.length)?.iter().any(|row| {
            row.start <= local && (local < row.end || (local == row.end && local == next.length))
        }) {
            return Err("native navigation missed requested line".into());
        }
        Ok(())
    })();
    if result.is_err() {
        let restore = || -> Result<(), String> {
            {
                let _guard = c.freeze()?;
                if replace {
                    c.load(&current.page.text)?;
                }
                c.select(&current.page, current.selection)?;
            }
            c.align(
                current.page.local(current.view.anchor)?,
                layout::pixel(current.view.page_inset.unwrap_or(0.0), c.dpi)?,
            )?;
            c.rows(current.page.length)?;
            Ok(())
        };
        if restore().is_err() {
            // An unverified, partly restored control must never become the
            // document just because the next action is Save or Close.
            c.signals.failed_restore.set(true);
            let _ = c.read_only(true);
            return Err("cannot restore native text, save and close blocked".into());
        }
    }
    result
}

impl NativeBody {
    /// The authoritative save barrier. No event counter or WebView mirror can
    /// prove that the final WM_CHAR/IME result has already been delivered.
    pub(super) fn synchronize(&mut self) -> Result<(), String> {
        self.current()?;
        if self.composing() {
            return Ok(());
        }
        let current = self.session.as_mut().unwrap();
        let c = &self.control;
        let actual = c.text()?;
        if actual != current.page.text {
            if !c.signals.editable.get() || c.signals.modal.get() {
                return Err("unexpected mutation of read-only native page".into());
            }
            current.journal.can_commit()?;
            let mut updated = Page::new(current.page.start, actual)?;
            updated.byte_start = current.page.byte_start;
            let after = c.selection(updated.start, updated.length)?;
            updated.local(after.anchor)?;
            updated.local(after.head)?;
            let edit = Edit::capture(&current.page, &updated.text, current.selection, after);
            let full = &current.doc()?.markdown;
            current.page.matches_at(full, current.page.byte_start)?;
            let range = edit.bytes(full, &current.page)?;
            Arc::make_mut(current.document.as_mut().unwrap())
                .markdown
                .replace_range(range, &edit.new);
            current.commit(edit, Operation::New, updated);
        }
        current.update_view(c)
    }

    fn check_command(&mut self, generation: u32, sequence: u32, write: bool) -> Result<(), String> {
        self.current()?.verify(generation)?;
        if self.composing() || self.control.signals.modal.get() {
            return Err("native input busy".into());
        }
        self.synchronize()?;
        let current = self.current()?;
        if current.journal.sequence != sequence {
            return Err("stale native sequence".into());
        }
        if write {
            current.doc()?;
            if !self.control.signals.editable.get() {
                return Err("native document is read only".into());
            }
            current.journal.can_commit()?;
        }
        Ok(())
    }

    /// Host-side replacement, paste, and document-wide undo all take this path.
    /// The transaction never mutates any Arc held by a concurrent disk save.
    fn apply(&mut self, edit: Edit, op: Operation) -> Result<(), String> {
        let current = self.session.as_mut().unwrap();
        let c = &self.control;
        let range = edit.bytes(&current.doc()?.markdown, &current.page)?;
        let start = range.start;
        Arc::make_mut(current.document.as_mut().unwrap())
            .markdown
            .replace_range(range, &edit.new);
        let pending = (|| {
            let page = Page::around(&current.doc()?.markdown, edit.after)?;
            let same_view = current.view.anchor <= edit.from
                && edit.after.head >= current.view.anchor
                && page.local(current.view.anchor).is_ok();
            let (anchor, y) = if same_view {
                (
                    current.view.anchor,
                    layout::pixel(current.view.page_inset.unwrap_or(0.0), c.dpi)?,
                )
            } else {
                (edit.after.head, 0)
            };
            install(c, current, &page, edit.after, anchor, y)?;
            Ok::<_, String>(page)
        })();
        let next = match pending {
            Ok(page) => page,
            Err(error) => {
                Arc::make_mut(current.document.as_mut().unwrap())
                    .markdown
                    .replace_range(start..start + edit.new.len(), &edit.old);
                return Err(error);
            }
        };
        current.commit(edit, op, next);
        c.signals.post(c.hwnd, NativeEvent::Update);
        current.update_view(c)?;
        c.paint()
    }

    pub fn replace(
        &mut self,
        generation: u32,
        sequence: u32,
        from: u64,
        to: u64,
        text: &str,
        selection: Option<Selection>,
    ) -> Result<(), String> {
        self.check_command(generation, sequence, true)?;
        let current = self.current()?;
        let full = &current.doc()?.markdown;
        let start = text::byte(full, from)?;
        let end = start
            + text::byte(
                &full[start..],
                to.checked_sub(from).ok_or("reversed native edit")?,
            )?;
        let new = text.replace("\r\n", "\n").replace('\r', "\n");
        if !text::valid_text(&new) || new.len() > 50 * 1024 * 1024 {
            return Err("invalid replacement text".into());
        }
        let after = selection.unwrap_or_else(|| Selection::caret(from + text::units(&new)));
        let edit = Edit {
            from,
            old: full[start..end].to_owned(),
            new,
            before: current.selection,
            after,
        };
        self.apply(edit, Operation::New)
    }

    pub fn undo(&mut self, generation: u32, sequence: u32, redo: bool) -> Result<(), String> {
        self.check_command(generation, sequence, true)?;
        let op = if redo {
            Operation::Redo
        } else {
            Operation::Undo
        };
        if let Some(edit) = self.current()?.journal.replay(op) {
            self.apply(edit, op)?;
        }
        Ok(())
    }

    /// A scroll-only request preserves the selection while it fits the active
    /// page; an explicit selection may be reversed. Never claim unbound bytes.
    pub fn navigate(
        &mut self,
        generation: u32,
        sequence: u32,
        anchor: u64,
        inset: f64,
        selection: Option<Selection>,
    ) -> Result<(), String> {
        self.check_command(generation, sequence, false)?;
        let current = self.session.as_mut().unwrap();
        let c = &self.control;
        let y = layout::pixel(inset, c.dpi)?;
        let mut selected = selection.unwrap_or(current.selection);
        let contains =
            |p: &Page, s: Selection| p.local(s.anchor).is_ok() && p.local(s.head).is_ok();
        if current.page.local(anchor).is_ok() && contains(&current.page, selected) {
            install(c, current, &current.page, selected, anchor, y)?;
        } else {
            let range = selection.unwrap_or(Selection::caret(anchor)).range();
            let page = Page::around(
                &current.doc()?.markdown,
                Selection {
                    anchor: anchor.min(range.start),
                    head: anchor.max(range.end),
                },
            )?;
            if selection.is_none() && !contains(&page, selected) {
                selected = Selection::caret(anchor);
            }
            install(c, current, &page, selected, anchor, y)?;
            current.page = page;
        }
        current.update_view(c)?;
        c.signals.post(c.hwnd, NativeEvent::Update);
        c.paint()
    }

    pub fn advance(&mut self, generation: u32, direction: i8) -> Result<(), String> {
        self.current()?.verify(generation)?;
        if self.composing() || self.control.signals.modal.get() {
            return Ok(());
        }
        self.synchronize()?;
        let current = self.current()?;
        let Some(doc) = current.document.as_ref() else {
            return Ok(());
        };
        let page = &current.page;
        let rows = self.control.rows(page.length)?;
        let (at, inset) = if direction < 0 && page.start > 0 && rows[0].start == 0 {
            // Pages begin just after LF, so the preceding UTF-16 unit is safe.
            (
                page.start - 1,
                (self.control.rect.height as f64 * 48.0 / self.control.dpi as f64).min(500.0),
            )
        } else if direction > 0
            && page.byte_start + page.text.len() < doc.markdown.len()
            && rows.last().is_some_and(|r| r.end == page.length)
        {
            (page.end(), 0.0)
        } else {
            return Ok(());
        };
        let selected = if current.selection.anchor != current.selection.head {
            current.selection
        } else {
            Selection::caret(at)
        };
        let range = selected.range();
        let next = Page::around(
            &doc.markdown,
            Selection {
                anchor: range.start.min(at),
                head: range.end.max(at),
            },
        )?;
        let y = layout::pixel(inset, self.control.dpi)?;
        install(&self.control, current, &next, selected, at, y)?;
        let current = self.session.as_mut().unwrap();
        current.page = next;
        current.update_view(&self.control)?;
        self.control
            .signals
            .post(self.control.hwnd, NativeEvent::Update);
        self.control.paint()
    }

    /// `saved` must be the result of storage.save_file using `sent`'s exact
    /// revision and text. No disk or draft writes are performed by this module.
    pub fn accept_saved(
        &mut self,
        sent: &NativeSnapshot,
        saved: &DocumentData,
    ) -> Result<(), String> {
        self.current()?.verify(sent.generation)?;
        self.synchronize()?;
        let current = self.session.as_mut().unwrap();
        let base = current.doc()?;
        if sent.composing
            || sent.sequence > current.journal.sequence
            || base.revision != sent.document.revision
            || base.path != sent.document.path
            || saved.markdown != sent.document.markdown
            || saved.binary_base64.is_some()
            || !revision_valid(&saved.revision)
        {
            return Err("native save result does not match the submitted revision".into());
        }
        let doc = Arc::make_mut(current.document.as_mut().unwrap());
        doc.path.clone_from(&saved.path);
        doc.name.clone_from(&saved.name);
        doc.revision.clone_from(&saved.revision);
        doc.encoding.clone_from(&saved.encoding);
        doc.bom = saved.bom;
        doc.encoding_guessed = saved.encoding_guessed;
        current.path.clone_from(&saved.path);
        current.view.revision = Some(saved.revision.clone());
        current.journal.saved(sent.sequence);
        self.control
            .signals
            .post(self.control.hwnd, NativeEvent::Update);
        Ok(())
    }

    /// `false` means unrelated command/focus. A rejected native command is
    /// still consumed so a stale browser selection can never receive it.
    pub fn edit_command(&mut self, id: &str) -> bool {
        self.try_edit_command(id).unwrap_or(true)
    }

    pub fn try_edit_command(&mut self, id: &str) -> Result<bool, String> {
        if !self.focused() || self.control.signals.modal.get() {
            return Ok(false);
        }
        if self.composing() {
            return Err("native composition in progress".into());
        }
        self.synchronize()?;
        let current = self.current()?;
        let generation = current.key.generation;
        let sequence = current.journal.sequence;
        match id {
            "copy" | "copy-markdown" => self.control.clipboard(false),
            "delete-selection" => {
                let range = current.selection.range();
                if !range.is_empty() {
                    self.replace(generation, sequence, range.start, range.end, "", None)?;
                }
            }
            "cut" => {
                self.check_command(generation, sequence, true)?;
                self.control.clipboard(true);
                self.synchronize()?;
            }
            "paste" | "paste-plain" => {
                self.check_command(generation, sequence, true)?;
                let range = self.current()?.selection.range();
                // Rich Edit's WM_PASTE silently clips at its per-page limit.
                // Parse clipboard text only on a user paste command instead.
                let value = arboard::Clipboard::new()
                    .and_then(|mut cb| cb.get_text())
                    .map_err(|e| e.to_string())?;
                self.replace(generation, sequence, range.start, range.end, &value, None)?;
            }
            "undo" | "redo" => self.undo(generation, sequence, id == "redo")?,
            "select-all" => self.control.select(
                &current.page,
                Selection {
                    anchor: current.page.start,
                    head: current.page.end(),
                },
            )?,
            "jump-top" | "jump-bottom" => {
                let pos = if id == "jump-top" {
                    0
                } else {
                    text::units(&current.doc()?.markdown)
                };
                self.navigate(generation, sequence, pos, 0.0, Some(Selection::caret(pos)))?;
            }
            _ => return Ok(false),
        }
        self.control
            .signals
            .post(self.control.hwnd, NativeEvent::Update);
        Ok(true)
    }
}
