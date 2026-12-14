use super::codec::{self, TextEncoding, TextFormat, MAX_BYTES};
use super::visible_pages::DiskVersion;
use super::{
    paths, profile, CreateInput, CreatedFile, DocumentData, FsNode, SaveInput, State, Storage,
    StorageError, StorageResult, Workspace,
};
use crate::i18n;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tempfile::NamedTempFile;

const MAX_TREE_ITEMS: usize = 3_000;
const MAX_TREE_DEPTH: usize = 12;
const AUTHORIZATION_ERROR: &str = "请通过“打开文件”授权访问此文档。";
const SUPPORTED_FILES: &str = "请选择 Markdown、TXT、HTML、Mermaid 或 XMind 文稿。";
const READ_ONLY_CONTAINER: &str = "XMind 是只读预览，请通过“导入 Markdown”创建新的可编辑文稿。";

/// Sparse normalized-unit checkpoints let view-state saves map a reading
/// anchor to an exact raw byte offset without rescanning the whole file.
const CHECKPOINT_UNITS: u64 = 64 * 1024;

#[derive(Clone, Debug)]
pub(super) struct Checkpoint {
    pub(super) units: u64,
    pub(super) byte: u64,
    // In memory only. Resume the authoritative SHA-256 over a bounded range
    // at close, without hashing the entire document a second time.
    pub(super) prefix: Sha256,
}

#[derive(Debug)]
pub(super) struct LineIndex {
    pub(super) checkpoints: Vec<Checkpoint>,
    pub(super) total_units: u64,
    pub(super) total_bytes: u64,
    pub(super) payload_start: u64,
}

#[derive(Clone)]
pub(super) struct Baseline {
    pub(super) revision: String,
    pub(super) format: TextFormat,
    pub(super) guessed: bool,
    pub(super) index: Option<Arc<LineIndex>>,
    pub(super) version: Option<DiskVersion>,
}

pub(super) fn authorization_error() -> StorageError {
    StorageError::invalid(AUTHORIZATION_ERROR)
}

pub(super) fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn disk_revision(file: &File) -> StorageResult<String> {
    let mut hash = Sha256::new();
    let mut limited = file.take(MAX_BYTES as u64 + 1);
    let mut buffer = [0; 65536];
    loop {
        let size = limited.read(&mut buffer)?;
        if size == 0 {
            break;
        }
        hash.update(&buffer[..size]);
        if limited.limit() == 0 {
            return Err(StorageError::invalid(i18n::text("error.textSize")));
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}

pub(super) fn document_path(path: &Path, allow_missing: bool) -> StorageResult<PathBuf> {
    if !paths::is_document(path) {
        return Err(StorageError::invalid(SUPPORTED_FILES));
    }
    let canonical = paths::canonical_file(path, allow_missing)?;
    if !paths::is_document(&canonical) {
        return Err(StorageError::invalid(SUPPORTED_FILES));
    }
    Ok(canonical)
}

fn load_bytes(path: &Path) -> StorageResult<Vec<u8>> {
    let file = paths::open_file(path, false)?;
    paths::read_bounded(&file, MAX_BYTES, i18n::text("error.textSize"))
}

fn load_existing_bytes(path: &Path) -> StorageResult<Option<Vec<u8>>> {
    match load_bytes(path) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(error) if error.is_missing() => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) type DocumentBodyProgress = Box<dyn FnOnce(String) + Send>;

pub(super) fn prefix_has_body(path: &Path, bytes: &[u8], length: u64) -> bool {
    if paths::is_xmind(path) {
        return bytes.starts_with(b"PK\x03\x04");
    }
    codec::decode_first_page(bytes, length).is_some_and(|page| super::has_document_text(&page.text))
}

pub(super) fn read_document(
    path: &Path,
    encoding: Option<&str>,
) -> StorageResult<(DocumentData, Baseline)> {
    read_document_with_body(path, encoding, None)
}

pub(super) fn read_document_with_body(
    path: &Path,
    encoding: Option<&str>,
    on_body: Option<DocumentBodyProgress>,
) -> StorageResult<(DocumentData, Baseline)> {
    let file = paths::open_file(path, false)?;
    let initial = DiskVersion::read(&file)?;
    let observer = on_body
        .filter(|_| encoding.is_none_or(|value| value == "auto"))
        .map(|report| {
            move |prefix: &[u8], length| {
                if prefix_has_body(path, prefix, length) {
                    if let Some(name) = path.file_name().and_then(|name| name.to_str()) {
                        report(name.to_owned());
                    }
                }
            }
        });
    let bytes =
        paths::read_bounded_with_prefix(&file, MAX_BYTES, i18n::text("error.textSize"), observer)?;
    let (document, mut baseline) = decode_document(path, &bytes, encoding)?;
    // The index enables random text access. It says nothing about the
    // identity of a legacy encoding or a read-only container during a switch.
    if !initial.matches(path, &file) {
        return Err(StorageError::Conflict);
    }
    baseline.version = Some(initial);
    Ok((document, baseline))
}

/// Decode bytes that were already read from `path`. The caller must keep the
/// bytes coherent with the file name; save-time conflict checks still use the
/// revision returned here.
pub(super) fn decode_document(
    path: &Path,
    bytes: &[u8],
    encoding: Option<&str>,
) -> StorageResult<(DocumentData, Baseline)> {
    if paths::is_xmind(path) {
        if encoding.is_some_and(|encoding| encoding != "auto") {
            return Err(StorageError::invalid(READ_ONLY_CONTAINER));
        }
        let baseline = Baseline {
            revision: digest(bytes),
            format: TextFormat::default(),
            guessed: false,
            index: None,
            version: None,
        };
        let mut document = document_data(path, String::new(), &baseline, false)?;
        document.encoding.clear();
        document.binary_base64 = Some(STANDARD.encode(bytes));
        return Ok((document, baseline));
    }
    let decoded = codec::decode(bytes, encoding)?;
    let index = index_for(&decoded.text, decoded.format, bytes);
    let baseline = Baseline {
        revision: indexed_revision(&index, bytes),
        format: decoded.format,
        guessed: decoded.guessed,
        index,
        version: None,
    };
    let markdown = if decoded.text.contains('\r') {
        codec::normalize(&decoded.text).into_owned()
    } else {
        decoded.text.into_owned()
    };
    let document = document_data(path, markdown, &baseline, decoded.guessed)?;
    Ok((document, baseline))
}

/// Build sparse checkpoints for the encodings whose raw bytes map directly
/// back from a decoded character. Legacy multi-byte encodings keep their
/// existing full-read behavior and get no random-access index.
fn index_for(text: &str, format: TextFormat, raw: &[u8]) -> Option<Arc<LineIndex>> {
    let total_bytes = raw.len() as u64;
    let utf16 = match format.encoding {
        TextEncoding::Utf8 => false,
        TextEncoding::Utf16Le | TextEncoding::Utf16Be => true,
        _ => return None,
    };
    let payload_start = if format.bom {
        format.encoding.mark().len() as u64
    } else {
        0
    };
    let mut prefix = Sha256::new();
    prefix.update(raw.get(..payload_start as usize)?);
    let mut checkpoints = vec![Checkpoint {
        units: 0,
        byte: payload_start,
        prefix: prefix.clone(),
    }];
    let mut units = 0u64;
    let mut byte = payload_start;
    let mut last = 0u64;
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        let (width, text_units) = match ch {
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
        units += text_units;
        byte += width;
        if units - last >= CHECKPOINT_UNITS || byte == total_bytes {
            prefix.update(raw.get(checkpoints.last()?.byte as usize..byte as usize)?);
            checkpoints.push(Checkpoint {
                units,
                byte,
                prefix: prefix.clone(),
            });
            last = units;
        }
    }
    if byte != total_bytes {
        // BOM handling or a decoder interaction did not reproduce the exact
        // raw bytes; do not offer an approximate window.
        return None;
    }
    Some(Arc::new(LineIndex {
        checkpoints,
        total_units: units,
        total_bytes,
        payload_start,
    }))
}

fn indexed_revision(index: &Option<Arc<LineIndex>>, bytes: &[u8]) -> String {
    index
        .as_deref()
        .and_then(|index| index.checkpoints.last())
        .map(|end| format!("{:x}", end.prefix.clone().finalize()))
        .unwrap_or_else(|| digest(bytes))
}

fn document_data(
    path: &Path,
    markdown: String,
    baseline: &Baseline,
    guessed: bool,
) -> StorageResult<DocumentData> {
    Ok(DocumentData {
        invariant_ascii: None,
        path: paths::path_string(path)?,
        name: paths::name(path)?,
        markdown,
        revision: baseline.revision.clone(),
        encoding: baseline.format.encoding.id().to_owned(),
        bom: baseline.format.bom,
        encoding_guessed: guessed,
        binary_base64: None,
    })
}

pub(super) struct WorkspaceSelectionState {
    selection: String,
    root: PathBuf,
    baseline: Option<(PathBuf, Baseline)>,
}

impl State {
    pub(super) fn authorize(&self, path: &Path, allow_missing: bool) -> StorageResult<PathBuf> {
        let canonical = document_path(path, allow_missing)?;
        if !self.permitted(&canonical) {
            return Err(StorageError::invalid(AUTHORIZATION_ERROR));
        }
        Ok(canonical)
    }

    pub(super) fn permitted(&self, canonical: &Path) -> bool {
        canonical.starts_with(&self.root) || self.grants.contains(canonical)
    }

    fn load(&mut self, path: PathBuf, encoding: Option<&str>) -> StorageResult<DocumentData> {
        let (document, baseline) = read_document(&path, encoding)?;
        self.cache(path, baseline);
        Ok(document)
    }

    pub(super) fn cache(&mut self, path: PathBuf, baseline: Baseline) {
        self.opened_paths.insert(path.clone());
        self.baselines.insert(path, baseline);
    }

    fn tree(&self) -> StorageResult<Workspace> {
        workspace_tree(&self.root, self.profile.flag("showHiddenFiles"))
    }
}

impl Storage {
    pub fn grant_file(&self, selected: &Path) -> StorageResult<PathBuf> {
        let canonical = document_path(selected, false)?;
        self.lock()?.grants.insert(canonical.clone());
        Ok(canonical)
    }

    pub fn authorize_file(&self, path: &Path) -> StorageResult<PathBuf> {
        self.lock()?.authorize(path, false)
    }

    #[cfg(any(test, feature = "native-startup"))]
    pub(crate) fn verify_target(&self, path: &Path, revision: &str) -> StorageResult<()> {
        let canonical = self.authorize_file(path)?;
        let disk = DiskVersion::published(&canonical).ok_or(StorageError::Conflict)?;
        let state = self.lock()?;
        if !state.permitted(&canonical)
            || !state
                .baselines
                .get(&canonical)
                .is_some_and(|base| base.version == Some(disk) && base.revision == revision)
        {
            return Err(StorageError::Conflict);
        }
        Ok(())
    }

    pub fn read_file(&self, path: &Path, encoding: Option<&str>) -> StorageResult<DocumentData> {
        let mut state = self.lock()?;
        let path = state.authorize(path, false)?;
        state.load(path, encoding)
    }

    pub(crate) fn read_file_with_body(
        &self,
        path: &Path,
        encoding: Option<&str>,
        on_body: Option<DocumentBodyProgress>,
    ) -> StorageResult<DocumentData> {
        let Some(on_body) = on_body else {
            return self.read_file(path, encoding);
        };
        let path = self.lock()?.authorize(path, false)?;
        let (document, baseline) = read_document_with_body(&path, encoding, Some(on_body))?;
        let mut state = self.lock()?;
        if !state.permitted(&path) {
            return Err(authorization_error());
        }
        state.cache(path, baseline);
        Ok(document)
    }

    pub fn workspace(&self, restore_document: bool) -> StorageResult<Workspace> {
        self.workspace_with_read_phase(restore_document, || {})
    }

    pub fn workspace_with_read_phase(
        &self,
        restore_document: bool,
        on_read: impl FnOnce(),
    ) -> StorageResult<Workspace> {
        let mut on_read = Some(on_read);
        // Snapshot the directory and the hidden-file setting, then scan without
        // holding the state lock so a first document read can proceed in
        // parallel with a large tree walk.
        let (root, show_hidden, last) = {
            let state = self.lock()?;
            (
                state.root.clone(),
                state.profile.flag("showHiddenFiles"),
                state.profile.last_document_path.clone(),
            )
        };
        let mut workspace = workspace_tree(&root, show_hidden)?;
        if !restore_document {
            return Ok(workspace);
        }
        if let Some(last) = last {
            if let Ok(path) = document_path(&last, false) {
                if let Some(start) = on_read.take() {
                    start();
                }
                if let Ok((document, baseline)) = read_document(&path, None) {
                    let mut state = self.lock()?;
                    if state.root == root {
                        state.grants.insert(path.clone());
                        state.cache(path, baseline);
                    }
                    workspace.document = Some(document);
                    return Ok(workspace);
                }
            }
        }
        if let Some((document, baseline)) = first_readable(&workspace.tree, &mut on_read) {
            let mut state = self.lock()?;
            if state.root == root {
                state.cache(PathBuf::from(&document.path), baseline);
            }
            workspace.document = Some(document);
        }
        Ok(workspace)
    }

    /// Scan the workspace tree for a startup/refresh request. The state lock is
    /// only held for the root and hidden-file snapshot, so opening a document
    /// no longer waits for a large directory walk.
    pub fn workspace_tree(&self) -> StorageResult<Workspace> {
        let (root, show_hidden) = {
            let state = self.lock()?;
            (state.root.clone(), state.profile.flag("showHiddenFiles"))
        };
        workspace_tree(&root, show_hidden)
    }

    /// Restore the last document recorded in the profile without scanning the
    /// workspace tree. A missing or unreadable last document is not an error:
    /// the caller falls back to a blank document while the sidebar loads.
    pub fn restore_last_document(
        &self,
        on_read: impl FnOnce(),
    ) -> StorageResult<Option<DocumentData>> {
        self.restore_last_document_with_body(on_read, None)
    }

    pub(crate) fn restore_last_document_with_body(
        &self,
        on_read: impl FnOnce(),
        on_body: Option<DocumentBodyProgress>,
    ) -> StorageResult<Option<DocumentData>> {
        let last = {
            let state = self.lock()?;
            state.profile.last_document_path.clone()
        };
        let Some(last) = last else {
            return Ok(None);
        };
        let path = match document_path(&last, false) {
            Ok(path) => path,
            Err(_) => return Ok(None),
        };
        on_read();
        let (document, baseline) = read_document_with_body(&path, None, on_body)?;
        let mut state = self.lock()?;
        state.grants.insert(path.clone());
        state.cache(path, baseline);
        Ok(Some(document))
    }

    #[cfg(test)]
    pub fn select_workspace(&self, root: &Path) -> StorageResult<Workspace> {
        let selected = self.prepare_workspace_selection(root, || {})?;
        self.commit_workspace_selection(&selected.selection, None)?;
        Ok(selected.workspace)
    }

    pub fn prepare_workspace_selection(
        &self,
        root: &Path,
        on_read: impl FnOnce(),
    ) -> StorageResult<super::WorkspaceSelection> {
        let mut on_read = Some(on_read);
        let root = paths::canonical_directory(root)?;
        let show_hidden = self.lock()?.profile.flag("showHiddenFiles");
        let mut workspace = workspace_tree(&root, show_hidden)?;
        let baseline = first_readable(&workspace.tree, &mut on_read).map(|(document, baseline)| {
            let path = PathBuf::from(&document.path);
            workspace.document = Some(document);
            (path, baseline)
        });
        let selection = uuid::Uuid::new_v4().to_string();
        self.lock()?.workspace_selection = Some(WorkspaceSelectionState {
            selection: selection.clone(),
            root,
            baseline,
        });
        Ok(super::WorkspaceSelection {
            selection,
            workspace,
        })
    }

    pub fn commit_workspace_selection(
        &self,
        selection: &str,
        current_path: Option<&Path>,
    ) -> StorageResult<()> {
        let mut state = self.lock()?;
        if !state
            .workspace_selection
            .as_ref()
            .is_some_and(|pending| pending.selection == selection)
        {
            return Err(StorageError::invalid("工作区选择已失效，请重新选择。"));
        }
        let pending = state.workspace_selection.take().unwrap();
        profile::save_workspace(&self.user_data.join("workspace.json"), &pending.root, true)?;
        // The previous editor still owns this path until its replacement commits.
        let previous = current_path
            .and_then(|path| state.authorize(path, false).ok())
            .filter(|path| state.opened_paths.contains(path));
        let previous = previous.map(|path| {
            let baseline = state.baselines.remove(&path);
            (path, baseline)
        });
        self.pages.revoke_authority();
        state.root = pending.root;
        state.grants.clear();
        state.baselines.clear();
        if let Some((path, baseline)) = previous {
            state.grants.insert(path.clone());
            if let Some(baseline) = baseline {
                state.cache(path, baseline);
            }
        }
        if let Some((path, baseline)) = pending.baseline {
            state.cache(path, baseline);
        }
        Ok(())
    }

    pub fn open_recent_file(&self, path: &Path) -> StorageResult<DocumentData> {
        let mut state = self.lock()?;
        if !state.profile.recent.iter().any(|recent| recent == path) {
            return Err(StorageError::invalid(
                "该文件不在最近文稿中，请使用“打开”选择。",
            ));
        }
        let path = document_path(path, false)?;
        let document = state.load(path.clone(), None)?;
        state.grants.insert(path);
        Ok(document)
    }

    pub(crate) fn open_recent_file_with_body(
        &self,
        path: &Path,
        on_body: Option<DocumentBodyProgress>,
    ) -> StorageResult<DocumentData> {
        let Some(on_body) = on_body else {
            return self.open_recent_file(path);
        };
        let not_recent = || StorageError::invalid("该文件不在最近文稿中，请使用“打开”选择。");
        if !self
            .lock()?
            .profile
            .recent
            .iter()
            .any(|recent| recent == path)
        {
            return Err(not_recent());
        }
        let canonical = document_path(path, false)?;
        let (document, baseline) = read_document_with_body(&canonical, None, Some(on_body))?;
        let mut state = self.lock()?;
        if !state.profile.recent.iter().any(|recent| recent == path) {
            return Err(not_recent());
        }
        state.grants.insert(canonical.clone());
        state.cache(canonical, baseline);
        Ok(document)
    }

    pub fn create_file(&self, input: CreateInput) -> StorageResult<CreatedFile> {
        let mut state = self.lock()?;
        let name = create_name(&input.name)?;
        codec::validate_text(&input.markdown)?;
        let path = state.authorize(&state.root.join(name), true)?;
        let markdown = codec::normalize(&input.markdown).into_owned();
        let mut format = TextFormat::default();
        format.retain_leading_character(&markdown);
        let bytes = codec::encode(&markdown, format, "preserve", None)?;
        let index = index_for(&markdown, format, &bytes);
        let mut baseline = Baseline {
            revision: indexed_revision(&index, &bytes),
            format,
            guessed: false,
            index,
            version: None,
        };
        let document = document_data(&path, markdown, &baseline, false)?;
        let workspace_before = state.tree()?;
        match paths::write_atomic(&path, &bytes, false) {
            Err(StorageError::Io(error)) if error.kind() == io::ErrorKind::AlreadyExists => {
                return Err(StorageError::invalid("同名文件已存在，请换一个名称。"));
            }
            result => result?,
        }
        baseline.version = DiskVersion::published(&path);
        state.cache(path, baseline);
        let workspace = state.tree().unwrap_or(workspace_before);
        Ok(CreatedFile {
            document,
            workspace,
        })
    }

    pub fn save_file(
        &self,
        input: SaveInput,
        selected: Option<&Path>,
    ) -> StorageResult<DocumentData> {
        codec::validate_text(&input.markdown)?;
        let mut state = self.lock()?;
        let source_input = input.path.as_deref().map(Path::new);
        let target = match selected {
            Some(path) => document_path(path, true)?,
            None if input.save_as || source_input.is_none() => {
                return Err(StorageError::invalid("请使用“另存为”选择文稿路径。"))
            }
            None => state
                .authorize(source_input.expect("checked above"), true)
                .map_err(|error| {
                    if error.is_missing() {
                        StorageError::Conflict
                    } else {
                        error
                    }
                })?,
        };
        let source = if selected.is_none() {
            Some(target.clone())
        } else {
            source_input.and_then(|path| document_path(path, true).ok())
        };
        if paths::is_xmind(&target)
            || source_input.is_some_and(paths::is_xmind)
            || source.as_deref().is_some_and(paths::is_xmind)
        {
            return Err(StorageError::invalid(READ_ONLY_CONTAINER));
        }
        let in_place = selected.is_none() || source.as_deref() == Some(&target);
        let _parents = paths::pin_parent(&target).map_err(|error| {
            if in_place && error.is_missing() {
                StorageError::Conflict
            } else {
                error
            }
        })?;
        let disk = load_existing_bytes(&target)?;
        let revision = disk.as_ref().map(|bytes| digest(bytes));
        if in_place {
            let expected = input
                .expected_revision
                .as_deref()
                .filter(|value| !value.is_empty());
            if expected.is_none() || expected != revision.as_deref() {
                return Err(StorageError::Conflict);
            }
            self.check_draft_base(&mut state, &target, expected.expect("checked above"))?;
        }
        let preferred_format = source.as_deref().and_then(|path| state.baselines.get(path));
        let copy_bytes = if !in_place {
            if let Some(source) = source.as_deref().filter(|path| state.permitted(path)) {
                // A failed or stale source read cannot prevent preserving edits at a new path.
                load_existing_bytes(source).ok().flatten().filter(|bytes| {
                    let expected = input
                        .expected_revision
                        .as_ref()
                        .or(preferred_format.map(|value| &value.revision));
                    expected.is_some_and(|expected| *expected == digest(bytes))
                })
            } else {
                None
            }
        } else {
            None
        };
        let original = if in_place {
            disk.as_deref()
        } else {
            copy_bytes.as_deref()
        };
        let decoded = original
            .map(|bytes| {
                codec::decode(
                    bytes,
                    preferred_format.map(|base| base.format.encoding.id()),
                )
            })
            .transpose()?;
        let source_format = decoded
            .as_ref()
            .map(|decoded| decoded.format)
            .or(preferred_format.map(|base| base.format))
            .unwrap_or_default();
        let mut format = source_format;
        if let Some(encoding) = input
            .encoding
            .as_deref()
            .map(TextEncoding::parse)
            .transpose()?
        {
            if encoding != source_format.encoding {
                format.encoding = encoding;
                format.bom = encoding.utf16();
            }
        }
        let ending = state.profile.text("lineEnding");
        let markdown = if input.markdown.contains('\r') {
            codec::normalize(&input.markdown).into_owned()
        } else {
            input.markdown
        };
        format.retain_leading_character(&markdown);
        let bytes = codec::encode(&markdown, format, ending, decoded.as_ref().zip(original))?;
        let changed = disk.as_deref() != Some(bytes.as_ref());
        let (formatted, index_text) = if changed {
            let decoded = codec::decode(&bytes, Some(format.encoding.id()))?;
            if !codec::equals_normalized(&decoded.text, &markdown) {
                return Err(StorageError::invalid(
                    "当前编码无法完整保留文稿内容，未覆盖原文件。请选择 UTF-8 另存。",
                ));
            }
            (decoded.format, Some(decoded.text.into_owned()))
        } else {
            (format, decoded.map(|decoded| decoded.text.into_owned()))
        };
        let index = index_text
            .as_deref()
            .and_then(|text| index_for(text, formatted, &bytes));
        let mut baseline = Baseline {
            revision: if changed {
                indexed_revision(&index, &bytes)
            } else {
                revision.clone().expect("bytes equal original")
            },
            format: formatted,
            guessed: false,
            index,
            version: None,
        };
        let document = document_data(&target, markdown, &baseline, false)?;
        if changed {
            let staged = paths::stage(&target, &bytes)?;
            commit_document(&target, staged, revision.as_deref())?;
        }
        baseline.version = DiskVersion::published(&target);
        state.grants.insert(target.clone());
        state.cache(target, baseline);
        Ok(document)
    }
}

pub(super) fn commit_document(
    path: &Path,
    staged: NamedTempFile,
    revision: Option<&str>,
) -> StorageResult<()> {
    let Some(expected) = revision else {
        paths::assert_no_links(path, true)?;
        return paths::publish(staged, path, false).map_err(|error| match error {
            StorageError::Io(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                StorageError::Conflict
            }
            error => error,
        });
    };
    let open_stable = || {
        paths::open_file(path, true).map_err(|error| match error {
            StorageError::Io(error)
                if error.kind() == io::ErrorKind::NotFound || error.raw_os_error() == Some(32) =>
            {
                StorageError::Conflict
            }
            other => other,
        })
    };
    paths::replace_open_file(staged, path, || {
        let pinned = open_stable()?;
        if disk_revision(&pinned)? != expected {
            return Err(StorageError::Conflict);
        }
        // Reopen the name after hashing to catch a replacement that occurred
        // while the hashed handle still referred to the previous file.
        let current = open_stable()?;
        if !same_file(&pinned, &current)? {
            return Err(StorageError::Conflict);
        }
        Ok((pinned, current))
    })
}

#[cfg(windows)]
fn same_file(first: &File, second: &File) -> StorageResult<bool> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION},
    };
    let file_id = |file: &File| -> StorageResult<(u32, u32, u32)> {
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // The live File owns a readable handle and info points to correctly sized storage.
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info) }
            .map_err(|_| io::Error::last_os_error())?;
        Ok((
            info.dwVolumeSerialNumber,
            info.nFileIndexHigh,
            info.nFileIndexLow,
        ))
    };
    Ok(file_id(first)? == file_id(second)?)
}

#[cfg(unix)]
fn same_file(first: &File, second: &File) -> StorageResult<bool> {
    use std::os::unix::fs::MetadataExt;
    let first = first.metadata()?;
    let second = second.metadata()?;
    Ok(first.dev() == second.dev() && first.ino() == second.ino())
}

fn create_name(input: &str) -> StorageResult<String> {
    let mut name = input.trim().to_owned();
    if name.is_empty() {
        return Err(StorageError::invalid("请输入文档名称。"));
    }
    if name.encode_utf16().count() > 120 || !paths::valid_component(&name) {
        return Err(StorageError::invalid(
            "名称不能包含路径、系统保留名称或特殊符号。",
        ));
    }
    if Path::new(&name).extension().is_none() {
        name.push_str(".md");
    }
    if !paths::is_text(Path::new(&name)) {
        return Err(StorageError::invalid(SUPPORTED_FILES));
    }
    Ok(name)
}

fn first_readable(
    tree: &[FsNode],
    on_read: &mut Option<impl FnOnce()>,
) -> Option<(DocumentData, Baseline)> {
    for node in tree {
        if let Some(children) = &node.children {
            if let Some(document) = first_readable(children, on_read) {
                return Some(document);
            }
        } else {
            if let Some(start) = on_read.take() {
                start();
            }
            if let Ok(document) = read_document(Path::new(&node.path), None) {
                return Some(document);
            }
        }
    }
    None
}

fn workspace_tree(root: &Path, show_hidden: bool) -> StorageResult<Workspace> {
    let mut scan = Scan {
        root,
        show_hidden,
        count: 0,
        truncated: false,
    };
    let tree = scan.walk(root, 0)?;
    Ok(Workspace {
        root: paths::path_string(root)?,
        tree,
        document: None,
        truncated: scan.truncated,
    })
}

struct Scan<'a> {
    root: &'a Path,
    show_hidden: bool,
    count: usize,
    truncated: bool,
}
impl Scan<'_> {
    fn walk(&mut self, directory: &Path, depth: usize) -> StorageResult<Vec<FsNode>> {
        if depth > MAX_TREE_DEPTH {
            self.truncated = true;
            return Ok(Vec::new());
        }
        paths::assert_no_links(directory, false)?;
        let mut entries = Vec::new();
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            let path = entry.path();
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            if name == "node_modules"
                || name.contains(".inkstone-")
                || !paths::valid_component(&name)
            {
                continue;
            }
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::PermissionDenied | io::ErrorKind::NotFound
                    ) =>
                {
                    self.truncated = true;
                    continue;
                }
                Err(error) => return Err(error.into()),
            };
            if paths::link(&metadata) || (!self.show_hidden && paths::hidden(&path, &metadata)) {
                continue;
            }
            if metadata.is_dir() || (metadata.is_file() && paths::is_document(&path)) {
                entries.push((metadata.is_dir(), name, path, metadata.len()));
            }
        }
        entries.sort_by(|(a_dir, a, _, _), (b_dir, b, _, _)| {
            b_dir.cmp(a_dir).then_with(|| compare_names(a, b))
        });
        let mut nodes = Vec::new();
        for (directory, name, path, bytes) in entries {
            if self.count >= MAX_TREE_ITEMS {
                self.truncated = true;
                break;
            }
            self.count += 1;
            let children = if directory {
                match self.walk(&path, depth + 1) {
                    Ok(children) => Some(children),
                    Err(StorageError::Io(error))
                        if matches!(
                            error.kind(),
                            io::ErrorKind::PermissionDenied | io::ErrorKind::NotFound
                        ) =>
                    {
                        self.truncated = true;
                        continue;
                    }
                    Err(StorageError::Invalid(_)) => {
                        self.truncated = true;
                        continue;
                    }
                    Err(error) => return Err(error),
                }
            } else {
                None
            };
            let relative = path
                .strip_prefix(self.root)
                .map_err(|_| StorageError::invalid("工作区路径无效。"))?;
            nodes.push(FsNode {
                name,
                path: paths::path_string(&path)?,
                relative_path: paths::path_string(relative)?,
                kind: if directory { "directory" } else { "file" },
                children,
                preview_eligible: !directory && super::preview::eligible(&path, bytes),
            });
        }
        Ok(nodes)
    }
}

pub(super) fn compare_names(a: &str, b: &str) -> Ordering {
    #[cfg(windows)]
    {
        use windows::{
            core::w,
            Win32::Globalization::{
                CompareStringEx, CSTR_GREATER_THAN, CSTR_LESS_THAN, SORT_DIGITSASNUMBERS,
            },
        };
        let left: Vec<u16> = a.encode_utf16().collect();
        let right: Vec<u16> = b.encode_utf16().collect();
        // The arrays are live for the call and the locale is a static NUL-terminated string.
        match unsafe {
            CompareStringEx(
                w!("zh-CN"),
                SORT_DIGITSASNUMBERS,
                &left,
                &right,
                None,
                None,
                None,
            )
        } {
            CSTR_LESS_THAN => return Ordering::Less,
            CSTR_GREATER_THAN => return Ordering::Greater,
            _ => {}
        }
    }
    a.cmp(b)
}
