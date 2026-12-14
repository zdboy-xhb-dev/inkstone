//! The ordinary history preview and cache must use exactly the same mapping.
//! A known raw window alone cannot establish its absolute LF/UTF-16 offset.
use super::super::{
    codec::{self, TextEncoding},
    files::{self, Baseline},
    paths,
    views::raw_units_until,
    DocumentPreview, DocumentViewState, StorageError, StorageResult,
};
use super::DiskVersion;
use serde::{Deserialize, Serialize};
use sha2::Digest;
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;

const MAX_SPAN: u64 = 1024 * 1024;
const CONTEXT: u64 = 16 * 1024;
const LOOKAHEAD: u64 = 64 * 1024;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::storage) struct HistoryProof {
    pub disk: DiskVersion,
    from: u64,
    from_units: u64,
    to: u64,
    prefix_sha256: String,
    span_sha256: String,
    // Only a completed close capture knows the exact physical line range.
    // Bind both endpoints in the independent view record as well as the page,
    // so a re-checksummed partial line cannot choose its own byte interval.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    page_bytes: Option<[u64; 2]>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::storage) struct Source {
    pub revision: String,
    pub proof: HistoryProof,
    pub start: u64,
    pub end: u64,
    pub sha256: String,
}

pub(in crate::storage) struct Verified {
    pub source: Source,
    pub preview: DocumentPreview,
}

pub(in crate::storage) struct Window {
    pub proof: HistoryProof,
    pub state: DocumentViewState,
}

impl Window {
    pub fn page(&self, path: &Path, bytes: &[u8]) -> Option<DocumentPreview> {
        let raw = bytes.get(self.proof.from as usize..self.proof.to as usize)?;
        Some(self.proof.page(path, &self.state, raw)?.preview)
    }

    // Validate a cached range directly. Unlike the cold path, it never has
    // to decode the trailing checkpoint block or rediscover line boundaries.
    pub fn validate(&self, bytes: &[u8], source: &Source, text: &str) -> Option<(u64, u64)> {
        let state = &self.state;
        let enc = encoding(state)?;
        let offset = state.byte_offset?;
        if source.proof != self.proof
            || self.proof.page_bytes != Some([source.start, source.end])
            || state.revision.as_ref()? != &source.revision
            || !(self.proof.from <= source.start
                && source.start <= offset
                && offset <= source.end
                && source.end <= self.proof.to)
            || text.is_empty()
            || text.len() > super::MAX_TEXT
            || text.contains('\r')
        {
            return None;
        }
        let raw = bytes.get(source.start as usize..source.end as usize)?;
        if files::digest(raw) != source.sha256 {
            return None;
        }
        let prefix = codec::decode_prefix(
            enc,
            &bytes[self.proof.from as usize..source.start as usize],
            true,
        )?;
        if (!prefix.is_empty() && !prefix.ends_with(['\n', '\r']))
            || (prefix.is_empty() && self.proof.from_units != 0)
            || (source.end < self.proof.disk.fingerprint.length && !text.ends_with('\n'))
        {
            return None;
        }
        let decoded = codec::decode_prefix(enc, raw, true)?;
        let start = self.proof.from_units + codec::normalize(&prefix).encode_utf16().count() as u64;
        let anchor = state.anchor.checked_sub(start)?;
        if codec::normalize(&decoded) != text
            || raw_units_until(&decoded, enc, anchor)? != offset - source.start
        {
            return None;
        }
        let at = raw_units_until(text, TextEncoding::Utf8, anchor)? as usize;
        if state
            .excerpt
            .as_deref()
            .is_some_and(|needle| !text[at..].starts_with(needle))
        {
            return None;
        }
        Some((start, anchor))
    }
}

fn encoding(state: &DocumentViewState) -> Option<TextEncoding> {
    let encoding = TextEncoding::parse(state.encoding.as_deref()?).ok()?;
    matches!(
        encoding,
        TextEncoding::Utf8 | TextEncoding::Utf16Le | TextEncoding::Utf16Be
    )
    .then_some(encoding)
}

/// Use two authoritative SHA-256 states to verify all bytes read for the
/// offset, including context. A same-length edit cannot mint a fresh proof
/// from an old reader's checkpoints.
pub(in crate::storage) fn measure(
    file: &mut File,
    state: &mut DocumentViewState,
    base: &Baseline,
    disk: DiskVersion,
) -> Option<(HistoryProof, Vec<u8>)> {
    let index = base.index.as_deref()?;
    let enc = encoding(state)?;
    if base.version != Some(disk)
        || !disk.identified()
        || state.revision.as_deref() != Some(base.revision.as_str())
        || enc != base.format.encoding
        || state.bom != Some(base.format.bom)
        || state.encoding_guessed != Some(base.guessed)
        || state.anchor > index.total_units
        || disk.fingerprint.length != index.total_bytes
    {
        return None;
    }
    let start = index
        .checkpoints
        .iter()
        .rev()
        .find(|point| point.units <= state.anchor.saturating_sub(CONTEXT))?;
    let end = index
        .checkpoints
        .iter()
        .find(|point| point.units >= (state.anchor + LOOKAHEAD).min(index.total_units))?;
    let length = end.byte.checked_sub(start.byte)?;
    if length > MAX_SPAN || start.byte < index.payload_start {
        return None;
    }
    file.seek(SeekFrom::Start(start.byte)).ok()?;
    let mut bytes = vec![0u8; length as usize];
    file.read_exact(&mut bytes).ok()?;
    let mut check = start.prefix.clone();
    check.update(&bytes);
    if check.finalize() != end.prefix.clone().finalize() {
        return None;
    }
    let text = codec::decode_prefix(enc, &bytes, true)?;
    let offset = raw_units_until(&text, enc, state.anchor - start.units)?;
    state.byte_offset = Some(start.byte + offset);
    Some((
        HistoryProof {
            disk,
            from: start.byte,
            from_units: start.units,
            to: end.byte,
            prefix_sha256: format!("{:x}", start.prefix.clone().finalize()),
            span_sha256: files::digest(&bytes),
            page_bytes: None,
        },
        bytes,
    ))
}

/// Even a failed seek, short read or I/O error must not move the cursor used
/// by the full reader. A failed restoration is fatal to that reader.
fn read_at<R: Read + Seek>(input: &mut R, pos: u64, len: usize) -> io::Result<Option<Vec<u8>>> {
    if len == 0 {
        return Ok(Some(Vec::new()));
    }
    let saved = input.stream_position()?;
    let mut data = vec![0u8; len];
    let result = input.seek(SeekFrom::Start(pos)).and_then(|new| {
        if new != pos {
            return Err(io::Error::other("定位失败"));
        }
        input.read_exact(&mut data)
    });
    if input.seek(SeekFrom::Start(saved))? != saved {
        return Err(io::Error::other("无法恢复文稿的续读位置。"));
    }
    Ok(result.ok().map(|_| data))
}

impl HistoryProof {
    pub fn read(
        &self,
        state: &DocumentViewState,
        file: &mut (impl Read + Seek),
        sequential: &mut Vec<u8>,
        disk: DiskVersion,
    ) -> StorageResult<Option<Window>> {
        let length = disk.fingerprint.length;
        if !disk.identified()
            || self.disk != disk
            || self.to > length
            || length > codec::MAX_BYTES as u64
            || self.from >= self.to
            || self.to - self.from > MAX_SPAN
            || self.from_units > state.anchor
            || !state
                .byte_offset
                .is_some_and(|pos| (self.from..=self.to).contains(&pos))
        {
            return Ok(None);
        }
        let Some(head) = codec::decode_first_page(sequential, length) else {
            return Ok(None);
        };
        if Some(head.format.encoding) != encoding(state)
            || Some(head.format.bom) != state.bom
            || Some(head.guessed) != state.encoding_guessed
        {
            return Ok(None);
        }
        let payload = if head.format.bom {
            head.format.encoding.mark().len() as u64
        } else {
            0
        };
        if self.from < payload || (self.from == payload) != (self.from_units == 0) {
            return Ok(None);
        }
        // Reuse the head when the requested interval overlaps it. Only the
        // missing range is sought, and that read is retained for finish().
        let at = self.from.max(sequential.len() as u64);
        let Some(continuation) = read_at(file, at, self.to.saturating_sub(at) as usize)? else {
            return Ok(None);
        };
        // The verified window bounds the sequential prefix and the saved
        // continuation together. Reserve that range once, before read_to_end
        // can double a multi-MiB buffer just to append a short tail window.
        let additional = (self.to as usize).saturating_sub(sequential.len());
        if sequential.try_reserve_exact(additional).is_err() {
            return Ok(None);
        }
        // There is no trustworthy metadata-only shortcut for the prefix.
        // Feed it through the *ordinary* reader once, retaining it for decode.
        let missing = self.from.saturating_sub(sequential.len() as u64);
        if missing != 0 && file.take(missing).read_to_end(sequential)? as u64 != missing {
            return Err(StorageError::Conflict);
        }
        let mut prefix = sha2::Sha256::new();
        prefix.update(&sequential[..self.from as usize]);
        if format!("{:x}", prefix.clone().finalize()) != self.prefix_sha256 {
            return Ok(None);
        }
        if !continuation.is_empty() {
            sequential.extend_from_slice(&continuation);
            if file.seek(SeekFrom::Start(self.to))? != self.to {
                return Err(StorageError::Conflict);
            }
        }
        let raw = &sequential[self.from as usize..self.to as usize];
        if files::digest(raw) != self.span_sha256 {
            return Ok(None);
        }
        // A tail window may already have covered the entire file. Extend the
        // prefix digest once here, never hash a whole file in the cache path.
        if sequential.len() as u64 == length {
            prefix.update(&sequential[self.from as usize..]);
            let revision = format!("{:x}", prefix.finalize());
            if Some(&revision) != state.revision.as_ref() {
                return Ok(None);
            }
        }
        Ok(Some(Window {
            proof: self.clone(),
            state: state.clone(),
        }))
    }

    /// Rebuild the normalized page from the verified interval, starting at
    /// the indexed absolute checkpoint. Do not derive the start by subtracting
    /// a guessed number of characters from a historical anchor.
    pub fn page(&self, path: &Path, state: &DocumentViewState, raw: &[u8]) -> Option<Verified> {
        let enc = encoding(state)?;
        // `read` or `measure` already authenticated this immutable buffer.
        if self.to.checked_sub(self.from)? != raw.len() as u64 {
            return None;
        }
        let decoded = codec::decode_prefix(enc, raw, true)?;
        let relative = state.anchor.checked_sub(self.from_units)?;
        if Some(self.from + raw_units_until(&decoded, enc, relative)?) != state.byte_offset {
            return None;
        }
        let normalized = codec::normalize(&decoded);
        let anchor = raw_units_until(&normalized, TextEncoding::Utf8, relative)? as usize;
        let eof = self.to == self.disk.fingerprint.length;
        let (begin, end) = lines(&normalized, anchor, self.from_units == 0, eof)?;
        let text = normalized.get(begin..end)?;
        if let Some(excerpt) = state.excerpt.as_deref() {
            if !normalized[anchor..].starts_with(excerpt) {
                return None;
            }
        }
        let skipped = normalized[..begin].encode_utf16().count() as u64;
        let units = text.encode_utf16().count() as u64;
        let start = raw_units_until(&decoded, enc, skipped)?;
        let finish = raw_units_until(&decoded, enc, skipped + units)?;
        let absolute = self.from_units + skipped;
        let view_anchor = state.anchor.checked_sub(absolute)?;
        if view_anchor > units
            || text.is_empty()
            || state
                .page_offset
                .is_some_and(|offset| offset > state.anchor)
        {
            return None;
        }
        let mut proof = self.clone();
        proof.page_bytes = Some([self.from + start, self.from + finish]);
        let source = Source {
            revision: state.revision.clone()?,
            proof,
            start: self.from + start,
            end: self.from + finish,
            sha256: files::digest(raw.get(start as usize..finish as usize)?),
        };
        let preview = DocumentPreview {
            path: paths::path_string(path).ok()?,
            name: paths::name(path).ok()?,
            text: text.to_owned(),
            encoding: enc.id().to_owned(),
            bom: state.bom?,
            encoding_guessed: state.encoding_guessed?,
            text_verified: state.bom?,
            total_bytes: self.disk.fingerprint.length,
            head_bytes: finish - start,
            view_start: Some(absolute),
            view_anchor: Some(view_anchor),
            view_scroll_top: Some(state.scroll_top),
            view_mode: Some(state.mode.clone()),
            view_page_offset: state.page_offset,
            view_page_inset: state.page_inset,
        };
        Some(Verified { source, preview })
    }
}

fn lines(text: &str, anchor: usize, at_start: bool, eof: bool) -> Option<(usize, usize)> {
    // Preserve line context above a near-EOF viewport. Else begin at the
    // anchor's physical line. Never infer a wrap from the middle of a long line.
    let context = if eof && text.len() - anchor < 16 * 1024 {
        8192
    } else {
        0
    };
    let before = text.floor_char_boundary(anchor.saturating_sub(context));
    let start = text[..before]
        .rfind('\n')
        .map(|at| at + 1)
        .or_else(|| at_start.then_some(0))
        .or_else(|| text[..anchor].rfind('\n').map(|at| at + 1))?;
    let limit = text.floor_char_boundary((start + super::MAX_TEXT).min(text.len()));
    let end = if eof && limit == text.len() {
        limit
    } else {
        start + text[start..limit].rfind('\n')? + 1
    };
    (start <= anchor && (anchor < end || (eof && anchor == end && end == text.len())))
        .then_some((start, end))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    struct Fault {
        inner: Cursor<Vec<u8>>,
        fail_read: bool,
        fail_restore: bool,
    }
    impl Read for Fault {
        fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
            if self.fail_read {
                return Err(io::Error::other("read"));
            }
            self.inner.read(bytes)
        }
    }
    impl Seek for Fault {
        fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
            if self.fail_restore && pos == SeekFrom::Start(2) {
                return Err(io::Error::other("restore"));
            }
            self.inner.seek(pos)
        }
    }

    #[test]
    fn history_io_restores_after_success_short_read_and_error_or_aborts() {
        let mut input = Fault {
            inner: Cursor::new(b"012345678".to_vec()),
            fail_read: false,
            fail_restore: false,
        };
        input.inner.set_position(2);
        assert_eq!(read_at(&mut input, 4, 3).unwrap().unwrap(), b"456");
        assert_eq!(input.inner.position(), 2);
        assert!(read_at(&mut input, 7, 3).unwrap().is_none());
        assert_eq!(input.inner.position(), 2);
        input.fail_read = true;
        assert!(read_at(&mut input, 4, 3).unwrap().is_none());
        assert_eq!(input.inner.position(), 2);
        input.fail_restore = true;
        assert!(read_at(&mut input, 4, 3).is_err());
        // A failed restoration leaves this stream unusable. Reset the fixture
        // to inject the same restoration fault after a successful read.
        input.inner.set_position(2);
        input.fail_read = false;
        assert!(read_at(&mut input, 4, 3).is_err());
    }
}
