//! One authorized reader owns the bounded head, any proven history bytes and
//! all subsequent sequential reads. The optional page worker never owns it.
use super::codec::{self, MAX_BYTES};
use super::files;
use super::paths;
use super::preview::{eligible, preview_from_head, FIRST_PAGE_BYTES};
use super::visible_pages::{proof::Window, DiskVersion, PageStore};
use super::{
    DocumentData, DocumentPreview, PageCandidate, PageTicket, Storage, StorageError, StorageResult,
    VisiblePage,
};
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, OnceLock};
use std::thread::JoinHandle;

// Let the same file cursor advance by one bounded block while the caller
// prepares the visible text. Only finish joins this worker. A preview-only
// request never spawns it, and dropping the session cannot trigger a full read.
const READ_AHEAD: usize = 256 * 1024;

#[derive(Clone, Copy, PartialEq)]
enum ReadPlan {
    Preview,
    Sequential,
    Startup,
}

fn read_ahead(file: &Arc<File>, remaining: usize) -> Option<JoinHandle<StorageResult<Vec<u8>>>> {
    let file = Arc::clone(file);
    std::thread::Builder::new()
        .name("document-continuation".into())
        .spawn(move || {
            let mut bytes = vec![0; remaining.min(READ_AHEAD)];
            (&*file).read_exact(&mut bytes)?;
            Ok(bytes)
        })
        .ok()
}

#[derive(Clone)]
pub(crate) struct ReadProof {
    path: PathBuf,
    disk: DiskVersion,
    pages: Arc<PageStore>,
    authority: u64,
    epoch: u64,
}
impl ReadProof {
    pub(crate) fn valid(&self) -> bool {
        self.pages.authority() == self.authority
            && self.pages.epoch() == self.epoch
            && DiskVersion::published(&self.path) == Some(self.disk)
    }
}

pub struct DocumentReadSession {
    path: PathBuf,
    encoding: Option<String>,
    trusted: bool,
    file: Arc<File>,
    continuation: Option<JoinHandle<StorageResult<Vec<u8>>>>,
    disk: DiskVersion,
    bytes: Vec<u8>,
    history: Option<Window>,
    head: bool,
    preview: OnceLock<Option<DocumentPreview>>,
    pages: Arc<PageStore>,
    authority: u64,
    epoch: u64,
}

#[allow(dead_code)]
impl DocumentReadSession {
    fn current(&self) -> bool {
        self.pages.authority() == self.authority && self.pages.epoch() == self.epoch
    }

    /// Never substitute page zero for a nonzero target whose evidence failed.
    pub fn preview(&self) -> Option<&DocumentPreview> {
        if !self.current() {
            return None;
        }
        let page = self.preview.get_or_init(|| {
            if let Some(window) = &self.history {
                return window.page(&self.path, &self.bytes);
            }
            if self.head {
                return preview_from_head(&self.path, &self.bytes, self.total_bytes());
            }
            None
        });
        page.as_ref().filter(|_| self.current())
    }

    // A bounded decode can be used to prepare layout before the encoding is
    // certain. Only verified text may cross the presentation boundary. Use
    // the same cursor and retain all bytes for finish, including read-ahead.
    pub(crate) fn verify_text(&mut self, page: &mut DocumentPreview) -> StorageResult<bool> {
        if !self.current() || page.encoding_guessed {
            return Ok(false);
        }
        if !page.text_verified && page.encoding == "utf8" {
            // History needs the same guarantee for every byte before its
            // normalized UTF-16 anchor, not just the displayed substring.
            if super::codec::invariant_ascii_head(&self.bytes) {
                page.text_verified = true;
            } else {
                self.fill_remaining()?;
                let sample = &self.bytes[..self.bytes.len().min(FIRST_PAGE_BYTES)];
                page.text_verified =
                    !sample.contains(&0) && std::str::from_utf8(&self.bytes).is_ok();
            }
        }
        Ok(page.text_verified && self.current() && self.disk.matches(&self.path, &self.file))
    }

    pub(crate) fn verified_preview(&mut self) -> StorageResult<Option<DocumentPreview>> {
        let Some(mut page) = self.preview().cloned() else {
            return Ok(None);
        };
        Ok(self.verify_text(&mut page)?.then_some(page))
    }

    fn fill_remaining(&mut self) -> StorageResult<()> {
        let remaining = self
            .total_bytes()
            .checked_sub(self.bytes.len() as u64)
            .ok_or_else(changed)?;
        if remaining != 0 {
            self.bytes.reserve_exact(remaining as usize);
            if let Some(worker) = self.continuation.take() {
                let block = worker.join().map_err(|_| changed())??;
                self.bytes.extend_from_slice(&block);
            }
            let rest = self
                .total_bytes()
                .checked_sub(self.bytes.len() as u64)
                .ok_or_else(changed)?;
            (&*self.file).take(rest).read_to_end(&mut self.bytes)?;
        }
        if !self.is_complete() || !self.disk.matches(&self.path, &self.file) {
            return Err(changed());
        }
        Ok(())
    }

    /// A caller should pass only an already available result (try_recv). No
    /// I/O, lock on the cache directory or wait for a worker occurs here.
    pub fn visible_page(&self, candidate: Option<&PageCandidate>) -> Option<VisiblePage> {
        if !self.current() {
            return None;
        }
        if let (Some(window), Some(candidate)) = (&self.history, candidate) {
            if !self.trusted && self.preview.get().is_none() {
                if let Some(page) = candidate.accept(&self.pages, &self.path, &self.bytes, window) {
                    if !self.current() {
                        return None;
                    }
                    // Commit at most one first page. Replaying preview() and
                    // checking has_body() can reuse the validated text. If a
                    // concurrent fallback won, its page takes precedence.
                    if self.preview.set(Some(page.preview.clone())).is_ok() {
                        return self.current().then_some(page);
                    }
                }
            }
        }
        Some(VisiblePage {
            preview: self.preview()?.clone(),
            cache_hit: false,
            layout: None,
        })
    }

    pub(crate) fn has_body(&self) -> bool {
        let head = &self.bytes[..self.bytes.len().min(FIRST_PAGE_BYTES)];
        // Startup already decoded the target page. Reuse it before paying
        // for another 64 KiB decode merely to decide whether to animate.
        let body = |page: &DocumentPreview| super::has_document_text(&page.text);
        if self.preview.get().is_some() {
            self.preview().is_some_and(body)
                || files::prefix_has_body(&self.path, head, self.total_bytes())
        } else {
            // Do not materialize the fallback before a ready cache candidate.
            files::prefix_has_body(&self.path, head, self.total_bytes())
                || self.preview().is_some_and(body)
        }
    }

    pub(crate) fn can_stream_prefix(&self) -> bool {
        self.head
            && self.continuation.is_none()
            && self.bytes.len() == FIRST_PAGE_BYTES
            && self.preview().is_some_and(|page| {
                page.text_verified
                    && !page.encoding_guessed
                    && page.name.to_ascii_lowercase().ends_with(".txt")
                    && super::has_document_text(&page.text)
            })
    }

    /// Deliver the next contiguous, bounded prefix before reading any further
    /// bytes. Re-decoding both blocks together preserves split CRLF, UTF-8 and
    /// surrogate pairs. The original bytes remain the sole input to finish.
    pub(crate) fn publish_second_block(
        &mut self,
        publish: impl FnOnce(u64, String, usize),
    ) -> StorageResult<()> {
        if !self.can_stream_prefix() {
            return Ok(());
        }
        let Some(first) = self.preview().cloned() else {
            return Ok(());
        };
        let available = (self.total_bytes() as usize - self.bytes.len()).min(FIRST_PAGE_BYTES);
        if available == 0 {
            return Ok(());
        }
        let start = self.bytes.len();
        self.bytes.resize(start + available, 0);
        (&*self.file).read_exact(&mut self.bytes[start..])?;
        if !self.current() || !self.disk.matches(&self.path, &self.file) {
            return Err(changed());
        }
        let Some(joined) = preview_from_head(&self.path, &self.bytes, self.total_bytes()) else {
            return Ok(());
        };
        // Unmarked text is safe only while the entire enlarged prefix
        // remains invariant across all fallback decoders.
        if joined.text_verified
            && !joined.encoding_guessed
            && joined.encoding == first.encoding
            && joined.bom == first.bom
        {
            if let Some(text) = joined
                .text
                .strip_prefix(&first.text)
                .filter(|text| !text.is_empty())
            {
                let limit = text
                    .char_indices()
                    .scan(0, |units, (i, ch)| {
                        *units += ch.len_utf16();
                        Some((*units, i))
                    })
                    .find(|(units, _)| *units > FIRST_PAGE_BYTES)
                    .map_or(text.len(), |(_, i)| i);
                publish(
                    first.text.encode_utf16().count() as u64,
                    text[..limit].to_owned(),
                    self.bytes.len(),
                );
            }
        }
        Ok(())
    }

    pub fn total_bytes(&self) -> u64 {
        self.disk.fingerprint.length
    }

    /// `finish` is still required to obtain the authoritative document.
    pub fn is_complete(&self) -> bool {
        self.bytes.len() as u64 == self.total_bytes()
    }

    pub(crate) fn proof(&self) -> ReadProof {
        ReadProof {
            path: self.path.clone(),
            disk: self.disk,
            pages: self.pages.clone(),
            authority: self.authority,
            epoch: self.epoch,
        }
    }

    pub(crate) fn source_version(&self) -> String {
        files::digest(&serde_json::to_vec(&self.disk).expect("plain file identity"))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Storage {
    pub fn begin_document_read(
        &self,
        path: &Path,
        encoding: Option<&str>,
    ) -> StorageResult<DocumentReadSession> {
        self.begin_document_read_inner(path, encoding, true, ReadPlan::Sequential)
    }

    /// Call on the host's document worker after granting the path. Pass no
    /// ticket for the ordinary reader. Never join the optional worker, even
    /// on cancellation or failure. The caller continues with the same session.
    #[allow(dead_code)]
    pub fn begin_visible_document_read(
        self: &Arc<Self>,
        path: &Path,
        ticket: Option<&PageTicket>,
    ) -> StorageResult<(DocumentReadSession, Option<VisiblePage>)> {
        let probe = ticket.filter(|t| t.live(&self.pages)).and_then(|ticket| {
            let (send, receive) = mpsc::channel();
            let service = self.clone();
            let path = path.to_owned();
            let ticket = ticket.clone();
            let _worker = std::thread::Builder::new()
                .name("visible-page-probe".into())
                .spawn(move || {
                    if let Some(page) = service.probe_visible_page(&path, &ticket) {
                        let _ = send.send(page);
                    }
                })
                .ok()?;
            Some(receive)
        });
        self.read_while_probing(path, probe)
    }

    pub(super) fn read_while_probing(
        &self,
        path: &Path,
        probe: Option<mpsc::Receiver<PageCandidate>>,
    ) -> StorageResult<(DocumentReadSession, Option<VisiblePage>)> {
        let session = self.begin_document_read_inner(path, None, true, ReadPlan::Startup)?;
        let candidate = probe.and_then(|receiver| receiver.try_recv().ok());
        let page = session.visible_page(candidate.as_ref());
        Ok((session, page))
    }

    /// The activation path has already been validated by the host. This
    /// creates no grant. An ungranted activation cannot consume a cache entry.
    #[allow(dead_code)]
    pub fn begin_requested_document_read(
        &self,
        path: &Path,
        encoding: Option<&str>,
    ) -> StorageResult<DocumentReadSession> {
        self.begin_document_read_inner(path, encoding, false, ReadPlan::Sequential)
    }

    pub(crate) fn begin_picker_read(&self, path: &Path) -> StorageResult<DocumentReadSession> {
        // The renderer requests exactly one continuation. No speculative read
        // beyond the first 64 KiB while the user can still cancel the picker.
        self.preview_session(path, true)
    }

    pub(super) fn preview_session(
        &self,
        path: &Path,
        require_permission: bool,
    ) -> StorageResult<DocumentReadSession> {
        self.begin_document_read_inner(path, None, require_permission, ReadPlan::Preview)
    }

    fn begin_document_read_inner(
        &self,
        path: &Path,
        encoding: Option<&str>,
        require_permission: bool,
        plan: ReadPlan,
    ) -> StorageResult<DocumentReadSession> {
        let authority = self.pages.authority();
        let epoch = self.pages.epoch();
        let canonical = files::document_path(path, false)?;
        if require_permission && !self.lock()?.permitted(&canonical) {
            return Err(files::authorization_error());
        }
        let mut file = paths::open_file(&canonical, false)?;
        let disk = DiskVersion::read(&file)?;
        let length = disk.fingerprint.length;
        if length > MAX_BYTES as u64 {
            return Err(StorageError::invalid(crate::i18n::text("error.textSize")));
        }
        let mut bytes = vec![0u8; FIRST_PAGE_BYTES.min(length as usize)];
        file.read_exact(&mut bytes)?;
        let mut head = false;
        let mut history = None;
        if length > 0 && encoding.is_none_or(|value| value == "auto") {
            match self.read_record(&canonical)? {
                Some(record) if record.state.anchor != 0 || record.proof.is_some() => {
                    if let Some(proof) = record.proof {
                        history = proof.read(&record.state, &mut file, &mut bytes, disk)?;
                    }
                }
                _ => head = eligible(&canonical, length),
            }
        }
        if !disk.matches(&canonical, &file) {
            return Err(changed());
        }
        if self.pages.authority() != authority
            || (require_permission && !self.lock()?.permitted(&canonical))
        {
            return Err(files::authorization_error());
        }
        let file = Arc::new(file);
        let remaining = length as usize - bytes.len();
        // An eligible cold TXT read owns the cursor until it has published
        // its second block. Other formats and history retain read-ahead.
        let stream = plan == ReadPlan::Startup
            && head
            && canonical
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("txt"))
            && (bytes.starts_with(&[0xef, 0xbb, 0xbf])
                || bytes.starts_with(&[0xff, 0xfe])
                || bytes.starts_with(&[0xfe, 0xff])
                || super::codec::invariant_ascii_head(&bytes));
        let continuation = if plan != ReadPlan::Preview
            && !stream
            && (head || history.is_some())
            && remaining >= FIRST_PAGE_BYTES
        {
            read_ahead(&file, remaining)
        } else {
            None
        };
        Ok(DocumentReadSession {
            path: canonical,
            encoding: encoding.map(str::to_owned),
            trusted: !require_permission,
            file,
            continuation,
            disk,
            bytes,
            history,
            head,
            preview: OnceLock::new(),
            pages: self.pages.clone(),
            authority,
            epoch,
        })
    }

    pub fn finish_document_read(
        &self,
        session: DocumentReadSession,
    ) -> StorageResult<DocumentData> {
        self.finish_streamed_document_read(session, None)
    }

    pub(crate) fn finish_streamed_document_read(
        &self,
        mut session: DocumentReadSession,
        stream: Option<String>,
    ) -> StorageResult<DocumentData> {
        if !Arc::ptr_eq(&session.pages, &self.pages) || self.pages.authority() != session.authority
        {
            return Err(files::authorization_error());
        }
        if !session.disk.matches(&session.path, &session.file) {
            return Err(changed());
        }
        let prefix_len = session.bytes.len().min(2 * FIRST_PAGE_BYTES);
        session.fill_remaining()?;
        let (mut document, mut baseline) =
            files::decode_document(&session.path, &session.bytes, session.encoding.as_deref())?;
        // Carry proof of the bytes actually offered to this single-use reader.
        // An ASCII prefix does not establish the encoding used for saving.
        if let Some(session_id) =
            stream.filter(|_| session.head && !document.bom && document.encoding != "utf8")
        {
            let raw = &session.bytes[..prefix_len];
            let bytes = if codec::invariant_ascii_head(raw) {
                raw
            } else {
                &raw[..raw.len().min(FIRST_PAGE_BYTES)]
            };
            if codec::invariant_ascii_head(bytes) {
                let units = bytes.len()
                    - bytes.windows(2).filter(|pair| *pair == b"\r\n").count()
                    - usize::from(bytes.ends_with(b"\r"));
                document.invariant_ascii = Some(super::InvariantAscii {
                    session_id,
                    source_version: session.source_version(),
                    units,
                });
            }
        }
        if !session.disk.matches(&session.path, &session.file) {
            return Err(changed());
        }
        baseline.version = Some(session.disk);
        let mut state = self.lock()?;
        if self.pages.authority() != session.authority {
            return Err(files::authorization_error());
        }
        if state.permitted(&session.path) {
            state.cache(session.path, baseline);
        } else if !session.trusted {
            return Err(files::authorization_error());
        }
        drop(state);
        self.pages.after_read();
        Ok(document)
    }

    /// Ambiguous text waits for byte validation before the callback. The full
    /// document, index and baseline are still prepared by finish.
    #[allow(dead_code)]
    pub fn read_document_with_first_page(
        &self,
        path: &Path,
        encoding: Option<&str>,
        on_first_page: impl FnOnce(&DocumentPreview),
    ) -> StorageResult<DocumentData> {
        let mut session = self.begin_document_read(path, encoding)?;
        if let Some(preview) = session.verified_preview()? {
            on_first_page(&preview);
        }
        self.finish_document_read(session)
    }

    #[allow(dead_code)]
    pub fn read_requested_document_with_first_page(
        &self,
        path: &Path,
        encoding: Option<&str>,
        on_first_page: impl FnOnce(&DocumentPreview),
    ) -> StorageResult<DocumentData> {
        let mut session = self.begin_requested_document_read(path, encoding)?;
        if let Some(preview) = session.verified_preview()? {
            on_first_page(&preview);
        }
        self.finish_document_read(session)
    }
}

fn changed() -> StorageError {
    StorageError::invalid("文稿在读取期间发生变化，请重新打开。")
}
