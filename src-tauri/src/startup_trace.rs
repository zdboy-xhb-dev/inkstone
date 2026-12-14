use serde::{Deserialize, Serialize};
use std::{
    fs::OpenOptions,
    io::{self, BufWriter, Write},
    path::PathBuf,
    sync::{mpsc, Mutex, OnceLock},
};
use windows::Win32::System::{
    Performance::{QueryPerformanceCounter, QueryPerformanceFrequency},
    Threading::GetCurrentThreadId,
};

pub const CAPABILITY: &str = r#"{
  "identifier":"inkstone-startup-diagnostic",
  "description":"Startup timing for a diagnostic build with a trace output path.",
  "webviews":["main"],
  "permissions":["allow-startup-trace-clock","allow-startup-trace-submit"]
}"#;

static TRACE: OnceLock<Trace> = OnceLock::new();

struct Trace {
    path: PathBuf,
    qpc_hz: i64,
    sender: mpsc::Sender<Record>,
    receiver: Mutex<Option<mpsc::Receiver<Record>>>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Record {
    Session {
        pid: u32,
        qpc_hz: i64,
    },
    Native {
        phase: &'static str,
        qpc: i64,
        thread_id: u32,
        detail: Option<i32>,
    },
    Renderer {
        batch: RendererBatch,
    },
    Screencast {
        qpc: i64,
        png_base64: String,
    },
}

#[derive(Serialize, Deserialize)]
pub struct RendererBatch {
    anchor_qpc: Option<i64>,
    before_ms: f64,
    after_ms: f64,
    events: Vec<RendererEvent>,
}

#[derive(Serialize, Deserialize)]
struct RendererEvent {
    phase: String,
    time_ms: f64,
    detail: Option<serde_json::Value>,
}

fn qpc() -> Option<i64> {
    let mut value = 0;
    unsafe { QueryPerformanceCounter(&mut value) }.ok()?;
    Some(value)
}

pub fn start() {
    let Some(entry) = qpc() else { return };
    let Some(path) = std::env::var_os("INKSTONE_STARTUP_TRACE").map(PathBuf::from) else {
        return;
    };
    if !path.is_absolute() {
        eprintln!("INKSTONE_STARTUP_TRACE requires an absolute output path");
        return;
    }
    let mut qpc_hz = 0;
    if unsafe { QueryPerformanceFrequency(&mut qpc_hz) }.is_err() || qpc_hz <= 0 {
        return;
    }
    let (sender, receiver) = mpsc::channel();
    let _ = sender.send(Record::Native {
        phase: "host.main.enter",
        qpc: entry,
        thread_id: unsafe { GetCurrentThreadId() },
        detail: None,
    });
    let _ = TRACE.set(Trace {
        path,
        qpc_hz,
        sender,
        receiver: Mutex::new(Some(receiver)),
    });
}

pub fn enabled() -> bool {
    TRACE.get().is_some()
}

pub fn phase(phase: &'static str, detail: Option<i32>) {
    let Some(trace) = TRACE.get() else { return };
    let Some(tick) = qpc() else { return };
    let _ = trace.sender.send(Record::Native {
        phase,
        qpc: tick,
        thread_id: unsafe { GetCurrentThreadId() },
        detail,
    });
}

pub fn screencast(data: &str) {
    let Some(trace) = TRACE.get() else { return };
    let Some(tick) = qpc() else { return };
    let _ = trace.sender.send(Record::Screencast {
        qpc: tick,
        png_base64: data.to_owned(),
    });
}

fn write_trace(trace: &Trace, receiver: mpsc::Receiver<Record>) -> io::Result<()> {
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&trace.path)?;
    let mut output = BufWriter::new(file);
    let session = Record::Session {
        pid: std::process::id(),
        qpc_hz: trace.qpc_hz,
    };
    for record in std::iter::once(session).chain(receiver) {
        serde_json::to_writer(&mut output, &record).map_err(io::Error::other)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
    Ok(())
}

// Keep filesystem work out of the builder and WebView2 callbacks. A fresh file
// is written on a worker after the builder has returned, including its failures.
pub fn export() {
    let Some(trace) = TRACE.get() else { return };
    let Some(receiver) = trace.receiver.lock().unwrap().take() else {
        return;
    };
    if let Err(error) = std::thread::Builder::new()
        .name("startup-trace".into())
        .spawn(move || {
            if let Err(error) = write_trace(trace, receiver) {
                eprintln!("Unable to write startup trace: {error}");
            }
        })
    {
        eprintln!("Unable to start startup trace writer: {error}");
    }
}

#[no_mangle]
pub extern "C" fn inkstone_startup_wry_event(event: u32, detail: i32) {
    let name = match event {
        1 => "webview.environment.request",
        2 => "webview.environment.callback",
        3 => "webview.environment.request.failed",
        4 => "webview.controller.request",
        5 => "webview.controller.callback",
        6 => "webview.controller.request.failed",
        _ => return,
    };
    phase(name, Some(detail));
}

#[tauri::command]
pub fn startup_trace_clock() -> Option<i64> {
    enabled().then(qpc).flatten()
}

#[tauri::command]
pub fn startup_trace_submit(batch: RendererBatch) {
    let Some(trace) = TRACE.get() else { return };
    if batch.anchor_qpc.is_some_and(|qpc| qpc <= 0)
        || batch.before_ms < 0.0
        || batch.after_ms < batch.before_ms
        || batch.events.len() > 256
        || batch
            .events
            .iter()
            .any(|event| event.time_ms < 0.0 || event.phase.is_empty() || event.phase.len() > 96)
    {
        return;
    }
    let _ = trace.sender.send(Record::Renderer { batch });
}
