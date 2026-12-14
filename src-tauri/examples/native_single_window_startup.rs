#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

#[cfg(not(target_os = "windows"))]
fn main() {
    eprintln!("This native single-window probe requires Windows and WebView2.");
}

#[cfg(target_os = "windows")]
fn main() {
    if let Err(error) = probe::run() {
        eprintln!("native single-window probe failed: {error}");
        std::process::exit(1);
    }
}

#[cfg(target_os = "windows")]
mod probe {
    use std::{
        cell::RefCell,
        error::Error,
        io::Write,
        mem::size_of,
        os::windows::ffi::OsStrExt,
        path::{Path, PathBuf},
        rc::Rc,
        sync::OnceLock,
        time::Instant,
    };

    use webview2_com::{
        CreateCoreWebView2ControllerCompletedHandler, CreateCoreWebView2EnvironmentCompletedHandler,
        Microsoft::Web::WebView2::Win32::{
            CreateCoreWebView2EnvironmentWithOptions, ICoreWebView2Controller,
            ICoreWebView2Controller2, ICoreWebView2Environment, ICoreWebView2EnvironmentOptions,
            COREWEBVIEW2_COLOR, COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC,
        },
        NavigationCompletedEventHandler,
    };
    use windows::{
        core::{Interface, PCWSTR},
        Win32::{
            Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, RECT, WPARAM},
            Graphics::{
                Dwm::{DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED},
                Gdi::{
                    BeginPaint, CreateFontW, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint,
                    FillRect, SelectObject, SetBkMode, SetTextColor, UpdateWindow,
                    CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_CHARSET, DT_CENTER,
                    DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, FW_NORMAL, FW_SEMIBOLD, HDC, HFONT,
                    OUT_DEFAULT_PRECIS, PAINTSTRUCT, TRANSPARENT,
                },
            },
            System::{
                Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED},
                LibraryLoader::GetModuleHandleW,
            },
            UI::WindowsAndMessaging::{
                AdjustWindowRectEx, CreateWindowExW, DefWindowProcW, DestroyWindow,
                DispatchMessageW, GetClientRect, GetMessageW, GetSystemMetrics, LoadCursorW,
                PostQuitMessage, RegisterClassW, SetForegroundWindow, ShowWindow,
                TranslateMessage, UnregisterClassW, CS_HREDRAW, CS_VREDRAW, IDC_ARROW, MSG,
                SM_CXSCREEN, SM_CYSCREEN, SW_SHOWNOACTIVATE, WM_DESTROY, WM_ERASEBKGND, WM_PAINT,
                WM_SIZE, WNDCLASSW, WINDOW_EX_STYLE, WS_CLIPCHILDREN, WS_OVERLAPPEDWINDOW,
            },
        },
    };

    const CLASS_NAME: &str = "InkstoneNativeMainProbe";
    const WINDOW_TITLE: &str = "墨页 Inkstone · 原生单窗口验证";
    const PROBE_WIDTH: i32 = 1440;
    const PROBE_HEIGHT: i32 = 960;

    // COLORREF is 0x00BBGGRR. #fdfcf9 paper and #ad543b inkstone red.
    const PAPER: u32 = 0x00f9fcfd;
    const STRIPE: u32 = 0x003b54ad;
    const INK: u32 = 0x002a2b29;
    const MUTED: u32 = 0x00666d6b;

    const HEADLINE: &str = "墨页 Inkstone";
    const STATUS: &str = "正在准备第一页…";

    // The page is a compile-time string: no file, no custom scheme, no network.
    // CSP also denies every subresource, so this is an isolated editable page.
    const PROBE_HTML: &str = r#"<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; form-action 'none'; base-uri 'none'">
<title>墨页 · 原生单窗口验证</title>
<style>
:root{color-scheme:light}
*{box-sizing:border-box}
html,body{margin:0;height:100%}
body{background:#fdfcf9;color:#292b2a;font:15px/1.65 "Microsoft YaHei UI","Microsoft YaHei","Segoe UI",sans-serif;display:flex;flex-direction:column}
header{display:flex;align-items:baseline;justify-content:space-between;padding:14px 22px;border-bottom:1px solid #dedfd4}
.brand{font-size:17px;font-weight:600;letter-spacing:.04em}
.brand em{font:italic 12px Georgia,serif;color:#ad543b;margin-left:6px}
.tag{font-size:11px;letter-spacing:.12em;color:#6b6d66;text-transform:uppercase}
main{flex:1;padding:22px 26px 18px;display:flex;flex-direction:column;gap:10px;min-height:0}
h1{margin:0;font-size:25px;line-height:1.2;font-weight:600}
.lede{margin:0;color:#6b6d66;font-size:13px}
label{font-size:11px;letter-spacing:.16em;color:#ad543b;text-transform:uppercase}
textarea{flex:1;min-height:118px;width:100%;resize:none;padding:12px 14px;border:1px solid #dedfd4;border-radius:2px;background:#fdfcf9;color:inherit;font:14px/1.7 "Microsoft YaHei UI","Microsoft YaHei",sans-serif;outline:none}
textarea:focus{border-color:#ad543b;box-shadow:0 0 0 1px #ad543b inset}
footer{display:flex;justify-content:space-between;padding:10px 22px 13px;border-top:1px solid #dedfd4;color:#6b6d66;font-size:11px}
</style></head><body>
<header><span class="brand">墨页 <em>Inkstone</em></span><span class="tag">native · single window</span></header>
<main>
<h1>第一页已经可读</h1>
<p class="lede">这块静态页面由同一个持久 HWND 内的 WebView2 绘制，不读取外部资源。</p>
<label for="body">文稿编辑器</label>
<textarea id="body" autofocus>采访记录
进站口的钟还在走，只是比街角的钟慢了几分钟。

我把车票夹回书里。纸页很薄，像一层安静的窗纸。
这里可以直接改写文字；页面不会联网，也不会写入用户配置目录。</textarea>
</main>
<footer><span>可直接编辑</span><span>纸色 #fdfcf9 · 朱红 #ad543b</span></footer>
</body></html>"#;

    static START: OnceLock<Instant> = OnceLock::new();
    static REPORT: OnceLock<PathBuf> = OnceLock::new();

    thread_local! {
        static FONTS: RefCell<Option<ShellFonts>> = RefCell::new(None);
        static CONTROLLER: RefCell<Option<ICoreWebView2Controller>> = RefCell::new(None);
    }

    struct ShellFonts {
        headline: HFONT,
        status: HFONT,
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn wide_path(path: &Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    fn record(phase: &str, hwnd: HWND) {
        if let (Some(start), Some(path)) = (START.get(), REPORT.get()) {
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
            {
                let _ = writeln!(
                    file,
                    "{phase}\t{:.3}\t{:p}",
                    start.elapsed().as_secs_f64() * 1000.0,
                    hwnd.0
                );
            }
        }
    }

    unsafe fn create_shell_fonts() -> ShellFonts {
        let face_wide = wide("Microsoft YaHei UI");
        let face = PCWSTR(face_wide.as_ptr());
        let headline = unsafe {
            CreateFontW(
                -26,
                0,
                0,
                0,
                FW_SEMIBOLD.0 as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET,
                OUT_DEFAULT_PRECIS,
                CLIP_DEFAULT_PRECIS,
                CLEARTYPE_QUALITY,
                0,
                face,
            )
        };
        let status = unsafe {
            CreateFontW(
                -13,
                0,
                0,
                0,
                FW_NORMAL.0 as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET,
                OUT_DEFAULT_PRECIS,
                CLIP_DEFAULT_PRECIS,
                CLEARTYPE_QUALITY,
                0,
                face,
            )
        };
        ShellFonts { headline, status }
    }

    unsafe fn fill(hdc: HDC, bounds: &RECT, color: u32) {
        let brush = unsafe { CreateSolidBrush(COLORREF(color)) };
        if !brush.is_invalid() {
            unsafe {
                FillRect(hdc, bounds, brush);
            }
            let _ = unsafe { DeleteObject(brush.into()) };
        }
    }

    unsafe fn draw_text(hdc: HDC, value: &str, bounds: &mut RECT, font: HFONT, color: u32) {
        let previous = unsafe { SelectObject(hdc, font.into()) };
        unsafe {
            let _ = SetBkMode(hdc, TRANSPARENT);
            let _ = SetTextColor(hdc, COLORREF(color));
            let mut text: Vec<u16> = value.encode_utf16().collect();
            let _ = DrawTextW(
                hdc,
                &mut text,
                bounds,
                DT_CENTER | DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX,
            );
            let _ = SelectObject(hdc, previous);
        }
    }

    unsafe fn paint_shell(hwnd: HWND, hdc: HDC) {
        let mut client = RECT::default();
        if unsafe { GetClientRect(hwnd, &mut client) }.is_err() {
            return;
        }
        unsafe {
            fill(hdc, &client, PAPER);
        }
        let center_x = (client.left + client.right) / 2;
        let center_y = (client.top + client.bottom) / 2;
        FONTS.with(|slot| {
            let fonts = slot.borrow();
            let Some(fonts) = fonts.as_ref() else {
                return;
            };
            unsafe {
                draw_text(
                    hdc,
                    HEADLINE,
                    &mut RECT {
                        left: 0,
                        top: center_y - 64,
                        right: client.right,
                        bottom: center_y - 20,
                    },
                    fonts.headline,
                    INK,
                );
                fill(
                    hdc,
                    &RECT {
                        left: center_x - 60,
                        top: center_y - 1,
                        right: center_x + 60,
                        bottom: center_y + 2,
                    },
                    STRIPE,
                );
                draw_text(
                    hdc,
                    STATUS,
                    &mut RECT {
                        left: 0,
                        top: center_y + 16,
                        right: client.right,
                        bottom: center_y + 44,
                    },
                    fonts.status,
                    MUTED,
                );
            }
        });
    }

    unsafe extern "system" fn window_proc(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match message {
            WM_ERASEBKGND => LRESULT(1),
            WM_PAINT => {
                let mut paint = PAINTSTRUCT::default();
                let hdc = unsafe { BeginPaint(hwnd, &mut paint) };
                if !hdc.is_invalid() {
                    unsafe {
                        paint_shell(hwnd, hdc);
                    }
                }
                let _ = unsafe { EndPaint(hwnd, &paint) };
                LRESULT(0)
            }
            WM_SIZE => {
                let mut client = RECT::default();
                if unsafe { GetClientRect(hwnd, &mut client) }.is_ok() {
                    CONTROLLER.with(|slot| {
                        if let Some(controller) = slot.borrow().as_ref() {
                            let _ = unsafe { controller.SetBounds(client) };
                        }
                    });
                }
                unsafe { DefWindowProcW(hwnd, message, wparam, lparam) }
            }
            WM_DESTROY => {
                record("window-destroyed", hwnd);
                CONTROLLER.with(|slot| {
                    if let Some(controller) = slot.borrow_mut().take() {
                        let _ = unsafe { controller.Close() };
                    }
                });
                unsafe { PostQuitMessage(0) };
                LRESULT(0)
            }
            _ => unsafe { DefWindowProcW(hwnd, message, wparam, lparam) },
        }
    }

    pub fn run() -> Result<(), Box<dyn Error>> {
        let _ = START.set(Instant::now());
        let profile = std::env::var_os("INKSTONE_USER_DATA")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or("INKSTONE_USER_DATA must point to a fresh absolute probe profile")?;
        let report = profile.join("native-single-window-probe.tsv");
        std::fs::create_dir_all(&profile)?;
        if report.exists() {
            return Err("use a fresh INKSTONE_USER_DATA directory for this probe".into());
        }
        let _ = REPORT.set(report);
        record("process-start", HWND::default());

        let module = unsafe { GetModuleHandleW(None)? };
        let instance = HINSTANCE(module.0);

        let class_wide = wide(CLASS_NAME);
        let title_wide = wide(WINDOW_TITLE);
        let class_brush = unsafe { CreateSolidBrush(COLORREF(PAPER)) };
        if class_brush.is_invalid() {
            return Err("could not create the native shell background brush".into());
        }
        let cursor = unsafe { LoadCursorW(None, IDC_ARROW)? };
        let window_class = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(window_proc),
            cbClsExtra: 0,
            cbWndExtra: 0,
            hInstance: instance,
            hIcon: Default::default(),
            hCursor: cursor,
            hbrBackground: class_brush,
            lpszMenuName: PCWSTR::null(),
            lpszClassName: PCWSTR(class_wide.as_ptr()),
        };
        if unsafe { RegisterClassW(&window_class) } == 0 {
            let _ = unsafe { DeleteObject(class_brush.into()) };
            return Err("RegisterClassW(InkstoneNativeMainProbe) failed".into());
        }

        let style = WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN;
        let mut frame = RECT {
            left: 0,
            top: 0,
            right: PROBE_WIDTH,
            bottom: PROBE_HEIGHT,
        };
        unsafe {
            AdjustWindowRectEx(&mut frame, style, false, WINDOW_EX_STYLE::default())?;
        }
        let width = frame.right - frame.left;
        let height = frame.bottom - frame.top;
        let x = (unsafe { GetSystemMetrics(SM_CXSCREEN) } - width) / 2;
        let y = (unsafe { GetSystemMetrics(SM_CYSCREEN) } - height) / 2;

        let fonts = unsafe { create_shell_fonts() };
        FONTS.with(|slot| {
            *slot.borrow_mut() = Some(fonts);
        });

        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                PCWSTR(class_wide.as_ptr()),
                PCWSTR(title_wide.as_ptr()),
                style,
                x,
                y,
                width,
                height,
                None,
                None,
                Some(instance),
                None,
            )?
        };
        record("window-created", hwnd);

        unsafe {
            let disabled = 1u32;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_TRANSITIONS_FORCEDISABLED,
                (&disabled as *const u32).cast(),
                size_of::<u32>() as u32,
            );
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            let _ = UpdateWindow(hwnd);
        }
        record("main-shown", hwnd);
        record("native-painted", hwnd);

        let user_data = profile.join("webview2");
        let webview_result = run_webview(hwnd, &user_data);
        if webview_result.is_err() {
            record("probe-error", hwnd);
            let _ = unsafe { DestroyWindow(hwnd) };
        }

        unsafe {
            let _ = UnregisterClassW(PCWSTR(class_wide.as_ptr()), Some(instance));
            let _ = DeleteObject(class_brush.into());
        }
        FONTS.with(|slot| {
            if let Some(fonts) = slot.borrow_mut().take() {
                unsafe {
                    let _ = DeleteObject(fonts.headline.into());
                    let _ = DeleteObject(fonts.status.into());
                }
            }
        });

        webview_result
    }

    fn run_webview(hwnd: HWND, user_data: &Path) -> Result<(), Box<dyn Error>> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()? };
        record("com-ready", hwnd);
        let outcome = run_webview_inner(hwnd, user_data);
        CONTROLLER.with(|slot| {
            let _ = slot.borrow_mut().take();
        });
        unsafe { CoUninitialize() };
        outcome
    }

    fn run_webview_inner(hwnd: HWND, user_data: &Path) -> Result<(), Box<dyn Error>> {
        let user_data_wide = wide_path(user_data);
        let environment_slot: Rc<RefCell<Option<ICoreWebView2Environment>>> =
            Rc::new(RefCell::new(None));
        let environment_callback = Rc::clone(&environment_slot);
        record("webview-environment-start", hwnd);

        CreateCoreWebView2EnvironmentCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| {
                unsafe {
                    CreateCoreWebView2EnvironmentWithOptions(
                        PCWSTR::null(),
                        PCWSTR(user_data_wide.as_ptr()),
                        None::<&ICoreWebView2EnvironmentOptions>,
                        &handler,
                    )?;
                }
                Ok(())
            }),
            Box::new(move |result, environment| {
                if let Err(error) = result {
                    record("environment-error", hwnd);
                    return Err(error);
                }
                *environment_callback.borrow_mut() = environment;
                Ok(())
            }),
        )?;
        let environment = environment_slot
            .borrow_mut()
            .take()
            .ok_or("WebView2 environment was not created")?;
        record("webview-environment-ready", hwnd);

        let controller_slot: Rc<RefCell<Option<ICoreWebView2Controller>>> =
            Rc::new(RefCell::new(None));
        let controller_callback = Rc::clone(&controller_slot);
        let environment_for_controller = environment.clone();
        record("webview-controller-start", hwnd);

        CreateCoreWebView2ControllerCompletedHandler::wait_for_async_operation(
            Box::new(move |handler| {
                unsafe {
                    environment_for_controller.CreateCoreWebView2Controller(hwnd, &handler)?;
                }
                Ok(())
            }),
            Box::new(move |result, controller| {
                if let Err(error) = result {
                    record("controller-error", hwnd);
                    return Err(error);
                }
                *controller_callback.borrow_mut() = controller;
                Ok(())
            }),
        )?;
        let controller = controller_slot
            .borrow_mut()
            .take()
            .ok_or("WebView2 controller was not created")?;
        record("webview-controller-ready", hwnd);

        let mut parent = HWND::default();
        unsafe { controller.ParentWindow(&mut parent)? };
        record(
            if parent == hwnd {
                "same-parent"
            } else {
                "parent-mismatch"
            },
            parent,
        );

        let mut client = RECT::default();
        unsafe {
            controller.SetIsVisible(false)?;
            GetClientRect(hwnd, &mut client)?;
            controller.SetBounds(client)?;
            if let Ok(controller2) = controller.cast::<ICoreWebView2Controller2>() {
                let paper = COREWEBVIEW2_COLOR {
                    A: 0,
                    R: 0xfd,
                    G: 0xfc,
                    B: 0xf9,
                };
                let _ = controller2.SetDefaultBackgroundColor(paper);
            }
            controller.SetIsVisible(false)?;
        }
        CONTROLLER.with(|slot| {
            *slot.borrow_mut() = Some(controller.clone());
        });
        record("webview-attached", hwnd);

        let webview = unsafe { controller.CoreWebView2()? };
        record("webview-ready", hwnd);

        let ready_controller = controller.clone();
        let navigation_handler = NavigationCompletedEventHandler::create(Box::new(
            move |_sender, args| {
                let mut succeeded = windows::core::BOOL::default();
                if let Some(args) = args {
                    unsafe { args.IsSuccess(&mut succeeded)? };
                }
                if !succeeded.as_bool() {
                    record("navigation-failed", hwnd);
                    return Ok(());
                }
                record("navigation-completed", hwnd);
                unsafe {
                    ready_controller.SetIsVisible(true)?;
                    let _ = SetForegroundWindow(hwnd);
                    let _ = ready_controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC);
                }
                record("webview-visible", hwnd);
                Ok(())
            },
        ));
        let mut navigation_token = 0i64;
        unsafe {
            webview.add_NavigationCompleted(&navigation_handler, &mut navigation_token)?;
        }

        record("navigate-start", hwnd);
        let html_wide = wide(PROBE_HTML);
        unsafe {
            webview.NavigateToString(PCWSTR(html_wide.as_ptr()))?;
        }

        record("message-loop", hwnd);
        let mut message = MSG::default();
        while unsafe { GetMessageW(&mut message, None, 0, 0) }.as_bool() {
            unsafe {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
        record("message-loop-exit", hwnd);
        Ok(())
    }
}
