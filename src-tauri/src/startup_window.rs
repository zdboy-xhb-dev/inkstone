//! One Tauri parent, with the optional native editor and the Wry container as
//! siblings. All HWND and controller operations run on the owning UI thread.
//! `attach` never shows an unverified WebView over the native editor.

#[cfg(feature = "qa")]
pub(crate) mod independence;
mod region;

use std::{
    cell::Cell,
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
};

use tauri::{
    window::Color, AppHandle, Manager, PhysicalPosition, PhysicalSize, Theme, WebviewBuilder,
    WebviewWindow, Window, WindowBuilder, WindowEvent, Wry,
};
use windows::Win32::{
    Foundation::{HWND, RECT},
    Graphics::{
        Dwm::{
            DwmGetWindowAttribute, DwmSetWindowAttribute, DWMWA_CLOAK, DWMWA_CLOAKED,
            DWMWA_TRANSITIONS_FORCEDISABLED, DWM_CLOAKED_APP,
        },
        Gdi::{GdiFlush, RedrawWindow, RDW_FRAME, RDW_INVALIDATE, RDW_UPDATENOW},
    },
    UI::{
        HiDpi::GetDpiForWindow,
        WindowsAndMessaging::{
            DrawMenuBar, GetClientRect, GetWindowLongPtrW, GetWindowThreadProcessId, IsIconic,
            IsWindowVisible, SetForegroundWindow, SetWindowLongPtrW, SetWindowPos, ShowWindow,
            GWL_STYLE, HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_SHOWNOACTIVATE,
            WS_CLIPCHILDREN,
        },
    },
};

use crate::{i18n, startup_coordinator::BodyRect, startup_frame, windows_host::on_ui};

const MAIN: &str = "main";
static NEXT_WINDOW: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy)]
struct Parent {
    hwnd: HWND,
    id: u64,
    revealed: bool,
}

thread_local! {
    static PARENT: Cell<Option<Parent>> = const { Cell::new(None) };
    static REVEALING: Cell<bool> = const { Cell::new(false) };
    static UPDATING: Cell<bool> = const { Cell::new(false) };
}

fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn owner(hwnd: HWND) -> Result<Parent, String> {
    let parent = PARENT
        .get()
        .filter(|p| p.hwnd == hwnd)
        .ok_or("主窗口已关闭或线程不匹配。")?;
    let mut pid = 0;
    if unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) } == 0 || pid != std::process::id() {
        return Err("主窗口已失效。".into());
    }
    Ok(parent)
}

fn client(hwnd: HWND) -> Result<RECT, String> {
    let mut bounds = RECT::default();
    unsafe { GetClientRect(hwnd, &mut bounds) }.map_err(error)?;
    if bounds.right <= 0 || bounds.bottom <= 0 || unsafe { IsIconic(hwnd).as_bool() } {
        return Err("主窗口当前没有可绘制区域。".into());
    }
    Ok(bounds)
}

fn cloak_flags(hwnd: HWND) -> Result<u32, String> {
    let mut flags = 0u32;
    unsafe { DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut flags as *mut u32).cast(), 4) }
        .map_err(error)?;
    Ok(flags)
}

/// Called during setup on the UI thread. The parent starts at its real size,
/// visible to its children but cloaked to the desktop. No browser is created.
pub fn create(app: &AppHandle, dark: bool) -> Result<Window, String> {
    if startup_frame::cancel_requested() || PARENT.get().is_some() || app.get_window(MAIN).is_some()
    {
        return Err("主窗口已存在或启动已取消。".into());
    }
    let color = if dark {
        Color(32, 36, 34, 255)
    } else {
        Color(253, 252, 249, 255)
    };
    let window = WindowBuilder::new(app, MAIN)
        .title(i18n::app_title())
        .inner_size(1440.0, 960.0)
        .min_inner_size(720.0, 600.0)
        .center()
        .theme(Some(if dark { Theme::Dark } else { Theme::Light }))
        .background_color(color)
        .visible(false)
        .focused(false)
        .drag_and_drop(false)
        .build()
        .map_err(error)?;
    let id = NEXT_WINDOW.fetch_add(1, Ordering::Relaxed);
    if let Err(reason) = prepare_parent(&window, id) {
        // This branch runs before the host can have installed any body. Never
        // destroy the parent from attach, retry or a late presentation receipt.
        if PARENT.get().is_some_and(|parent| parent.id == id) {
            PARENT.set(None);
        }
        let _ = window.destroy();
        return Err(reason);
    }
    startup_phase!("host.native.parent.ready");
    Ok(window)
}

fn prepare_parent(window: &Window, id: u64) -> Result<(), String> {
    let hwnd = window.hwnd().map_err(error)?;
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        let clip = WS_CLIPCHILDREN.0 as isize;
        SetWindowLongPtrW(hwnd, GWL_STYLE, style | clip);
        if GetWindowLongPtrW(hwnd, GWL_STYLE) & clip == 0 {
            return Err("主窗口未能保护正文子窗口。".into());
        }
        let yes = 1u32;
        for attr in [DWMWA_TRANSITIONS_FORCEDISABLED, DWMWA_CLOAK] {
            DwmSetWindowAttribute(hwnd, attr, (&yes as *const u32).cast(), 4).map_err(error)?;
        }
        if cloak_flags(hwnd)? & DWM_CLOAKED_APP == 0 {
            return Err("主窗口遮蔽未生效。".into());
        }
    }
    PARENT.set(Some(Parent {
        hwnd,
        id,
        revealed: false,
    }));
    window.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) && PARENT.get().is_some_and(|p| p.id == id) {
            PARENT.set(None);
        }
    });
    unsafe {
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
    owner(hwnd)?;
    if !unsafe { IsWindowVisible(hwnd).as_bool() } || cloak_flags(hwnd)? & DWM_CLOAKED_APP == 0 {
        return Err("主窗口预绘状态已失效。".into());
    }
    if startup_frame::cancel_requested() {
        return Err("启动已取消。".into());
    }
    Ok(())
}

/// The host calls this only for a current, paint-verified candidate. A retry
/// after a failed desktop receipt never shows, reorders or activates it again.
pub fn reveal(window: &Window, activate: bool) -> Result<(), String> {
    let hwnd = window.hwnd().map_err(error)?;
    let parent = owner(hwnd)?;
    let before = client(hwnd)?;
    let cloaked = cloak_flags(hwnd)?;
    if startup_frame::cancel_requested() || !unsafe { IsWindowVisible(hwnd).as_bool() } {
        return Err("主窗口尚不能显示。".into());
    }
    if parent.revealed {
        return (cloaked == 0)
            .then_some(())
            .ok_or_else(|| "主窗口仍被遮挡。".into());
    }
    if cloaked != DWM_CLOAKED_APP || REVEALING.replace(true) {
        return Err("主窗口尚未完成展示。".into());
    }
    struct RevealGuard;
    impl Drop for RevealGuard {
        fn drop(&mut self) {
            REVEALING.set(false);
        }
    }
    let _guard = RevealGuard;
    unsafe {
        SetWindowPos(
            hwnd,
            Some(HWND_TOP),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        )
        .map_err(error)?;
        DrawMenuBar(hwnd).map_err(error)?;
        if !RedrawWindow(
            Some(hwnd),
            None,
            None,
            RDW_FRAME | RDW_INVALIDATE | RDW_UPDATENOW,
        )
        .as_bool()
            || !GdiFlush().as_bool()
        {
            return Err("主窗口重绘失败。".into());
        }
        if owner(hwnd)?.id != parent.id
            || client(hwnd)? != before
            || startup_frame::cancel_requested()
        {
            return Err("窗口已变更，请重新核验正文。".into());
        }
        let no = 0u32;
        DwmSetWindowAttribute(hwnd, DWMWA_CLOAK, (&no as *const u32).cast(), 4).map_err(error)?;
        if owner(hwnd)?.id != parent.id {
            return Err("主窗口已失效。".into());
        }
        PARENT.set(Some(Parent {
            revealed: true,
            ..parent
        }));
        if cloak_flags(hwnd)? != 0 || !IsWindowVisible(hwnd).as_bool() {
            return Err("主窗口尚未解除遮蔽。".into());
        }
        if activate && startup_frame::activation_allowed() {
            let activated = SetForegroundWindow(hwnd).as_bool();
            startup_phase!("host.main.activation.end", i32::from(activated));
            // Foreground activation can legitimately be denied by Windows.
            // Do not force it or roll back the newly visible content.
            let _ = activated;
        }
    }
    Ok(())
}

/// Physical client bounds already exclude the non-client frame and native
/// menu. Use the source shell's initial constraints until the first measured
/// body arrives. Later F8/rail/sidebar changes must supply the measured rect.
pub fn body_rect(window: &Window) -> Result<BodyRect, String> {
    let hwnd = window.hwnd().map_err(error)?;
    owner(hwnd)?;
    initial_layout(client(hwnd)?, unsafe { GetDpiForWindow(hwnd) })
}

fn initial_layout(client: RECT, dpi: u32) -> Result<BodyRect, String> {
    if !(48..=960).contains(&dpi) {
        return Err("显示器 DPI 无效。".into());
    }
    let px = |dip: i32| (dip * dpi as i32 + 48) / 96;
    let left = if client.right < px(800) {
        0
    } else if client.right <= px(850) {
        px(206)
    } else if client.right <= px(1170) {
        px(223)
    } else {
        px(248)
    };
    let top = px(56);
    let width = client.right - left - px(16);
    let height = client.bottom - top - px(30);
    if width < px(120) || height < px(60) {
        return Err("正文可见区域过小。".into());
    }
    Ok(BodyRect {
        x: left,
        y: top,
        width: width as u32,
        height: height as u32,
    })
}

/// Called asynchronously *after* setup. Tauri performs the actual creation on
/// the UI thread and Wry pumps nested messages there. Keep no HWND, UI borrows
/// or locks across add_child. Only an opaque parent id and geometry cross over.
pub async fn attach(
    window: Window,
    builder: WebviewBuilder<Wry>,
    body: Option<BodyRect>,
) -> Result<WebviewWindow, String> {
    let app = window.app_handle().clone();
    let before = window.clone();
    let (id, width, height) = on_ui(&app, move || {
        let hwnd = before.hwnd().map_err(error)?;
        let parent = owner(hwnd)?;
        if startup_frame::cancel_requested() || !before.webviews().is_empty() {
            return Err("浏览器已附加或启动已取消。".into());
        }
        let r = client(hwnd)?;
        Ok((parent.id, r.right as u32, r.bottom as u32))
    })
    .await?;
    let native = body.is_some();
    let child = tauri::async_runtime::spawn_blocking(move || {
        if startup_frame::cancel_requested() {
            return Err("启动已取消。".to_string());
        }
        // Tauri 2.12 WebviewBuilder does not expose Wry's initial visibility.
        // Even during the nested WebView2 pump the entire 1x1 child is outside
        // the parent's client area. No zero-sized bounds or auto-resize here.
        let builder = builder.focused(false);
        let child = if native {
            window.add_child(
                builder,
                PhysicalPosition::new(-1, -1),
                PhysicalSize::new(1u32, 1u32),
            )
        } else {
            window.add_child(
                builder.auto_resize(),
                PhysicalPosition::new(0, 0),
                PhysicalSize::new(width, height),
            )
        }
        .map_err(error)?;
        #[cfg(feature = "qa")]
        independence::mark("child-created");
        Ok(child)
    })
    .await
    .map_err(error)??;
    let handle = app.clone();
    on_ui(&app, move || {
        let result = (|| {
            let window = handle
                .get_webview_window(MAIN)
                .ok_or("浏览器未注册到主窗口。")?;
            let hwnd = window.hwnd().map_err(error)?;
            if owner(hwnd)?.id != id || child.label() != MAIN || startup_frame::cancel_requested() {
                return Err("浏览器附加期间主窗口已失效。".into());
            }
            if native {
                // Stage while hidden. The host configures navigation/security,
                // rechecks generation and calls set_body_region to publish.
                update(&window, body, None, true)?;
            }
            Ok(window)
        })();
        if result.is_err() {
            let _ = child.close();
        }
        result
    })
    .await
}

/// UI thread. For a modal, first suspend native input and verify the dialog
/// paint. On close, restore the cutout before releasing the native input lock.
pub fn set_body_region(
    window: &WebviewWindow,
    body: Option<BodyRect>,
    modal: Option<BodyRect>,
) -> Result<(), String> {
    update(window, body, modal, false)
}

fn update(
    window: &WebviewWindow,
    body: Option<BodyRect>,
    modal: Option<BodyRect>,
    stage: bool,
) -> Result<(), String> {
    if window.label() != MAIN || startup_frame::cancel_requested() {
        return Err("启动窗口已失效。".into());
    }
    let parent = owner(window.hwnd().map_err(error)?)?;
    if UPDATING.replace(true) {
        return Err("正在更新正文区域。".into());
    }
    struct Guard;
    impl Drop for Guard {
        fn drop(&mut self) {
            UPDATING.set(false);
        }
    }
    let _guard = Guard;
    let id = parent.id;
    let full_web = body.is_none();
    if !full_web {
        window.as_ref().set_auto_resize(false).map_err(error)?;
    }
    let (send, receive) = mpsc::sync_channel(1);
    window
        .with_webview(move |view| {
            let result = PARENT
                .get()
                .filter(|p| p.id == id && UPDATING.get())
                .ok_or_else(|| "窗口裁剪已过期。".to_string())
                .and_then(|parent| {
                    region::apply(parent.hwnd, view.controller(), body, modal, stage)
                });
            let _ = send.send(result);
        })
        .map_err(error)?;
    // `with_webview` is synchronous on the UI thread. Never wait on it from
    // that thread if the runtime has changed its dispatch semantics.
    receive
        .try_recv()
        .map_err(|_| "浏览器未确认正文区域。".to_string())??;
    if full_web {
        window.as_ref().set_auto_resize(true).map_err(error)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn source_layout_uses_measured_client_and_monitor_dpi() {
        let client = |right, bottom| RECT {
            right,
            bottom,
            ..Default::default()
        };
        let r = initial_layout(client(1440, 960), 96).unwrap();
        assert_eq!((r.x, r.y, r.width, r.height), (248, 56, 1176, 874));
        let r = initial_layout(client(2160, 1440), 144).unwrap();
        assert_eq!((r.x, r.y, r.width, r.height), (372, 84, 1764, 1311));
        let narrow = initial_layout(client(720, 600), 96).unwrap();
        assert_eq!(narrow.x, 0);
        assert!(initial_layout(client(1440, 10), 96).is_err());
        assert!(initial_layout(client(1440, 960), 0).is_err());
    }
}
