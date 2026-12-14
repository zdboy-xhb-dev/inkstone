use std::{
    collections::VecDeque,
    ffi::OsString,
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, IntoRawHandle, OwnedHandle},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::windows::named_pipe::{ClientOptions, NamedPipeServer, ServerOptions},
    time::{sleep, timeout},
};
use url::Url;
use uuid::Uuid;
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY, HANDLE},
        Storage::FileSystem::{
            FILE_FLAGS_AND_ATTRIBUTES, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED,
            PIPE_ACCESS_INBOUND, PIPE_ACCESS_OUTBOUND,
        },
        System::Pipes::{
            CreateNamedPipeW, GetNamedPipeServerProcessId, NAMED_PIPE_MODE, PIPE_READMODE_BYTE,
            PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES,
        },
        UI::WindowsAndMessaging::AllowSetForegroundWindow,
    },
};

const MAX_BATCH: usize = 256 * 1024;
const CHANNEL_TIMEOUT: Duration = Duration::from_secs(8);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenFileRequest {
    pub id: String,
    pub path: String,
    pub name: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub preview_eligible: bool,
}

#[derive(Clone, Default)]
pub struct OpenRequests(Arc<Mutex<VecDeque<OpenFileRequest>>>);

impl OpenRequests {
    pub fn add(&self, paths: Vec<String>) {
        self.enqueue(paths, false);
    }

    pub fn add_launch(&self, paths: Vec<String>) {
        self.enqueue(paths, true);
    }

    pub fn mark_preview_eligible(&self, id: &str) {
        if let Some(item) = self.0.lock().unwrap().iter_mut().find(|r| r.id == id) {
            item.preview_eligible = true;
        }
    }

    fn enqueue(&self, paths: Vec<String>, mut prefetched: bool) {
        // The first launch target gets its eligibility from the actual read
        // session. A blocking stat here would delay both the pipe and WebView.
        let prepared: Vec<_> = paths
            .into_iter()
            .filter_map(|path| {
                let file = Path::new(&path);
                if !file.is_absolute() || path.contains('\0') {
                    return None;
                }
                let name = file.file_name()?.to_str()?.to_owned();
                let preview_eligible = !std::mem::take(&mut prefetched)
                    && file
                        .metadata()
                        .ok()
                        .filter(|metadata| metadata.is_file())
                        .is_some_and(|metadata| {
                            crate::storage::preview_eligible(file, metadata.len())
                        });
                Some(OpenFileRequest {
                    id: Uuid::new_v4().to_string(),
                    path,
                    name,
                    preview_eligible,
                })
            })
            .collect();
        self.0.lock().unwrap().extend(prepared);
    }

    pub fn list(&self) -> Vec<OpenFileRequest> {
        self.0.lock().unwrap().iter().cloned().collect()
    }

    pub fn is_empty(&self) -> bool {
        self.0.lock().unwrap().is_empty()
    }

    pub fn get(&self, id: &str) -> Result<OpenFileRequest, String> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .find(|request| request.id == id)
            .cloned()
            .ok_or_else(expired)
    }

    pub fn dismiss(&self, id: &str) -> Result<(), String> {
        let mut requests = self.0.lock().unwrap();
        let index = requests
            .iter()
            .position(|request| request.id == id)
            .ok_or_else(expired)?;
        requests.remove(index);
        Ok(())
    }
}

fn expired() -> String {
    "打开请求已失效，请重新从资源管理器打开文件。".into()
}

pub fn launch_paths(args: impl IntoIterator<Item = OsString>, cwd: &Path) -> Vec<String> {
    let mut positional = false;
    args.into_iter()
        .filter_map(|arg| {
            let arg = arg.to_str()?;
            if !positional && arg == "--" {
                positional = true;
                return None;
            }
            if arg.is_empty() || (!positional && arg.starts_with('-')) {
                return None;
            }
            let path = if arg
                .get(..5)
                .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file:"))
            {
                let url = Url::parse(arg).ok()?;
                if url.query().is_some() || url.fragment().is_some() {
                    return None;
                }
                url.to_file_path().ok()?
            } else {
                cwd.join(arg)
            };
            let path = std::path::absolute(path).ok()?;
            Some(dunce::simplified(&path).to_str()?.to_owned())
        })
        .collect()
}

pub fn launch_directory() -> io::Result<PathBuf> {
    std::env::current_dir().and_then(std::path::absolute)
}

pub fn pipe_name(profile: &Path) -> String {
    let hash = Sha256::digest(profile.to_string_lossy().to_lowercase().as_bytes());
    format!(r"\\.\pipe\Inkstone-Tauri-v1-{hash:x}")
}

// Create the initial pipe with FILE_FLAG_FIRST_PIPE_INSTANCE. The kernel
// releases ownership on exit, including after a crash. Only local clients
// able to open the default Windows pipe DACL for duplex access can send.
fn server(name: &str, first: bool) -> io::Result<NamedPipeServer> {
    ServerOptions::new()
        .reject_remote_clients(true)
        .first_pipe_instance(first)
        .create(name)
}

/// The raw first-instance pipe is created synchronously, before Tokio exists,
/// so the startup frame can be shown without paying for the async runtime.
pub struct FirstPipe(OwnedHandle);

/// Claim the single-instance pipe without entering a Tokio runtime.
///
/// This intentionally mirrors `ServerOptions::new()` for the fields that affect
/// the instance and its security: duplex byte mode, 255 instances, 64 KiB
/// buffers, zero timeout, `FILE_FLAG_OVERLAPPED`, `FILE_FLAG_FIRST_PIPE_INSTANCE`
/// and `PIPE_REJECT_REMOTE_CLIENTS`. A null security descriptor is exactly what
/// Tokio's `ServerOptions::create` uses (the Windows default DACL), so the
/// local-user boundary is unchanged.
pub fn claim_first(name: &str) -> io::Result<Option<FirstPipe>> {
    let name: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    let open_mode = FILE_FLAGS_AND_ATTRIBUTES(
        FILE_FLAG_OVERLAPPED.0
            | PIPE_ACCESS_INBOUND.0
            | PIPE_ACCESS_OUTBOUND.0
            | FILE_FLAG_FIRST_PIPE_INSTANCE.0,
    );
    let pipe_mode =
        NAMED_PIPE_MODE(PIPE_TYPE_BYTE.0 | PIPE_READMODE_BYTE.0 | PIPE_REJECT_REMOTE_CLIENTS.0);
    let handle = unsafe {
        CreateNamedPipeW(
            PCWSTR(name.as_ptr()),
            open_mode,
            pipe_mode,
            PIPE_UNLIMITED_INSTANCES,
            65536,
            65536,
            0,
            None,
        )
    };
    if handle.is_invalid() {
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(ERROR_ACCESS_DENIED.0 as i32) {
            return Ok(None);
        }
        return Err(error);
    }
    let handle = unsafe { OwnedHandle::from_raw_handle(handle.0) };
    Ok(Some(FirstPipe(handle)))
}

/// Register the raw first instance with the Tokio I/O driver. Must be called
/// from inside the Tauri async runtime, after the startup frame is visible.
pub fn into_server(pipe: FirstPipe) -> io::Result<NamedPipeServer> {
    unsafe { NamedPipeServer::from_raw_handle(pipe.0.into_raw_handle()) }
}

/// Forward paths to the already running owner. This still uses Tokio because
/// only a second instance reaches it; cold startup never waits for it.
pub async fn forward_to_existing(name: &str, paths: &[String]) -> Result<(), String> {
    timeout(CHANNEL_TIMEOUT, forward(name, paths))
        .await
        .map_err(|_| "现有墨页窗口未能接收打开请求。".to_owned())?
        .map_err(|error| format!("无法发送打开请求：{error}"))
}

async fn forward(name: &str, paths: &[String]) -> io::Result<()> {
    let mut pipe = loop {
        match ClientOptions::new().open(name) {
            Ok(pipe) => break pipe,
            Err(error)
                if [ERROR_PIPE_BUSY.0 as i32, ERROR_FILE_NOT_FOUND.0 as i32]
                    .into_iter()
                    .any(|code| error.raw_os_error() == Some(code)) =>
            {
                sleep(Duration::from_millis(50)).await;
            }
            Err(error) => return Err(error),
        }
    };
    // Explorer may give the new process permission to take foreground focus.
    // Offer it to the actual server before asking that window to activate.
    let mut server_pid = 0;
    unsafe {
        if GetNamedPipeServerProcessId(HANDLE(pipe.as_raw_handle()), &mut server_pid).is_ok() {
            let _ = AllowSetForegroundWindow(server_pid);
        }
    }
    let batch = serde_json::to_vec(paths)?;
    if batch.len() > MAX_BATCH {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "打开请求过大"));
    }
    pipe.write_u32(batch.len() as u32).await?;
    pipe.write_all(&batch).await?;
    if pipe.read_u8().await? == 1 {
        Ok(())
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "打开请求未被确认",
        ))
    }
}

pub async fn listen(mut pipe: NamedPipeServer, name: String, receive: impl Fn(Vec<String>)) {
    loop {
        if let Err(error) = pipe.connect().await {
            eprintln!("本地打开通道中断：{error}");
            return;
        }
        // Keep at least one instance alive while switching to the next client.
        let mut connected = match server(&name, false) {
            Ok(next) => std::mem::replace(&mut pipe, next),
            Err(error) => {
                eprintln!("无法继续监听本地打开请求：{error}");
                return;
            }
        };
        let _ = timeout(CHANNEL_TIMEOUT, async {
            let length = connected.read_u32().await? as usize;
            if length > MAX_BATCH {
                return Err(io::Error::new(io::ErrorKind::InvalidData, "打开请求过大"));
            }
            let mut batch = vec![0; length];
            connected.read_exact(&mut batch).await?;
            receive(serde_json::from_slice(&batch)?);
            connected.write_u8(1).await?;
            // The client closes after reading the acknowledgement. Disconnecting
            // here first can discard unread bytes on Windows named pipes.
            let _ = connected.read_u8().await;
            Ok::<_, io::Error>(())
        })
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_first_instance_claim_is_exclusive_and_released_on_drop() {
        let name = format!(
            r"\\.\pipe\Inkstone-Test-{}-{}",
            std::process::id(),
            Uuid::new_v4()
        );
        let first = claim_first(&name).expect("first claim").expect("primary");
        assert!(claim_first(&name).expect("second claim").is_none());
        drop(first);
        let reclaimed = claim_first(&name).expect("third claim").expect("reclaimed");
        drop(reclaimed);
    }

    #[test]
    fn launch_obtains_preview_eligibility_from_the_matching_read_session() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("启动-一.txt");
        std::fs::File::create(&path)
            .unwrap()
            .set_len(2 * 1024 * 1024)
            .unwrap();
        let requests = OpenRequests::default();
        requests.add_launch(vec![path.to_string_lossy().into_owned()]);
        let first = requests.list().remove(0);
        assert!(!first.preview_eligible);
        requests.mark_preview_eligible(&first.id);
        assert!(requests.get(&first.id).unwrap().preview_eligible);
        requests.dismiss(&first.id).unwrap();
        requests.add_launch(vec![first.path]);
        requests.mark_preview_eligible(&first.id);
        assert!(!requests.list()[0].preview_eligible);
    }

    #[test]
    fn keeps_order_and_only_removes_acknowledged_requests() {
        let root = Path::new(r"C:\墨页 测试");
        let requests = OpenRequests::default();
        requests.add(launch_paths(
            [
                "子目录/../先.md",
                "file:///C:/%E5%90%8E.txt",
                "--",
                "-三.md",
            ]
            .map(OsString::from),
            root,
        ));
        let first = requests.list();
        assert_eq!(
            first
                .iter()
                .map(|request| request.name.as_str())
                .collect::<Vec<_>>(),
            ["先.md", "后.txt", "-三.md"]
        );
        assert_eq!(requests.get(&first[0].id).unwrap().id, first[0].id);
        assert_eq!(requests.list()[0].id, first[0].id);
        requests.dismiss(&first[0].id).unwrap();
        assert!(requests.get(&first[0].id).is_err());
        assert_eq!(requests.list()[0].id, first[1].id);
    }
}
