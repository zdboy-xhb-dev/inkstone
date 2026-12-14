use super::paths;
use super::{Storage, StorageError, StorageResult};
use crate::i18n;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

pub type Preferences = Map<String, Value>;
pub type PreferencesPatch = Map<String, Value>;

static DEFAULTS: LazyLock<Preferences> = LazyLock::new(|| {
    let mut defaults: Preferences =
        serde_json::from_str(include_str!("../../../shared/preferences.json"))
            .expect("included preferences definition is a JSON object");
    // The shared preferences file is owned by the app shell. Keep a native
    // fallback so the language preference exists even before it is added there.
    defaults
        .entry("uiLanguage")
        .or_insert_with(|| Value::String(i18n::SYSTEM.into()));
    defaults
});

const MAX_PROFILE_BYTES: usize = 4 * 1024 * 1024;
const RECENT_LIMIT: usize = 20;
const SAMPLES: [(&str, &[u8]); 3] = [
    (
        "01 开始使用.md",
        include_bytes!("../../../samples/01 开始使用.md"),
    ),
    (
        "02 Markdown 速查.md",
        include_bytes!("../../../samples/02 Markdown 速查.md"),
    ),
    (
        "03 灵感收集.md",
        include_bytes!("../../../samples/03 灵感收集.md"),
    ),
];

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Profile {
    version: u32,
    pub(super) preferences: Preferences,
    pub(super) recent: Vec<PathBuf>,
    pub(super) last_document_path: Option<PathBuf>,
    // Persisted with the privacy decision, so even an interrupted cleanup
    // cannot turn old view or page records into hits on restart.
    pub(super) history_epoch: u64,
}

#[derive(Serialize, Deserialize)]
struct WorkspaceConfig {
    root: PathBuf,
}

impl Profile {
    fn defaults() -> Self {
        Self {
            version: 1,
            preferences: DEFAULTS.clone(),
            recent: Vec::new(),
            last_document_path: None,
            history_epoch: 0,
        }
    }

    pub(super) fn load(file: &Path) -> StorageResult<Self> {
        match read_json(file) {
            Ok(value) => Ok(value.as_ref().map_or_else(Self::defaults, Self::from_value)),
            Err(StorageError::Json(_)) => Ok(Self::defaults()),
            Err(error) => Err(error),
        }
    }

    pub(super) fn from_value(value: &Value) -> Self {
        let mut profile = Self::defaults();
        profile.history_epoch = value
            .get("historyEpoch")
            .and_then(Value::as_u64)
            .unwrap_or(0);
        let saved_language = value
            .get("preferences")
            .and_then(Value::as_object)
            .and_then(|values| values.get("uiLanguage"))
            .and_then(Value::as_str)
            .filter(|language| i18n::SETTINGS.contains(language));
        if let Some(values) = value.get("preferences").and_then(Value::as_object) {
            for (key, value) in values {
                if validate(key, value).is_ok() {
                    profile.preferences.insert(key.clone(), value.clone());
                }
            }
        }
        // Profiles written before the language preference existed keep the
        // simplified Chinese native UI instead of silently following Windows.
        if saved_language.is_none() {
            profile
                .preferences
                .insert("uiLanguage".into(), Value::String(i18n::ZH_CN.into()));
        }
        if profile.flag("rememberRecent") {
            if let Some(recent) = value.get("recent").and_then(Value::as_array) {
                for path in recent.iter().filter_map(absolute_document) {
                    if !profile.recent.contains(&path) {
                        profile.recent.push(path);
                    }
                    if profile.recent.len() == RECENT_LIMIT {
                        break;
                    }
                }
            }
        }
        if profile.flag("restoreLastFile") {
            profile.last_document_path = value.get("lastDocumentPath").and_then(absolute_document);
        }
        profile
    }

    pub(super) fn flag(&self, key: &str) -> bool {
        self.preferences
            .get(key)
            .and_then(Value::as_bool)
            .unwrap_or(false)
    }

    pub(super) fn text(&self, key: &str) -> &str {
        self.preferences
            .get(key)
            .and_then(Value::as_str)
            .unwrap_or_default()
    }

    fn patch(&mut self, patch: PreferencesPatch) -> StorageResult<()> {
        for (key, value) in &patch {
            validate(key, value)?;
        }
        self.preferences.extend(patch);
        if !self.flag("rememberRecent") {
            self.recent.clear();
        }
        if !self.flag("restoreLastFile") {
            self.last_document_path = None;
        }
        Ok(())
    }
}

fn absolute_document(value: &Value) -> Option<PathBuf> {
    let path = PathBuf::from(value.as_str()?);
    (paths::validate_absolute(&path).is_ok() && paths::is_document(&path)).then_some(path)
}

fn validate(key: &str, value: &Value) -> StorageResult<()> {
    let valid_type = match DEFAULTS.get(key) {
        Some(Value::Bool(_)) => value.is_boolean(),
        Some(Value::Number(_)) => value.is_number(),
        Some(Value::String(_)) => value.is_string(),
        _ => false,
    };
    if !valid_type {
        return Err(StorageError::invalid(format!("无效的设置：{key}")));
    }

    let choices: &[&str] = match key {
        "theme" => &[
            "paper",
            "github",
            "newsprint",
            "night",
            "pixyll",
            "whitey",
            "system",
        ],
        "fontFamily" => &["serif", "sans", "system"],
        "codeFontFamily" => &["Cascadia Code", "Consolas", "Courier New"],
        "lineEnding" => &["preserve", "lf", "crlf"],
        "markdownBullet" => &["-", "*", "+"],
        "imageInsertAction" => &["embed", "copy"],
        "exportPageSize" => &["A4", "A5", "Letter"],
        "uiLanguage" => &[i18n::SYSTEM, i18n::ZH_CN, i18n::EN],
        _ => &[],
    };
    if (!choices.is_empty() && !choices.contains(&value.as_str().unwrap_or_default()))
        || (key == "tabSize" && !matches!(value.as_f64(), Some(2.0 | 4.0 | 8.0)))
    {
        return Err(StorageError::invalid(format!("设置选项无效：{key}")));
    }
    let range = match key {
        "autoSaveDelay" => Some(1000.0..=60000.0),
        "fontSize" => Some(12.0..=32.0),
        "lineHeight" => Some(1.2..=2.6),
        "contentWidth" => Some(480.0..=1200.0),
        "codeFontSize" | "sourceFontSize" => Some(10.0..=24.0),
        "exportMargin" => Some(0.0..=50.0),
        "exportFontSize" => Some(8.0..=24.0),
        "wordsPerMinute" => Some(100.0..=1500.0),
        "arrowScrollStep" => Some(16.0..=240.0),
        _ => None,
    };
    if range.is_some_and(|allowed| {
        !value
            .as_f64()
            .is_some_and(|number| allowed.contains(&number))
    }) {
        return Err(StorageError::invalid(format!("设置数值超出范围：{key}")));
    }
    if key == "imageFolder" {
        let folder = value.as_str().unwrap_or_default();
        if folder.trim().is_empty()
            || folder.encode_utf16().count() > 160
            || !folder.split(['/', '\\']).all(paths::valid_component)
        {
            return Err(StorageError::invalid(
                "图片目录必须是文稿内的相对目录，例如 assets 或 assets/images。",
            ));
        }
    }
    Ok(())
}

pub(super) fn read_json(path: &Path) -> StorageResult<Option<Value>> {
    let file = match paths::open_file(path, false) {
        Ok(file) => file,
        Err(error) if error.is_missing() => return Ok(None),
        Err(error) => return Err(error),
    };
    let bytes = paths::read_bounded(&file, MAX_PROFILE_BYTES, "本地设置文件过大。")?;
    Ok(Some(serde_json::from_slice(
        bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes),
    )?))
}

pub(super) fn load_workspace(file: &Path) -> StorageResult<Option<PathBuf>> {
    match read_json(file) {
        Ok(Some(value)) => Ok(parse_workspace(value).ok()),
        Ok(None) | Err(StorageError::Json(_)) => Ok(None),
        Err(error) => Err(error),
    }
}

pub(super) fn parse_workspace(value: Value) -> StorageResult<PathBuf> {
    let workspace: WorkspaceConfig = serde_json::from_value(value)?;
    paths::canonical_directory(&workspace.root)
}

pub(super) fn save_workspace(file: &Path, root: &Path, replace: bool) -> StorageResult<()> {
    write_json(
        file,
        &WorkspaceConfig {
            root: root.to_owned(),
        },
        replace,
    )
}

pub(super) fn write_json(path: &Path, value: &impl Serialize, replace: bool) -> StorageResult<()> {
    paths::write_atomic(path, &serde_json::to_vec(value)?, replace)
}

pub(super) fn default_workspace(user_data: &Path) -> StorageResult<PathBuf> {
    let root = paths::ensure_directory(&user_data.join("我的文稿"))?;
    // If a user later removes a sample, reopening the profile should not bring it back.
    let marker = user_data.join("samples-initialized");
    match paths::open_file(&marker, false) {
        Ok(_) => return Ok(root),
        Err(error) if error.is_missing() => {}
        Err(error) => return Err(error),
    }
    for (name, bytes) in SAMPLES {
        let target = root.join(name);
        match fs::symlink_metadata(&target) {
            Ok(_) => continue,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        match paths::write_atomic(&target, bytes, false) {
            Err(StorageError::Io(error)) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            result => result?,
        }
    }
    paths::write_atomic(&marker, b"1\n", true)?;
    Ok(root)
}

impl Storage {
    pub fn preferences(&self) -> StorageResult<Preferences> {
        Ok(self.lock()?.profile.preferences.clone())
    }

    fn update_profile(
        &self,
        clear_history: bool,
        update: impl FnOnce(&mut Profile) -> StorageResult<()>,
    ) -> StorageResult<Preferences> {
        let mut state = self.lock()?;
        let mut candidate = state.profile.clone();
        update(&mut candidate)?;
        // A profile may have been disabled on a different run. Re-enable
        // with a fresh epoch too, even if physical cleanup was interrupted.
        let forget = clear_history
            || state.profile.flag("rememberRecent") != candidate.flag("rememberRecent");
        if forget {
            candidate.history_epoch = candidate
                .history_epoch
                .checked_add(1)
                .ok_or_else(|| StorageError::invalid("无法更新阅读记录代次。"))?;
        }
        write_json(&self.user_data.join("preferences.json"), &candidate, true)?;
        let guard = if forget {
            Some(self.pages.commit()?)
        } else {
            None
        };
        let preferences = candidate.preferences.clone();
        if forget {
            self.pages.forget(candidate.history_epoch);
        }
        state.profile = candidate;
        drop(state);
        if forget {
            let result = self.remove_views();
            drop(guard);
            self.pages.schedule_cleanup(false);
            result?;
        }
        Ok(preferences)
    }

    pub fn save_preferences(&self, patch: PreferencesPatch) -> StorageResult<Preferences> {
        self.update_profile(false, |profile| profile.patch(patch))
    }

    pub fn reset_preferences(&self) -> StorageResult<Preferences> {
        self.save_preferences(DEFAULTS.clone())
    }

    pub fn recent_files(&self) -> StorageResult<Vec<PathBuf>> {
        Ok(self.lock()?.profile.recent.clone())
    }

    pub fn remember_document(&self, path: &Path) -> StorageResult<()> {
        // Check the membership under the same lock as the write. The caller can
        // safely ignore a history error after an already successful document save.
        let mut state = self.lock()?;
        let path = state.authorize(path, false)?;
        let mut candidate = state.profile.clone();
        if candidate.flag("rememberRecent") {
            candidate.recent.retain(|recent| recent != &path);
            candidate.recent.insert(0, path.clone());
            candidate.recent.truncate(RECENT_LIMIT);
        }
        if candidate.flag("restoreLastFile") {
            candidate.last_document_path = Some(path);
        }
        if candidate.recent != state.profile.recent
            || candidate.last_document_path != state.profile.last_document_path
        {
            write_json(&self.user_data.join("preferences.json"), &candidate, true)?;
            state.profile = candidate;
        }
        Ok(())
    }

    pub fn clear_document_view_states(&self) -> StorageResult<()> {
        self.update_profile(true, |_| Ok(()))?;
        Ok(())
    }

    pub fn clear_recent(&self) -> StorageResult<()> {
        self.update_profile(true, |profile| {
            profile.recent.clear();
            Ok(())
        })?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn new_profiles_follow_system_and_old_profiles_migrate_to_chinese() {
        assert_eq!(Profile::defaults().preferences["uiLanguage"], i18n::SYSTEM);

        let legacy = Profile::from_value(&json!({
            "version": 1,
            "preferences": { "theme": "night", "fontSize": 18 }
        }));
        assert_eq!(legacy.preferences["uiLanguage"], i18n::ZH_CN);
        assert_eq!(legacy.preferences["theme"], "night");
        assert_eq!(legacy.preferences["fontSize"], 18);

        for language in i18n::SETTINGS {
            let profile = Profile::from_value(&json!({
                "preferences": { "uiLanguage": language }
            }));
            assert_eq!(profile.preferences["uiLanguage"], language);
        }

        let invalid = Profile::from_value(&json!({
            "preferences": { "uiLanguage": "fr" }
        }));
        assert_eq!(invalid.preferences["uiLanguage"], i18n::ZH_CN);
    }

    #[test]
    fn language_validation_accepts_only_supported_settings() {
        for language in i18n::SETTINGS {
            assert!(validate("uiLanguage", &Value::String(language.into())).is_ok());
        }
        for invalid in ["zh", "zh-TW", "fr", ""] {
            assert!(validate("uiLanguage", &Value::String(invalid.into())).is_err());
        }
        assert!(validate("uiLanguage", &json!(1)).is_err());

        let mut profile = Profile::defaults();
        for language in i18n::SETTINGS {
            let mut patch = PreferencesPatch::new();
            patch.insert("uiLanguage".into(), Value::String(language.into()));
            profile.patch(patch).unwrap();
            assert_eq!(profile.preferences["uiLanguage"], language);
        }
        let mut invalid = PreferencesPatch::new();
        invalid.insert("uiLanguage".into(), json!("de"));
        assert!(profile.patch(invalid).is_err());
        assert_eq!(profile.preferences["uiLanguage"], i18n::EN);
    }
}
