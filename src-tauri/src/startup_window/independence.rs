//! Compiled only with both native-startup and qa. No renderer command, CDP,
//! desktop capture or input hook. The driver owns one image, fixture and token
//! per process, and can only release fixed, time-bounded checkpoints.
mod control;

use super::error;
use crate::{
    native_host,
    qa::Qa,
    startup_frame,
    storage::DocumentReadSession,
    windows_host::{blocking, check_no_reparse, on_ui, Host, HostResult},
};
use control::Control;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, mpsc, OnceLock},
    time::{Duration, Instant},
};
use tauri::{Manager, Window};

const PROTOCOL: &str = "inkstone-native-independence-v1";
const MAX_WAIT: Duration = Duration::from_secs(30);
static RUN: OnceLock<Run> = OnceLock::new();
static LAYOUT: OnceLock<()> = OnceLock::new();
struct Run {
    started: Instant,
    token: String,
    mode: String,
    folder: PathBuf,
    fixture: PathBuf,
    events: mpsc::Sender<(&'static str, Value)>,
}

impl Run {
    fn prefix(&self) -> String {
        (0..12)
            .map(|i| format!("墨页{i:02} {} 中文正文\n", &self.token[..12]))
            .collect()
    }

    fn record(&self, name: &'static str, data: Value) {
        let ms = self.started.elapsed().as_secs_f64() * 1000.0;
        let _ = self.events.send((
            name,
            json!({"name":name, "ms":ms, "pid":std::process::id(),
            "token":self.token, "mode":self.mode, "data":data}),
        ));
    }

    // Only called on a worker. The signal is a literal token, PID and action,
    // never an HWND, path, text to inject, or an arbitrary command.
    fn signalled(&self, name: &str) -> HostResult<bool> {
        let file = self.folder.join(format!("{name}.go"));
        if !file.try_exists().map_err(error)? {
            return Ok(false);
        }
        check_no_reparse(&file)?;
        let signal = format!("{}.{}.{name}", self.token, std::process::id());
        let meta = fs::metadata(&file).map_err(error)?;
        if meta.is_file()
            && meta.len() == signal.len() as u64
            && fs::read(&file).map_err(error)? == signal.as_bytes()
        {
            return Ok(true);
        }
        Err(format!("本轮信号 {name} 不匹配。"))
    }

    fn wait(&self, name: &'static str) -> HostResult<()> {
        let deadline = Instant::now() + MAX_WAIT;
        loop {
            if startup_frame::cancel_requested()
                || self.signalled("abort")?
                || Instant::now() >= deadline
            {
                return Err(format!("等待本轮信号 {name} 超时或已取消。"));
            }
            if self.signalled(name)? {
                return Ok(());
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

fn publish(folder: &Path, name: &str, value: &Value) -> HostResult<()> {
    check_no_reparse(folder)?;
    let mut file = tempfile::NamedTempFile::new_in(folder).map_err(error)?;
    file.write_all(&serde_json::to_vec(value).map_err(error)?)
        .map_err(error)?;
    file.persist_noclobber(folder.join(format!("{name}.json")))
        .map_err(error)?;
    Ok(())
}

pub(crate) fn init(
    started: Instant,
    qa: Option<&Qa>,
    profile: &Path,
    workspace: Option<&Path>,
    paths: &[String],
) -> HostResult<()> {
    let Ok(token) = env::var("INKSTONE_QA_INDEPENDENCE") else {
        return Ok(());
    };
    let qa = qa.ok_or("原生独立验证必须使用隔离 QA 档案。")?;
    let mode = env::var("INKSTONE_QA_HOLD").map_err(error)?;
    if tauri::is_dev() {
        return Err("原生独立验证要求内嵌前端资源的 custom-protocol 映像。".into());
    }
    if token.len() != 32
        || !token.bytes().all(|b| b.is_ascii_hexdigit())
        || !matches!(mode.as_str(), "controller" | "read" | "both")
        || env::var("INKSTONE_STARTUP_MODE").as_deref() != Ok("native")
        || env::var_os("INKSTONE_LEGACY_SNAPSHOT").is_some()
        || env::var_os("INKSTONE_QA_STARTUP_SEGMENT").is_some()
    {
        return Err("原生独立验证配置无效。".into());
    }
    let root = dunce::canonicalize(env::temp_dir())
        .map_err(error)?
        .join(format!("inkstone-native-{token}"));
    let image = qa.path(&env::current_exe().map_err(error)?)?;
    let fixture = qa.path(&root.join("documents").join(format!("{token}.txt")))?;
    let folder = qa.path(&root.join("signals"))?;
    if image != root.join("image/inkstone.exe")
        || qa.path(profile)? != root.join("profile")
        || qa.path(workspace.ok_or("未提供夹具目录。")?)? != root.join("documents")
        || paths.len() != 1
        || qa.path(Path::new(&paths[0]))? != fixture
        || !folder.is_dir()
        || !fixture.is_file()
    {
        return Err("原生独立验证映像、信号目录或夹具不匹配。".into());
    }
    let (events, receive) = mpsc::channel::<(&'static str, Value)>();
    let dest = folder.clone();
    std::thread::Builder::new()
        .name("native-qa-report".into())
        .spawn(move || {
            for (name, value) in receive {
                if let Err(reason) = publish(&dest, name, &value) {
                    eprintln!("原生独立验证事件未写入 {name} {reason}");
                    break;
                }
            }
        })
        .map_err(error)?;
    RUN.set(Run {
        started,
        token,
        mode,
        folder,
        fixture,
        events,
    })
    .map_err(|_| "独立验证不能重复启动。")?;
    RUN.get().unwrap().record(
        "armed",
        json!({"protocol":PROTOCOL,"image":image,"fixture":RUN.get().unwrap().fixture}),
    );
    Ok(())
}

pub(crate) fn active() -> bool {
    RUN.get().is_some()
}
pub(crate) fn first_layout(rect: crate::startup_coordinator::BodyRect) {
    if let Some(run) = RUN.get() {
        if LAYOUT.set(()).is_ok() {
            run.record("layout-confirmed", json!(rect));
        }
    }
}

pub(crate) fn mark(name: &'static str) {
    if let Some(run) = RUN.get() {
        run.record(name, Value::Null);
    }
}

// Error exits can race the reporter thread. Publish failures synchronously
// from the reader or async worker; never call this on the window thread.
pub(crate) fn failure(reason: &str) {
    if let Some(run) = RUN.get() {
        let value = json!({"name":"failure", "pid":std::process::id(), "token":run.token, "mode":run.mode,
            "ms":run.started.elapsed().as_secs_f64()*1000.0,"data":{"reason":reason}});
        let _ = publish(&run.folder, "failure", &value);
    }
}

pub(crate) fn after_prefix(session: &DocumentReadSession) -> HostResult<()> {
    let Some(run) = RUN.get() else { return Ok(()) };
    let p = session.preview().ok_or("缺少首个有界分段。")?;
    if session.path() != run.fixture
        || !session.can_stream_prefix()
        || session.is_complete()
        || !session.proof().valid()
        || p.encoding != "utf8"
        || !p.bom
        || p.encoding_guessed
        || !p.text_verified
        || p.view_start.is_some()
        || !p.text.starts_with(&run.prefix())
        || p.head_bytes != 65536
        || p.total_bytes != 10 * 1024 * 1024
    {
        return Err("读取会话、原始字节范围、编码或夹具标记不匹配。".into());
    }
    run.record(
        "prefix",
        json!({"bytes":p.head_bytes, "total":p.total_bytes,"bom":p.bom,
        "encoding":p.encoding,"version":session.source_version()}),
    );
    if run.mode != "controller" {
        mark("read-held");
    }
    Ok(())
}

// Publish the page between arming and waiting. The very same cursor is
// stationary until this returns. There is no read-ahead for this fixture.
pub(crate) fn before_continue() -> HostResult<()> {
    let Some(run) = RUN.get() else { return Ok(()) };
    if run.mode != "controller" {
        run.wait("read")?;
        mark("read-released");
    }
    Ok(())
}

pub(crate) async fn before_controller() -> HostResult<()> {
    let Some(run) = RUN.get() else { return Ok(()) };
    if run.mode != "read" {
        mark("controller-held");
        blocking(move || run.wait("controller")).await?;
        mark("controller-released");
    }
    mark("controller-begin");
    Ok(())
}

pub(crate) async fn inspect_body(parent: &Window) -> HostResult<()> {
    let Some(run) = RUN.get() else { return Ok(()) };
    let app = parent.app_handle().clone();
    let first = parent.clone();
    let initial = on_ui(&app, move || {
        if !first.webviews().is_empty() {
            return Err("首屏验证前主窗已有 WebView。".into());
        }
        let control = Control::checked(&first, run)?;
        let initial = control.initial()?;
        run.record(
            "body",
            json!({"view":initial, "targetLines":control.target_lines() }),
        );
        Ok(initial)
    })
    .await?;
    let parent = parent.clone();
    tauri::async_runtime::spawn(async move {
        let result = async {
            blocking(move || run.wait("exercise")).await?;
            let target = parent.clone();
            let selected = on_ui(&app, move || {
                let view = Control::checked(&target, run)?.exercise(initial)?;
                run.record("selected", json!(view));
                Ok(view)
            })
            .await?;
            if run.mode == "both" {
                blocking(move || run.wait("midpoint")).await?;
                let target = parent.clone();
                on_ui(&app, move || {
                    let view = Control::checked(&target, run)?.unchanged(selected, true)?;
                    run.record("midpoint", json!(view));
                    Ok(())
                })
                .await?;
            }
            blocking(move || run.wait("input")).await?;
            let before = native_host::snapshot(&app).await?;
            if before.dirty
                || before.composing
                || before.generation != 1
                || before.sequence != 0
                || before.selection.anchor != selected.start
                || before.selection.head != selected.end
                || Path::new(&before.document.path) != run.fixture
                || !before.document.bom
                || before.document.encoding != "utf8"
                || !before.document.markdown.starts_with(&run.prefix())
            {
                return Err("可写前权威模型或选择范围不匹配。".to_string());
            }
            let target = parent.clone();
            on_ui(&app, move || {
                let state = target.state::<Host>();
                if !state.native.connected.load(Ordering::Acquire)
                    || !state.renderer_ready.load(Ordering::Acquire)
                    || !state.native_active.load(Ordering::Acquire)
                    || state.close_requested.load(Ordering::Acquire)
                    || state.flow.generation() != 1
                {
                    return Err("主窗口尚未连接原生输入和保存通道。".into());
                }
                let control = Control::checked(&target, run)?;
                run.record("writable", json!(control.unchanged(selected, false)?));
                mark("first-input");
                control.first_input(selected)?;
                mark("control-echo");
                Ok(())
            })
            .await?;
            let after = native_host::snapshot(&app).await?;
            if !after.dirty
                || after.composing
                || after.sequence != 1
                || after.generation != 1
                || after.document.revision != before.document.revision
                || after.document.path != before.document.path
                || after.selection.anchor != selected.start + 1
                || after.selection.head != selected.start + 1
            {
                return Err("首个输入未被权威模型准确接收。".into());
            }
            let digest = blocking(move || {
                Ok(format!(
                    "{:x}",
                    Sha256::digest(after.document.markdown.as_bytes())
                ))
            })
            .await?;
            run.record("model-echo", json!({"sha256":digest, "sequence":1}));
            // Exercise the real undo route and require a clean authoritative
            // document before requesting the ordinary application close.
            let window = app.get_webview_window("main").ok_or("附加后找不到主窗。")?;
            let undo = serde_json::from_value(json!({"generation":1,"sequence":1,"action":"undo"}))
                .map_err(error)?;
            native_host::native_command(window.clone(), undo).await?;
            let clean = native_host::snapshot(&app).await?;
            if clean.dirty
                || clean.composing
                || clean.sequence != 2
                || clean.document.markdown != before.document.markdown
            {
                return Err("撤销首个输入后权威模型未恢复。".into());
            }
            mark("undo-clean");
            blocking(move || run.wait("close")).await?;
            on_ui(&app, move || {
                let control = Control::checked(&parent, run)?;
                let now = control.view()?;
                if now.editor != selected.editor || now.parent != selected.parent {
                    return Err("关闭时测试主窗或控件已更换。".into());
                }
                window.close().map_err(error)
            })
            .await
        }
        .await;
        if let Err(reason) = result {
            failure(&reason);
            app.exit(1);
        }
    });
    Ok(())
}
