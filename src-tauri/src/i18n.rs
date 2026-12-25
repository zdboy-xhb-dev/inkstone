//! Native UI language resolution and shared message catalogs.
//!
//! The catalogs in `shared/locales` are also readable by the front end. Keys
//! are plain dotted strings so both sides can share the same files without a
//! build step. The active language changes at runtime when preferences change.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU8, Ordering},
        LazyLock,
    },
};

use windows::Win32::Globalization::GetUserDefaultUILanguage;

/// Preference value that follows the Windows display language.
pub const SYSTEM: &str = "system";
/// Simplified Chinese native UI.
pub const ZH_CN: &str = "zh-CN";
/// English native UI.
pub const EN: &str = "en";
/// Values accepted by the `uiLanguage` preference.
pub const SETTINGS: [&str; 3] = [SYSTEM, ZH_CN, EN];

static ZH_CN_CATALOG: LazyLock<HashMap<String, String>> =
    LazyLock::new(|| load(include_str!("../../shared/locales/native.zh-CN.json")));
static EN_CATALOG: LazyLock<HashMap<String, String>> =
    LazyLock::new(|| load(include_str!("../../shared/locales/native.en.json")));

static CURRENT: AtomicU8 = AtomicU8::new(0);

fn load(source: &str) -> HashMap<String, String> {
    serde_json::from_str(source).expect("native locale catalog is a JSON object")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Language {
    ZhCn,
    En,
}

impl Language {
    /// Resolve a `uiLanguage` preference. Unknown values follow Windows, so a
    /// hand-edited profile cannot leave the native UI without a language.
    pub fn resolve(setting: Option<&str>) -> Self {
        match setting {
            Some(ZH_CN) => Self::ZhCn,
            Some(EN) => Self::En,
            _ => Self::system(),
        }
    }

    /// The Windows display language, as exposed by the Win32 UI language.
    pub fn system() -> Self {
        // The user's display language is the one Windows uses for its own UI.
        language_for_langid(unsafe { GetUserDefaultUILanguage() })
    }

    pub fn setting(self) -> &'static str {
        match self {
            Self::ZhCn => ZH_CN,
            Self::En => EN,
        }
    }

    fn catalog(self) -> &'static HashMap<String, String> {
        match self {
            Self::ZhCn => &ZH_CN_CATALOG,
            Self::En => &EN_CATALOG,
        }
    }

    /// Native string for `key`. Missing keys fall back to the key itself and
    /// are rejected by the catalog tests rather than silently hidden.
    pub fn text(self, key: &'static str) -> &'static str {
        self.catalog().get(key).map_or(key, |value| value.as_str())
    }

    /// Substitute `{name}` placeholders in a catalog message.
    pub fn format(self, key: &'static str, values: &[(&str, &str)]) -> String {
        let mut message = self.text(key).to_owned();
        for (name, value) in values {
            message = message.replace(&format!("{{{name}}}"), value);
        }
        message
    }

    pub fn window_title(self, name: &str, dirty: bool) -> String {
        let key = if dirty {
            "window.titleDirty"
        } else {
            "window.title"
        };
        self.format(key, &[("name", name)])
    }
}

/// Map a Win32 LANGID to the native UI language. Every Chinese variant
/// (`zh-CN`, `zh-TW`, `zh-HK`, …) uses the simplified Chinese catalog.
pub fn language_for_langid(langid: u16) -> Language {
    const PRIMARY_LANGUAGE_MASK: u16 = 0x03ff;
    const LANG_CHINESE: u16 = 0x04;
    if langid & PRIMARY_LANGUAGE_MASK == LANG_CHINESE {
        Language::ZhCn
    } else {
        Language::En
    }
}

/// Apply the language selected by a preference value for process-wide native
/// UI (dialogs use it without reaching into the menu state).
pub fn set_language(language: Language) {
    CURRENT.store(u8::from(language == Language::En), Ordering::Relaxed);
}

pub fn current() -> Language {
    if CURRENT.load(Ordering::Relaxed) == 1 {
        Language::En
    } else {
        Language::ZhCn
    }
}

/// Native string in the currently active language.
pub fn text(key: &'static str) -> &'static str {
    current().text(key)
}

pub fn format(key: &'static str, values: &[(&str, &str)]) -> String {
    current().format(key, values)
}

pub fn app_title() -> &'static str {
    text("app.title")
}

pub fn app_untitled() -> &'static str {
    text("app.untitled")
}

pub fn window_title(name: &str, dirty: bool) -> String {
    current().window_title(name, dirty)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn keys(source: &str) -> BTreeSet<String> {
        let values: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(source).expect("catalog JSON");
        values
            .into_iter()
            .map(|(key, value)| {
                assert!(value.is_string(), "{key} must be a string");
                assert!(
                    !value.as_str().unwrap().is_empty(),
                    "{key} must not be empty"
                );
                key
            })
            .collect()
    }

    #[test]
    fn both_catalogs_define_the_same_non_empty_keys() {
        let chinese = keys(include_str!("../../shared/locales/native.zh-CN.json"));
        let english = keys(include_str!("../../shared/locales/native.en.json"));
        assert_eq!(chinese, english);
        assert!(
            chinese.len() > 100,
            "native catalogs should cover every menu"
        );
    }

    #[test]
    fn every_catalog_key_resolves_in_both_languages() {
        let catalog: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(include_str!("../../shared/locales/native.zh-CN.json")).unwrap();
        for key in catalog.keys() {
            // Keys are static literals in the application; leak test keys so the
            // lookup can prove both catalogs have a real value.
            let key: &'static str = Box::leak(key.clone().into_boxed_str());
            for language in [Language::ZhCn, Language::En] {
                assert_ne!(language.text(key), key, "{key} missing from {language:?}");
            }
        }
    }

    #[test]
    fn english_catalog_contains_no_chinese_text() {
        let catalog: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(include_str!("../../shared/locales/native.en.json")).unwrap();
        for (key, value) in catalog {
            let text = value.as_str().unwrap();
            assert!(
                !text
                    .chars()
                    .any(|character| ('\u{4e00}'..='\u{9fff}').contains(&character)),
                "{key} still contains Chinese text"
            );
        }
    }

    #[test]
    fn language_settings_and_langids_map_as_documented() {
        assert_eq!(Language::resolve(Some(ZH_CN)), Language::ZhCn);
        assert_eq!(Language::resolve(Some(EN)), Language::En);
        assert_eq!(Language::resolve(Some("zh")), Language::system());
        assert_eq!(Language::resolve(Some("fr")), Language::system());
        assert_eq!(Language::resolve(None), Language::system());

        assert_eq!(language_for_langid(0x0409), Language::En); // en-US
        assert_eq!(language_for_langid(0x0411), Language::En); // ja-JP
        assert_eq!(language_for_langid(0x0804), Language::ZhCn); // zh-CN
        assert_eq!(language_for_langid(0x0404), Language::ZhCn); // zh-TW
        assert_eq!(language_for_langid(0x0c04), Language::ZhCn); // zh-HK
        assert_eq!(language_for_langid(0x1004), Language::ZhCn); // zh-SG
        assert_eq!(language_for_langid(0x1404), Language::ZhCn); // zh-MO
        assert_eq!(language_for_langid(0x040c), Language::En); // fr-FR

        assert_eq!(Language::ZhCn.setting(), ZH_CN);
        assert_eq!(Language::En.setting(), EN);
    }

    #[test]
    fn about_dialog_shows_version_credit_and_localized_license() {
        for (language, license) in [(Language::ZhCn, "MIT 许可证"), (Language::En, "MIT License")] {
            let version = env!("CARGO_PKG_VERSION");
            let content = language.format("dialog.aboutContent", &[("version", version)]);
            assert!(content.lines().next().unwrap().contains(version));
            assert!(content.ends_with(&format!("\npower by chatgpt , xhb\n{license}")));
        }
    }

    #[test]
    fn messages_substitute_named_placeholders() {
        assert_eq!(
            Language::ZhCn.format("window.title", &[("name", "笔记.md")]),
            "笔记.md — 墨页 Inkstone"
        );
        assert_eq!(
            Language::En.window_title("notes.md", true),
            "● notes.md — Inkstone"
        );
        assert_eq!(
            Language::En.format("dialog.aboutTitle", &[]),
            "About Inkstone"
        );
        assert_eq!(
            Language::En.text("app.startupErrorTitle"),
            "Inkstone Could Not Start"
        );
        assert_eq!(Language::En.text("app.untitled"), "Untitled.md");
        assert_ne!(
            Language::ZhCn.text("menu.section.file"),
            Language::En.text("menu.section.file")
        );
    }

    #[test]
    fn active_language_can_switch_at_runtime() {
        set_language(Language::En);
        assert_eq!(current(), Language::En);
        assert_eq!(app_title(), "Inkstone");
        assert_eq!(app_untitled(), "Untitled.md");
        set_language(Language::ZhCn);
        assert_eq!(current(), Language::ZhCn);
        assert_eq!(app_title(), "墨页 · Inkstone");
        assert_eq!(app_untitled(), "未命名.md");
    }
}
