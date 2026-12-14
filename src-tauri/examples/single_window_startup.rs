#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

#[cfg(not(target_os = "windows"))]
fn main() {
    eprintln!("This feasibility probe requires Windows and WebView2.");
}

#[cfg(target_os = "windows")]
mod probe {
    use std::{error::Error, path::PathBuf, sync::OnceLock, time::Instant};
    use tauri::{
        http::Response, webview::WebviewBuilder, window::Color, LogicalPosition, Manager,
        WebviewUrl, WindowBuilder,
    };
    use windows::Win32::{
        Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM},
        Graphics::{
            Dwm::{DwmSetWindowAttribute, DWMWA_TRANSITIONS_FORCEDISABLED},
            Gdi::{
                BeginPaint, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, FillRect,
                SetBkMode, SetTextColor, UpdateWindow, DT_CENTER, DT_NOPREFIX, DT_SINGLELINE, HDC,
                PAINTSTRUCT, TRANSPARENT,
            },
        },
        UI::WindowsAndMessaging::{
            CallWindowProcW, GetClientRect, GetWindowLongPtrW, SetWindowLongPtrW, GWLP_WNDPROC,
            WM_ERASEBKGND, WM_NCDESTROY, WM_PAINT, WNDPROC,
        },
    };

    const PROBE_PAGE: &str = r#"<!doctype html><html lang="zh-CN"><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
    <title>墨页 · 单窗口验证</title><style>
    body{margin:0;background:#fdfcf9;color:#292b2a;font:18px 'Segoe UI','Microsoft YaHei',sans-serif}
    header{padding:18px 24px;border-bottom:1px solid #dedfd4;font-size:15px}
    main{max-width:700px;margin:60px auto;padding:0 24px} h1{font-size:34px}
    textarea{width:100%;height:215px;padding:12px;box-sizing:border-box;font:inherit;background:#fdfcf9;border:1px solid #dedfd4;color:inherit}
    </style><header>墨页 Inkstone　／　同一窗口 WebView2 验证</header><main><h1>第一页已经可读</h1>
    <p>这段文字由同一扇主窗口内的 WebView2 绘制。</p><label for="body">文稿编辑器</label>
    <textarea id="body" autofocus>采访记录
进站口的钟还在走，只是比街角的钟慢了几分钟。</textarea>
    <script>const report = (phase) => window.__TAURI_INTERNALS__.invoke('observe_view',{phase});
    requestAnimationFrame(()=>requestAnimationFrame(()=>report('webview-painted')));
    document.querySelector('textarea').addEventListener('input',()=>report('input-received'),{once:true});</script></main></html>"#;

    static START: OnceLock<Instant> = OnceLock::new();
    static REPORT: OnceLock<PathBuf> = OnceLock::new();
    static ORIGINAL_WNDPROC: OnceLock<isize> = OnceLock::new();

    fn record(phase: &str, hwnd: HWND) {
        use std::io::Write;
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

    #[tauri::command]
    fn observe_view(window: tauri::Window, phase: String) -> Result<(), String> {
        if matches!(phase.as_str(), "webview-painted" | "input-received") {
            record(&phase, window.hwnd().map_err(|error| error.to_string())?);
        }
        Ok(())
    }

    unsafe fn fill(hdc: HDC, bounds: &RECT, color: u32) {
        unsafe {
            let brush = CreateSolidBrush(COLORREF(color));
            if !brush.is_invalid() {
                FillRect(hdc, bounds, brush);
                let _ = DeleteObject(brush.into());
            }
        }
    }

    unsafe fn label(hdc: HDC, bounds: &mut RECT, value: &str) {
        let mut text: Vec<u16> = value.encode_utf16().collect();
        unsafe {
            DrawTextW(
                hdc,
                &mut text,
                bounds,
                DT_CENTER | DT_SINGLELINE | DT_NOPREFIX,
            )
        };
    }

    unsafe extern "system" fn paint_shell(
        hwnd: HWND,
        message: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        unsafe {
            let original = *ORIGINAL_WNDPROC.get().expect("window procedure installed");
            match message {
                WM_ERASEBKGND => return LRESULT(1),
                WM_PAINT => {
                    let mut state = PAINTSTRUCT::default();
                    let hdc = BeginPaint(hwnd, &mut state);
                    let mut client = RECT::default();
                    if !hdc.is_invalid() && GetClientRect(hwnd, &mut client).is_ok() {
                        fill(hdc, &client, 0x00f9fcfd);
                        fill(
                            hdc,
                            &RECT {
                                left: 0,
                                top: 0,
                                right: 185,
                                bottom: client.bottom,
                            },
                            0x00e4ebe7,
                        );
                        let center = client.right / 2;
                        let y = client.bottom / 2;
                        SetBkMode(hdc, TRANSPARENT);
                        SetTextColor(hdc, COLORREF(0x002a2b29));
                        label(
                            hdc,
                            &mut RECT {
                                left: 0,
                                top: y - 39,
                                right: client.right,
                                bottom: y,
                            },
                            "墨页 Inkstone",
                        );
                        fill(
                            hdc,
                            &RECT {
                                left: center - 21,
                                top: y,
                                right: center + 21,
                                bottom: y + 3,
                            },
                            0x003b54ad,
                        );
                        label(
                            hdc,
                            &mut RECT {
                                left: 0,
                                top: y + 13,
                                right: client.right,
                                bottom: y + 45,
                            },
                            "正在准备第一页…",
                        );
                    }
                    let _ = EndPaint(hwnd, &state);
                    return LRESULT(0);
                }
                WM_NCDESTROY => {
                    SetWindowLongPtrW(hwnd, GWLP_WNDPROC, original);
                }
                _ => {}
            }
            CallWindowProcW(
                std::mem::transmute::<isize, WNDPROC>(original),
                hwnd,
                message,
                wparam,
                lparam,
            )
        }
    }

    pub fn run() -> Result<(), Box<dyn Error>> {
        let _ = START.set(Instant::now());
        let profile = std::env::var_os("INKSTONE_USER_DATA")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .ok_or("INKSTONE_USER_DATA must point to a fresh absolute probe profile")?;
        let report = profile.join("single-window-probe.tsv");
        std::fs::create_dir_all(&profile)?;
        if report.exists() {
            return Err("use a fresh probe profile".into());
        }
        let _ = REPORT.set(report);
        let context = tauri::generate_context!();
        record("context", HWND::default());
        tauri::Builder::default()
            .invoke_handler(tauri::generate_handler![observe_view])
            .register_uri_scheme_protocol("probe", |_, _| {
                Response::builder()
                    .header("Content-Type", "text/html; charset=utf-8")
                    .body(PROBE_PAGE.as_bytes())
                    .expect("static HTML response")
            })
            .setup(move |app| {
                let main = WindowBuilder::new(app, "main")
                    .title("墨页 Inkstone · 单窗口验证")
                    .inner_size(1440.0, 960.0)
                    .center()
                    .visible(false)
                    .background_color(Color(253, 252, 249, 255))
                    .build()?;
                let hwnd = main.hwnd()?;
                unsafe {
                    let disable_animation = 1u32;
                    let _ = DwmSetWindowAttribute(
                        hwnd,
                        DWMWA_TRANSITIONS_FORCEDISABLED,
                        (&disable_animation as *const u32).cast(),
                        4,
                    );
                    let original = GetWindowLongPtrW(hwnd, GWLP_WNDPROC);
                    if original == 0 || ORIGINAL_WNDPROC.set(original).is_err() {
                        return Err("could not read the original window procedure".into());
                    }
                    if SetWindowLongPtrW(hwnd, GWLP_WNDPROC, paint_shell as *const () as isize) == 0
                    {
                        return Err("could not install the startup painter".into());
                    }
                }
                main.show()?;
                unsafe {
                    let _ = UpdateWindow(hwnd);
                }
                record("main-shown", hwnd);
                let size = main.inner_size()?;
                let web_data = profile.join("webview2");
                let app = app.handle().clone();
                // Tauri runs main-thread tasks inline when called in setup. Queue
                // through its event-loop proxy so setup can finish before attachment.
                std::thread::spawn(move || {
                    let queue = app.clone();
                    let _ = queue.run_on_main_thread(move || {
                        let Some(main) = app.get_window("main") else {
                            return;
                        };
                        let Ok(before) = main.hwnd() else {
                            return;
                        };
                        let builder = WebviewBuilder::new(
                            "probe",
                            WebviewUrl::CustomProtocol(
                                "probe://localhost/".parse().expect("static URL"),
                            ),
                        )
                        .data_directory(web_data)
                        .background_color(Color(253, 252, 249, 255))
                        .auto_resize();
                        record("webview-create-start", before);
                        match main.add_child(builder, LogicalPosition::new(0.0, 0.0), size) {
                            Ok(_) => {
                                if let Ok(after) = main.hwnd() {
                                    record(
                                        if before == after {
                                            "same-window-attached"
                                        } else {
                                            "window-changed"
                                        },
                                        after,
                                    );
                                }
                            }
                            Err(error) => {
                                record("webview-create-error", before);
                                eprintln!("{error}");
                                app.exit(1);
                            }
                        }
                    });
                });
                Ok(())
            })
            .run(context)?;
        Ok(())
    }
}

#[cfg(target_os = "windows")]
fn main() {
    if let Err(error) = probe::run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}
