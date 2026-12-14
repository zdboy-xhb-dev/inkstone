use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex as StdMutex,
    },
    time::Duration,
};

use arboard::{Clipboard, Error as ClipboardError};
use serde::{Deserialize, Serialize};
use tauri::{
    ipc::{InvokeResponseBody, JavaScriptChannelId},
    AppHandle, Manager, WebviewWindow,
};
use tokio::sync::{oneshot, Notify};

use crate::{
    activation::OpenFileRequest,
    dialogs::{self, FileDialog, UnsavedChoice},
    export, i18n,
    menus::{self, NativeState},
    startup_coordinator::{Candidate, CloseInput, PickerRead, Receipt, StartupFlow},
    storage::{
        CreateInput, CreatedFile, DocumentData, DocumentPreview, Draft, ImageReference,
        ImageSource, Preferences, PreferencesPatch, SaveInput, StartupDocument, Storage,
        StorageResult, Workspace, WorkspaceSelection,
    },
    windows_host::{self, blocking, on_ui, Host, HostResult},
};

async fn storage<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&Storage) -> StorageResult<T> + Send + 'static,
) -> HostResult<T> {
    let storage = app.state::<Host>().storage.clone();
    blocking(move || f(&storage).map_err(|error| error.to_string())).await
}

/// Ordered, non-blocking recent-document updates. Successful opens enqueue
/// their final paths; one worker preserves that order, coalesces adjacent
/// duplicates, and writes the profile plus native menu before a flush barrier
/// is acknowledged.
pub struct Recents {
    started: AtomicBool,
    queue: Arc<RecentQueue>,
}

struct RecentQueue {
    jobs: StdMutex<VecDeque<RecentJob>>,
    notify: Notify,
}

enum RecentJob {
    Opened(PathBuf),
    Clear(oneshot::Sender<()>),
    Flush(oneshot::Sender<()>),
}

impl Recents {
    pub fn new() -> Self {
        Self {
            started: AtomicBool::new(false),
            queue: Arc::new(RecentQueue {
                jobs: StdMutex::new(VecDeque::new()),
                notify: Notify::new(),
            }),
        }
    }

    pub fn start(&self, app: &AppHandle) {
        if !self.started.swap(true, Ordering::AcqRel) {
            let app = app.clone();
            let queue = self.queue.clone();
            tauri::async_runtime::spawn(async move { recent_worker(app, queue).await });
        }
    }

    fn opened(&self, path: PathBuf) {
        let mut jobs = self.queue.jobs.lock().unwrap();
        if matches!(jobs.back(), Some(RecentJob::Opened(last)) if last == &path) {
            return;
        }
        jobs.push_back(RecentJob::Opened(path));
        drop(jobs);
        self.queue.notify.notify_one();
    }

    async fn flush(&self) {
        let (sender, receiver) = oneshot::channel();
        self.queue
            .jobs
            .lock()
            .unwrap()
            .push_back(RecentJob::Flush(sender));
        self.queue.notify.notify_one();
        let _ = receiver.await;
    }

    async fn clear(&self) {
        let (sender, receiver) = oneshot::channel();
        self.queue
            .jobs
            .lock()
            .unwrap()
            .push_back(RecentJob::Clear(sender));
        self.queue.notify.notify_one();
        let _ = receiver.await;
    }
}

async fn recent_worker(app: AppHandle, queue: Arc<RecentQueue>) {
    loop {
        let job = queue.jobs.lock().unwrap().pop_front();
        match job {
            None => queue.notify.notified().await,
            Some(RecentJob::Flush(acknowledge)) => {
                let _ = acknowledge.send(());
            }
            Some(RecentJob::Clear(acknowledge)) => {
                if let Err(error) = storage(&app, Storage::clear_recent).await {
                    eprintln!("清空最近文稿失败：{error}");
                }
                if let Err(error) = refresh_recents(&app).await {
                    eprintln!("更新最近文稿菜单失败：{error}");
                }
                let _ = acknowledge.send(());
            }
            Some(RecentJob::Opened(first)) => {
                let mut batch = vec![first];
                loop {
                    let next = {
                        let mut jobs = queue.jobs.lock().unwrap();
                        if matches!(jobs.front(), Some(RecentJob::Opened(_))) {
                            jobs.pop_front()
                        } else {
                            None
                        }
                    };
                    match next {
                        Some(RecentJob::Opened(path)) => {
                            if batch.last() != Some(&path) {
                                batch.push(path);
                            }
                        }
                        _ => break,
                    }
                }
                let mut failed = false;
                for path in batch {
                    if let Err(error) =
                        storage(&app, move |service| service.remember_document(&path)).await
                    {
                        failed = true;
                        eprintln!("更新最近文稿失败：{error}");
                    }
                }
                if let Err(error) = refresh_recents(&app).await {
                    eprintln!(
                        "更新最近文稿菜单失败{}：{error}",
                        if failed {
                            "（文稿历史写入失败）"
                        } else {
                            ""
                        }
                    );
                }
            }
        }
    }
}

/// Kept as the single call site used by every successful open path. The
/// signature stays stable for callers, but the actual profile write happens on
/// the ordered worker instead of the read-file response chain.
pub(crate) async fn remember_document(app: &AppHandle, path: String) {
    app.state::<Host>().recents.opened(PathBuf::from(path));
}

pub async fn flush_recents(app: &AppHandle) -> HostResult<()> {
    let host = app.state::<Host>();
    host.recents.start(app);
    let flush = host.recents.flush();
    tokio::time::timeout(Duration::from_secs(2), flush)
        .await
        .map_err(|_| "最近文稿队列未在限时内收尾。".to_owned())
}

async fn refresh_recents(app: &AppHandle) -> HostResult<()> {
    let host = app.state::<Host>();
    let _guard = host.native_updates.lock().await;
    let recent = storage(app, Storage::recent_files).await?;
    let handle = app.clone();
    on_ui(app, move || {
        let state = handle.state::<Host>();
        let mut menus = state.menus.lock().unwrap();
        if let (Some(menus), Some(window)) = (menus.as_mut(), handle.get_webview_window("main")) {
            menus
                .update_recent(&window, recent)
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    })
    .await
}

pub async fn clear_recents(app: &AppHandle) -> HostResult<()> {
    let host = app.state::<Host>();
    host.recents.start(app);
    host.recents.clear().await;
    Ok(())
}

#[tauri::command]
pub fn get_open_requests(app: AppHandle) -> Vec<OpenFileRequest> {
    app.state::<Host>().requests.list()
}

#[tauri::command]
pub fn dismiss_open_request(app: AppHandle, id: String) -> HostResult<()> {
    app.state::<Host>().requests.dismiss(&id)
}

fn document_reply(
    mut document: Option<DocumentData>,
    compact: Option<bool>,
) -> HostResult<InvokeResponseBody> {
    // Large startup documents use a small JSON header followed by the UTF-8
    // body. Leave the ordinary JSON form available to existing IPC callers.
    if let Some(document) = document.as_mut().filter(|doc| {
        compact == Some(true) && doc.markdown.len() > 1024 * 1024 && doc.binary_base64.is_none()
    }) {
        let markdown = std::mem::take(&mut document.markdown);
        let metadata = serde_json::to_vec(document).map_err(|error| error.to_string())?;
        let size = u32::try_from(metadata.len()).map_err(|error| error.to_string())?;
        let mut payload = Vec::with_capacity(4 + metadata.len() + markdown.len());
        payload.extend_from_slice(&size.to_le_bytes());
        payload.extend(metadata);
        payload.extend_from_slice(markdown.as_bytes());
        return Ok(InvokeResponseBody::Raw(payload));
    }
    serde_json::to_string(&document)
        .map(InvokeResponseBody::Json)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn open_requested_file(
    window: WebviewWindow,
    id: String,
    compact: Option<bool>,
    on_body: Option<JavaScriptChannelId>,
    on_segment: Option<JavaScriptChannelId>,
) -> HostResult<InvokeResponseBody> {
    let app = window.app_handle().clone();
    let host = app.state::<Host>();
    let request = host.requests.get(&id)?;
    let mut progress = body_progress(&window, on_body);
    if let Some(prefetch) = host.take_startup_read(Some(&id)) {
        if let Some(document) = prefetch
            .document(
                progress.take(),
                on_segment.map(|id| id.channel_on::<_, DocumentSegment>(window.as_ref().clone())),
            )
            .await
        {
            remember_document(&app, document.path.clone()).await;
            return document_reply(Some(document), compact);
        }
    }
    let document = open_authorized_selection(&app, PathBuf::from(request.path), progress).await?;
    document_reply(Some(document), compact)
}

async fn open_authorized_selection(
    app: &AppHandle,
    path: PathBuf,
    on_body: Option<crate::storage::DocumentBodyProgress>,
) -> HostResult<DocumentData> {
    let document = storage(app, move |service| {
        let path = service.grant_file(&path)?;
        service.read_file_with_body(&path, None, on_body)
    })
    .await?;
    remember_document(app, document.path.clone()).await;
    Ok(document)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupWorkspace {
    pub root: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupState {
    pub preferences: Preferences,
    pub workspace: StartupWorkspace,
    pub requests: Vec<OpenFileRequest>,
    pub theme: String,
    pub system_language: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_document: Option<StartupDocument>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub startup_preview: Option<SessionPage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub startup_loading_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub startup_flow: Option<StartupFlow>,
}

#[tauri::command]
pub async fn startup_state(
    app: AppHandle,
    begin_renderer: Option<bool>,
) -> HostResult<StartupState> {
    let host = app.state::<Host>();
    #[cfg(feature = "native-startup")]
    if host.native.enabled() {
        let mut attached = host.native.attached.subscribe();
        let result = attached
            .wait_for(Option::is_some)
            .await
            .map_err(|_| "浏览器附加已取消。")?
            .clone();
        result.ok_or("浏览器尚未附加。")??;
    }
    let requests = host.requests.list();
    let theme = host.startup_theme.lock().unwrap().clone();
    let native = host.native_active.load(Ordering::Acquire);
    let restore_last = requests.is_empty() && !native;
    let (preferences, root, last_document) = storage(&app, move |service| {
        let last_document = if restore_last {
            service.startup_document()?
        } else {
            None
        };
        Ok((service.preferences()?, service.root()?, last_document))
    })
    .await?;
    let request_id = requests.first().map(|request| request.id.as_str());
    let handle = app.clone();
    let target = request_id.map(str::to_owned);
    let (startup_preview, startup_loading_name, pending) =
        blocking(move || Ok(handle.state::<Host>().startup_snapshot(target.as_deref()))).await?;
    // A metadata query from an already running renderer must not cancel the
    // current presentation or invalidate the generation used to close it.
    let startup_flow =
        (begin_renderer == Some(true)).then(|| host.flow.begin(request_id, native, pending));
    Ok(StartupState {
        preferences,
        workspace: StartupWorkspace {
            root: root.to_string_lossy().into_owned(),
        },
        requests,
        theme,
        system_language: i18n::Language::system().setting(),
        last_document,
        startup_flow,
        startup_preview: startup_preview.filter(|_| !native),
        startup_loading_name: startup_loading_name.filter(|_| !native),
    })
}

#[tauri::command]
pub async fn get_workspace_tree(app: AppHandle) -> HostResult<Workspace> {
    storage(&app, Storage::workspace_tree).await
}

fn body_progress(
    window: &WebviewWindow,
    callback: Option<JavaScriptChannelId>,
) -> Option<crate::storage::DocumentBodyProgress> {
    let channel = callback?.channel_on::<_, String>(window.as_ref().clone());
    Some(Box::new(move |name| {
        let _ = channel.send(name);
    }))
}

fn read_phase(
    window: &WebviewWindow,
    callback: Option<JavaScriptChannelId>,
) -> impl FnOnce() + Send + 'static {
    let channel = callback.map(|id| id.channel_on::<_, ()>(window.as_ref().clone()));
    move || {
        if let Some(channel) = channel {
            let _ = channel.send(());
        }
    }
}

#[tauri::command]
pub async fn restore_last_document(
    window: WebviewWindow,
    on_read: Option<JavaScriptChannelId>,
    on_body: Option<JavaScriptChannelId>,
    on_segment: Option<JavaScriptChannelId>,
    compact: Option<bool>,
) -> HostResult<InvokeResponseBody> {
    let start = read_phase(&window, on_read);
    let progress = body_progress(&window, on_body);
    let app = window.app_handle();
    let document = if let Some(prefetch) = window.state::<Host>().take_startup_read(None) {
        start();
        if let Some(document) = prefetch
            .document(
                progress,
                on_segment.map(|id| id.channel_on::<_, DocumentSegment>(window.as_ref().clone())),
            )
            .await
        {
            Some(document)
        } else {
            storage(app, |service| service.restore_last_document(|| {})).await?
        }
    } else {
        storage(app, move |service| {
            if progress.is_some() {
                service.restore_last_document_with_body(start, progress)
            } else {
                service.restore_last_document(start)
            }
        })
        .await?
    };
    document_reply(document, compact)
}

#[tauri::command]
pub async fn get_workspace(
    window: WebviewWindow,
    on_read: Option<JavaScriptChannelId>,
) -> HostResult<Workspace> {
    let app = window.app_handle();
    let requests = app.state::<Host>().requests.clone();
    let start = read_phase(&window, on_read);
    storage(app, move |service| {
        service.workspace_with_read_phase(requests.is_empty(), start)
    })
    .await
}

#[tauri::command]
pub async fn refresh_workspace(app: AppHandle) -> HostResult<Workspace> {
    storage(&app, |service| service.workspace(false)).await
}

#[tauri::command]
pub async fn choose_workspace(
    window: WebviewWindow,
    on_read: Option<JavaScriptChannelId>,
) -> HostResult<Option<WorkspaceSelection>> {
    let start = read_phase(&window, on_read);
    let app = window.app_handle();
    let root = storage(app, Storage::root).await?;
    let Some(path) = dialogs::select(&window, FileDialog::Workspace, root, None).await? else {
        return Ok(None);
    };
    storage(app, move |service| {
        service.prepare_workspace_selection(&path, start)
    })
    .await
    .map(Some)
}

#[tauri::command]
pub async fn commit_workspace_selection(
    app: AppHandle,
    selection: String,
    current_path: Option<String>,
) -> HostResult<()> {
    storage(&app, move |service| {
        service.commit_workspace_selection(&selection, current_path.as_deref().map(Path::new))
    })
    .await
}

async fn select_open_file(window: &WebviewWindow) -> HostResult<Option<PathBuf>> {
    let root = storage(window.app_handle(), Storage::root).await?;
    dialogs::select(window, FileDialog::Open, root, None).await
}

#[tauri::command]
pub async fn open_file(
    window: WebviewWindow,
    on_read: Option<JavaScriptChannelId>,
) -> HostResult<Option<DocumentData>> {
    let start = read_phase(&window, on_read);
    let Some(path) = select_open_file(&window).await? else {
        return Ok(None);
    };
    start();
    open_authorized_selection(window.app_handle(), path, None)
        .await
        .map(Some)
}

#[derive(Serialize)]
#[serde(tag = "kind", content = "document", rename_all = "lowercase")]
pub enum SelectedDocument {
    Full(DocumentData),
    Preview(SessionPage),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionPage {
    #[serde(flatten)]
    pub(crate) page: DocumentPreview,
    #[serde(flatten)]
    pub(crate) session: Option<SegmentIdentity>,
}

impl From<DocumentPreview> for SessionPage {
    fn from(page: DocumentPreview) -> Self {
        Self {
            page,
            session: None,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SegmentIdentity {
    pub session_id: String,
    pub source_version: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DocumentSegment {
    #[serde(flatten)]
    pub session: SegmentIdentity,
    pub start: u64,
    pub end: u64,
    pub text: String,
}

#[tauri::command]
pub async fn open_file_progressively(
    window: WebviewWindow,
    on_read: Option<JavaScriptChannelId>,
    on_body: Option<JavaScriptChannelId>,
) -> HostResult<Option<SelectedDocument>> {
    let progress = body_progress(&window, on_body);
    let start = read_phase(&window, on_read);
    let Some(path) = select_open_file(&window).await? else {
        return Ok(None);
    };
    start();
    let app = window.app_handle();
    let handle = app.clone();
    let result = storage(app, move |service| {
        let path = service.grant_file(&path)?;
        let host = handle.state::<Host>();
        host.picker.lock().unwrap().take();
        if std::fs::metadata(&path)
            .is_ok_and(|metadata| crate::storage::preview_eligible(&path, metadata.len()))
        {
            let mut session = service.begin_picker_read(&path)?;
            let mut progress = progress;
            if session.preview().is_some_and(|p| !p.text_verified) && session.has_body() {
                if let Some(notify) = progress.take() {
                    notify(
                        path.file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .into_owned(),
                    );
                }
            }
            if let Some(page) = session.verified_preview()? {
                let session_id = uuid::Uuid::new_v4().to_string();
                let source_version = session.source_version();
                *host.picker.lock().unwrap() = Some(PickerRead {
                    id: session_id.clone(),
                    session,
                });
                return Ok(SelectedDocument::Preview(SessionPage {
                    page,
                    session: Some(SegmentIdentity {
                        session_id,
                        source_version,
                    }),
                }));
            }
            if let Some(notify) = progress.filter(|_| session.has_body()) {
                notify(
                    path.file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            return service
                .finish_document_read(session)
                .map(SelectedDocument::Full);
        }
        service
            .read_file_with_body(&path, None, progress)
            .map(SelectedDocument::Full)
    })
    .await?;
    if let SelectedDocument::Full(document) = &result {
        remember_document(app, document.path.clone()).await;
    }
    Ok(Some(result))
}

#[tauri::command]
pub async fn read_file(
    window: WebviewWindow,
    path: String,
    encoding: Option<String>,
    on_body: Option<JavaScriptChannelId>,
    session_id: Option<String>,
    on_segment: Option<JavaScriptChannelId>,
) -> HostResult<DocumentData> {
    let app = window.app_handle();
    let progress = body_progress(&window, on_body);
    let segment = on_segment.map(|id| id.channel_on::<_, DocumentSegment>(window.as_ref().clone()));
    #[cfg(feature = "qa")]
    let qa = app.state::<Host>().qa.clone();
    let pending = if let Some(id) = session_id {
        let host = app.state::<Host>();
        let mut slot = host.picker.lock().unwrap();
        if !slot
            .as_ref()
            .is_some_and(|p| p.id == id && p.session.path() == Path::new(&path))
            || encoding.is_some()
        {
            return Err("文稿读取请求已失效。".into());
        }
        slot.take()
    } else {
        None
    };
    let document = storage(app, move |service| {
        if let Some(PickerRead { id, mut session }) = pending {
            service.authorize_file(session.path())?;
            if let Some(notify) = progress.filter(|_| session.has_body()) {
                notify(
                    session
                        .path()
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()
                        .into_owned(),
                );
            }
            let stream = Some(id.clone());
            if let Some(channel) = segment {
                let source_version = session.source_version();
                #[cfg(feature = "qa")]
                let file = session.path().to_owned();
                session.publish_second_block(move |start, text, _bytes| {
                    let end = start + text.encode_utf16().count() as u64;
                    if channel
                        .send(DocumentSegment {
                            session: SegmentIdentity {
                                session_id: id,
                                source_version,
                            },
                            start,
                            end,
                            text,
                        })
                        .is_ok()
                    {
                        startup_phase!("host.picker.second_block.sent");
                        #[cfg(feature = "qa")]
                        if let Some(qa) = qa {
                            qa.after_segment(&file, _bytes);
                        }
                    }
                })?;
            }
            return service.finish_streamed_document_read(session, stream);
        }
        service.read_file_with_body(Path::new(&path), encoding.as_deref(), progress)
    })
    .await?;
    remember_document(app, document.path.clone()).await;
    Ok(document)
}

#[tauri::command]
pub async fn read_document_preview(
    app: AppHandle,
    path: Option<String>,
    request_id: Option<String>,
    displayed_path: Option<String>,
) -> HostResult<Option<SessionPage>> {
    let host = app.state::<Host>();
    let requested = request_id
        .as_deref()
        .map(|id| {
            host.requests
                .get(id)
                .map(|request| PathBuf::from(request.path))
        })
        .transpose()?;
    if path.is_none() && displayed_path.is_none() {
        if let Some(preview) = host.shared_preview(request_id.as_deref()).await {
            return Ok(preview);
        }
    }
    let path = path.map(PathBuf::from);
    let displayed = displayed_path.map(PathBuf::from);
    storage(&app, move |service| {
        if let Some(path) = requested {
            return service.read_requested_preview(&path);
        }
        if let (Some(displayed), Some(path)) = (displayed.as_deref(), path.as_deref()) {
            return service.read_sibling_preview(displayed, path);
        }
        service.read_document_preview(path.as_deref())
    })
    .await
    .map(|page| page.map(SessionPage::from))
}

#[tauri::command]
pub async fn get_document_view(
    app: AppHandle,
    path: String,
) -> HostResult<Option<crate::storage::DocumentViewState>> {
    storage(&app, move |service| {
        service.document_view_state(Some(Path::new(&path)))
    })
    .await
}

#[tauri::command]
pub async fn set_document_view(
    app: AppHandle,
    path: String,
    state: crate::storage::DocumentViewState,
) -> HostResult<()> {
    let Some(ticket) = app.state::<Host>().storage.history_ticket() else {
        return Ok(());
    };
    storage(&app, move |service| {
        service.save_document_view_state_with_ticket(Path::new(&path), state, &ticket)
    })
    .await
}

#[tauri::command]
pub async fn open_recent_file(
    window: WebviewWindow,
    path: String,
    on_body: Option<JavaScriptChannelId>,
) -> HostResult<DocumentData> {
    let app = window.app_handle();
    let progress = body_progress(&window, on_body);
    let document = storage(app, move |service| {
        service.open_recent_file_with_body(Path::new(&path), progress)
    })
    .await?;
    remember_document(app, document.path.clone()).await;
    Ok(document)
}

#[tauri::command]
pub async fn list_document_siblings(
    app: AppHandle,
    path: Option<String>,
    sequence: u64,
) -> HostResult<crate::storage::DocumentSiblings> {
    storage(&app, move |service| {
        service.document_siblings(path.as_deref().map(Path::new), sequence)
    })
    .await
}

#[tauri::command]
pub async fn open_sibling_document(
    window: WebviewWindow,
    current_path: String,
    path: String,
    on_body: Option<JavaScriptChannelId>,
) -> HostResult<DocumentData> {
    let app = window.app_handle();
    let progress = body_progress(&window, on_body);
    let document = storage(app, move |service| {
        if progress.is_some() {
            service.open_sibling_with_body(Path::new(&current_path), Path::new(&path), progress)
        } else {
            service.open_sibling(Path::new(&current_path), Path::new(&path))
        }
    })
    .await?;
    remember_document(app, document.path.clone()).await;
    Ok(document)
}

#[tauri::command]
pub async fn reveal_file(app: AppHandle, path: String) -> HostResult<()> {
    let file = storage(&app, move |service| {
        service.authorize_file(Path::new(&path))
    })
    .await?;
    on_ui(&app, move || windows_host::reveal(&file)).await
}

#[tauri::command]
pub async fn save_file(
    window: WebviewWindow,
    input: SaveInput,
    generation: Option<u32>,
    sequence: Option<u32>,
) -> HostResult<Option<DocumentData>> {
    let app = window.app_handle();
    let host = app.state::<Host>();
    #[cfg(feature = "native-startup")]
    let _serial = host.native.serial.lock().await;
    if !host.native_active.load(Ordering::Acquire) && (generation.is_some() || sequence.is_some()) {
        return Err("待保存的原生文稿已关闭。".into());
    }
    #[cfg(feature = "native-startup")]
    let (input, sent) = if host.native_active.load(Ordering::Acquire) {
        let current = crate::native_host::snapshot(app).await?;
        if current.composing
            || generation != Some(current.generation)
            || sequence != Some(current.sequence)
            || input.path.as_ref() != Some(&current.document.path)
            || input.expected_revision.as_ref() != Some(&current.document.revision)
        {
            return Err("文稿输入发生变化，请重新保存。".into());
        }
        (
            SaveInput {
                markdown: current.document.markdown.clone(),
                ..input
            },
            Some(current),
        )
    } else {
        (input, None)
    };
    let selected = if input.save_as || input.path.is_none() {
        let name = app.state::<Host>().document_name.lock().unwrap().clone();
        let source = input.path.clone();
        let (root, name) = storage(app, move |service| {
            if let Some(file) =
                source.and_then(|path| service.authorize_file(Path::new(&path)).ok())
            {
                if let (Some(folder), Some(filename)) = (file.parent(), file.file_name()) {
                    return Ok((folder.to_owned(), filename.to_string_lossy().into_owned()));
                }
            }
            Ok((service.root()?, name))
        })
        .await?;
        let Some(selection) = dialogs::select(&window, FileDialog::Save, root, Some(name)).await?
        else {
            return Ok(None);
        };
        Some(selection)
    } else {
        None
    };
    let document = storage(app, move |service| {
        service.save_file(input, selected.as_deref())
    })
    .await?;
    #[cfg(feature = "native-startup")]
    let document = if let Some(sent) = sent {
        let previous = sent.document.path.clone();
        let document = crate::native_host::accept_save(app, sent, document).await?;
        if let Err(error) = storage(app, move |service| {
            service.remove_draft_checked(Some(Path::new(&previous)), None, false)
        })
        .await
        {
            eprintln!("保存后旧草稿未清除：{error}");
        }
        document
    } else {
        document
    };
    remember_document(app, document.path.clone()).await;
    Ok(Some(document))
}

#[tauri::command]
pub async fn create_file(app: AppHandle, input: CreateInput) -> HostResult<CreatedFile> {
    let created = storage(&app, move |service| service.create_file(input)).await?;
    remember_document(&app, created.document.path.clone()).await;
    Ok(created)
}

#[tauri::command]
pub async fn get_preferences(app: AppHandle) -> HostResult<Preferences> {
    storage(&app, Storage::preferences).await
}

/// Resolved Windows display language for first-run and `system` preference
/// handling in the front end. Always `zh-CN` or `en`, never `system`.
#[tauri::command]
pub fn get_system_ui_language() -> String {
    i18n::Language::system().setting().to_owned()
}

async fn update_preferences(
    app: &AppHandle,
    update: impl FnOnce(&Storage) -> StorageResult<Preferences> + Send + 'static,
) -> HostResult<Preferences> {
    let host = app.state::<Host>();
    let _guard = host.native_updates.lock().await;
    let preferences = storage(app, update).await?;
    let recent = storage(app, Storage::recent_files).await;
    let language = i18n::Language::resolve(
        preferences
            .get("uiLanguage")
            .and_then(serde_json::Value::as_str),
    );
    let values = serde_json::to_value(&preferences).map_err(|e| e.to_string())?;
    let handle = app.clone();
    let result = on_ui(app, move || {
        let host = handle.state::<Host>();
        let language_changed = i18n::current() != language;
        i18n::set_language(language);
        if let Some(window) = handle.get_webview_window("main") {
            {
                let mut guard = host.menus.lock().unwrap();
                if let Some(menus) = guard.as_mut() {
                    menus
                        .update_preferences(&window, values, recent?)
                        .map_err(|e| e.to_string())?;
                }
            }
            if language_changed {
                // Only document titles use the separator; the initial window
                // title simply follows the new native language.
                let title = window.title().unwrap_or_default();
                if title.contains(" — ") {
                    let name = host.document_name.lock().unwrap().clone();
                    let dirty = title.starts_with("● ");
                    window
                        .set_title(&i18n::window_title(&name, dirty))
                        .map_err(|e| e.to_string())?;
                } else {
                    window
                        .set_title(i18n::app_title())
                        .map_err(|e| e.to_string())?;
                }
            }
        }
        Ok(())
    })
    .await;
    if let Err(error) = result {
        eprintln!("偏好已保存，更新窗口菜单失败：{error}");
    }
    Ok(preferences)
}

#[tauri::command]
pub async fn save_preferences(app: AppHandle, patch: PreferencesPatch) -> HostResult<Preferences> {
    update_preferences(&app, move |service| service.save_preferences(patch)).await
}

#[tauri::command]
pub async fn reset_preferences(app: AppHandle) -> HostResult<Preferences> {
    update_preferences(&app, Storage::reset_preferences).await
}

#[tauri::command]
pub fn sync_menu_state(app: AppHandle, mut state: NativeState) -> HostResult<()> {
    state.format.truncate(20);
    state.heading = state.heading.min(6);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let host = handle.state::<Host>();
        let mut menus = host.menus.lock().unwrap();
        if let Some(menus) = menus.as_mut() {
            if menus.native == state {
                return;
            }
            menus.native = state;
            if let Err(error) = menus.sync() {
                eprintln!("更新菜单状态失败：{error}");
            }
        }
    })
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn dispatch_shortcut(app: AppHandle, action: String) -> HostResult<()> {
    let handle = app.clone();
    on_ui(&app, move || menus::dispatch(&handle, &action, true)).await
}

#[derive(Clone, Deserialize)]
pub struct ClipboardInput {
    pub text: String,
    pub html: Option<String>,
}

#[tauri::command]
pub async fn write_clipboard(window: WebviewWindow, mut input: ClipboardInput) -> HostResult<()> {
    if input.text.encode_utf16().count() > 20 * 1024 * 1024
        || input.text.contains('\0')
        || input
            .html
            .as_ref()
            .is_some_and(|text| text.encode_utf16().count() > 40 * 1024 * 1024)
    {
        return Err(i18n::text("error.clipboardSize").into());
    }
    if let Some(html) = input.html.take() {
        input.html = Some(blocking(move || Ok(export::sanitize_fragment(&html))).await?);
    }
    #[cfg(feature = "qa")]
    if crate::qa::write_clipboard(&window, &input) {
        return Ok(());
    }
    #[cfg(not(feature = "qa"))]
    let _ = window;
    blocking(move || {
        let mut clipboard = Clipboard::new().map_err(|error| {
            let error = error.to_string();
            i18n::format("error.clipboardOpen", &[("error", &error)])
        })?;
        match input.html.filter(|html| !html.is_empty()) {
            Some(html) => clipboard.set_html(html, Some(input.text)),
            None => clipboard.set_text(input.text),
        }
        .map_err(|error| {
            let error = error.to_string();
            i18n::format("error.clipboardWrite", &[("error", &error)])
        })
    })
    .await
}

#[tauri::command]
pub async fn read_clipboard(window: WebviewWindow) -> HostResult<String> {
    #[cfg(feature = "qa")]
    if let Some(text) = crate::qa::read_clipboard(&window) {
        return Ok(text);
    }
    #[cfg(not(feature = "qa"))]
    let _ = window;
    blocking(|| {
        let mut clipboard = Clipboard::new().map_err(|error| {
            let error = error.to_string();
            i18n::format("error.clipboardOpen", &[("error", &error)])
        })?;
        match clipboard.get_text() {
            Ok(text) => Ok(text),
            Err(ClipboardError::ContentNotAvailable) => Ok(String::new()),
            Err(error) => {
                let error = error.to_string();
                Err(i18n::format("error.clipboardRead", &[("error", &error)]))
            }
        }
    })
    .await
}

#[tauri::command]
pub fn get_reference() -> &'static str {
    include_str!("../../samples/02 Markdown 速查.md")
}

#[tauri::command]
pub async fn resolve_image(app: AppHandle, input: ImageSource) -> HostResult<Option<String>> {
    storage(&app, move |service| service.resolve_image(input)).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PickImageInput {
    document_path: Option<String>,
}

#[tauri::command]
pub async fn pick_image(
    window: WebviewWindow,
    input: Option<PickImageInput>,
) -> HostResult<Option<ImageReference>> {
    let app = window.app_handle();
    let root = storage(app, Storage::root).await?;
    let Some(path) = dialogs::select(&window, FileDialog::Image, root, None).await? else {
        return Ok(None);
    };
    let document_path = input
        .and_then(|input| input.document_path)
        .map(PathBuf::from);
    storage(app, move |service| {
        service.pick_image(document_path.as_deref(), &path)
    })
    .await
    .map(Some)
}

#[tauri::command]
pub async fn export_file(
    window: WebviewWindow,
    input: export::ExportInput,
) -> HostResult<Option<export::ExportOutput>> {
    let (root, preferences) = storage(window.app_handle(), |service| {
        Ok((service.root()?, service.preferences()?))
    })
    .await?;
    export::run(
        &window,
        input,
        root,
        serde_json::to_value(&preferences).map_err(|e| e.to_string())?,
    )
    .await
}

#[derive(Deserialize)]
pub struct UnsavedInput {
    name: String,
}

#[tauri::command]
pub async fn confirm_unsaved(
    window: WebviewWindow,
    input: UnsavedInput,
) -> HostResult<UnsavedChoice> {
    dialogs::confirm_unsaved(&window, input.name).await
}

#[derive(Deserialize)]
pub struct DirtyInput {
    dirty: bool,
    name: String,
}

#[tauri::command]
pub fn set_dirty(window: WebviewWindow, input: DirtyInput) -> HostResult<()> {
    let state = window.state::<Host>();
    let name = dialogs::display_name(&input.name);
    *state.document_name.lock().unwrap() = name.clone();
    state
        .renderer_ready
        .store(true, std::sync::atomic::Ordering::Release);
    window
        .set_title(&i18n::window_title(&name, input.dirty))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn shell_painted(window: WebviewWindow) {
    windows_host::mark_shell_painted(&window);
}

#[tauri::command]
pub async fn window_ready(
    window: WebviewWindow,
    name: Option<String>,
    painted: Option<bool>,
    recovery: Option<bool>,
    loading: Option<bool>,
    candidate: Option<Candidate>,
) -> HostResult<Option<Receipt>> {
    let loading = loading.unwrap_or(false);
    startup_phase!("host.renderer.ready_requested", i32::from(loading));
    windows_host::present_web(
        window,
        candidate,
        name,
        painted.unwrap_or(false) && !loading,
        recovery.unwrap_or(false),
    )
    .await
}

#[tauri::command]
pub async fn startup_candidate(window: WebviewWindow, candidate: Candidate) -> HostResult<Receipt> {
    windows_host::present_web(window, Some(candidate), None, false, false)
        .await?
        .ok_or_else(|| "未收到当前页面的呈现回执。".into())
}

async fn complete_close(
    window: &WebviewWindow,
    input: Option<CloseInput>,
    layout: Option<crate::storage::PageLayout>,
    cache: bool,
) -> HostResult<()> {
    let app = window.app_handle();
    let state = app.state::<Host>();
    if let Some(request) = input {
        if state.flow.generation() != request.generation {
            return Err("文稿已更换，请再次关闭。".into());
        }
        if let Some(path) = request.path.map(PathBuf::from) {
            if state.native_active.load(Ordering::Acquire) && request.discarded {
                let previous = path.clone();
                storage(app, move |s| {
                    s.remove_draft_checked(Some(&previous), None, false)
                })
                .await?;
            }
            if let Some(view) = request
                .view
                .filter(|v| v.revision.as_ref() == Some(&request.revision))
            {
                let service = state.storage.clone();
                let ticket = if cache {
                    service.page_ticket()
                } else {
                    service.history_ticket()
                };
                if let Some(ticket) = ticket {
                    let task = ticket.clone();
                    let write = blocking(move || {
                        service
                            .save_document_view_state_with_ticket(&path, view.clone(), &task)
                            .map_err(|e| e.to_string())?;
                        if cache {
                            service
                                .save_visible_page(&path, &view, layout.as_ref(), &task)
                                .map_err(|e| e.to_string())?;
                        }
                        Ok(())
                    });
                    match tokio::time::timeout(Duration::from_secs(2), write).await {
                        Ok(Ok(())) => (),
                        Ok(Err(e)) => eprintln!("未能保留本次阅读位置：{e}"),
                        Err(_) => ticket.cancel(),
                    }
                }
            }
        }
    }
    if let Err(error) = flush_recents(app).await {
        eprintln!("关闭前收尾最近文稿失败：{error}");
    }
    windows_host::finish_close(window)
}

#[tauri::command]
pub async fn finish_close(window: WebviewWindow, input: Option<CloseInput>) -> HostResult<()> {
    let state = window.state::<Host>();
    if !state.close_requested.load(Ordering::Acquire) {
        return Err(i18n::text("error.closePending").into());
    }
    #[cfg(feature = "native-startup")]
    let _serial = state.native.serial.lock().await;
    #[cfg(feature = "native-startup")]
    if state.native_active.load(Ordering::Acquire) {
        let app = window.app_handle();
        let (request, layout) =
            crate::native_host::lock_close(app, input.ok_or("原生输入尚未确认。")?).await?;
        let result = complete_close(
            &window,
            Some(request),
            layout.filter(|_| state.native.layout()),
            state.native.cache(),
        )
        .await;
        if result.is_err() {
            crate::native_host::unlock_close(app).await?;
        }
        return result;
    }
    complete_close(&window, input, None, false).await
}

#[tauri::command]
pub async fn load_draft(
    app: AppHandle,
    path: Option<String>,
) -> HostResult<Option<crate::storage::VersionedDraft>> {
    storage(&app, move |service| {
        service.load_draft_versioned(path.as_deref().map(Path::new))
    })
    .await
}

#[tauri::command]
pub async fn save_draft(
    app: AppHandle,
    path: Option<String>,
    draft: Draft,
    draft_id: Option<String>,
) -> HostResult<Option<String>> {
    #[cfg(feature = "native-startup")]
    let host = app.state::<Host>();
    #[cfg(feature = "native-startup")]
    let _serial = host.native.serial.lock().await;
    #[cfg(feature = "native-startup")]
    let draft = if host.native_active.load(Ordering::Acquire) {
        let current = crate::native_host::snapshot(&app).await?;
        if current.composing
            || path.as_ref() != Some(&current.document.path)
            || draft.base_revision.as_ref() != Some(&current.document.revision)
        {
            return Err("草稿对应的输入已变化。".into());
        }
        if !current.dirty {
            return Ok(draft_id);
        }
        Draft {
            markdown: current.document.markdown.clone(),
            ..draft
        }
    } else {
        draft
    };
    storage(&app, move |service| {
        service
            .save_draft_checked(path.as_deref().map(Path::new), draft, draft_id.as_deref())
            .map(Some)
    })
    .await
}

#[tauri::command]
pub async fn remove_draft(
    app: AppHandle,
    path: Option<String>,
    draft_id: String,
    retain: Option<bool>,
) -> HostResult<()> {
    #[cfg(feature = "native-startup")]
    let host = app.state::<Host>();
    #[cfg(feature = "native-startup")]
    let _serial = host.native.serial.lock().await;
    #[cfg(feature = "native-startup")]
    if host.native_active.load(Ordering::Acquire) {
        let current = crate::native_host::snapshot(&app).await?;
        if current.composing || current.dirty || path.as_ref() != Some(&current.document.path) {
            return Err("原生草稿尚未保存。".into());
        }
    }
    storage(&app, move |service| {
        service.remove_draft_checked(
            path.as_deref().map(Path::new),
            Some(&draft_id),
            retain.unwrap_or(false),
        )
    })
    .await
}
