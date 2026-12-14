//! Bounded first-page reads for large text documents.
//!
//! The first block contains at most 64 KiB of source bytes. Verified history
//! slices use a separate 64 KiB budget for normalized UTF-8 text. Both are
//! read-only. Only the full document carries an authoritative save revision.

use super::{
    codec, files, paths, DocumentPreview, StartupDocument, Storage, StorageError, StorageResult,
};
use crate::i18n;
use std::{fs, path::Path};

pub(super) const FIRST_PAGE_BYTES: usize = 64 * 1024;

// TXT is always displayed as source text, so the existing large-text threshold
// in the front end is a useful starting point.
const TXT_PREVIEW_MIN_BYTES: u64 = 1024 * 1024;
// This byte threshold only selects preview candidates. The host still has to
// establish source mode and the normalized UTF-16 length for pagination.
const MARKDOWN_PREVIEW_MIN_BYTES: u64 = 4 * 1024 * 1024 + 4;

pub(crate) fn eligible(path: &Path, len: u64) -> bool {
    if len > codec::MAX_BYTES as u64 {
        // Oversize files must reach the existing full-read size error without
        // first appearing as a readable first page.
        return false;
    }
    let Some(extension) = path.extension().and_then(|value| value.to_str()) else {
        return false;
    };
    match extension.to_ascii_lowercase().as_str() {
        "txt" => len > TXT_PREVIEW_MIN_BYTES,
        "md" | "markdown" | "mdown" | "mkd" => len > MARKDOWN_PREVIEW_MIN_BYTES,
        _ => false,
    }
}

/// Decode a bounded head that was read from `path`. The caller must have
/// verified that the bytes are still a strict prefix of the file.
pub(super) fn preview_from_head(
    path: &Path,
    bytes: &[u8],
    file_len: u64,
) -> Option<DocumentPreview> {
    if bytes.is_empty() || bytes.len() as u64 >= file_len {
        return None;
    }
    let decoded = codec::decode_first_page(bytes, file_len)?;
    let mut text = decoded.text;
    // A CR at the end of the bounded prefix may be the first half of CRLF.
    // Drop it so the preview never ends in a dangling carriage return. The
    // preview is never appended to; the full read replaces it wholesale.
    if text.ends_with('\r') {
        text.pop();
    }
    let text = if text.contains('\r') {
        codec::normalize(&text).into_owned()
    } else {
        text
    };
    Some(DocumentPreview {
        path: paths::path_string(path).ok()?,
        name: paths::name(path).ok()?,
        text,
        encoding: decoded.format.encoding.id().to_owned(),
        bom: decoded.format.bom,
        encoding_guessed: decoded.guessed,
        text_verified: decoded.format.bom || codec::invariant_ascii_head(bytes),
        total_bytes: file_len,
        head_bytes: bytes.len() as u64,
        view_start: None,
        view_anchor: None,
        view_scroll_top: None,
        view_mode: None,
        view_page_offset: None,
        view_page_inset: None,
    })
}

impl Storage {
    /// Prefer an exact saved reading window over page zero. A nonzero anchor
    /// whose window can no longer be proven suppresses the preview entirely;
    /// otherwise the front end would paint page zero and then jump.
    fn preview_with_history(&self, path: &Path) -> StorageResult<Option<DocumentPreview>> {
        if fs::metadata(path)?.len() > codec::MAX_BYTES as u64 {
            return Ok(None);
        }
        self.preview_session(path, false)?.verified_preview()
    }

    /// Metadata-only summary used by the startup snapshot. It performs one stat
    /// call and never reads document content.
    pub fn startup_document(&self) -> StorageResult<Option<StartupDocument>> {
        let last = self.lock()?.profile.last_document_path.clone();
        let Some(last) = last else {
            return Ok(None);
        };
        let Ok(path) = files::document_path(&last, false) else {
            return Ok(None);
        };
        let Ok(metadata) = fs::metadata(&path) else {
            return Ok(None);
        };
        if !metadata.is_file() {
            return Ok(None);
        }
        Ok(Some(StartupDocument {
            path: paths::path_string(&path)?,
            name: paths::name(&path)?,
            bytes: metadata.len(),
            preview_eligible: eligible(&path, metadata.len()),
            view: self.view_state_for_canonical(&path)?,
        }))
    }

    /// Preview a path that is already reachable through the workspace root or a
    /// grant, or the profile's last document when `path` is `None`.
    pub fn read_document_preview(
        &self,
        path: Option<&Path>,
    ) -> StorageResult<Option<DocumentPreview>> {
        // Canonicalisation and the preview read both happen outside the state
        // lock so a slow volume cannot stall preferences or window startup.
        let canonical = match path {
            Some(path) => Some(self.resolve_authorized(path)?),
            None => self.resolve_last()?,
        };
        match canonical {
            Some(canonical) if path.is_some() => {
                if fs::metadata(&canonical)?.len() > codec::MAX_BYTES as u64 {
                    return Ok(None);
                }
                self.preview_session(&canonical, true)?.verified_preview()
            }
            Some(canonical) => self.preview_with_history(&canonical),
            None => Ok(None),
        }
    }

    /// Preview the path carried by a validated desktop activation request.
    /// The host already trusted this path; no raw IPC authority is created.
    pub fn read_requested_preview(&self, path: &Path) -> StorageResult<Option<DocumentPreview>> {
        let path = files::document_path(path, false)?;
        self.preview_with_history(&path)
    }

    /// Preview a sibling in the directory of the displayed document. The checks
    /// mirror `open_sibling`, but a preview never changes grants or baselines.
    pub fn read_sibling_preview(
        &self,
        displayed: &Path,
        target: &Path,
    ) -> StorageResult<Option<DocumentPreview>> {
        let current = self.resolve_authorized(displayed)?;
        if self.lock()?.displayed_document.path.as_ref() != Some(&current) {
            return Err(StorageError::invalid(i18n::text("error.siblingChanged")));
        }
        let selected = files::document_path(target, false)?;
        if selected == current || selected.parent() != current.parent() {
            return Err(StorageError::invalid(i18n::text(
                "error.siblingNotDocument",
            )));
        }
        let _parents = paths::pin_parent(&current)?;
        self.preview_with_history(&selected)
    }
}
