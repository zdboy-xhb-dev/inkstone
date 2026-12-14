//! Bounded, privacy-aware reading-position history.
//!
//! One small JSON record is stored per canonical, authorized document path.
//! Records are keyed by a digest of the path so the directory listing itself
//! does not expose document names. The record carries a cheap disk fingerprint
//! (length and modification time) plus the reader's revision, a bounded
//! excerpt, and a raw byte offset when the offset can be proven from the
//! sparse checkpoint index built by the full read.
//!
//! History windows are only produced for BOM-marked or unmarked UTF-8 and
//! UTF-16. Legacy multi-byte encodings keep the existing full-read path.

use super::codec::{self, TextEncoding, MAX_BYTES};
use super::files;
use super::visible_pages::{
    proof::{self, HistoryProof, Verified},
    DiskVersion,
};
use super::{paths, PageTicket, Storage, StorageError, StorageResult};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const VIEW_VERSION: u32 = 1;
const MAX_VIEW_RECORD_BYTES: usize = 4 * 1024;
const MAX_VIEW_RECORDS: usize = 256;
const MAX_EXCERPT_UNITS: usize = 256;
const MAX_MODE_BYTES: usize = 24;
const MAX_ANCHOR: u64 = MAX_BYTES as u64;
const MAX_SCROLL_TOP: f64 = 100_000_000.0;
const MAX_PAGE_INSET: f64 = 10_000_000.0;
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DocumentViewState {
    /// Offset into the LF-normalized document text, in UTF-16 code units.
    pub anchor: u64,
    /// Pixel scroll offset inside the current source page or rich scroller.
    pub scroll_top: f64,
    /// `rich`, `source`, or `reading`; unknown future modes are bounded but kept.
    pub mode: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
    /// Bounded text near the anchor, used to re-anchor after a file change.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
    /// UTF-16 base offset of the current `PagedTextEditor` page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_offset: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_inset: Option<f64>,
    /// Raw file byte offset of `anchor`, filled by storage when provable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub byte_offset: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bom: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding_guessed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_ms: Option<u64>,
}

impl Default for DocumentViewState {
    fn default() -> Self {
        Self {
            anchor: 0,
            scroll_top: 0.0,
            mode: "rich".to_owned(),
            revision: None,
            excerpt: None,
            page_offset: None,
            page_inset: None,
            byte_offset: None,
            encoding: None,
            bom: None,
            encoding_guessed: None,
            updated_ms: None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Fingerprint {
    pub(super) length: u64,
    modified_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ViewRecord {
    version: u32,
    path: String,
    fingerprint: Fingerprint,
    pub state: DocumentViewState,
    #[serde(default)]
    epoch: u64,
    #[serde(default)]
    pub proof: Option<HistoryProof>,
    #[serde(default)]
    check: Option<String>,
}

impl ViewRecord {
    fn checksum(&self) -> Option<String> {
        let body = (
            &self.version,
            &self.path,
            &self.fingerprint,
            &self.state,
            &self.epoch,
            &self.proof,
        );
        serde_json::to_vec(&body)
            .ok()
            .map(|bytes| files::digest(&bytes))
    }
}

pub(super) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64)
        .unwrap_or(0)
}

pub(super) fn fingerprint(metadata: &fs::Metadata) -> Fingerprint {
    Fingerprint {
        length: metadata.len(),
        modified_ms: metadata
            .modified()
            .ok()
            .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_millis().min(u128::from(u64::MAX)) as u64)
            .unwrap_or(0),
    }
}

fn valid_revision(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}

fn finite(value: f64, max: f64) -> f64 {
    if value.is_finite() {
        value.clamp(0.0, max)
    } else {
        0.0
    }
}

fn sanitize_mode(value: &str) -> String {
    let mut mode: String = value
        .trim()
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
        .take(MAX_MODE_BYTES)
        .collect();
    if mode.is_empty() {
        mode.push_str("rich");
    }
    mode
}

fn truncate_utf16(text: &str, max_units: usize) -> String {
    let mut result = String::new();
    let mut units = 0usize;
    for ch in text.chars() {
        if ch == '\0' || (ch.is_control() && !matches!(ch, '\n' | '\t')) {
            continue;
        }
        let length = ch.len_utf16();
        if units + length > max_units {
            break;
        }
        result.push(ch);
        units += length;
    }
    result
}

impl DocumentViewState {
    fn sanitize(&mut self, max_anchor: u64) {
        self.anchor = self.anchor.min(max_anchor);
        self.mode = sanitize_mode(&self.mode);
        self.scroll_top = finite(self.scroll_top, MAX_SCROLL_TOP);
        self.page_inset = self
            .page_inset
            .filter(|value| value.is_finite())
            .map(|value| value.clamp(-MAX_PAGE_INSET, MAX_PAGE_INSET));
        self.page_offset = self.page_offset.map(|value| value.min(max_anchor));
        self.byte_offset = self.byte_offset.map(|value| value.min(MAX_BYTES as u64));
        self.revision = self.revision.take().filter(|value| valid_revision(value));
        self.excerpt = self
            .excerpt
            .take()
            .map(|value| truncate_utf16(&codec::normalize(&value), MAX_EXCERPT_UNITS))
            .filter(|value| !value.is_empty());
        self.encoding = self.encoding.take().and_then(|value| {
            TextEncoding::parse(&value)
                .ok()
                .map(|encoding| encoding.id().to_owned())
        });
        if self.encoding.is_none() {
            self.bom = None;
            self.encoding_guessed = None;
        }
        self.updated_ms = Some(self.updated_ms.unwrap_or_else(now_ms));
    }
}

pub(super) fn raw_units_until(text: &str, encoding: TextEncoding, target: u64) -> Option<u64> {
    let utf16 = encoding.utf16();
    let mut units = 0u64;
    let mut bytes = 0u64;
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if units == target {
            return Some(bytes);
        }
        let (raw, text_units) = match ch {
            '\r' => {
                let crlf = chars.peek() == Some(&'\n');
                if crlf {
                    chars.next();
                }
                let raw = match (utf16, crlf) {
                    (true, true) => 4,
                    (true, false) => 2,
                    (false, true) => 2,
                    (false, false) => 1,
                };
                (raw, 1)
            }
            '\n' => (if utf16 { 2 } else { 1 }, 1),
            _ => (
                if utf16 {
                    ch.len_utf16() as u64 * 2
                } else {
                    ch.len_utf8() as u64
                },
                ch.len_utf16() as u64,
            ),
        };
        if units < target && units + text_units > target {
            return None;
        }
        units += text_units;
        bytes += raw;
    }
    (units == target).then_some(bytes)
}

impl Storage {
    fn view_directory(&self) -> PathBuf {
        self.user_data.join("view-states")
    }

    fn view_file(&self, canonical: &Path) -> StorageResult<PathBuf> {
        let key = files::digest(paths::path_string(canonical)?.as_bytes());
        Ok(self.view_directory().join(format!("{key}.json")))
    }

    pub(super) fn resolve_authorized(&self, path: &Path) -> StorageResult<PathBuf> {
        // Canonicalisation can touch a slow volume; never hold the state lock here.
        let canonical = files::document_path(path, false)?;
        if !self.lock()?.permitted(&canonical) {
            return Err(files::authorization_error());
        }
        Ok(canonical)
    }

    pub(super) fn resolve_last(&self) -> StorageResult<Option<PathBuf>> {
        let last = self.lock()?.profile.last_document_path.clone();
        let Some(last) = last else {
            return Ok(None);
        };
        let canonical = match files::document_path(&last, false) {
            Ok(path) => path,
            Err(_) => return Ok(None),
        };
        // A concurrent privacy clear or document switch makes this preview stale.
        if self.lock()?.profile.last_document_path.as_deref() != Some(last.as_path()) {
            return Ok(None);
        }
        Ok(Some(canonical))
    }

    pub(super) fn read_record(&self, canonical: &Path) -> StorageResult<Option<ViewRecord>> {
        let Some(ticket) = self.history_ticket() else {
            return Ok(None);
        };
        let file = self.view_file(canonical)?;
        let file = match paths::open_file(&file, false) {
            Ok(file) => file,
            Err(StorageError::Io(error)) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(None)
            }
            Err(_) => return Ok(None),
        };
        let bytes =
            match paths::read_bounded(&file, MAX_VIEW_RECORD_BYTES, "本地阅读位置记录过大。")
            {
                Ok(bytes) => bytes,
                Err(_) => return Ok(None),
            };
        let mut record: ViewRecord =
            match serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)) {
                Ok(record) => record,
                Err(_) => return Ok(None),
            };
        let expected = paths::path_string(canonical)?;
        if record.version != VIEW_VERSION
            || record.path != expected
            || record.epoch != ticket.epoch
            || !ticket.live(&self.pages)
        {
            return Ok(None);
        }
        // A pre-proof record remains useful for full-document recovery only.
        if record.check.is_none()
            || record.check != record.checksum()
            || record
                .proof
                .as_ref()
                .is_none_or(|proof| proof.disk.fingerprint != record.fingerprint)
        {
            record.proof = None;
            record.state.byte_offset = None;
        }
        record.state.sanitize(MAX_ANCHOR);
        Ok(Some(record))
    }

    pub(super) fn view_state_for_canonical(
        &self,
        canonical: &Path,
    ) -> StorageResult<Option<DocumentViewState>> {
        Ok(self.read_record(canonical)?.map(|record| record.state))
    }

    /// Read the last saved position for an authorized document, or for the
    /// profile's last document when `path` is `None`.
    pub fn document_view_state(
        &self,
        path: Option<&Path>,
    ) -> StorageResult<Option<DocumentViewState>> {
        let canonical = match path {
            Some(path) => Some(self.resolve_authorized(path)?),
            None => self.resolve_last()?,
        };
        let Some(canonical) = canonical else {
            return Ok(None);
        };
        self.view_state_for_canonical(&canonical)
    }

    /// Persist a bounded reading position. The path must already be authorized
    /// through the workspace root or an explicit grant. Returns without writing
    /// when the recent-history privacy preference is off.
    pub fn save_document_view_state(
        &self,
        path: &Path,
        state: DocumentViewState,
    ) -> StorageResult<()> {
        let Some(ticket) = self.history_ticket() else {
            self.resolve_authorized(path)?;
            return Ok(());
        };
        self.save_document_view_state_with_ticket(path, state, &ticket)
    }

    /// Capture the ticket before queuing a delayed view update, so clearing
    /// and re-enabling history cannot give the old intent a fresh epoch.
    pub fn save_document_view_state_with_ticket(
        &self,
        path: &Path,
        state: DocumentViewState,
        ticket: &PageTicket,
    ) -> StorageResult<()> {
        if !ticket.live(&self.pages) {
            return Ok(());
        }
        let canonical = files::document_path(path, false)?;
        if let Some((record, _, reader)) = self.prepare_view(&canonical, state, ticket, false)? {
            if self.publish_view(&canonical, &record, &reader, ticket)? {
                self.prune_records()?;
            }
        }
        Ok(())
    }

    pub(super) fn prepare_view(
        &self,
        canonical: &Path,
        mut state: DocumentViewState,
        ticket: &PageTicket,
        capture: bool,
    ) -> StorageResult<Option<(ViewRecord, Option<Verified>, fs::File)>> {
        let baseline = {
            let current = self.lock()?;
            if !current.permitted(canonical) {
                return Err(files::authorization_error());
            }
            if !ticket.live(&self.pages) || !current.profile.flag("rememberRecent") {
                return Ok(None);
            }
            current.baselines.get(canonical).cloned()
        };
        let requested_anchor = state.anchor;
        let max_anchor = baseline
            .as_ref()
            .and_then(|value| value.index.as_deref())
            .map_or(MAX_ANCHOR, |index| index.total_units.min(MAX_ANCHOR));
        // Sanitize first so an invalid caller-supplied revision or encoding is
        // replaced by the loaded baseline instead of lingering as a stale value.
        state.sanitize(max_anchor);
        if state.revision.is_none() {
            state.revision = baseline.as_ref().map(|value| value.revision.clone());
        }
        if state.encoding.is_none() {
            state.encoding = baseline
                .as_ref()
                .map(|value| value.format.encoding.id().to_owned());
        }
        if state.bom.is_none() {
            state.bom = baseline.as_ref().map(|value| value.format.bom);
        }
        if state.encoding_guessed.is_none() {
            state.encoding_guessed = baseline.as_ref().map(|value| value.guessed);
        }
        // Never persist a caller-supplied byte offset. Keep the logical position
        // for ordinary recovery even when there is no safe bounded preview.
        state.byte_offset = None;
        let mut file = paths::open_file(canonical, false)?;
        let disk = DiskVersion::read(&file)?;
        if disk.fingerprint.length > MAX_BYTES as u64 {
            return Ok(None);
        }
        let measured = baseline
            .as_ref()
            .filter(|_| requested_anchor == state.anchor)
            .and_then(|base| proof::measure(&mut file, &mut state, base, disk));
        let page = if capture {
            measured
                .as_ref()
                .and_then(|(proof, bytes)| proof.page(canonical, &state, bytes))
        } else {
            None
        };
        if !disk.matches(canonical, &file) || !ticket.live(&self.pages) {
            return Ok(None);
        }
        let record = ViewRecord {
            version: VIEW_VERSION,
            path: paths::path_string(canonical)?,
            fingerprint: disk.fingerprint,
            epoch: ticket.epoch,
            proof: page
                .as_ref()
                .map(|page| page.source.proof.clone())
                .or_else(|| measured.map(|(proof, _)| proof)),
            check: None,
            state,
        };
        Ok(Some((record, page, file)))
    }

    pub(super) fn stage_view(
        &self,
        canonical: &Path,
        record: &ViewRecord,
    ) -> StorageResult<(PathBuf, tempfile::NamedTempFile, Vec<fs::File>)> {
        let mut record = record.clone();
        record.check = record.checksum();
        let mut bytes = serde_json::to_vec(&record)?;
        if bytes.len() > MAX_VIEW_RECORD_BYTES && record.state.excerpt.is_some() {
            record.state.excerpt = None;
            record.check = record.checksum();
            bytes = serde_json::to_vec(&record)?;
        }
        if bytes.len() > MAX_VIEW_RECORD_BYTES {
            return Err(StorageError::invalid("阅读位置记录过大。"));
        }
        let file = self.view_file(canonical)?;
        paths::ensure_directory(&self.view_directory())?;
        let parents = paths::pin_parent(&file)?;
        paths::assert_no_links(&file, true)?;
        let temporary = paths::stage(&file, &bytes)?;
        paths::assert_no_links(&file, true)?;
        Ok((file, temporary, parents))
    }

    fn publish_view(
        &self,
        canonical: &Path,
        record: &ViewRecord,
        reader: &fs::File,
        ticket: &PageTicket,
    ) -> StorageResult<bool> {
        if !ticket.live(&self.pages) {
            return Ok(false);
        }
        let (file, temporary, _parents) = self.stage_view(canonical, record)?;
        if record
            .proof
            .as_ref()
            .is_some_and(|proof| !proof.disk.matches(canonical, reader))
        {
            return Ok(false);
        }
        let state = self.lock()?;
        if !state.permitted(canonical) {
            return Err(files::authorization_error());
        }
        if !state.profile.flag("rememberRecent")
            || record.proof.as_ref().is_some_and(|proof| {
                state.baselines.get(canonical).is_none_or(|base| {
                    base.version != Some(proof.disk)
                        || Some(&base.revision) != record.state.revision.as_ref()
                })
            })
        {
            return Ok(false);
        }
        let _commit = self.pages.commit()?;
        drop(state);
        if !ticket.live(&self.pages) {
            return Ok(false);
        }
        paths::publish(temporary, &file, true)?;
        Ok(true)
    }

    pub(super) fn remove_views(&self) -> StorageResult<()> {
        let directory = self.view_directory();
        paths::assert_no_links(&directory, true)?;
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        for entry in entries {
            let entry = entry?;
            let metadata = fs::symlink_metadata(entry.path())?;
            if metadata.is_file() && !paths::link(&metadata) {
                match fs::remove_file(entry.path()) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error.into()),
                }
            }
        }
        match fs::remove_dir(&directory) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(_) => Ok(()),
        }
    }

    fn prune_records(&self) -> StorageResult<()> {
        let directory = self.view_directory();
        let entries = match fs::read_dir(&directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.into()),
        };
        let mut files = Vec::new();
        for entry in entries {
            let entry = entry?;
            let metadata = match fs::symlink_metadata(entry.path()) {
                Ok(metadata) => metadata,
                Err(_) => continue,
            };
            if !metadata.is_file() || paths::link(&metadata) {
                continue;
            }
            if entry.path().extension().and_then(|value| value.to_str()) != Some("json") {
                continue;
            }
            let modified = metadata
                .modified()
                .ok()
                .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis())
                .unwrap_or(0);
            files.push((modified, entry.path()));
        }
        if files.len() <= MAX_VIEW_RECORDS {
            return Ok(());
        }
        files.sort_by_key(|(modified, _)| *modified);
        let remove = files.len() - MAX_VIEW_RECORDS;
        for (_, path) in files.into_iter().take(remove) {
            let _ = fs::remove_file(path);
        }
        Ok(())
    }
}
