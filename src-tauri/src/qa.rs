use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{Manager, WebviewWindow};
use webview2_com::take_pwstr;
use windows::core::PWSTR;

use crate::{
    commands::ClipboardInput,
    dialogs::{FileDialog, UnsavedChoice},
    menus,
    windows_host::{self, check_no_reparse, on_ui, Host, HostResult},
};

pub const CAPABILITY: &str = r#"{
  "identifier":"inkstone-isolated-qa",
  "description":"Isolated runtime verification for explicitly enabled QA builds.",
  "webviews":["main"],
  "permissions":["allow-qa-snapshot","allow-qa-enqueue","allow-qa-menu-action","allow-qa-close-window","allow-qa-segment-barrier"]
}"#;

pub struct Qa {
    root: PathBuf,
    port: u16,
    answers: Mutex<VecDeque<Answer>>,
    clipboard: Mutex<Option<ClipboardInput>>,
    segment: Mutex<Option<(PathBuf, usize)>>,
    resume: std::sync::Condvar,
}

// QA-only rendezvous in the picker or cold-start worker, between publication and the next
// sequential read. No UI thread, model lock or file grant is held here.
impl Qa {
    pub(crate) fn after_segment(&self, path: &Path, bytes: usize) {
        let mut gate = self.segment.lock().unwrap();
        if let Some((target, progress)) = gate.as_mut() {
            if target != path || *progress != 0 {
                return;
            }
            *progress = bytes;
            let (mut gate, _) = self
                .resume
                .wait_timeout_while(gate, std::time::Duration::from_secs(30), |g| {
                    g.as_ref().is_some_and(|(p, b)| p == path && *b == bytes)
                })
                .unwrap();
            if gate.as_ref().is_some_and(|(p, b)| p == path && *b == bytes) {
                gate.take();
            }
        }
    }
}

#[tauri::command]
pub async fn qa_segment_barrier(
    window: WebviewWindow,
    action: String,
    path: PathBuf,
) -> HostResult<Option<usize>> {
    let state = window.state::<Host>();
    let qa = qa_required(&state)?;
    let path = qa.path(&path)?;
    let mut gate = qa.segment.lock().unwrap();
    match action.as_str() {
        "arm" if gate.is_none() => {
            *gate = Some((path, 0));
            Ok(None)
        }
        "progress" => Ok(gate.as_ref().filter(|(p, _)| p == &path).map(|(_, b)| *b)),
        "resume" if gate.as_ref().is_some_and(|(p, _)| p == &path) => {
            let bytes = gate.take().map(|(_, b)| b);
            qa.resume.notify_all();
            Ok(bytes)
        }
        _ => Err("测试读取屏障无效。".into()),
    }
}

impl Qa {
    pub fn discover(profile: Option<&Path>, workspace: Option<&Path>) -> HostResult<Option<Self>> {
        let Some(root) = std::env::var_os("INKSTONE_QA_ROOT").map(PathBuf::from) else {
            return Ok(None);
        };
        let port = std::env::var("INKSTONE_QA_PORT")
            .ok()
            .map(|value| value.parse::<u16>())
            .transpose()
            .map_err(|_| "无效的隔离调试端口。")?
            .filter(|port| *port > 1023)
            .ok_or("请设置隔离调试端口。")?;
        check_no_reparse(&root)?;
        let root = dunce::canonicalize(root).map_err(|e| e.to_string())?;
        let temp = dunce::canonicalize(std::env::temp_dir()).map_err(|e| e.to_string())?;
        if root == temp || !root.starts_with(&temp) {
            return Err("测试必须使用独立的临时目录。".into());
        }
        let profile = profile.ok_or("隔离测试缺少 INKSTONE_USER_DATA。")?;
        let workspace = workspace.ok_or("隔离测试缺少 INKSTONE_WORKSPACE。")?;
        let qa = Self {
            root,
            port,
            answers: Mutex::new(VecDeque::new()),
            clipboard: Mutex::new(None),
            segment: Mutex::new(None),
            resume: std::sync::Condvar::new(),
        };
        let profile = qa.path(profile)?;
        let workspace = qa.path(workspace)?;
        if profile.starts_with(&workspace) || workspace.starts_with(&profile) {
            return Err("测试文稿目录和用户数据目录必须分开。".into());
        }
        // Arm before spawning the startup reader. Only the isolated QA
        // workspace can supply a target, and release builds omit this code.
        if let Some(path) = std::env::var_os("INKSTONE_QA_STARTUP_SEGMENT") {
            let path = qa.path(Path::new(&path))?;
            if !path.starts_with(&workspace) || !path.is_file() {
                return Err("启动分段屏障目标无效。".into());
            }
            *qa.segment.lock().unwrap() = Some((path, 0));
        }
        Ok(Some(qa))
    }

    pub fn browser_arguments(&self) -> String {
        format!(
            " --remote-debugging-address=127.0.0.1 --remote-debugging-port={}",
            self.port
        )
    }

    pub fn path(&self, path: &Path) -> HostResult<PathBuf> {
        let path = std::path::absolute(path).map_err(|e| e.to_string())?;
        let path = dunce::simplified(&path);
        if path == self.root
            || !path.starts_with(&self.root)
            || path
                .file_name()
                .is_some_and(|name| name.to_string_lossy().contains(':'))
        {
            return Err("测试文件位于隔离目录之外。".into());
        }
        check_no_reparse(path)?;
        Ok(path.to_owned())
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Answer {
    Open { path: Option<PathBuf> },
    Workspace { path: Option<PathBuf> },
    Save { path: Option<PathBuf> },
    Image { path: Option<PathBuf> },
    ExportHtml { path: Option<PathBuf> },
    ExportPdf { path: Option<PathBuf> },
    Confirm { choice: UnsavedChoice },
    Print {},
}

impl Answer {
    fn file(self) -> Option<(FileDialog, Option<PathBuf>)> {
        Some(match self {
            Self::Open { path } => (FileDialog::Open, path),
            Self::Workspace { path } => (FileDialog::Workspace, path),
            Self::Save { path } => (FileDialog::Save, path),
            Self::Image { path } => (FileDialog::Image, path),
            Self::ExportHtml { path } => (FileDialog::ExportHtml, path),
            Self::ExportPdf { path } => (FileDialog::ExportPdf, path),
            _ => return None,
        })
    }
}

fn qa_required(state: &Host) -> HostResult<&Qa> {
    state.qa.as_deref().ok_or_else(|| "隔离测试未启用。".into())
}

fn next(qa: &Qa) -> HostResult<Answer> {
    qa.answers
        .lock()
        .unwrap()
        .pop_front()
        .ok_or_else(|| "测试没有预设本机对话框响应。".into())
}

pub fn active(window: &WebviewWindow) -> bool {
    window.state::<Host>().qa.is_some()
}

pub fn file_answer(
    window: &WebviewWindow,
    requested: FileDialog,
) -> HostResult<Option<Option<PathBuf>>> {
    let host = window.state::<Host>();
    let Some(qa) = &host.qa else {
        return Ok(None);
    };
    let (kind, path) = next(qa)?.file().ok_or("测试文件对话框顺序不匹配。")?;
    if kind != requested {
        return Err("测试文件对话框顺序不匹配。".into());
    }
    Ok(Some(path.map(|path| qa.path(&path)).transpose()?))
}

pub fn confirm_answer(window: &WebviewWindow) -> HostResult<Option<UnsavedChoice>> {
    let host = window.state::<Host>();
    let Some(qa) = &host.qa else {
        return Ok(None);
    };
    match next(qa)? {
        Answer::Confirm { choice } => Ok(Some(choice)),
        _ => Err("测试保存确认顺序不匹配。".into()),
    }
}

pub fn print_cancelled(window: &WebviewWindow) -> HostResult<bool> {
    let host = window.state::<Host>();
    let Some(qa) = &host.qa else {
        return Ok(false);
    };
    match next(qa)? {
        Answer::Print {} => Ok(true),
        _ => Err("测试打印对话框顺序不匹配。".into()),
    }
}

pub fn write_clipboard(window: &WebviewWindow, input: &ClipboardInput) -> bool {
    let host = window.state::<Host>();
    let Some(qa) = &host.qa else {
        return false;
    };
    *qa.clipboard.lock().unwrap() = Some(input.clone());
    true
}

pub fn read_clipboard(window: &WebviewWindow) -> Option<String> {
    let host = window.state::<Host>();
    let qa = host.qa.as_ref()?;
    let clipboard = qa.clipboard.lock().unwrap();
    Some(
        clipboard
            .as_ref()
            .map(|input| input.text.clone())
            .unwrap_or_default(),
    )
}

#[tauri::command]
pub fn qa_enqueue(window: WebviewWindow, answer: Answer) -> HostResult<()> {
    let host = window.state::<Host>();
    let qa = qa_required(&host)?;
    let file = match &answer {
        Answer::Open { path }
        | Answer::Workspace { path }
        | Answer::Save { path }
        | Answer::Image { path }
        | Answer::ExportHtml { path }
        | Answer::ExportPdf { path } => path.as_deref(),
        _ => None,
    };
    if let Some(file) = file {
        qa.path(file)?;
    }
    let mut answers = qa.answers.lock().unwrap();
    if answers.len() >= 100 {
        return Err("测试对话框队列已满。".into());
    }
    answers.push_back(answer);
    Ok(())
}

#[tauri::command]
pub async fn qa_snapshot(window: WebviewWindow) -> HostResult<Value> {
    let handle = window.app_handle().clone();
    on_ui(&handle, {
        let handle = handle.clone();
        move || {
            let host = window.state::<Host>();
            let qa = qa_required(&host)?;
            let menus = host.menus.lock().unwrap();
            let menus = menus.as_ref().ok_or("菜单尚未加载。")?;
            let browser = Mutex::new(None);
            let browser = std::sync::Arc::new(browser);
            let measured = browser.clone();
            window.with_webview(move |view| {
                *measured.lock().unwrap() = Some((|| -> HostResult<Value> {
                    let profile = windows_host::browser_profile(&view)?;
                    let mut pid = 0;
                    let mut version = PWSTR::null();
                    let result = unsafe {
                        view.controller().CoreWebView2().and_then(|core| core.BrowserProcessId(&mut pid))
                            .and_then(|_| view.environment().BrowserVersionString(&mut version))
                    };
                    result.map_err(|e| e.to_string())?;
                    Ok(json!({ "pid": pid, "version": take_pwstr(version), "dataDirectory": profile }))
                })());
            }).map_err(|e| e.to_string())?;
            let browser = browser.lock().unwrap().take().ok_or("WebView2 信息未返回。")??;
            let clipboard = qa.clipboard.lock().unwrap();
            let clipboard = clipboard.as_ref().map(|input| json!({
                "textBytes": input.text.len(), "textSha256": format!("{:x}", Sha256::digest(input.text.as_bytes())),
                "htmlBytes": input.html.as_ref().map_or(0, String::len),
                "htmlSha256": format!("{:x}", Sha256::digest(input.html.as_deref().unwrap_or_default().as_bytes())),
            }));
            Ok(json!({
                "pid": std::process::id(), "executable": std::env::current_exe().map_err(|e| e.to_string())?, "browser": browser,
                "workspace": host.storage.root().map_err(|e| e.to_string())?, "menus": menus.snapshot()?, "nativeState": menus.native,
                "mainHwnd": window.hwnd().map_err(|e| e.to_string())?.0 as usize,
                "menuVisible": window.is_menu_visible().map_err(|e| e.to_string())?,
                "scaleFactor": window.scale_factor().map_err(|e| e.to_string())?,
                "pendingDialogs": qa.answers.lock().unwrap().len(), "openRequests": host.requests.list(),
                "outputPages": host.output_pages.count(), "windows": handle.webview_windows().into_keys().collect::<Vec<_>>(),
                "clipboard": clipboard,
            }))
        }
    }).await
}

#[tauri::command]
pub async fn qa_menu_action(window: WebviewWindow, action: String) -> HostResult<()> {
    qa_required(&window.state::<Host>())?;
    let app = window.app_handle().clone();
    on_ui(&app, {
        let app = app.clone();
        move || menus::dispatch(&app, &action, false)
    })
    .await
}

#[tauri::command]
pub fn qa_close_window(window: WebviewWindow) -> HostResult<()> {
    qa_required(&window.state::<Host>())?;
    window.close().map_err(|e| e.to_string())
}
