use super::super::{paths, DocumentPreview, DocumentViewState};
use super::{
    files,
    proof::{Source, Verified, Window},
    PageLayout, VisiblePage, MAX_RECORD, MAX_TEXT, TTL,
};
use serde::{Deserialize, Serialize};
use std::path::Path;

const VERSION: u32 = 1;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Page {
    version: u32,
    key: String,
    pub epoch: u64,
    pub written_ms: u64,
    expires_ms: u64,
    pub source: Source,
    anchor: u64,
    start: u64,
    inset: Option<f64>,
    page_offset: Option<u64>,
    mode: String,
    encoding: String,
    bom: bool,
    guessed: bool,
    text: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    page: Page,
    page_sha256: String,
    // Invalid shapes or fields in the optional section must not invalidate
    // an otherwise usable page. Deserialize that section independently.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    layout: Option<serde_json::Value>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Boxes {
    version: u32,
    data: PageLayout,
    sha256: String,
}

fn digest(value: &impl Serialize) -> Option<String> {
    Some(files::digest(&serde_json::to_vec(value).ok()?))
}

impl Page {
    pub fn fresh(&self, epoch: u64, now: u64) -> bool {
        self.epoch == epoch
            && self.written_ms <= now
            && now < self.expires_ms
            && self.written_ms.checked_add(TTL) == Some(self.expires_ms)
    }

    pub fn encode(
        key: String,
        epoch: u64,
        now: u64,
        state: &DocumentViewState,
        page: Verified,
        layout: Option<&PageLayout>,
    ) -> Option<Vec<u8>> {
        let p = page.preview;
        if p.text.len() > MAX_TEXT
            || !crate::storage::has_document_text(&p.text)
            || page.source.end.checked_sub(page.source.start)? >= p.total_bytes
        {
            return None;
        }
        let page = Page {
            version: VERSION,
            key,
            epoch,
            written_ms: now,
            expires_ms: now.checked_add(TTL)?,
            source: page.source,
            anchor: state.anchor,
            start: p.view_start?,
            inset: state.page_inset,
            page_offset: state.page_offset,
            mode: state.mode.clone(),
            encoding: p.encoding,
            bom: p.bom,
            guessed: p.encoding_guessed,
            text: p.text,
        };
        let page_sha256 = digest(&page)?;
        let layout = layout
            .filter(|layout| page.valid_layout(layout))
            .and_then(|data| {
                let sha256 = digest(&(VERSION, &page_sha256, data))?;
                serde_json::to_value(Boxes {
                    version: VERSION,
                    data: data.clone(),
                    sha256,
                })
                .ok()
            });
        let mut record = Record {
            page,
            page_sha256,
            layout,
        };
        let mut bytes = serde_json::to_vec(&record).ok()?;
        if bytes.len() > MAX_RECORD && record.layout.take().is_some() {
            bytes = serde_json::to_vec(&record).ok()?;
        }
        (bytes.len() <= MAX_RECORD).then_some(bytes)
    }

    pub fn decode(bytes: &[u8], key: &str) -> Option<(Self, Option<PageLayout>)> {
        if bytes.len() > MAX_RECORD {
            return None;
        }
        let Record {
            page,
            page_sha256,
            layout,
        } = serde_json::from_slice(bytes).ok()?;
        if page.version != VERSION
            || page.key != key
            || page.text.len() > MAX_TEXT
            || !crate::storage::has_document_text(&page.text)
            || page.text.contains(['\0', '\r'])
            || page.anchor < page.start
            || page_sha256 != digest(&page)?
        {
            return None;
        }
        let layout = layout.and_then(|value| {
            let boxes: Boxes = serde_json::from_value(value).ok()?;
            if boxes.version != VERSION
                || boxes.sha256 != digest(&(VERSION, &page_sha256, &boxes.data))?
                || !page.valid_layout(&boxes.data)
            {
                return None;
            }
            Some(boxes.data)
        });
        Some((page, layout))
    }

    pub fn verify(
        &self,
        path: &Path,
        bytes: &[u8],
        window: &Window,
        layout: Option<PageLayout>,
    ) -> Option<VisiblePage> {
        let state = &window.state;
        if state.anchor != self.anchor
            || state.mode != self.mode
            || state.page_offset != self.page_offset
            || state.page_inset != self.inset
            || state.encoding.as_ref()? != &self.encoding
            || state.bom? != self.bom
            || state.encoding_guessed? != self.guessed
        {
            return None;
        }
        let total_bytes = self.source.proof.disk.fingerprint.length;
        // An unmarked prefix can still be reclassified as a legacy encoding
        // at EOF. Never delay the reader or issue more I/O to confirm it.
        // A complete `Window` has already checked the full revision using its
        // prefix hash. `validate` below binds it to this record's revision.
        if !self.bom && bytes.len() as u64 != total_bytes {
            return None;
        }
        let (start, anchor) = window.validate(bytes, &self.source, &self.text)?;
        if start != self.start {
            return None;
        }
        let preview = DocumentPreview {
            path: paths::path_string(path).ok()?,
            name: paths::name(path).ok()?,
            text: self.text.clone(),
            encoding: self.encoding.clone(),
            bom: self.bom,
            encoding_guessed: self.guessed,
            text_verified: self.bom,
            total_bytes,
            head_bytes: self.source.end.checked_sub(self.source.start)?,
            view_start: Some(start),
            view_anchor: Some(anchor),
            view_scroll_top: Some(state.scroll_top),
            view_mode: Some(state.mode.clone()),
            view_page_offset: self.page_offset,
            view_page_inset: self.inset,
        };
        Some(VisiblePage {
            preview,
            cache_hit: true,
            layout,
        })
    }

    fn valid_layout(&self, layout: &PageLayout) -> bool {
        let Some(first) = layout.lines.first() else {
            return false;
        };
        if layout.key.is_empty()
            || layout.key.len() > 256
            || layout.key.chars().any(char::is_control)
            || layout.lines.len() > 4096
            || Some(first.start) != self.anchor.checked_sub(self.start)
        {
            return false;
        }
        // UTF-16 boundaries, indexed once. Interior surrogate positions remain
        // None. A line can contain a hard break only at its final unit.
        let mut offsets = vec![Some(0)];
        for (i, ch) in self.text.char_indices() {
            if ch.len_utf16() == 2 {
                offsets.push(None);
            }
            offsets.push(Some(i + ch.len_utf8()));
        }
        let mut start = first.start;
        let mut prev_bottom: Option<i64> = None;
        for (index, line) in layout.lines.iter().enumerate() {
            if line.start != start
                || line.end < start
                || line.end >= offsets.len() as u64
                || line.height == 0
                || line.height > 2048 * 64
                || line.y.unsigned_abs() > 65536 * 64
                || line.x.unsigned_abs() > 65536 * 64
            {
                return false;
            }
            let (Some(a), Some(b)) = (offsets[start as usize], offsets[line.end as usize]) else {
                return false;
            };
            let segment = &self.text[a..b];
            if (a == b
                && !(b == self.text.len()
                    && self.text.ends_with('\n')
                    && index + 1 == layout.lines.len()))
                || segment.strip_suffix('\n').unwrap_or(segment).contains('\n')
            {
                return false;
            }
            let bottom = i64::from(line.y) + i64::from(line.height);
            if bottom <= 0
                || line.baseline < line.y
                || i64::from(line.baseline) > bottom
                || prev_bottom.is_some_and(|y| (y - i64::from(line.y)).abs() > 1)
            {
                return false;
            }
            start = line.end;
            prev_bottom = Some(bottom);
        }
        true
    }
}
