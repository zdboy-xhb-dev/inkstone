//! Optional visible-page storage. No reads, probes or directory enumeration
//! are initiated by `page_ticket`, `preview` or `visible_page`.
#![allow(dead_code)] // Built in both configurations. Host opt-in is independent.
mod location;
pub(super) mod proof;
mod record;
#[cfg(test)]
mod tests;
mod version;

pub(super) use self::version::DiskVersion;
use self::{location::Location, record::Page};
use super::{
    files, paths, views::now_ms, DocumentPreview, DocumentViewState, Storage, StorageError,
    StorageResult,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, MutexGuard,
    },
    time::SystemTime,
};

const MAX_TEXT: usize = 64 * 1024;
const MAX_RECORD: usize = 128 * 1024;
const MAX_DIRECTORY: u64 = 8 * 1024 * 1024;
const TTL: u64 = 7 * 24 * 60 * 60 * 1000;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisiblePage {
    pub preview: DocumentPreview,
    pub cache_hit: bool,
    pub layout: Option<PageLayout>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PageLayout {
    pub key: String,
    pub lines: Vec<VisibleLine>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VisibleLine {
    pub start: u64,
    pub end: u64,
    pub x: i32,
    pub y: i32,
    pub baseline: i32,
    pub height: u32,
}

/// Clones share the same revocation. An old host intent cannot be promoted
/// into the next privacy epoch, even after the setting is enabled again.
#[derive(Clone)]
pub struct PageTicket {
    store: Arc<PageStore>,
    cancelled: Arc<AtomicBool>,
    authority: u64,
    pub(super) epoch: u64,
}

impl PageTicket {
    pub fn cancel(&self) {
        // Signal before entering the final commit section. Never wait for
        // disk reads, staging or the accounting worker.
        self.cancelled.store(true, Ordering::Release);
        drop(self.store.commit());
    }

    pub(super) fn live(&self, pages: &Arc<PageStore>) -> bool {
        Arc::ptr_eq(&self.store, pages)
            && !self.cancelled.load(Ordering::Acquire)
            && self.authority == pages.authority()
            && self.epoch == pages.epoch()
    }
}

pub struct PageCandidate {
    ticket: PageTicket,
    drafts: u64,
    path: PathBuf,
    page: Page,
    layout: Option<PageLayout>,
}

impl PageCandidate {
    pub(super) fn accept(
        &self,
        pages: &Arc<PageStore>,
        path: &Path,
        bytes: &[u8],
        window: &proof::Window,
    ) -> Option<VisiblePage> {
        let valid = || {
            self.ticket.live(pages)
                && self.drafts == pages.drafts.load(Ordering::Acquire)
                && self.page.fresh(self.ticket.epoch, now_ms())
        };
        if self.path != path || !valid() {
            return None;
        }
        let result = self.page.verify(path, bytes, window, self.layout.clone())?;
        valid().then_some(result)
    }
}

struct Inventory {
    size: u64,
    stamp: SystemTime,
}

pub(super) struct PageStore {
    profile: PathBuf,
    epoch: AtomicU64,
    authority: AtomicU64,
    drafts: AtomicU64,
    publish: Mutex<()>,
    // Separate from the short commit lock. A busy inventory means no write.
    inventory: Mutex<Option<Inventory>>,
    requested: AtomicBool,
}

impl PageStore {
    pub fn new(profile: &Path, epoch: u64) -> Arc<Self> {
        Arc::new(Self {
            profile: profile.to_owned(),
            epoch: AtomicU64::new(epoch),
            authority: AtomicU64::new(0),
            drafts: AtomicU64::new(0),
            publish: Mutex::new(()),
            inventory: Mutex::new(None),
            requested: AtomicBool::new(false),
        })
    }
    pub fn commit(&self) -> StorageResult<MutexGuard<'_, ()>> {
        self.publish
            .lock()
            .map_err(|_| StorageError::invalid("无法提交阅读位置。"))
    }
    pub fn authority(&self) -> u64 {
        self.authority.load(Ordering::Acquire)
    }
    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::Acquire)
    }
    pub fn revoke_authority(&self) {
        let _guard = self.commit();
        self.authority.fetch_add(1, Ordering::AcqRel);
    }
    pub fn draft_changed(&self) {
        // The caller holds the normal draft-state guard. Invalidate in-flight
        // cache reads and writes before publishing a new draft to disk.
        let _guard = self.commit();
        self.drafts.fetch_add(1, Ordering::AcqRel);
    }
    pub fn forget(&self, epoch: u64) {
        self.epoch.store(epoch, Ordering::Release);
    }

    pub fn after_read(self: &Arc<Self>) {
        if self.requested.swap(false, Ordering::AcqRel) {
            self.schedule_cleanup(false);
        }
    }
    pub fn schedule_cleanup(self: &Arc<Self>, disabled: bool) {
        let store = self.clone();
        let purge_epoch = disabled.then(|| self.epoch());
        let _ = std::thread::Builder::new()
            .name("visible-page-cleanup".into())
            .spawn(move || {
                let _ = store.maintain(purge_epoch);
            });
    }

    // Only a background/idle worker enters here. Never enumerate on the probe,
    // launch or close paths. Unrecognized names are charged, never deleted.
    fn maintain(&self, purge_epoch: Option<u64>) -> Option<()> {
        let mut inventory = self.inventory.lock().ok()?;
        *inventory = None;
        let location = Location::open(self, false)?;
        let epoch = self.epoch();
        let now = now_ms();
        let mut total = 0u64;
        let mut entries = Vec::new();
        for entry in fs::read_dir(&location.directory).ok()? {
            if epoch != self.epoch() {
                return None;
            }
            let path = entry.ok()?.path();
            let metadata = fs::symlink_metadata(&path).ok()?;
            if paths::link(&metadata) || !metadata.is_file() {
                return None;
            }
            total = total.checked_add(metadata.len())?;
            let name = path.file_name()?.to_str()?;
            // No writer in this profile can be staging while we own inventory.
            // Clean up only our own interrupted temporary files.
            if name
                .strip_prefix(".inkstone-page-")
                .and_then(|n| n.strip_suffix(".tmp"))
                .is_some_and(|id| id.len() == 16 && id.bytes().all(|b| b.is_ascii_alphanumeric()))
            {
                if !location.regular(&path) {
                    return None;
                }
                entries.push((None, path, metadata.len()));
                continue;
            }
            let Some(key) = name.strip_suffix(".json") else {
                continue;
            };
            if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
                continue;
            }
            if !location.regular(&path) {
                return None;
            }
            let written = if purge_epoch == Some(epoch) {
                None
            } else {
                read_record(&path, key)
                    .and_then(|(page, _)| page.fresh(epoch, now).then_some(page.written_ms))
            };
            entries.push((written, path, metadata.len()));
        }
        entries.sort_unstable();
        for (written, path, length) in entries {
            if written.is_some() && total <= MAX_DIRECTORY - MAX_RECORD as u64 {
                break;
            }
            if epoch != self.epoch() {
                return None;
            }
            if !location.regular(&path) {
                return None;
            }
            fs::remove_file(path).ok()?;
            total = total.checked_sub(length)?;
        }
        let stamp = location.directory.metadata().ok()?.modified().ok()?;
        *inventory = Some(Inventory { size: total, stamp });
        Some(())
    }
}

fn read_record(file: &Path, key: &str) -> Option<(Page, Option<PageLayout>)> {
    let input = paths::open_file(file, false).ok()?;
    let bytes = paths::read_bounded(&input, MAX_RECORD, "页面缓存过大。").ok()?;
    Page::decode(&bytes, key)
}

fn key(path: &Path) -> StorageResult<String> {
    Ok(files::digest(paths::path_string(path)?.as_bytes()))
}

impl Storage {
    pub(crate) fn history_ticket(&self) -> Option<PageTicket> {
        let state = self.lock().ok()?;
        if !state.profile.flag("rememberRecent") {
            return None;
        }
        Some(PageTicket {
            store: self.pages.clone(),
            epoch: self.pages.epoch(),
            authority: self.pages.authority(),
            cancelled: Arc::new(AtomicBool::new(false)),
        })
    }

    pub fn page_ticket(&self) -> Option<PageTicket> {
        let ticket = self.history_ticket()?;
        self.pages.requested.store(true, Ordering::Release);
        Some(ticket)
    }

    /// A separate worker can also run this after a non-session restore.
    pub fn maintain_visible_pages(&self) {
        let _ = self.pages.maintain(None);
    }

    // Do not parse a potentially huge draft under the main state lock in the
    // optional probe. Only a definite NotFound is a clean draft decision. The
    // normal recovery path still calls load_draft and reports malformed data.
    fn no_draft(&self, path: &Path) -> bool {
        let Ok(file) = self.draft_file(Some(path)) else {
            return false;
        };
        [&file, &file.with_extension("retained.json")]
            .iter()
            .all(|path| matches!(paths::open_file(path, false), Err(error) if error.is_missing()))
    }

    /// Single-entry worker. Authorize before touching the cache. This never
    /// opens, seeks or reads the document. The foreground reader does not join it.
    pub fn probe_visible_page(&self, path: &Path, ticket: &PageTicket) -> Option<PageCandidate> {
        if !ticket.live(&self.pages) {
            return None;
        }
        let canonical = self.resolve_authorized(path).ok()?;
        let drafts = self.pages.drafts.load(Ordering::Acquire);
        if !self.no_draft(&canonical) {
            return None;
        }
        let key = key(&canonical).ok()?;
        let location = Location::open(&self.pages, false)?;
        let file = location.record(&key);
        if !location.regular(&file) {
            return None;
        }
        let (page, layout) = read_record(&file, &key)?;
        if !page.fresh(ticket.epoch, now_ms())
            || !ticket.live(&self.pages)
            || drafts != self.pages.drafts.load(Ordering::Acquire)
            || !self.lock().ok()?.permitted(&canonical)
        {
            return None;
        }
        Some(PageCandidate {
            ticket: ticket.clone(),
            drafts,
            path: canonical,
            page,
            layout,
        })
    }

    /// Use this only for a confirmed close, after resolving save/discard and
    /// obtaining the final path, baseline revision, view and native line boxes.
    pub fn save_visible_page(
        &self,
        path: &Path,
        view: &DocumentViewState,
        layout: Option<&PageLayout>,
        ticket: &PageTicket,
    ) -> StorageResult<()> {
        if !ticket.live(&self.pages) {
            return Ok(());
        }
        let canonical = self.resolve_authorized(path)?;
        let drafts = self.pages.drafts.load(Ordering::Acquire);
        let txt = canonical
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("txt"));
        if !self.no_draft(&canonical)
            || !(view.mode == "source" || (txt && view.mode == "reading"))
            || view.revision.is_none()
        {
            return Ok(());
        }
        let Some((record, Some(page), reader)) =
            self.prepare_view(&canonical, view.clone(), ticket, true)?
        else {
            return Ok(());
        };
        let disk = page.source.proof.disk;
        if !super::preview::eligible(&canonical, disk.fingerprint.length)
            || view.anchor != record.state.anchor
            || view.revision != record.state.revision
            || !ticket.live(&self.pages)
        {
            return Ok(());
        }
        let key = key(&canonical)?;
        let Some(bytes) = Page::encode(
            key.clone(),
            ticket.epoch,
            now_ms(),
            &record.state,
            page,
            layout,
        ) else {
            return Ok(());
        };
        let Ok(mut inventory) = self.pages.inventory.try_lock() else {
            return Ok(());
        };
        let Some(location) = Location::open(&self.pages, true) else {
            return Ok(());
        };
        let stamp = location.directory.metadata()?.modified()?;
        let total = match &*inventory {
            _ if location.created => 0,
            Some(known) if known.stamp == stamp => known.size,
            _ => return Ok(()),
        };
        if total.saturating_add(bytes.len() as u64) > MAX_DIRECTORY {
            return Ok(());
        }
        let target = location.record(&key);
        let prior = match fs::symlink_metadata(&target) {
            Ok(meta) if location.regular(&target) => meta.len(),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => 0,
            _ => return Ok(()),
        };
        let Some(remaining) = total.checked_sub(prior) else {
            return Ok(());
        };
        let (view_file, view_temp, _parents) = self.stage_view(&canonical, &record)?;
        let Some(temporary) = location.stage(&bytes) else {
            return Ok(());
        };
        if !ticket.live(&self.pages)
            || !location.regular(temporary.path())
            || !self.no_draft(&canonical)
            || !disk.matches(&canonical, &reader)
            || paths::assert_no_links(&target, true).is_err()
        {
            return Ok(());
        }
        let state = self.lock()?;
        if !state.permitted(&canonical)
            || !state.profile.flag("rememberRecent")
            || state.baselines.get(&canonical).is_none_or(|base| {
                Some(&base.revision) != view.revision.as_ref() || base.version != Some(disk)
            })
        {
            return Ok(());
        }
        let guard = self.pages.commit()?;
        drop(state);
        if !ticket.live(&self.pages) || drafts != self.pages.drafts.load(Ordering::Acquire) {
            return Ok(());
        }
        paths::publish(view_temp, &view_file, true)?;
        if !ticket.live(&self.pages) || drafts != self.pages.drafts.load(Ordering::Acquire) {
            return Ok(());
        }
        paths::publish(temporary, &target, true)?;
        drop(guard);
        *inventory = Some(Inventory {
            size: remaining + bytes.len() as u64,
            stamp: location.directory.metadata()?.modified()?,
        });
        Ok(())
    }
}
