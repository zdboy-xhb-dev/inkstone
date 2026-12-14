use std::{
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
};

use rfd::AsyncFileDialog;
use serde::{Deserialize, Serialize};
use tauri::{Manager, WebviewWindow};
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{HINSTANCE, HWND},
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Controls::{
                TaskDialogIndirect, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TASKDIALOG_BUTTON,
                TDF_ALLOW_DIALOG_CANCELLATION, TD_WARNING_ICON,
            },
            WindowsAndMessaging::{MessageBoxW, IDCANCEL, MB_ICONERROR, MB_ICONINFORMATION, MB_OK},
        },
    },
};

use crate::{
    i18n,
    windows_host::{on_ui, HostResult},
};

const DOCUMENT_EXTENSIONS: &[&str] = &[
    "md", "markdown", "mdown", "mkd", "txt", "mmd", "mermaid", "html", "htm", "xmind",
];
const SAVE_EXTENSIONS: &[&str] = &[
    "md", "markdown", "mdown", "mkd", "txt", "mmd", "mermaid", "html", "htm",
];
const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "avif"];

pub fn wide(value: &std::ffi::OsStr) -> Vec<u16> {
    value.encode_wide().chain(std::iter::once(0)).collect()
}

fn wide_text(value: &str) -> Vec<u16> {
    wide(std::ffi::OsStr::new(value))
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FileDialog {
    Open,
    Workspace,
    Save,
    Image,
    ExportHtml,
    ExportPdf,
}

pub async fn select(
    window: &WebviewWindow,
    kind: FileDialog,
    root: PathBuf,
    name: Option<String>,
) -> HostResult<Option<PathBuf>> {
    #[cfg(feature = "qa")]
    if let Some(answer) = crate::qa::file_answer(window, kind)? {
        return Ok(answer);
    }
    let (title, filter, extensions) = match kind {
        FileDialog::Open => (
            i18n::text("dialog.open.title"),
            i18n::text("dialog.open.filter"),
            DOCUMENT_EXTENSIONS,
        ),
        FileDialog::Workspace => (i18n::text("dialog.workspace.title"), "", &[][..]),
        FileDialog::Save => (
            i18n::text("dialog.save.title"),
            i18n::text("dialog.save.filter"),
            SAVE_EXTENSIONS,
        ),
        FileDialog::Image => (
            i18n::text("dialog.image.title"),
            i18n::text("dialog.image.filter"),
            IMAGE_EXTENSIONS,
        ),
        FileDialog::ExportHtml => (i18n::text("dialog.exportHtml.title"), "HTML", &["html"][..]),
        FileDialog::ExportPdf => (i18n::text("dialog.exportPdf.title"), "PDF", &["pdf"][..]),
    };
    let mut dialog = AsyncFileDialog::new()
        .set_parent(window)
        .set_title(title)
        .set_directory(root);
    if !extensions.is_empty() {
        dialog = dialog.add_filter(filter, extensions);
    }
    if let Some(name) = name {
        dialog = dialog.set_file_name(name);
    }
    let output = match kind {
        FileDialog::Open | FileDialog::Image => dialog.pick_file().await,
        FileDialog::Workspace => dialog.pick_folder().await,
        FileDialog::Save | FileDialog::ExportHtml | FileDialog::ExportPdf => {
            dialog.save_file().await
        }
    };
    Ok(output.map(|selected| selected.path().to_owned()))
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum UnsavedChoice {
    Save,
    Discard,
    Cancel,
}

pub async fn confirm_unsaved(window: &WebviewWindow, name: String) -> HostResult<UnsavedChoice> {
    #[cfg(feature = "qa")]
    if let Some(answer) = crate::qa::confirm_answer(window)? {
        return Ok(answer);
    }
    let name = display_name(&name);
    let window = window.clone();
    let app = window.app_handle().clone();
    on_ui(&app, move || {
        const SAVE: i32 = 100;
        const DISCARD: i32 = 101;
        let title = wide_text(i18n::text("dialog.unsaved.title"));
        let message = wide_text(&i18n::format("dialog.unsaved.message", &[("name", &name)]));
        let content = wide_text(i18n::text("dialog.unsaved.content"));
        let save = wide_text(i18n::text("dialog.unsaved.save"));
        let discard = wide_text(i18n::text("dialog.unsaved.discard"));
        let cancel = wide_text(i18n::text("dialog.unsaved.cancel"));
        let buttons = [
            TASKDIALOG_BUTTON {
                nButtonID: SAVE,
                pszButtonText: PCWSTR(save.as_ptr()),
            },
            TASKDIALOG_BUTTON {
                nButtonID: DISCARD,
                pszButtonText: PCWSTR(discard.as_ptr()),
            },
            TASKDIALOG_BUTTON {
                nButtonID: IDCANCEL.0,
                pszButtonText: PCWSTR(cancel.as_ptr()),
            },
        ];
        let config = TASKDIALOGCONFIG {
            cbSize: std::mem::size_of::<TASKDIALOGCONFIG>() as u32,
            hwndParent: window.hwnd().map_err(|error| error.to_string())?,
            dwFlags: TDF_ALLOW_DIALOG_CANCELLATION,
            pszWindowTitle: PCWSTR(title.as_ptr()),
            pszMainInstruction: PCWSTR(message.as_ptr()),
            pszContent: PCWSTR(content.as_ptr()),
            Anonymous1: TASKDIALOGCONFIG_0 {
                pszMainIcon: TD_WARNING_ICON,
            },
            cButtons: buttons.len() as u32,
            pButtons: buttons.as_ptr(),
            nDefaultButton: SAVE,
            ..Default::default()
        };
        let mut answer = IDCANCEL.0;
        // TaskDialogIndirect keeps the owner modal and maps Escape and close to IDCANCEL.
        unsafe { TaskDialogIndirect(&config, Some(&mut answer), None, None) }.map_err(|error| {
            let error = error.to_string();
            i18n::format("dialog.unsaved.error", &[("error", &error)])
        })?;
        Ok(match answer {
            SAVE => UnsavedChoice::Save,
            DISCARD => UnsavedChoice::Discard,
            _ => UnsavedChoice::Cancel,
        })
    })
    .await
}

pub fn display_name(name: &str) -> String {
    let name = Path::new(name)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_else(|| i18n::app_untitled());
    let text: String = name
        .chars()
        .filter(|character| !character.is_control())
        .take(180)
        .collect();
    if text.trim().is_empty() {
        i18n::app_untitled().into()
    } else {
        text
    }
}

pub fn info(hwnd: HWND, title: &str, message: &str) {
    let title = wide(title.as_ref());
    let message = wide(message.as_ref());
    unsafe {
        MessageBoxW(
            Some(hwnd),
            PCWSTR(message.as_ptr()),
            PCWSTR(title.as_ptr()),
            MB_OK | MB_ICONINFORMATION,
        )
    };
}

pub fn about(hwnd: HWND, title: &str, message: &str) {
    let caption = wide_text(title);
    let body = wide_text(message);
    unsafe {
        if let Ok(module) = GetModuleHandleW(None) {
            let config = TASKDIALOGCONFIG {
                cbSize: std::mem::size_of::<TASKDIALOGCONFIG>() as u32,
                hwndParent: hwnd,
                hInstance: HINSTANCE(module.0),
                pszWindowTitle: PCWSTR(caption.as_ptr()),
                pszContent: PCWSTR(body.as_ptr()),
                Anonymous1: TASKDIALOGCONFIG_0 {
                    // The flat in-app icon in build.rs, separate from the executable icon.
                    pszMainIcon: PCWSTR(32513 as *const u16),
                },
                dwFlags: TDF_ALLOW_DIALOG_CANCELLATION,
                ..Default::default()
            };
            if TaskDialogIndirect(&config, None, None, None).is_ok() {
                return;
            }
        }
    }
    info(hwnd, title, message);
}

pub fn startup_error(message: &str) {
    let message = wide_text(message);
    let title = wide_text(i18n::text("app.startupErrorTitle"));
    unsafe {
        MessageBoxW(
            None,
            PCWSTR(message.as_ptr()),
            PCWSTR(title.as_ptr()),
            MB_OK | MB_ICONERROR,
        )
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn html_filters_and_associations_are_consistent() {
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let associations = config["bundle"]["fileAssociations"].as_array().unwrap();
        for extension in ["html", "htm"] {
            assert!(DOCUMENT_EXTENSIONS.contains(&extension));
            assert!(SAVE_EXTENSIONS.contains(&extension));
            assert!(associations.iter().any(|association| {
                association["role"] == "Editor"
                    && association["ext"]
                        .as_array()
                        .is_some_and(|exts| exts.iter().any(|ext| ext == extension))
            }));
        }
        assert!(DOCUMENT_EXTENSIONS.contains(&"xmind"));
        assert!(!SAVE_EXTENSIONS.contains(&"xmind"));
        for policy in ["csp", "devCsp"] {
            let csp = config["app"]["security"][policy].as_str().unwrap();
            assert!(csp
                .split(';')
                .any(|directive| directive.trim() == "frame-src blob:"));
        }
    }
}
