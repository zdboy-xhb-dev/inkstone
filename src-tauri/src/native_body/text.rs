//! Offsets exchanged with the host count UTF-16 units after LF normalization.
//! Rich Edit 4.1 uses a single CR for a paragraph; never request GT_USECRLF.
use std::ops::Range;

pub(super) const PAGE: usize = 60_000;
pub(super) const CONTROL_LIMIT: usize = 256 * 1024;
const HISTORY_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    pub anchor: u64,
    pub head: u64,
}

impl Selection {
    pub(super) fn caret(at: u64) -> Self {
        Self {
            anchor: at,
            head: at,
        }
    }

    pub(super) fn range(self) -> Range<u64> {
        self.anchor.min(self.head)..self.anchor.max(self.head)
    }
}

pub(super) fn units(text: &str) -> u64 {
    text.encode_utf16().count() as u64
}

const POSITION_BLOCK: u16 = 4096;

/// Strict: a point between surrogate halves or past EOF is not a position.
pub(super) fn byte(text: &str, mut at: u64) -> Result<usize, String> {
    if at <= text.len() as u64 {
        let mut rest = text;
        // A complete UTF-8 prefix has at most one UTF-16 unit per byte.
        // Only skip blocks guaranteed to end at or before the target.
        while at >= POSITION_BLOCK as u64 && rest.len() >= POSITION_BLOCK as usize {
            let (prefix, tail) = rest.split_at(rest.floor_char_boundary(POSITION_BLOCK as usize));
            // Count leading bytes, plus one extra unit for each four-byte scalar.
            let width: u16 = prefix
                .bytes()
                .map(|b| u16::from(b & 0xc0 != 0x80) + u16::from(b >= 0xf0))
                .sum();
            at -= u64::from(width);
            rest = tail;
        }
        let base = text.len() - rest.len();
        for (i, ch) in rest.char_indices() {
            if at == 0 {
                return Ok(base + i);
            }
            at = at
                .checked_sub(ch.len_utf16() as u64)
                .ok_or("split surrogate")?;
        }
        if at == 0 {
            return Ok(text.len());
        }
    }
    Err("position outside document".into())
}

pub(super) fn valid_text(text: &str) -> bool {
    // Fast byte searches for these ASCII delimiters are exact on UTF-8.
    !text.contains('\0') && !text.contains('\r')
}

pub(super) fn from_control(s: &[u16]) -> Result<String, String> {
    let raw = String::from_utf16(s).map_err(|_| "unpaired surrogate in Rich Edit")?;
    if raw.contains(['\n', '\0']) {
        return Err("unexpected Rich Edit paragraph encoding".into());
    }
    Ok(raw.replace('\r', "\n"))
}

pub(super) fn to_control(text: &str) -> Vec<u16> {
    text.encode_utf16()
        .map(|c| if c == 10 { 13 } else { c })
        .chain([0])
        .collect()
}

#[derive(Clone, Debug)]
pub(super) struct Page {
    pub start: u64,
    pub text: String,
    pub length: u64,
    /// Valid only after the exact slice has been matched to the full read.
    pub byte_start: usize,
}

impl Page {
    pub(super) fn new(start: u64, text: String) -> Result<Self, String> {
        let length = units(&text);
        if !valid_text(&text)
            || length > CONTROL_LIMIT as u64
            || start.checked_add(length).is_none()
        {
            return Err("invalid native page".into());
        }
        Ok(Self {
            start,
            text,
            length,
            byte_start: 0,
        })
    }

    pub(super) fn end(&self) -> u64 {
        self.start + self.length
    }

    pub(super) fn local(&self, offset: u64) -> Result<u64, String> {
        let at = offset
            .checked_sub(self.start)
            .ok_or("position before page")?;
        byte(&self.text, at)?;
        Ok(at)
    }

    pub(super) fn check(&self, full: &str) -> Result<usize, String> {
        let from = byte(full, self.start)?;
        self.matches_at(full, from)?;
        if from != 0 && !full[..from].ends_with('\n') {
            return Err("missing line start before native page".into());
        }
        Ok(from)
    }

    pub(super) fn matches_at(&self, full: &str, from: usize) -> Result<(), String> {
        if !full.get(from..).is_some_and(|s| s.starts_with(&self.text)) {
            return Err("native page does not match the full read".into());
        }
        Ok(())
    }

    /// Keep complete leading paragraphs. A very long line may need more than
    /// PAGE units of context. If it exceeds our cap, keep the last good view.
    pub(super) fn around(full: &str, selection: Selection) -> Result<Self, String> {
        let range = selection.range();
        if range.end - range.start > (CONTROL_LIMIT - 4096) as u64 {
            return Err("selection exceeds native page".into());
        }
        let lo = byte(full, range.start)?;
        let hi = lo + byte(&full[lo..], range.end - range.start)?;
        let mut before = lo;
        let mut n = 0;
        for ch in full[..lo].chars().rev() {
            if n >= PAGE / 4 && ch == '\n' {
                break;
            }
            n += ch.len_utf16();
            if n >= CONTROL_LIMIT / 2 {
                return Err("cannot prove line wrapping in a bounded page".into());
            }
            before -= ch.len_utf8();
        }
        let mut end = hi;
        n += (range.end - range.start) as usize;
        for ch in full[hi..].chars() {
            if n >= PAGE && end > hi && full[..end].ends_with('\n') {
                break;
            }
            n += ch.len_utf16();
            if n >= CONTROL_LIMIT - 4096 {
                return Err("paragraph or selection exceeds native page".into());
            }
            end += ch.len_utf8();
        }
        let start = range.start - units(&full[before..lo]);
        let mut page = Self::new(start, full[before..end].to_owned())?;
        page.byte_start = before;
        Ok(page)
    }
}

#[derive(Debug, Clone)]
pub(super) struct Edit {
    pub from: u64,
    pub old: String,
    pub new: String,
    pub before: Selection,
    pub after: Selection,
}

impl Edit {
    pub(super) fn end(&self) -> u64 {
        self.from + units(&self.old)
    }

    pub(super) fn inverse(&self) -> Self {
        Self {
            from: self.from,
            old: self.new.clone(),
            new: self.old.clone(),
            before: self.after,
            after: self.before,
        }
    }

    /// The whole control is bounded. Diff scalars, not bytes or surrogate halves.
    pub(super) fn capture(page: &Page, updated: &str, before: Selection, after: Selection) -> Self {
        let old = &page.text;
        // A longest-common-prefix diff alone moves edits through a run of
        // identical characters. Prefer the actual selected range/caret when
        // both surrounding spans prove the replacement.
        if after.anchor == after.head {
            let from = before.range().start.min(after.head);
            if let (Some(start), Some(next)) = (
                from.checked_sub(page.start)
                    .and_then(|at| byte(old, at).ok()),
                after
                    .head
                    .checked_sub(page.start)
                    .and_then(|at| byte(updated, at).ok()),
            ) {
                let suffix = &updated[next..];
                let last = before
                    .range()
                    .end
                    .checked_sub(page.start)
                    .and_then(|at| byte(old, at).ok());
                if next >= start
                    && (last == old.len().checked_sub(suffix.len()) || before == after)
                    && old[start..].ends_with(suffix)
                    && updated.starts_with(&old[..start])
                {
                    return Self {
                        from,
                        old: old[start..old.len() - suffix.len()].into(),
                        new: updated[start..next].into(),
                        before,
                        after,
                    };
                }
            }
        }
        let prefix: usize = old
            .chars()
            .zip(updated.chars())
            .take_while(|(a, b)| a == b)
            .map(|(c, _)| c.len_utf8())
            .sum();
        let suffix: usize = old[prefix..]
            .chars()
            .rev()
            .zip(updated[prefix..].chars().rev())
            .take_while(|(a, b)| a == b)
            .map(|(c, _)| c.len_utf8())
            .sum();
        Self {
            from: page.start + units(&old[..prefix]),
            old: old[prefix..old.len() - suffix].to_owned(),
            new: updated[prefix..updated.len() - suffix].to_owned(),
            before,
            after,
        }
    }

    /// Check the exact prior text before replaying an edit. The current page's
    /// byte base avoids scanning megabytes of prefix on each ordinary keystroke.
    pub(super) fn bytes(&self, full: &str, page: &Page) -> Result<Range<usize>, String> {
        let from = if (page.start..=page.end()).contains(&self.from) {
            page.byte_start + byte(&page.text, self.from - page.start)?
        } else {
            byte(full, self.from)?
        };
        let end = from
            .checked_add(self.old.len())
            .ok_or("invalid replacement")?;
        if full.get(from..end) != Some(self.old.as_str()) || !valid_text(&self.new) {
            return Err("stale or invalid replacement".into());
        }
        Ok(from..end)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Operation {
    New,
    Undo,
    Redo,
}

struct Entry {
    edit: Edit,
    before: u32,
    after: u32,
}

/// Content identity and event sequence differ. Undo can reach the saved
/// identity, but it is still a new event that invalidates in-flight commands.
#[derive(Default)]
pub(super) struct Journal {
    undo: std::collections::VecDeque<Entry>,
    redo: Vec<Entry>,
    bytes: usize,
    current: u32,
    saved: u32,
    pub sequence: u32,
}

impl Journal {
    pub(super) fn dirty(&self) -> bool {
        self.current != self.saved
    }

    pub(super) fn saved(&mut self, sequence: u32) {
        // Even a user edit that restores identical text during a save must
        // leave the new sequence dirty until the host has acknowledged it.
        self.saved = if self.sequence == sequence {
            self.current
        } else {
            u32::MAX
        };
    }

    pub(super) fn replay(&self, op: Operation) -> Option<Edit> {
        match op {
            Operation::New => None,
            Operation::Undo => self.undo.back().map(|e| e.edit.inverse()),
            Operation::Redo => self.redo.last().map(|e| e.edit.clone()),
        }
    }

    pub(super) fn can_commit(&self) -> Result<(), String> {
        if self.sequence >= u32::MAX - 1 {
            Err("native sequence exhausted".into())
        } else {
            Ok(())
        }
    }

    // Called only after the control and model both accepted the replacement.
    pub(super) fn commit(&mut self, edit: Edit, op: Operation) {
        self.sequence += 1;
        match op {
            Operation::New => {
                for removed in self.redo.drain(..) {
                    self.bytes -= removed.edit.old.len() + removed.edit.new.len();
                }
                self.bytes += edit.new.len() + edit.old.len();
                self.undo.push_back(Entry {
                    edit,
                    before: self.current,
                    after: self.sequence,
                });
                self.current = self.sequence;
                while self.undo.len() > 1 && (self.bytes > HISTORY_BYTES || self.undo.len() > 1024)
                {
                    let removed = self.undo.pop_front().unwrap();
                    self.bytes -= removed.edit.old.len() + removed.edit.new.len();
                }
            }
            Operation::Undo => {
                let entry = self
                    .undo
                    .pop_back()
                    .expect("undo was checked before replay");
                self.current = entry.before;
                self.redo.push(entry);
            }
            Operation::Redo => {
                let entry = self.redo.pop().expect("redo was checked before replay");
                self.current = entry.after;
                self.undo.push_back(entry);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{byte, POSITION_BLOCK};

    #[test]
    fn utf16_positions_around_a_four_byte_scalar_at_the_block_boundary() {
        for gap in 0..=3 {
            let n = POSITION_BLOCK as usize - gap;
            let text = format!("{}🧭尾", "a".repeat(n));
            let at = n as u64;
            assert_eq!(byte(&text, at).unwrap(), n);
            assert_eq!(byte(&text, at + 1).unwrap_err(), "split surrogate");
            assert_eq!(byte(&text, at + 2).unwrap(), n + 4);
            assert_eq!(byte(&text, at + 3).unwrap(), text.len());
        }
    }

    #[test]
    fn utf16_position_after_mixed_blocks_keeps_distinct_errors() {
        let prefix = "é雪🧭\n".repeat(POSITION_BLOCK as usize);
        let at = prefix.encode_utf16().count() as u64;
        let text = format!("{prefix}\u{10ffff}");
        assert_eq!(byte(&text, 1).unwrap(), "é".len());
        assert_eq!(byte(&text, at).unwrap(), prefix.len());
        assert_eq!(byte(&text, at + 1).unwrap_err(), "split surrogate");
        assert_eq!(byte(&text, at + 2).unwrap(), text.len());
        for past_end in [at + 3, u64::MAX] {
            assert_eq!(
                byte(&text, past_end).unwrap_err(),
                "position outside document"
            );
        }
    }
}
