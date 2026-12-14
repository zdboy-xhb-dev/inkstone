use std::{collections::HashMap, path::PathBuf, sync::LazyLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{
    menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    AppHandle, Manager, WebviewWindow, Wry,
};
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_CAPTION_COLOR, DWMWA_TEXT_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE,
    },
    UI::{
        Accessibility::{HCF_HIGHCONTRASTON, HIGHCONTRASTW},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            DrawMenuBar, PostMessageW, SetMenu, SystemParametersInfoW, SC_KEYMENU,
            SPI_GETHIGHCONTRAST, WM_EXITMENULOOP, WM_NCDESTROY, WM_SYSCOMMAND,
        },
    },
};

use crate::{
    dialogs, i18n,
    windows_host::{self, Host, HostResult},
};

static SHORTCUTS: LazyLock<HashMap<String, String>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../shortcuts.json")).expect("菜单快捷键定义")
});

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NativeState {
    pub source: bool,
    pub focus: bool,
    pub sidebar: bool,
    pub outline: bool,
    pub dirty: bool,
    pub format: Vec<String>,
    pub heading: u8,
    pub editor_focused: bool,
}

impl Default for NativeState {
    fn default() -> Self {
        Self {
            source: false,
            focus: false,
            sidebar: true,
            outline: true,
            dirty: false,
            format: Vec::new(),
            heading: 0,
            editor_focused: false,
        }
    }
}

#[derive(Clone, Copy)]
enum Entry {
    Action {
        key: &'static str,
        id: &'static str,
        check: bool,
        rich: bool,
    },
    Group {
        key: &'static str,
        id: &'static str,
        entries: &'static [Entry],
    },
    Disabled(&'static str),
    Recent,
    Separator,
}

const fn action(key: &'static str, id: &'static str) -> Entry {
    Entry::Action {
        key,
        id,
        check: false,
        rich: false,
    }
}
const fn rich(key: &'static str, id: &'static str) -> Entry {
    Entry::Action {
        key,
        id,
        check: false,
        rich: true,
    }
}
const fn check(key: &'static str, id: &'static str, rich: bool) -> Entry {
    Entry::Action {
        key,
        id,
        check: true,
        rich,
    }
}
const fn group(key: &'static str, id: &'static str, entries: &'static [Entry]) -> Entry {
    Entry::Group { key, id, entries }
}
use Entry::{Disabled, Recent, Separator as Sep};

const FILE: &[Entry] = &[
    action("menu.new", "new"),
    action("menu.open", "open"),
    action("menu.openFolder", "folder"),
    Recent,
    Sep,
    action("menu.save", "save"),
    action("menu.saveAs", "save-as"),
    action("menu.revert", "revert"),
    group(
        "menu.export",
        "file-export",
        &[
            action("menu.exportHtml", "export-html"),
            action("menu.exportPdf", "export-pdf"),
            Disabled("menu.exportPending"),
        ],
    ),
    action("menu.print", "print"),
    Sep,
    action("menu.reveal", "reveal"),
    action("menu.copyPath", "copy-path"),
    Sep,
    action("menu.preferences", "preferences"),
    Sep,
    action("menu.close", "close"),
    action("menu.quit", "quit"),
];
const EDIT: &[Entry] = &[
    action("menu.undo", "undo"),
    action("menu.redo", "redo"),
    Sep,
    action("menu.cut", "cut"),
    action("menu.copy", "copy"),
    action("menu.paste", "paste"),
    action("menu.pastePlain", "paste-plain"),
    action("menu.deleteSelection", "delete-selection"),
    Sep,
    action("menu.copyMarkdown", "copy-markdown"),
    action("menu.copyHtml", "copy-html"),
    Sep,
    group(
        "menu.select",
        "edit-select",
        &[
            action("menu.selectAll", "select-all"),
            action("menu.selectWord", "select-word"),
            action("menu.selectLine", "select-line"),
        ],
    ),
    group(
        "menu.findReplace",
        "edit-find",
        &[
            action("menu.find", "find"),
            action("menu.findNext", "find-next"),
            action("menu.findPrevious", "find-previous"),
            action("menu.replace", "replace"),
        ],
    ),
    group(
        "menu.jump",
        "edit-jump",
        &[
            action("menu.jumpTop", "jump-top"),
            action("menu.jumpBottom", "jump-bottom"),
        ],
    ),
    Sep,
    check("menu.spellcheck", "spellcheck", false),
];
const PARAGRAPH: &[Entry] = &[
    check("menu.heading1", "heading:1", true),
    check("menu.heading2", "heading:2", true),
    check("menu.heading3", "heading:3", true),
    check("menu.heading4", "heading:4", true),
    check("menu.heading5", "heading:5", true),
    check("menu.heading6", "heading:6", true),
    check("menu.paragraph", "heading:0", true),
    rich("menu.increaseHeading", "paragraph:increase-heading"),
    rich("menu.decreaseHeading", "paragraph:decrease-heading"),
    Sep,
    rich("menu.table", "paragraph:table"),
    rich("menu.codeBlock", "paragraph:code-block"),
    action("menu.mathBlock", "paragraph:math-block"),
    rich("menu.quote", "paragraph:quote"),
    rich("menu.horizontalRule", "paragraph:horizontal-rule"),
    Sep,
    rich("menu.orderedList", "paragraph:ordered-list"),
    rich("menu.bulletList", "paragraph:bullet-list"),
    group(
        "menu.taskList",
        "task-list",
        &[
            rich("menu.taskList", "paragraph:task-list"),
            rich("menu.taskToggle", "paragraph:task-toggle"),
        ],
    ),
    rich("menu.listIndent", "paragraph:list-indent"),
    rich("menu.listOutdent", "paragraph:list-outdent"),
    group(
        "menu.tableOperations",
        "table-operations",
        &[
            rich("menu.tableRowAfter", "paragraph:table-row-after"),
            rich("menu.tableColumnAfter", "paragraph:table-column-after"),
            rich("menu.tableDelete", "paragraph:table-delete"),
        ],
    ),
];
const FORMAT: &[Entry] = &[
    check("menu.bold", "format:bold", true),
    check("menu.italic", "format:italic", true),
    check("menu.underline", "format:underline", true),
    check("menu.code", "format:code", true),
    check("menu.strike", "format:strike", true),
    check("menu.highlight", "format:highlight", true),
    check("menu.superscript", "format:superscript", true),
    check("menu.subscript", "format:subscript", true),
    Sep,
    rich("menu.link", "format:link"),
    action("menu.image", "format:image"),
    rich("menu.clearFormat", "format:clear"),
    rich("menu.linebreak", "format:linebreak"),
];
const VIEW: &[Entry] = &[
    check("menu.source", "source", false),
    check("menu.focus", "focus", false),
    check("menu.typewriter", "typewriter", false),
    Sep,
    check("menu.sidebar", "sidebar", false),
    check("menu.outline", "outline", false),
    check("menu.toolbar", "show-toolbar", false),
    check("menu.statusbar", "show-statusbar", false),
    Sep,
    check("menu.fullscreen", "fullscreen", false),
    check("menu.alwaysOnTop", "always-on-top", false),
    group(
        "menu.zoom",
        "view-zoom",
        &[
            action("menu.zoomIn", "zoom-in"),
            action("menu.zoomOut", "zoom-out"),
            action("menu.zoomReset", "zoom-reset"),
        ],
    ),
];
const THEME: &[Entry] = &[
    check("menu.themePaper", "theme:paper", false),
    check("menu.themeGithub", "theme:github", false),
    check("menu.themeNewsprint", "theme:newsprint", false),
    check("menu.themeNight", "theme:night", false),
    check("menu.themePixyll", "theme:pixyll", false),
    check("menu.themeWhitey", "theme:whitey", false),
    check("menu.themeSystem", "theme:system", false),
    Sep,
    action("menu.appearancePreferences", "preferences:appearance"),
];
const HELP: &[Entry] = &[
    action("menu.markdownReference", "quick-reference"),
    action("menu.shortcuts", "help"),
    Sep,
    action("menu.checkUpdate", "check-update"),
    action("menu.about", "about"),
];
const TOP_LEVEL: &[Entry] = &[
    group("menu.section.file", "file", FILE),
    group("menu.section.edit", "edit", EDIT),
    group("menu.section.paragraph", "paragraph", PARAGRAPH),
    group("menu.section.format", "format", FORMAT),
    group("menu.section.view", "view", VIEW),
    group("menu.section.theme", "theme", THEME),
    group("menu.section.help", "help-menu", HELP),
];

enum Item {
    Action(MenuItem<Wry>),
    Check(CheckMenuItem<Wry>),
}
impl Item {
    fn as_menu_item(&self) -> &dyn IsMenuItem<Wry> {
        match self {
            Self::Action(item) => item,
            Self::Check(item) => item,
        }
    }
    fn sync(&self, enabled: bool, checked: bool) -> tauri::Result<()> {
        match self {
            Self::Action(item) => {
                if item.is_enabled()? != enabled {
                    item.set_enabled(enabled)?;
                }
            }
            Self::Check(item) => {
                if item.is_enabled()? != enabled {
                    item.set_enabled(enabled)?;
                }
                if item.is_checked()? != checked {
                    item.set_checked(checked)?;
                }
            }
        }
        Ok(())
    }
}

pub struct Menus {
    root: Menu<Wry>,
    recent_menu: Submenu<Wry>,
    entries: HashMap<String, (Item, bool)>,
    recent: Vec<PathBuf>,
    pub native: NativeState,
    pub preferences: Value,
    zoom: i32,
    fullscreen: bool,
}

impl Menus {
    // The menu changes the non-client height. Install the real top-level
    // entries before measuring Rich Edit, then fill them in place. Replacing
    // the root via Window::set_menu would briefly remove the menu bar.
    #[cfg(feature = "native-startup")]
    pub fn stage(parent: &tauri::Window, hidden: bool) -> tauri::Result<()> {
        let root = Menu::with_id(parent, "native-main")?;
        for entry in TOP_LEVEL {
            if let Entry::Group { key, id, .. } = entry {
                root.append(&Submenu::with_id(parent, *id, i18n::text(key), false)?)?;
            }
        }
        parent.set_menu(root)?;
        if hidden {
            parent.hide_menu()?;
        }
        Ok(())
    }

    #[cfg(feature = "native-startup")]
    fn populate_staged(&mut self, window: &WebviewWindow, recent: Vec<PathBuf>) -> HostResult<()> {
        let groups = self.root.items().map_err(error_text)?;
        if groups.len() != TOP_LEVEL.len() {
            return Err("原生菜单项数量不匹配。".into());
        }
        for (item, entry) in groups.iter().zip(TOP_LEVEL) {
            let Entry::Group { id, entries, .. } = entry else {
                return Err("原生菜单结构不匹配。".into());
            };
            let group = item.as_submenu().ok_or("缺少原生子菜单。")?;
            if group.id().as_ref() != *id || !group.items().map_err(error_text)?.is_empty() {
                return Err("原生菜单已变更。".into());
            }
            self.populate_group(window, group, entries)
                .map_err(error_text)?;
        }
        self.update_recent(window, recent).map_err(error_text)?;
        self.sync().map_err(error_text)?;
        self.apply_window(window).map_err(error_text)?;
        for item in groups {
            item.as_submenu()
                .ok_or("缺少原生子菜单。")?
                .set_enabled(true)
                .map_err(error_text)?;
        }
        Ok(())
    }

    pub fn build(
        window: &WebviewWindow,
        preferences: Value,
        recent: Vec<PathBuf>,
    ) -> HostResult<Self> {
        let mut menus = Self {
            root: Menu::new(window).map_err(error_text)?,
            recent_menu: Submenu::with_id(window, "recents", i18n::text("menu.recent"), true)
                .map_err(error_text)?,
            entries: HashMap::new(),
            recent: Vec::new(),
            native: NativeState::default(),
            preferences,
            zoom: 0,
            fullscreen: false,
        };
        #[cfg(feature = "native-startup")]
        if let Some(root) = window
            .menu()
            .filter(|root| root.id().as_ref() == "native-main")
        {
            menus.root = root;
            menus.populate_staged(window, recent)?;
            return Ok(menus);
        }
        menus.rebuild(window, recent).map_err(error_text)?;
        Ok(menus)
    }

    fn language(&self) -> i18n::Language {
        i18n::Language::resolve(self.preferences.get("uiLanguage").and_then(Value::as_str))
    }

    /// Rebuild the native menu bar in the active language. The menu tree is
    /// recreated because Win32 caches labels, while the action IDs, checked
    /// state, recent documents, zoom/fullscreen state and window preferences
    /// all come from this struct and are reapplied unchanged.
    fn rebuild(&mut self, window: &WebviewWindow, recent: Vec<PathBuf>) -> tauri::Result<()> {
        i18n::set_language(self.language());
        self.root = Menu::new(window)?;
        self.recent_menu = Submenu::with_id(window, "recents", i18n::text("menu.recent"), true)?;
        self.entries.clear();
        for entry in TOP_LEVEL {
            if let Entry::Group { key, id, entries } = entry {
                let submenu = self.build_group(window, key, id, entries)?;
                self.root.append(&submenu)?;
            }
        }
        self.update_recent(window, recent)?;
        self.sync()?;
        window.set_menu(self.root.clone())?;
        self.apply_window(window)?;
        Ok(())
    }

    /// Apply a preferences update. A language change rebuilds the native menu
    /// so every label switches immediately without touching editor state.
    pub fn update_preferences(
        &mut self,
        window: &WebviewWindow,
        preferences: Value,
        recent: Vec<PathBuf>,
    ) -> tauri::Result<()> {
        let language = self.language();
        self.preferences = preferences;
        if language != self.language() {
            self.rebuild(window, recent)
        } else {
            self.sync()?;
            self.apply_window(window)?;
            self.update_recent(window, recent)
        }
    }

    fn build_group(
        &mut self,
        window: &WebviewWindow,
        key: &'static str,
        id: &str,
        entries: &[Entry],
    ) -> tauri::Result<Submenu<Wry>> {
        let submenu = Submenu::with_id(window, id, i18n::text(key), true)?;
        self.populate_group(window, &submenu, entries)?;
        Ok(submenu)
    }

    fn populate_group(
        &mut self,
        window: &WebviewWindow,
        submenu: &Submenu<Wry>,
        entries: &[Entry],
    ) -> tauri::Result<()> {
        for entry in entries {
            match *entry {
                Entry::Action {
                    key,
                    id,
                    check,
                    rich,
                } => {
                    // The caption shows the shortcut. The bridge handles its key
                    // event once, after WebView2 has reported IME composition.
                    let label = i18n::text(key);
                    let label = SHORTCUTS
                        .get(id)
                        .map_or_else(|| label.to_owned(), |key| format!("{label}\t{key}"));
                    let item = if check {
                        Item::Check(CheckMenuItem::with_id(
                            window,
                            id,
                            label,
                            true,
                            false,
                            None::<&str>,
                        )?)
                    } else {
                        Item::Action(MenuItem::with_id(window, id, label, true, None::<&str>)?)
                    };
                    submenu.append(item.as_menu_item())?;
                    self.entries.insert(id.to_owned(), (item, rich));
                }
                Entry::Group { key, id, entries } => {
                    submenu.append(&self.build_group(window, key, id, entries)?)?
                }
                Disabled(key) => submenu.append(&MenuItem::new(
                    window,
                    i18n::text(key),
                    false,
                    None::<&str>,
                )?)?,
                Recent => submenu.append(&self.recent_menu)?,
                Sep => submenu.append(&PredefinedMenuItem::separator(window)?)?,
            }
        }
        Ok(())
    }

    pub fn update_recent(
        &mut self,
        window: &WebviewWindow,
        recent: Vec<PathBuf>,
    ) -> tauri::Result<()> {
        if self.recent == recent && !self.recent_menu.items()?.is_empty() {
            return Ok(());
        }
        for item in self.recent_menu.items()? {
            self.recent_menu.remove(&item)?;
        }
        if recent.is_empty() {
            self.recent_menu.append(&MenuItem::new(
                window,
                i18n::text("menu.noRecent"),
                false,
                None::<&str>,
            )?)?;
        }
        for (index, file) in recent.iter().enumerate() {
            let file = file.to_string_lossy();
            let label = format!("{}. {}", index + 1, file.replace('&', "&&"));
            self.recent_menu.append(&MenuItem::with_id(
                window,
                format!("recent:{file}"),
                label,
                true,
                None::<&str>,
            )?)?;
        }
        self.recent_menu
            .append(&PredefinedMenuItem::separator(window)?)?;
        self.recent_menu.append(&MenuItem::with_id(
            window,
            "clear-recents",
            i18n::text("menu.clearRecent"),
            !recent.is_empty(),
            None::<&str>,
        )?)?;
        self.recent = recent;
        Ok(())
    }

    fn checked(&self, id: &str) -> bool {
        if let Some(level) = id
            .strip_prefix("heading:")
            .and_then(|value| value.parse::<u8>().ok())
        {
            return self.native.heading == level;
        }
        if let Some(mark) = id.strip_prefix("format:") {
            return self.native.format.iter().any(|format| format == mark);
        }
        if let Some(theme) = id.strip_prefix("theme:") {
            return self.preferences["theme"].as_str() == Some(theme);
        }
        match id {
            "source" => self.native.source,
            "focus" => self.native.focus,
            "sidebar" => self.native.sidebar,
            "outline" => self.native.outline,
            "fullscreen" => self.fullscreen,
            "typewriter" | "spellcheck" => pref(&self.preferences, id),
            "show-toolbar" => pref(&self.preferences, "showToolbar"),
            "show-statusbar" => pref(&self.preferences, "showStatusBar"),
            "always-on-top" => pref(&self.preferences, "alwaysOnTop"),
            _ => false,
        }
    }

    fn enabled(&self, id: &str, rich: bool) -> bool {
        if rich && self.native.source {
            return false;
        }
        match id {
            "format:highlight" => pref(&self.preferences, "highlightEnabled"),
            "format:superscript" => pref(&self.preferences, "superscriptEnabled"),
            "format:subscript" => pref(&self.preferences, "subscriptEnabled"),
            _ => true,
        }
    }

    pub fn sync(&self) -> tauri::Result<()> {
        for (id, (item, rich_only)) in &self.entries {
            item.sync(self.enabled(id, *rich_only), self.checked(id))?;
        }
        Ok(())
    }

    fn selectable(&self, id: &str) -> tauri::Result<bool> {
        if let Some((item, rich_only)) = self.entries.get(id) {
            let enabled = self.enabled(id, *rich_only);
            // Win32 toggles a checked item as it sends the click. The committed
            // preference or current editor selection determines its check mark.
            item.sync(enabled, self.checked(id))?;
            return Ok(enabled);
        }
        if id == "clear-recents" {
            return Ok(!self.recent.is_empty());
        }
        Ok(id.strip_prefix("recent:").is_some_and(|path| {
            self.recent
                .iter()
                .any(|recent| recent == std::path::Path::new(path))
        }))
    }

    pub fn apply_window(&self, window: &WebviewWindow) -> tauri::Result<()> {
        let hide = pref(&self.preferences, "autoHideMenuBar");
        if hide && window.is_menu_visible()? {
            window.hide_menu()?;
        }
        if !hide && !window.is_menu_visible()? {
            window.show_menu()?;
        }
        window.set_always_on_top(pref(&self.preferences, "alwaysOnTop"))?;
        let theme = self.preferences["theme"].as_str().unwrap_or("paper");
        let high_contrast = high_contrast();
        window.set_theme(match (theme, high_contrast) {
            ("system", _) | (_, true) => None,
            ("night", false) => Some(tauri::Theme::Dark),
            (_, false) => Some(tauri::Theme::Light),
        })?;
        apply_caption(window, theme, high_contrast);
        // The reference host hides the menu once the native menu loop ends.
        // The subclass holds one flag and does not borrow the menu's Rust state.
        let hwnd = window.hwnd()?;
        let _ = unsafe { SetWindowSubclass(hwnd, Some(menu_loop), 0, usize::from(hide)) };
        Ok(())
    }

    fn menu_key(&self, window: &WebviewWindow, key: &str) -> HostResult<()> {
        let letter = match key {
            "Alt" | "F10" => 0,
            "F" | "E" | "P" | "O" | "V" | "T" | "H" => key.as_bytes()[0] as isize,
            _ => return Ok(()),
        };
        if !window.is_menu_visible().map_err(error_text)? {
            window.show_menu().map_err(error_text)?;
        }
        let hwnd = window.hwnd().map_err(error_text)?;
        unsafe {
            PostMessageW(
                Some(hwnd),
                WM_SYSCOMMAND,
                WPARAM(SC_KEYMENU as usize),
                LPARAM(letter),
            )
        }
        .map_err(error_text)
    }

    fn zoom(&mut self, window: &WebviewWindow, id: &str) -> HostResult<()> {
        let zoom = match id {
            "zoom-in" => (self.zoom + 1).min(9),
            "zoom-out" => (self.zoom - 1).max(-4),
            _ => 0,
        };
        window.set_zoom(1.2_f64.powi(zoom)).map_err(error_text)?;
        self.zoom = zoom;
        Ok(())
    }
}

pub fn pref(preferences: &Value, field: &str) -> bool {
    preferences[field].as_bool().unwrap_or(false)
}

fn high_contrast() -> bool {
    let mut value = HIGHCONTRASTW {
        cbSize: std::mem::size_of::<HIGHCONTRASTW>() as u32,
        ..Default::default()
    };
    unsafe {
        SystemParametersInfoW(
            SPI_GETHIGHCONTRAST,
            value.cbSize,
            Some((&mut value as *mut HIGHCONTRASTW).cast()),
            Default::default(),
        )
    }
    .is_ok()
        && value.dwFlags.contains(HCF_HIGHCONTRASTON)
}

unsafe extern "system" fn menu_loop(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    auto_hide: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        let _ = RemoveWindowSubclass(hwnd, Some(menu_loop), id);
    }
    let result = DefSubclassProc(hwnd, message, wparam, lparam);
    if message == WM_EXITMENULOOP && wparam.0 == 0 && auto_hide != 0 {
        let _ = SetMenu(hwnd, None);
        let _ = DrawMenuBar(hwnd);
    }
    result
}

fn apply_caption(window: &WebviewWindow, theme: &str, high_contrast: bool) {
    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let (background, text) = match (theme, high_contrast) {
        (_, true) | ("system", _) => (u32::MAX, u32::MAX),
        ("night", _) => (0x222420_u32, 0xdce5e4_u32),
        ("newsprint", _) => (0xdfeef4, 0x2e3742),
        ("github", _) => (0xffffff, 0x2f2924),
        ("pixyll", _) => (0xffffff, 0x333333),
        ("whitey", _) => (0xfafafa, 0x353535),
        _ => (0xf9fcfd, 0x2a2b29),
    };
    let system_dark = theme == "system" && window.theme().ok() == Some(tauri::Theme::Dark);
    let dark = u32::from(!high_contrast && (theme == "night" || system_dark));
    for (attribute, value) in [
        (DWMWA_CAPTION_COLOR, background),
        (DWMWA_TEXT_COLOR, text),
        (DWMWA_USE_IMMERSIVE_DARK_MODE, dark),
    ] {
        // Older Windows builds can reject the explicit caption colors.
        let _ = unsafe { DwmSetWindowAttribute(hwnd, attribute, (&value as *const u32).cast(), 4) };
    }
}

fn error_text(error: impl std::fmt::Display) -> String {
    error.to_string()
}

pub fn dispatch(app: &AppHandle, id: &str, shortcut: bool) -> HostResult<()> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| i18n::text("error.windowClosed").to_owned())?;
    let state = app.state::<Host>();
    {
        let mut guard = state.menus.lock().unwrap();
        let Some(menus) = guard.as_mut() else {
            return Ok(());
        };
        if let Some(key) = id.strip_prefix("menu-key:").filter(|_| shortcut) {
            return menus.menu_key(&window, key);
        }
        if (shortcut && !SHORTCUTS.contains_key(id)) || !menus.selectable(id).map_err(error_text)? {
            return Ok(());
        }
        if !shortcut && pref(&menus.preferences, "autoHideMenuBar") {
            window.hide_menu().map_err(error_text)?;
        }
        match id {
            "zoom-in" | "zoom-out" | "zoom-reset" => return menus.zoom(&window, id),
            "fullscreen" => {
                let active = !window.is_fullscreen().map_err(error_text)?;
                window.set_fullscreen(active).map_err(error_text)?;
                menus.fullscreen = active;
                return menus.sync().map_err(error_text);
            }
            _ => {}
        }
    }
    #[cfg(feature = "native-startup")]
    if state
        .native_active
        .load(std::sync::atomic::Ordering::Acquire)
        && crate::native_host::edit_command(id)
    {
        return Ok(());
    }
    match id {
        "close" | "quit" => window.close().map_err(error_text),
        "undo" | "redo" | "cut" | "copy" | "paste" => windows_host::browser_edit(&window, id),
        "clear-recents" => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                if let Err(error) = crate::commands::clear_recents(&app).await {
                    eprintln!("清除最近文稿失败：{error}");
                }
            });
            Ok(())
        }
        "help" | "check-update" | "about" => {
            let version = app.package_info().version.to_string();
            let (title, content) = match id {
                "help" => (
                    i18n::text("menu.shortcuts"),
                    i18n::text("dialog.helpContent").to_owned(),
                ),
                "check-update" => (
                    i18n::text("dialog.updateTitle"),
                    i18n::format("dialog.updateContent", &[("version", &version)]),
                ),
                _ => (
                    i18n::text("dialog.aboutTitle"),
                    i18n::format("dialog.aboutContent", &[("version", &version)]),
                ),
            };
            #[cfg(feature = "qa")]
            if crate::qa::active(&window) {
                return Ok(());
            }
            let hwnd = window.hwnd().map_err(error_text)?;
            if id == "about" {
                dialogs::about(hwnd, title, &content);
            } else {
                dialogs::info(hwnd, title, &content);
            }
            Ok(())
        }
        _ => windows_host::emit_action(app, id),
    }
}

#[cfg(feature = "qa")]
impl Menus {
    pub fn snapshot(&self) -> HostResult<Value> {
        use tauri::menu::MenuItemKind;
        fn item(kind: MenuItemKind<Wry>) -> tauri::Result<Value> {
            Ok(match kind {
                MenuItemKind::Submenu(menu) => {
                    serde_json::json!({ "id": menu.id().as_ref(), "label": menu.text()?, "children": menu.items()?.into_iter().map(item).collect::<tauri::Result<Vec<_>>>()? })
                }
                MenuItemKind::MenuItem(menu) => {
                    serde_json::json!({ "id": menu.id().as_ref(), "label": menu.text()?, "enabled": menu.is_enabled()? })
                }
                MenuItemKind::Check(menu) => {
                    serde_json::json!({ "id": menu.id().as_ref(), "label": menu.text()?, "enabled": menu.is_enabled()?, "checked": menu.is_checked()? })
                }
                _ => serde_json::json!({ "separator": true }),
            })
        }
        let items = self.root.items().map_err(error_text)?;
        items
            .into_iter()
            .map(item)
            .collect::<tauri::Result<Vec<_>>>()
            .map(Value::Array)
            .map_err(error_text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn collect(
        entries: &'static [Entry],
        actions: &mut Vec<&'static str>,
        checks: &mut Vec<&'static str>,
        keys: &mut Vec<&'static str>,
        groups: &mut Vec<&'static str>,
    ) {
        for entry in entries {
            match *entry {
                Entry::Action { key, id, check, .. } => {
                    keys.push(key);
                    actions.push(id);
                    if check {
                        checks.push(id);
                    }
                }
                Entry::Group { key, id, entries } => {
                    keys.push(key);
                    groups.push(id);
                    collect(entries, actions, checks, keys, groups);
                }
                Entry::Disabled(key) => keys.push(key),
                Entry::Recent | Entry::Separator => {}
            }
        }
    }

    #[test]
    fn menu_tree_keeps_seven_sections_and_stable_action_ids() {
        let mut actions = Vec::new();
        let mut checks = Vec::new();
        let mut keys = Vec::new();
        let mut groups = Vec::new();
        collect(TOP_LEVEL, &mut actions, &mut checks, &mut keys, &mut groups);

        let sections: Vec<_> = TOP_LEVEL
            .iter()
            .filter_map(|entry| match entry {
                Entry::Group { id, .. } => Some(*id),
                _ => None,
            })
            .collect();
        assert_eq!(
            sections,
            [
                "file",
                "edit",
                "paragraph",
                "format",
                "view",
                "theme",
                "help-menu"
            ]
        );

        for id in [
            "new",
            "open",
            "save",
            "save-as",
            "preferences",
            "quit",
            "undo",
            "copy",
            "paste-plain",
            "select-all",
            "find",
            "heading:0",
            "heading:6",
            "paragraph:table",
            "paragraph:task-toggle",
            "format:bold",
            "format:subscript",
            "source",
            "show-statusbar",
            "theme:night",
            "zoom-reset",
            "help",
            "check-update",
            "about",
        ] {
            assert!(actions.contains(&id), "missing action id {id}");
        }

        let unique: HashSet<_> = actions.iter().copied().collect();
        assert_eq!(unique.len(), actions.len(), "action IDs must stay unique");
        let unique_groups: HashSet<_> = groups.iter().copied().collect();
        assert_eq!(
            unique_groups.len(),
            groups.len(),
            "group IDs must stay unique"
        );

        for id in [
            "heading:0",
            "heading:1",
            "heading:6",
            "format:bold",
            "format:highlight",
            "source",
            "focus",
            "sidebar",
            "outline",
            "fullscreen",
            "typewriter",
            "spellcheck",
            "show-toolbar",
            "show-statusbar",
            "always-on-top",
            "theme:paper",
            "theme:system",
        ] {
            assert!(checks.contains(&id), "missing checkable id {id}");
        }

        let shortcuts = SHORTCUTS.keys().cloned().collect::<HashSet<_>>();
        let action_ids = actions
            .iter()
            .map(|id| id.to_string())
            .collect::<HashSet<_>>();
        assert!(
            shortcuts.is_subset(&action_ids),
            "shortcuts must keep referring to menu action IDs"
        );
    }

    #[test]
    fn every_menu_label_exists_in_both_native_catalogs() {
        let mut actions = Vec::new();
        let mut checks = Vec::new();
        let mut keys = Vec::new();
        let mut groups = Vec::new();
        collect(TOP_LEVEL, &mut actions, &mut checks, &mut keys, &mut groups);
        keys.extend(["menu.recent", "menu.noRecent", "menu.clearRecent"]);
        for key in keys {
            for language in [i18n::Language::ZhCn, i18n::Language::En] {
                assert_ne!(language.text(key), key, "{key} missing in {language:?}");
            }
        }
    }

    #[test]
    fn top_level_labels_keep_distinct_alt_accelerators() {
        for language in [i18n::Language::ZhCn, i18n::Language::En] {
            let mut letters = Vec::new();
            for entry in TOP_LEVEL {
                let Entry::Group { key, .. } = entry else {
                    panic!("top level must only contain submenus");
                };
                let label = language.text(key);
                let letter = label
                    .strip_prefix("&")
                    .or_else(|| label.get(label.find('&')? + 1..))
                    .and_then(|rest| rest.chars().next())
                    .expect("top-level label needs an & accelerator");
                assert!(
                    letter.is_ascii_alphabetic(),
                    "{label} must assign an ASCII Alt accelerator"
                );
                assert!(
                    !letters.contains(&letter),
                    "duplicate Alt accelerator {letter} in {language:?}"
                );
                letters.push(letter);
            }
            assert_eq!(letters.len(), 7);
        }
    }
}
