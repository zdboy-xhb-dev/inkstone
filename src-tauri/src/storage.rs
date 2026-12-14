mod codec;
mod drafts;
mod files;
pub(crate) use files::DocumentBodyProgress;
mod images;
mod paths;
mod preview;
mod profile;
mod session;
mod siblings;
mod views;
mod visible_pages;

#[allow(unused_imports)]
pub use self::visible_pages::{PageCandidate, PageLayout, PageTicket, VisibleLine, VisiblePage};

pub(crate) use self::preview::eligible as preview_eligible;

use crate::i18n;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

pub use self::drafts::{Draft, LegacySnapshot, MigrationReport, VersionedDraft};
pub use self::profile::{Preferences, PreferencesPatch};
// Named by the command/startup worker; kept re-exported for that boundary.
#[allow(unused_imports)]
pub use self::session::DocumentReadSession;
pub(crate) use self::session::ReadProof;
pub use self::siblings::DocumentSiblings;
pub use self::views::DocumentViewState;

pub type StorageResult<T> = Result<T, StorageError>;

#[derive(Debug)]
pub enum StorageError {
    Invalid(String),
    Conflict,
    Io(io::Error),
    Json(serde_json::Error),
}

impl StorageError {
    fn invalid(message: impl Into<String>) -> Self {
        Self::Invalid(message.into())
    }

    fn is_missing(&self) -> bool {
        matches!(self, Self::Io(error) if error.kind() == io::ErrorKind::NotFound)
    }
}

impl fmt::Display for StorageError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(message) => f.write_str(message),
            Self::Conflict => f.write_str(i18n::text("error.conflict")),
            Self::Io(error) => write!(f, "文件操作失败：{error}"),
            Self::Json(error) => write!(f, "本地数据格式无效：{error}"),
        }
    }
}

impl std::error::Error for StorageError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Io(error) => Some(error),
            Self::Json(error) => Some(error),
            _ => None,
        }
    }
}

impl From<io::Error> for StorageError {
    fn from(error: io::Error) -> Self {
        Self::Io(error)
    }
}

impl From<serde_json::Error> for StorageError {
    fn from(error: serde_json::Error) -> Self {
        Self::Json(error)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvariantAscii {
    pub session_id: String,
    pub source_version: String,
    pub units: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentData {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub invariant_ascii: Option<InvariantAscii>,
    pub path: String,
    pub name: String,
    pub markdown: String,
    pub revision: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub encoding: String,
    pub bom: bool,
    pub encoding_guessed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_base64: Option<String>,
}

/// Match the renderer's Unicode White_Space + BOM test. This is a document
/// property, independent of whether the current viewport contains glyphs.
pub(crate) fn has_document_text(value: &str) -> bool {
    value
        .chars()
        .any(|ch| !ch.is_whitespace() && ch != '\u{feff}')
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentPreview {
    pub path: String,
    pub name: String,
    /// Either the file head or, when `viewStart` is set, a bounded history
    /// window around the saved anchor. A history window is not a prefix of the
    /// full document.
    pub text: String,
    pub encoding: String,
    pub bom: bool,
    pub encoding_guessed: bool,
    /// The original byte range has an unambiguous display interpretation.
    pub text_verified: bool,
    pub total_bytes: u64,
    /// Raw bytes represented by `text` (prefix bytes or window bytes).
    pub head_bytes: u64,
    /// Normalized UTF-16 offset of `text[0]` in the full document. Present
    /// only for a bounded history window, never for a first-page preview.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_start: Option<u64>,
    /// Offset of the saved reading anchor inside `text`, in UTF-16 units.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_anchor: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_scroll_top: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_mode: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_page_offset: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view_page_inset: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupDocument {
    pub path: String,
    pub name: String,
    pub bytes: u64,
    pub preview_eligible: bool,
    /// Last persisted reading position, when `rememberRecent` allows it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view: Option<DocumentViewState>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FsNode {
    pub name: String,
    pub path: String,
    pub relative_path: String,
    pub kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub children: Option<Vec<FsNode>>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub preview_eligible: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    pub root: String,
    pub tree: Vec<FsNode>,
    pub document: Option<DocumentData>,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSelection {
    pub selection: String,
    #[serde(flatten)]
    pub workspace: Workspace,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveInput {
    pub path: Option<String>,
    pub markdown: String,
    #[serde(default)]
    pub save_as: bool,
    pub expected_revision: Option<String>,
    pub encoding: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateInput {
    pub name: String,
    pub markdown: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CreatedFile {
    pub document: DocumentData,
    pub workspace: Workspace,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageSource {
    pub document_path: Option<String>,
    pub src: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ImageReference {
    pub src: String,
    pub alt: String,
}

struct State {
    root: PathBuf,
    profile: profile::Profile,
    grants: HashSet<PathBuf>,
    baselines: HashMap<PathBuf, files::Baseline>,
    opened_paths: HashSet<PathBuf>,
    draft_bases: HashMap<PathBuf, Option<String>>,
    draft_writes: HashMap<PathBuf, String>,
    displayed_document: siblings::DisplayedDocument,
    workspace_selection: Option<files::WorkspaceSelectionState>,
}

pub struct Storage {
    user_data: PathBuf,
    workspace_override: Option<PathBuf>,
    state: Mutex<State>,
    pages: std::sync::Arc<visible_pages::PageStore>,
}

impl Storage {
    pub fn open(user_data: &Path, workspace_override: Option<&Path>) -> StorageResult<Self> {
        let user_data = paths::ensure_directory(user_data)?;
        let profile = profile::Profile::load(&user_data.join("preferences.json"))?;
        let workspace_override = workspace_override
            .map(paths::canonical_directory)
            .transpose()?;
        let root = match &workspace_override {
            Some(root) => root.clone(),
            None => profile::load_workspace(&user_data.join("workspace.json"))?
                .map_or_else(|| profile::default_workspace(&user_data), Ok)?,
        };
        let storage = Self {
            pages: visible_pages::PageStore::new(&user_data, profile.history_epoch),
            user_data,
            workspace_override,
            state: Mutex::new(State {
                root,
                profile,
                grants: HashSet::new(),
                baselines: HashMap::new(),
                opened_paths: HashSet::new(),
                draft_bases: HashMap::new(),
                draft_writes: HashMap::new(),
                displayed_document: siblings::DisplayedDocument::default(),
                workspace_selection: None,
            }),
        };
        // A profile that already disallows recent history must not keep old
        // reading-position records from a previous run on disk.
        if !storage.lock()?.profile.flag("rememberRecent") {
            // The privacy transition has already been persisted. Opening a
            // disabled profile must not rewrite preferences on every launch.
            let _ = storage.remove_views();
            storage.pages.schedule_cleanup(true);
        }
        Ok(storage)
    }

    fn lock(&self) -> StorageResult<MutexGuard<'_, State>> {
        self.state
            .lock()
            .map_err(|_| StorageError::invalid("本地文稿服务暂不可用，请重新打开应用。"))
    }

    pub fn root(&self) -> StorageResult<PathBuf> {
        Ok(self.lock()?.root.clone())
    }
}

#[cfg(test)]
mod tests;
