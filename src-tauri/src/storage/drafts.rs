use super::{codec, files, paths, profile, State, Storage, StorageError, StorageResult};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

const LEGACY_DRAFT_PREFIX: &str = "inkstone:draft:v1:";
const UNTITLED: &str = "__untitled";
const DRAFT_FILE_LIMIT: u64 = 12 * codec::MAX_TEXT_BYTES as u64 + 4096;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub markdown: String,
    pub base_revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_markdown: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionedDraft {
    #[serde(flatten)]
    pub draft: Draft,
    pub draft_id: String,
}

// A late recovery belongs to the previous session. Keep the normal slot
// available for the new edits, including after a crash or an in-place save.
fn retained(file: &Path) -> PathBuf {
    file.with_extension("retained.json")
}

fn read_versioned(file: &Path) -> StorageResult<Option<VersionedDraft>> {
    Ok(read_draft(file)?.map(|draft| VersionedDraft {
        draft_id: draft_stamp(file, &draft),
        draft,
    }))
}

impl Draft {
    fn validate(&mut self) -> StorageResult<()> {
        codec::validate_text(&self.markdown)?;
        if let Some(base) = &self.base_markdown {
            codec::validate_text(base)?;
        }
        if self.base_revision.as_ref().is_some_and(|value| {
            value.len() != 64
                || !value
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        }) {
            // Early drafts may have an empty or absent base. Never infer it
            // from the disk contents being opened by the current process.
            self.base_revision = None;
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacySnapshot {
    pub preferences_file: Option<PathBuf>,
    pub workspace_file: Option<PathBuf>,
    #[serde(default)]
    pub drafts: Vec<(Option<PathBuf>, Draft)>,
}

impl LegacySnapshot {
    /// Decode old v1 localStorage values read from an isolated browser copy.
    /// Each invalid record is returned to the host and can be retried on its own.
    pub fn add_web_storage(&mut self, values: BTreeMap<String, String>) -> Vec<String> {
        let mut errors = Vec::new();
        for (key, value) in values {
            let Some(key) = key.strip_prefix(LEGACY_DRAFT_PREFIX) else {
                continue;
            };
            if key.is_empty() {
                errors.push("旧草稿缺少文稿路径。".to_owned());
                continue;
            }
            match serde_json::from_str::<Draft>(&value) {
                Ok(draft) => self
                    .drafts
                    .push(((key != UNTITLED).then(|| PathBuf::from(key)), draft)),
                Err(error) => errors.push(format!("旧草稿“{key}”格式无效：{error}")),
            }
        }
        errors
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationReport {
    pub imported_preferences: usize,
    pub imported_workspace: usize,
    pub imported_drafts: usize,
    pub skipped: Vec<String>,
    pub errors: Vec<String>,
}

#[derive(Default, Serialize, Deserialize)]
struct Receipt {
    processed: BTreeSet<String>,
}

fn path_key(path: &Path) -> StorageResult<PathBuf> {
    if !paths::is_text(path) {
        return Err(StorageError::invalid("草稿的文稿路径无效。"));
    }
    match paths::canonical_file(path, true) {
        Ok(path) => Ok(path),
        Err(error) if error.is_missing() => {
            paths::assert_no_links(path, true)?;
            Ok(path.to_owned())
        }
        Err(error) => Err(error),
    }
}

fn authorized_key(state: &State, path: Option<&Path>) -> StorageResult<Option<PathBuf>> {
    let Some(path) = path else {
        return Ok(None);
    };
    let key = path_key(path)?;
    if state.opened_paths.contains(&key) || state.authorize(path, true).is_ok() {
        return Ok(Some(key));
    }
    Err(StorageError::invalid("请先打开文稿，再访问其恢复草稿。"))
}

fn read_draft(file: &Path) -> StorageResult<Option<Draft>> {
    let file = match paths::open_file(file, false) {
        Ok(file) => file,
        Err(error) if error.is_missing() => return Ok(None),
        Err(error) => return Err(error),
    };
    if file.metadata()?.len() > DRAFT_FILE_LIMIT {
        return Err(StorageError::invalid("本地恢复草稿过大。"));
    }
    let mut draft: Draft =
        serde_json::from_reader(BufReader::new(file).take(DRAFT_FILE_LIMIT + 1))?;
    draft.validate()?;
    Ok(Some(draft))
}

fn write_draft(file: &Path, draft: &Draft, replace: bool) -> StorageResult<()> {
    paths::ensure_directory(
        file.parent()
            .ok_or_else(|| StorageError::invalid("草稿目录无效。"))?,
    )?;
    paths::write_atomic_with(file, replace, |output| {
        let mut buffer = BufWriter::new(output);
        serde_json::to_writer(&mut buffer, draft)?;
        buffer.flush()?;
        Ok(())
    })
}

impl Storage {
    pub(super) fn draft_file(&self, key: Option<&Path>) -> StorageResult<PathBuf> {
        let id = match key {
            Some(path) => files::digest(paths::path_string(path)?.as_bytes()),
            None => "untitled".to_owned(),
        };
        Ok(self.user_data.join("drafts").join(format!("{id}.json")))
    }

    pub fn load_draft(&self, path: Option<&Path>) -> StorageResult<Option<Draft>> {
        Ok(self.load_draft_versioned(path)?.map(|record| record.draft))
    }

    pub fn load_draft_versioned(
        &self,
        path: Option<&Path>,
    ) -> StorageResult<Option<VersionedDraft>> {
        let mut state = self.lock()?;
        let key = authorized_key(&state, path)?;
        let file = self.draft_file(key.as_deref())?;
        let result = read_versioned(&file).and_then(|active| match active {
            Some(record) => Ok(Some(record)),
            None => read_versioned(&retained(&file)),
        });
        if !matches!(result, Ok(None)) {
            // A malformed or inaccessible draft is also a recovery decision.
            self.pages.draft_changed();
        }
        let draft = result?;
        if let Some(key) = key {
            match &draft {
                Some(draft) => {
                    state
                        .draft_bases
                        .insert(key, draft.draft.base_revision.clone());
                }
                None => {
                    state.draft_bases.remove(&key);
                }
            }
        }
        Ok(draft)
    }

    #[cfg(test)]
    pub fn save_draft(&self, path: Option<&Path>, draft: Draft) -> StorageResult<()> {
        self.save_draft_checked(path, draft, None).map(drop)
    }

    pub fn save_draft_checked(
        &self,
        path: Option<&Path>,
        mut draft: Draft,
        expected: Option<&str>,
    ) -> StorageResult<String> {
        draft.validate()?;
        let mut state = self.lock()?;
        let key = authorized_key(&state, path)?;
        let mut file = self.draft_file(key.as_deref())?;
        // No receipt means create only. For an update, re-read under the
        // same lock as the atomic write. A matching disk baseline alone
        // cannot distinguish two different drafts of the same document.
        if let Some(expected) = expected {
            let existing = match read_versioned(&file)? {
                Some(active) => active,
                None => {
                    file = retained(&file);
                    read_versioned(&file)?.ok_or(StorageError::Conflict)?
                }
            };
            if existing.draft_id != expected || existing.draft.base_revision != draft.base_revision
            {
                return Err(StorageError::Conflict);
            }
        }
        self.pages.draft_changed();
        write_draft(&file, &draft, expected.is_some())?;
        let id = draft_stamp(&file, &draft);
        if let Some(key) = key {
            state.draft_writes.insert(key.clone(), id.clone());
            state.draft_bases.insert(key, draft.base_revision);
        }
        Ok(id)
    }

    #[cfg(test)]
    pub fn remove_draft(&self, path: Option<&Path>) -> StorageResult<()> {
        if let Some(record) = self.load_draft_versioned(path)? {
            self.remove_draft_checked(path, Some(&record.draft_id), false)?;
        }
        Ok(())
    }

    pub fn remove_draft_checked(
        &self,
        path: Option<&Path>,
        expected: Option<&str>,
        retain: bool,
    ) -> StorageResult<()> {
        let mut state = self.lock()?;
        let key = authorized_key(&state, path)?;
        let Some(expected) = expected.or_else(|| {
            key.as_ref()
                .and_then(|k| state.draft_writes.get(k).map(String::as_str))
        }) else {
            // Native cleanup can only remove a version written in this process.
            return Ok(());
        };
        let primary = self.draft_file(key.as_deref())?;
        let backup = retained(&primary);
        let (file, record) = match read_versioned(&primary)? {
            Some(active) => (&primary, active),
            None => match read_versioned(&backup)? {
                Some(record) => (&backup, record),
                None => return Ok(()),
            },
        };
        if record.draft_id != expected {
            return Err(StorageError::Conflict);
        }
        self.pages.draft_changed();
        if retain && file == &primary {
            // Publish the independent recovery slot first. Never overwrite
            // another unresolved recovery, even if its baseline matches.
            if let Some(prior) = read_versioned(&backup)? {
                if prior.draft_id != draft_stamp(&backup, &record.draft) {
                    return Err(StorageError::Conflict);
                }
            } else {
                write_draft(&backup, &record.draft, false)?;
            }
        }
        if !retain || file == &primary {
            paths::assert_no_links(file, true)?;
            fs::remove_file(file)?;
        }
        if let Some(key) = key {
            state.draft_bases.remove(&key);
            state.draft_writes.remove(&key);
        }
        Ok(())
    }

    pub(super) fn check_draft_base(
        &self,
        state: &mut State,
        key: &Path,
        expected: &str,
    ) -> StorageResult<()> {
        let base = match state.draft_bases.get(key) {
            Some(base) => Some(base.clone()),
            None => {
                let draft = read_draft(&self.draft_file(Some(key))?)?;
                draft.map(|draft| {
                    state
                        .draft_bases
                        .insert(key.to_owned(), draft.base_revision.clone());
                    draft.base_revision
                })
            }
        };
        if base.is_some_and(|base| base.as_deref() != Some(expected)) {
            return Err(StorageError::Conflict);
        }
        Ok(())
    }

    pub fn migrate_legacy(&self, source: &LegacySnapshot) -> StorageResult<MigrationReport> {
        let mut state = self.lock()?;
        let marker = self.user_data.join("legacy-migration-v1.json");
        let mut receipt: Receipt = profile::read_json(&marker)?
            .map(serde_json::from_value)
            .transpose()?
            .unwrap_or_default();
        let mut report = MigrationReport::default();
        let mut changed = false;
        if let Some(file) = &source.preferences_file {
            let result = (|| -> StorageResult<()> {
                let Some(value) = profile::read_json(file)? else {
                    report.skipped.push("未找到旧版偏好。".to_owned());
                    return Ok(());
                };
                if !value
                    .get("preferences")
                    .is_some_and(serde_json::Value::is_object)
                {
                    return Err(StorageError::invalid("旧偏好缺少 preferences 对象。"));
                }
                let stamp = json_stamp("preferences", &value)?;
                let destination = self.user_data.join("preferences.json");
                if receipt.processed.contains(&stamp) || path_exists(&destination)? {
                    report
                        .skipped
                        .push("已有新版偏好或该快照已处理。".to_owned());
                } else {
                    let imported = profile::Profile::from_value(&value);
                    profile::write_json(&destination, &imported, false)?;
                    state.profile = imported;
                    report.imported_preferences += 1;
                }
                changed |= receipt.processed.insert(stamp);
                Ok(())
            })();
            if let Err(error) = result {
                report.errors.push(format!("迁移旧偏好：{error}"));
            }
        }
        if let Some(file) = &source.workspace_file {
            let result = (|| -> StorageResult<()> {
                let Some(value) = profile::read_json(file)? else {
                    report.skipped.push("未找到旧版工作区。".to_owned());
                    return Ok(());
                };
                let stamp = json_stamp("workspace", &value)?;
                let destination = self.user_data.join("workspace.json");
                if receipt.processed.contains(&stamp) || path_exists(&destination)? {
                    report
                        .skipped
                        .push("已有新版工作区或该快照已处理。".to_owned());
                } else {
                    let root = profile::parse_workspace(value)?;
                    profile::save_workspace(&destination, &root, false)?;
                    if self.workspace_override.is_none() {
                        state.root = root;
                        state.grants.clear();
                        state.baselines.clear();
                    }
                    report.imported_workspace += 1;
                }
                changed |= receipt.processed.insert(stamp);
                Ok(())
            })();
            if let Err(error) = result {
                report.errors.push(format!("迁移旧工作区：{error}"));
            }
        }
        for (path, draft) in &source.drafts {
            let label = path
                .as_deref()
                .and_then(Path::to_str)
                .unwrap_or("未命名文稿");
            let result = (|| -> StorageResult<()> {
                let key = path.as_deref().map(path_key).transpose()?;
                let file = self.draft_file(key.as_deref())?;
                let stamp = draft_stamp(&file, draft);
                if receipt.processed.contains(&stamp) || path_exists(&file)? {
                    report
                        .skipped
                        .push(format!("“{label}”已有新版草稿或该快照已处理。"));
                } else {
                    let mut draft = draft.clone();
                    draft.validate()?;
                    write_draft(&file, &draft, false)?;
                    if let Some(key) = key {
                        state.draft_bases.insert(key, draft.base_revision);
                    }
                    report.imported_drafts += 1;
                }
                changed |= receipt.processed.insert(stamp);
                Ok(())
            })();
            if let Err(error) = result {
                report
                    .errors
                    .push(format!("迁移“{label}”的旧草稿：{error}"));
            }
        }
        if changed {
            profile::write_json(&marker, &receipt, true)?;
        }
        Ok(report)
    }
}

fn path_exists(path: &Path) -> StorageResult<bool> {
    paths::assert_no_links(path, true)?;
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn json_stamp(kind: &str, value: &serde_json::Value) -> StorageResult<String> {
    Ok(format!(
        "{kind}:{}",
        files::digest(&serde_json::to_vec(value)?)
    ))
}

fn draft_stamp(destination: &Path, draft: &Draft) -> String {
    let mut hash = Sha256::new();
    if let Some(name) = destination.file_name() {
        hash.update(name.as_encoded_bytes());
    }
    for value in [
        Some(draft.markdown.as_str()),
        draft.base_revision.as_deref(),
        draft.base_markdown.as_deref(),
    ] {
        if let Some(value) = value {
            hash.update([1]);
            hash.update((value.len() as u64).to_le_bytes());
            hash.update(value.as_bytes());
        } else {
            hash.update([0]);
        }
    }
    format!("draft:{:x}", hash.finalize())
}
