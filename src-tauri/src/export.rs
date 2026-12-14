use std::{
    borrow::Cow,
    collections::HashMap,
    ffi::OsStr,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use ammonia::Builder;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{
    http::{Request, Response},
    webview::NewWindowResponse,
    Manager, UriSchemeContext, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Wry,
};
use tokio::{sync::oneshot, time::timeout};
use url::Url;
use uuid::Uuid;
use webview2_com::{
    take_pwstr, Microsoft::Web::WebView2::Win32::*, NavigationCompletedEventHandler,
    PrintCompletedHandler, PrintToPdfStreamCompletedHandler,
};
use windows::{
    core::{Interface, PCWSTR, PWSTR},
    Win32::{
        Foundation::{GlobalFree, HGLOBAL},
        Graphics::Gdi::{
            DEVMODEW, DMCOLLATE_TRUE, DMDUP_HORIZONTAL, DMDUP_VERTICAL, DMORIENT_LANDSCAPE,
            DMPAPER_A4, DMPAPER_A5, DMPAPER_LETTER, DM_COLLATE, DM_COPIES, DM_DUPLEX,
            DM_ORIENTATION, DM_PAPERLENGTH, DM_PAPERSIZE, DM_PAPERWIDTH,
        },
        System::{
            Com::IStream,
            Memory::{GlobalLock, GlobalSize, GlobalUnlock},
        },
        UI::Controls::Dialogs::{
            PrintDlgExW, DEVNAMES, PD_DISABLEPRINTTOFILE, PD_HIDEPRINTTOFILE, PD_NOCURRENTPAGE,
            PD_NOSELECTION, PD_PAGENUMS, PD_RESULT_PRINT, PD_RETURNDEFAULT,
            PD_USEDEVMODECOPIESANDCOLLATE, PRINTDLGEXW, PRINTPAGERANGE, START_PAGE_GENERAL,
        },
    },
};

use crate::{
    dialogs::{self, FileDialog},
    menus::pref,
    windows_host::{self, blocking, on_ui, Host, HostResult},
};

pub const PROTOCOL: &str = "inkstone-export";
const OUTPUT_CSP: &str = "default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'";
const MAX_HTML: usize = 40 * 1024 * 1024;
const MAX_STYLESHEET: usize = 2 * 1024 * 1024;
const NATIVE_TIMEOUT: Duration = Duration::from_secs(90);

static SANITIZER: LazyLock<Builder<'static>> = LazyLock::new(|| {
    let mut sanitizer = Builder::default();
    sanitizer
        .tags(
            [
                "p",
                "h1",
                "h2",
                "h3",
                "h4",
                "h5",
                "h6",
                "br",
                "strong",
                "b",
                "em",
                "i",
                "s",
                "del",
                "u",
                "mark",
                "sup",
                "sub",
                "code",
                "pre",
                "blockquote",
                "ul",
                "ol",
                "li",
                "hr",
                "a",
                "img",
                "table",
                "thead",
                "tbody",
                "tfoot",
                "tr",
                "th",
                "td",
                "colgroup",
                "col",
                "span",
                "div",
                "label",
                "input",
                "section",
                "figure",
                "figcaption",
                "math",
                "semantics",
                "annotation",
                "mrow",
                "mi",
                "mo",
                "mn",
                "mtext",
                "mspace",
                "ms",
                "mstyle",
                "mfrac",
                "msqrt",
                "mroot",
                "msub",
                "msup",
                "msubsup",
                "munder",
                "mover",
                "munderover",
                "mtable",
                "mtr",
                "mtd",
                "menclose",
                "mpadded",
                "mphantom",
                "mmultiscripts",
                "mprescripts",
                "none",
                "svg",
                "path",
                "line",
                "rect",
                "g",
            ]
            .into_iter()
            .collect(),
        )
        .clean_content_tags(
            [
                "script",
                "style",
                "iframe",
                "object",
                "embed",
                "foreignObject",
                "template",
                "noscript",
                "annotation-xml",
            ]
            .into_iter()
            .collect(),
        )
        .generic_attributes(
            ["class", "title", "id", "aria-label", "aria-hidden", "role"]
                .into_iter()
                .collect(),
        )
        .tag_attributes(
            [
                ("a", &["href"] as &[_]),
                ("img", &["src", "alt", "width", "height", "aria-description"]),
                ("ol", &["start"]),
                ("li", &["data-type", "data-checked"]),
                ("ul", &["data-type"]),
                ("td", &["colspan", "rowspan", "style"]),
                ("th", &["colspan", "rowspan", "style"]),
                ("code", &["class"]),
                ("input", &["checked"]),
                ("span", &["style"]),
                ("div", &["style"]),
                ("col", &["style"]),
                ("math", &["xmlns", "display"]),
                ("annotation", &["encoding"]),
                (
                    "mo",
                    &[
                        "stretchy",
                        "fence",
                        "separator",
                        "form",
                        "lspace",
                        "rspace",
                        "largeop",
                        "minsize",
                        "maxsize",
                    ],
                ),
                ("mspace", &["width", "height", "depth"]),
                ("mfrac", &["linethickness"]),
                (
                    "mstyle",
                    &["displaystyle", "scriptlevel", "mathcolor", "mathvariant"],
                ),
                ("mtd", &["columnalign"]),
                ("mtable", &["columnalign", "columnspacing", "rowspacing"]),
                ("menclose", &["notation"]),
                (
                    "svg",
                    &[
                        "xmlns",
                        "width",
                        "height",
                        "viewBox",
                        "preserveAspectRatio",
                        "style",
                    ],
                ),
                (
                    "path",
                    &["d", "fill", "fill-rule", "stroke", "stroke-width"],
                ),
                ("line", &["x1", "x2", "y1", "y2", "stroke", "stroke-width"]),
                ("rect", &["x", "y", "width", "height", "fill"]),
                ("g", &["transform", "fill"]),
            ]
            .into_iter()
            .map(|(tag, attrs)| (tag, attrs.iter().copied().collect()))
            .collect(),
        )
        .set_tag_attribute_value("input", "type", "checkbox")
        .set_tag_attribute_value("input", "disabled", "")
        .url_schemes(["https", "http", "mailto", "data"].into_iter().collect())
        .attribute_filter(filter_attribute);
    sanitizer
});

fn filter_attribute<'a>(tag: &str, attr: &str, value: &'a str) -> Option<Cow<'a, str>> {
    match (tag, attr) {
        ("a", "href") => {
            if value.starts_with('#')
                || Url::parse(value)
                    .ok()
                    .is_some_and(|url| matches!(url.scheme(), "https" | "http" | "mailto"))
            {
                Some(Cow::Borrowed(value))
            } else {
                None
            }
        }
        ("img", "src") => image_data(value).then_some(Cow::Borrowed(value)),
        (_, "style") => {
            let style = value
                .split(';')
                .filter_map(|declaration| {
                    let (property, val) = declaration.split_once(':')?;
                    let property = property.trim();
                    let val = val.trim();
                    let length = matches!(
                        property,
                        "width"
                            | "height"
                            | "min-width"
                            | "min-height"
                            | "max-width"
                            | "max-height"
                            | "top"
                            | "right"
                            | "bottom"
                            | "left"
                            | "margin-left"
                            | "margin-right"
                            | "margin-top"
                            | "margin-bottom"
                            | "padding-left"
                            | "vertical-align"
                            | "font-size"
                            | "border-bottom-width"
                            | "border-top-width"
                            | "border-left-width"
                            | "border-right-width"
                    );
                    let color = matches!(property, "color" | "background-color" | "border-color");
                    if (length && css_length(val)) || (color && css_color(val)) {
                        Some(format!("{property}:{val}"))
                    } else {
                        None
                    }
                })
                .collect::<Vec<_>>()
                .join(";");
            (!style.is_empty()).then_some(Cow::Owned(style))
        }
        ("path" | "rect" | "line" | "g", "stroke" | "fill") => {
            css_color(value).then_some(Cow::Borrowed(value))
        }
        _ => Some(Cow::Borrowed(value)),
    }
}

fn css_length(value: &str) -> bool {
    if matches!(value, "auto" | "normal" | "0") {
        return true;
    }
    ["rem", "em", "px", "ex", "pt", "mm", "%"]
        .into_iter()
        .any(|unit| {
            value
                .strip_suffix(unit)
                .and_then(|number| number.parse::<f64>().ok())
                .is_some_and(f64::is_finite)
        })
}

fn css_color(value: &str) -> bool {
    !value.is_empty()
        && (value.bytes().all(|byte| byte.is_ascii_alphabetic())
            || value.strip_prefix('#').is_some_and(|hex| {
                matches!(hex.len(), 3 | 4 | 6 | 8)
                    && hex.bytes().all(|byte| byte.is_ascii_hexdigit())
            }))
}

fn image_data(value: &str) -> bool {
    let Some((kind, payload)) = value.split_once(',') else {
        return false;
    };
    matches!(
        kind.to_ascii_lowercase().as_str(),
        "data:image/png;base64"
            | "data:image/jpeg;base64"
            | "data:image/gif;base64"
            | "data:image/webp;base64"
            | "data:image/avif;base64"
            | "data:image/svg+xml;base64"
    ) && !payload.is_empty()
        && payload.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'=' | b'\r' | b'\n')
        })
}

pub fn sanitize_fragment(html: &str) -> String {
    SANITIZER.clean(html).to_string()
}

fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Format {
    Html,
    Pdf,
    Print,
}

#[derive(Deserialize)]
pub struct ExportInput {
    format: Format,
    title: String,
    html: String,
    stylesheet: Option<String>,
    lang: Option<String>,
}

#[derive(Serialize)]
pub struct ExportOutput {
    path: String,
}

#[derive(Clone)]
struct Layout {
    page_width: f64,
    page_height: f64,
    landscape: bool,
    margin: f64,
    font_size: f64,
    background: bool,
    include_title: bool,
}

impl Layout {
    fn new(preferences: &Value) -> Self {
        let (page_width, page_height) = match preferences["exportPageSize"].as_str() {
            Some("A5") => (148.0, 210.0),
            Some("Letter") => (215.9, 279.4),
            _ => (210.0, 297.0),
        };
        Self {
            page_width,
            page_height,
            landscape: pref(preferences, "exportLandscape"),
            margin: preferences["exportMargin"]
                .as_f64()
                .unwrap_or(18.0)
                .clamp(0.0, 50.0),
            font_size: preferences["exportFontSize"]
                .as_f64()
                .unwrap_or(11.0)
                .clamp(8.0, 24.0),
            background: pref(preferences, "exportPrintBackground"),
            include_title: pref(preferences, "exportIncludeTitle"),
        }
    }

    fn document(
        &self,
        title: &str,
        html: &str,
        stylesheet: Option<&str>,
        language: Option<&str>,
    ) -> String {
        let lang = language
            .filter(|tag| {
                tag.len() <= 35
                    && tag.split('-').enumerate().all(|(index, part)| {
                        (1..=8).contains(&part.len())
                            && part.bytes().all(|byte| {
                                byte.is_ascii_alphabetic() || (index > 0 && byte.is_ascii_digit())
                            })
                    })
            })
            .unwrap_or("zh-CN");
        let title = escape(title);
        let content = sanitize_fragment(html);
        let heading = if self.include_title {
            format!("<header class=\"export-document-title\">{title}</header>")
        } else {
            String::new()
        };
        let (width, height) = if self.landscape {
            (self.page_height, self.page_width)
        } else {
            (self.page_width, self.page_height)
        };
        // The renderer supplies the bundled math rules and fonts as text. The
        // CSS escapes preserve their spelling without permitting an HTML tag.
        let stylesheet = stylesheet
            .unwrap_or_default()
            .replace('<', "\\3c ")
            .replace('\0', "");
        format!(
            r#"<!doctype html><html lang="{lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="{OUTPUT_CSP}"><title>{title}</title><style>
*{{box-sizing:border-box}}body{{margin:0;background:#fff;color:#262a27;font-family:Georgia,'Noto Serif SC',SimSun,serif;font-size:16px;line-height:1.85}}article{{max-width:780px;margin:48px auto;padding:0 28px}}h1,h2,h3,h4,h5,h6{{line-height:1.4;break-after:avoid}}h1{{font-size:34px;margin:0 0 28px}}h2{{font-size:25px;margin:36px 0 16px}}h3{{font-size:20px}}a{{color:#ad543b}}blockquote{{margin:20px 0;border-left:3px solid #ad543b;padding:0 20px;color:#666d66}}pre{{background:#f0f2ed;padding:18px;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px}}code{{font-family:'Cascadia Code',Consolas,monospace}}p code{{background:#f0f2ed;padding:2px 4px}}table{{border-collapse:collapse;width:100%;margin:24px 0}}td,th{{border:1px solid #d9ded8;padding:8px 12px}}th{{background:#f1f3ed;text-align:left}}img{{max-width:100%;height:auto}}hr{{border:0;border-top:1px solid #d9ded8;margin:30px 0}}ul[data-type=taskList]{{padding-left:0;list-style:none}}li[data-type=taskItem]{{display:flex;gap:9px;align-items:flex-start}}li[data-type=taskItem]>div{{flex:1}}li[data-type=taskItem] p{{margin:0}}.hljs-string{{color:#4d7452}}.hljs-keyword{{color:#946044}}.hljs-number{{color:#9d6149}}.export-document-title{{font:600 13px 'Segoe UI',sans-serif;color:#656963;border-bottom:1px solid #ddd;padding-bottom:14px;margin-bottom:24px}}
@page{{size:{width}mm {height}mm;margin:{margin}mm}}@media print{{article{{margin:0;padding:0;max-width:none}}body{{font-size:{font}pt;--inkstone-diagram-print-height:{diagram_height}mm}}pre,blockquote,tr,img{{break-inside:avoid}}h1{{font-size:{h1}pt}}h2{{font-size:{h2}pt}}}}
{stylesheet}</style></head><body><article>{heading}{content}</article></body></html>"#,
            margin = self.margin,
            font = self.font_size,
            diagram_height = height - 2.0 * self.margin - 10.0,
            h1 = (self.font_size * 2.2).round(),
            h2 = (self.font_size * 1.6).round()
        )
    }
}

#[derive(Default)]
pub struct OutputPages(Mutex<HashMap<String, Vec<u8>>>);

pub fn serve(context: UriSchemeContext<'_, Wry>, request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let label = context.webview_label();
    let pages = context.app_handle().state::<Host>();
    let page = if request.method() == tauri::http::Method::GET
        && request.uri().path() == format!("/{label}/document.html")
    {
        pages.output_pages.0.lock().unwrap().get(label).cloned()
    } else {
        None
    };
    let status = if page.is_some() { 200 } else { 404 };
    Response::builder()
        .status(status)
        .header("Content-Type", "text/html; charset=utf-8")
        .header("Content-Security-Policy", OUTPUT_CSP)
        .header("Cache-Control", "no-store")
        .header("X-Content-Type-Options", "nosniff")
        .body(page.unwrap_or_default())
        .expect("static output headers")
}

#[cfg(feature = "qa")]
impl OutputPages {
    pub fn count(&self) -> usize {
        self.0.lock().unwrap().len()
    }
}

struct OutputWindow {
    main: WebviewWindow,
    label: String,
}

impl Drop for OutputWindow {
    fn drop(&mut self) {
        let app = self.main.app_handle();
        app.state::<Host>()
            .output_pages
            .0
            .lock()
            .unwrap()
            .remove(&self.label);
        if let Some(window) = app.get_webview_window(&self.label) {
            let _ = window.destroy();
        }
    }
}

async fn render_window(
    main: &WebviewWindow,
    html: String,
) -> HostResult<(OutputWindow, WebviewWindow)> {
    let label = format!("output-{}", Uuid::new_v4().simple());
    let guard = OutputWindow {
        main: main.clone(),
        label: label.clone(),
    };
    let app = main.app_handle();
    app.state::<Host>()
        .output_pages
        .0
        .lock()
        .unwrap()
        .insert(label.clone(), html.into_bytes());
    let page = Url::parse(&format!(
        "https://{PROTOCOL}.localhost/{label}/document.html"
    ))
    .map_err(|e| e.to_string())?;
    let blank = Url::parse("about:blank").expect("static blank URL");
    let handle = app.clone();
    let navigation_page = page.clone();
    let (window, ready) = on_ui(app, move || {
        let host = handle.state::<Host>();
        let window = WebviewWindowBuilder::new(&handle, label, WebviewUrl::External(blank))
            .visible(false)
            .skip_taskbar(true)
            .inner_size(1024.0, 768.0)
            .use_https_scheme(true)
            .data_directory(host.browser_data.clone())
            .additional_browser_args(&host.browser_arguments)
            .incognito(true)
            .devtools(false)
            .drag_and_drop(false)
            .on_navigation(move |url| url.as_str() == "about:blank" || *url == navigation_page)
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_download(|_, _| false)
            .build()
            .map_err(|e| format!("无法创建导出窗口：{e}"))?;
        let profile = host.browser_data.clone();
        let (tx, ready) = oneshot::channel();
        let expected = page.clone();
        window
            .with_webview(move |view| {
                let mut sender = Some(tx);
                let result = (|| {
                    let allowed = expected.clone();
                    let core =
                        windows_host::configure_webview(&view, false, &profile, move |url| {
                            *url == allowed || matches!(url.scheme(), "about" | "data")
                        })?;
                    let mut token = 0;
                    let mut callback_sender = sender.take();
                    let expected_url = expected;
                    let callback =
                        NavigationCompletedEventHandler::create(Box::new(move |core, args| {
                            let (Some(core), Some(args)) = (core, args) else {
                                return Ok(());
                            };
                            let mut source = PWSTR::null();
                            unsafe {
                                core.Source(&mut source)?;
                            }
                            if take_pwstr(source) != expected_url.as_str() {
                                return Ok(());
                            }
                            let mut success = windows::core::BOOL(0);
                            unsafe {
                                args.IsSuccess(&mut success)?;
                            }
                            if let Some(sender) = callback_sender.take() {
                                let result = if success.as_bool() {
                                    Ok(())
                                } else {
                                    let mut status = COREWEBVIEW2_WEB_ERROR_STATUS(0);
                                    let _ = unsafe { args.WebErrorStatus(&mut status) };
                                    Err(format!("导出页面载入失败（WebView2 {}）。", status.0))
                                };
                                let _ = sender.send(result);
                            }
                            Ok(())
                        }));
                    unsafe { core.add_NavigationCompleted(&callback, &mut token) }
                        .map_err(|e| e.to_string())
                })();
                if let Err(error) = result {
                    if let Some(sender) = sender.take() {
                        let _ = sender.send(Err(error));
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        window.navigate(page).map_err(|e| e.to_string())?;
        Ok((window, ready))
    })
    .await?;
    receive(ready, "导出页面加载").await?;
    Ok((guard, window))
}

async fn receive<T>(receiver: oneshot::Receiver<HostResult<T>>, operation: &str) -> HostResult<T> {
    timeout(NATIVE_TIMEOUT, receiver)
        .await
        .map_err(|_| format!("{operation}超时。"))?
        .map_err(|_| format!("{operation}已中断。"))?
}

unsafe fn print_settings(
    view: &tauri::webview::PlatformWebview,
    layout: &Layout,
) -> windows::core::Result<ICoreWebView2PrintSettings> {
    let settings = view
        .environment()
        .cast::<ICoreWebView2Environment6>()?
        .CreatePrintSettings()?;
    settings.SetOrientation(if layout.landscape {
        COREWEBVIEW2_PRINT_ORIENTATION_LANDSCAPE
    } else {
        COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT
    })?;
    settings.SetPageWidth(layout.page_width / 25.4)?;
    settings.SetPageHeight(layout.page_height / 25.4)?;
    settings.SetMarginTop(0.0)?;
    settings.SetMarginBottom(0.0)?;
    settings.SetMarginLeft(0.0)?;
    settings.SetMarginRight(0.0)?;
    settings.SetShouldPrintBackgrounds(layout.background)?;
    settings.SetShouldPrintHeaderAndFooter(false)?;
    Ok(settings)
}

fn read_pdf(stream: IStream) -> HostResult<Vec<u8>> {
    let mut pdf = Vec::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let mut read = 0;
        unsafe {
            stream.Read(
                buffer.as_mut_ptr().cast(),
                buffer.len() as u32,
                Some(&mut read),
            )
        }
        .ok()
        .map_err(|e| format!("无法读取 PDF：{e}"))?;
        if read == 0 {
            break;
        }
        pdf.extend_from_slice(&buffer[..read as usize]);
    }
    if !pdf.starts_with(b"%PDF-") {
        return Err("WebView2 未返回有效 PDF。".into());
    }
    Ok(pdf)
}

async fn pdf(window: &WebviewWindow, layout: Layout) -> HostResult<Vec<u8>> {
    let (sender, receiver) = oneshot::channel();
    window
        .with_webview(move |view| {
            let result = unsafe {
                (|| -> windows::core::Result<_> {
                    let core = view
                        .controller()
                        .CoreWebView2()?
                        .cast::<ICoreWebView2_16>()?;
                    Ok((core, print_settings(&view, &layout)?))
                })()
            };
            let (core, settings) = match result {
                Ok(value) => value,
                Err(error) => {
                    let _ = sender.send(Err(format!("WebView2 无法初始化 PDF 导出：{error}")));
                    return;
                }
            };
            // Microsoft WebView2 ICoreWebView2_16::PrintToPdfStream completes on
            // the view thread and returns the generated PDF as an IStream.
            let sender = Arc::new(Mutex::new(Some(sender)));
            let completion = sender.clone();
            let callback =
                PrintToPdfStreamCompletedHandler::create(Box::new(move |status, stream| {
                    let result = status
                        .map_err(|e| format!("WebView2 导出 PDF 失败：{e}"))
                        .and_then(|_| stream.ok_or_else(|| "WebView2 没有返回 PDF 内容。".into()))
                        .and_then(read_pdf);
                    if let Some(sender) = completion.lock().unwrap().take() {
                        let _ = sender.send(result);
                    }
                    Ok(())
                }));
            if let Err(error) = unsafe { core.PrintToPdfStream(&settings, &callback) } {
                if let Some(sender) = sender.lock().unwrap().take() {
                    let _ = sender.send(Err(format!("无法调用 WebView2 PDF 接口：{error}")));
                }
            }
        })
        .map_err(|e| e.to_string())?;
    receive(receiver, "PDF 导出").await
}

struct PrintDialog(PRINTDLGEXW);
impl Drop for PrintDialog {
    fn drop(&mut self) {
        for handle in [self.0.hDevMode, self.0.hDevNames] {
            if !handle.is_invalid() {
                let _ = unsafe { GlobalFree(Some(handle)) };
            }
        }
    }
}

fn with_global<T, R>(handle: HGLOBAL, apply: impl FnOnce(*mut T, usize) -> R) -> Option<R> {
    let length = unsafe { GlobalSize(handle) };
    if length < std::mem::size_of::<T>() {
        return None;
    }
    let data = unsafe { GlobalLock(handle) }.cast::<T>();
    if data.is_null() {
        return None;
    }
    let result = apply(data, length);
    let _ = unsafe { GlobalUnlock(handle) };
    Some(result)
}

struct Printer {
    name: Vec<u16>,
    copies: i32,
    page_ranges: Vec<u16>,
    collation: Option<COREWEBVIEW2_PRINT_COLLATION>,
    duplex: Option<COREWEBVIEW2_PRINT_DUPLEX>,
}

fn choose_printer(
    window: &WebviewWindow,
    mut layout: Layout,
) -> HostResult<Option<(Layout, Printer)>> {
    let mut page_ranges = [PRINTPAGERANGE::default(); 32];
    let mut dialog = PrintDialog(PRINTDLGEXW {
        lStructSize: std::mem::size_of::<PRINTDLGEXW>() as u32,
        hwndOwner: window.hwnd().map_err(|e| e.to_string())?,
        nStartPage: START_PAGE_GENERAL,
        Flags: PD_RETURNDEFAULT,
        nMinPage: 1,
        nMaxPage: 9999,
        nCopies: 1,
        // PrintDlgExW validates the page range buffer even with PD_RETURNDEFAULT.
        nMaxPageRanges: page_ranges.len() as u32,
        lpPageRanges: page_ranges.as_mut_ptr(),
        ..Default::default()
    });
    unsafe { PrintDlgExW(&mut dialog.0) }.map_err(|e| format!("无法获取 Windows 打印机：{e}"))?;
    with_global::<DEVMODEW, _>(dialog.0.hDevMode, |mode, _| unsafe {
        (*mode).dmFields |= DM_ORIENTATION | DM_PAPERSIZE;
        (*mode).dmFields &= !(DM_PAPERWIDTH | DM_PAPERLENGTH);
        (*mode).Anonymous1.Anonymous1.dmOrientation = if layout.landscape { 2 } else { 1 };
        (*mode).Anonymous1.Anonymous1.dmPaperSize = match layout.page_width {
            148.0 => DMPAPER_A5 as i16,
            215.9 => DMPAPER_LETTER as i16,
            _ => DMPAPER_A4 as i16,
        };
    });
    dialog.0.Flags = PD_NOSELECTION
        | PD_NOCURRENTPAGE
        | PD_DISABLEPRINTTOFILE
        | PD_HIDEPRINTTOFILE
        | PD_USEDEVMODECOPIESANDCOLLATE;
    unsafe { PrintDlgExW(&mut dialog.0) }
        .map_err(|e| format!("无法打开 Windows 打印对话框：{e}"))?;
    if dialog.0.dwResultAction != PD_RESULT_PRINT {
        return Ok(None);
    }
    let name = with_global::<DEVNAMES, _>(dialog.0.hDevNames, |names, size| unsafe {
        let data = std::slice::from_raw_parts(names.cast::<u16>(), size / 2);
        let tail = data.get((*names).wDeviceOffset as usize..)?;
        let end = tail.iter().position(|unit| *unit == 0)?;
        (end > 0).then(|| tail[..=end].to_vec())
    })
    .flatten()
    .ok_or("Windows 没有返回打印机名称。")?;
    let ranges = if dialog.0.Flags.contains(PD_PAGENUMS) {
        page_ranges
            .iter()
            .take(dialog.0.nPageRanges as usize)
            .map(|range| format!("{}-{}", range.nFromPage, range.nToPage))
            .collect::<Vec<_>>()
            .join(",")
    } else {
        String::new()
    };
    let mut printer = Printer {
        name,
        copies: dialog.0.nCopies.max(1) as i32,
        page_ranges: dialogs::wide(OsStr::new(&ranges)),
        collation: None,
        duplex: None,
    };
    with_global::<DEVMODEW, _>(dialog.0.hDevMode, |mode, _| unsafe {
        let mode = &*mode;
        let fields = mode.Anonymous1.Anonymous1;
        if mode.dmFields.contains(DM_COPIES) {
            printer.copies = i32::from(fields.dmCopies.max(1));
        }
        if mode.dmFields.contains(DM_ORIENTATION) {
            layout.landscape = fields.dmOrientation == DMORIENT_LANDSCAPE as i16;
        }
        if mode.dmFields.contains(DM_PAPERWIDTH | DM_PAPERLENGTH)
            && fields.dmPaperWidth > 0
            && fields.dmPaperLength > 0
        {
            layout.page_width = f64::from(fields.dmPaperWidth) / 10.0;
            layout.page_height = f64::from(fields.dmPaperLength) / 10.0;
        } else if mode.dmFields.contains(DM_PAPERSIZE) {
            match fields.dmPaperSize as u32 {
                DMPAPER_A4 => {
                    layout.page_width = 210.0;
                    layout.page_height = 297.0;
                }
                DMPAPER_A5 => {
                    layout.page_width = 148.0;
                    layout.page_height = 210.0;
                }
                DMPAPER_LETTER => {
                    layout.page_width = 215.9;
                    layout.page_height = 279.4;
                }
                _ => {}
            }
        }
        if mode.dmFields.contains(DM_COLLATE) {
            printer.collation = Some(if mode.dmCollate == DMCOLLATE_TRUE {
                COREWEBVIEW2_PRINT_COLLATION_COLLATED
            } else {
                COREWEBVIEW2_PRINT_COLLATION_UNCOLLATED
            });
        }
        if mode.dmFields.contains(DM_DUPLEX) {
            printer.duplex = Some(match mode.dmDuplex {
                DMDUP_HORIZONTAL => COREWEBVIEW2_PRINT_DUPLEX_TWO_SIDED_SHORT_EDGE,
                DMDUP_VERTICAL => COREWEBVIEW2_PRINT_DUPLEX_TWO_SIDED_LONG_EDGE,
                _ => COREWEBVIEW2_PRINT_DUPLEX_ONE_SIDED,
            });
        }
    });
    Ok(Some((layout, printer)))
}

async fn print(window: &WebviewWindow, layout: Layout, printer: Printer) -> HostResult<()> {
    let (sender, receiver) = oneshot::channel();
    window
        .with_webview(move |view| {
            let result = unsafe {
                (|| -> windows::core::Result<_> {
                    let core = view
                        .controller()
                        .CoreWebView2()?
                        .cast::<ICoreWebView2_16>()?;
                    let settings = print_settings(&view, &layout)?;
                    let options = settings.cast::<ICoreWebView2PrintSettings2>()?;
                    options.SetPrinterName(PCWSTR(printer.name.as_ptr()))?;
                    options.SetCopies(printer.copies)?;
                    if printer.page_ranges.len() > 1 {
                        options.SetPageRanges(PCWSTR(printer.page_ranges.as_ptr()))?;
                    }
                    if let Some(collation) = printer.collation {
                        options.SetCollation(collation)?;
                    }
                    if let Some(duplex) = printer.duplex {
                        options.SetDuplex(duplex)?;
                    }
                    Ok((core, settings))
                })()
            };
            let (core, settings) = match result {
                Ok(value) => value,
                Err(error) => {
                    let _ = sender.send(Err(format!("WebView2 无法初始化打印：{error}")));
                    return;
                }
            };
            let sender = Arc::new(Mutex::new(Some(sender)));
            let completion = sender.clone();
            let callback =
                PrintCompletedHandler::create(Box::new(move |status, printer_status| {
                    let result = status
                        .map_err(|e| format!("WebView2 打印失败：{e}"))
                        .and_then(|_| match printer_status {
                            COREWEBVIEW2_PRINT_STATUS_SUCCEEDED => Ok(()),
                            COREWEBVIEW2_PRINT_STATUS_PRINTER_UNAVAILABLE => {
                                Err("所选打印机不可用。".into())
                            }
                            _ => Err(format!("打印未完成（WebView2 {}）。", printer_status.0)),
                        });
                    if let Some(sender) = completion.lock().unwrap().take() {
                        let _ = sender.send(result);
                    }
                    Ok(())
                }));
            if let Err(error) = unsafe { core.Print(&settings, &callback) } {
                if let Some(sender) = sender.lock().unwrap().take() {
                    let _ = sender.send(Err(format!("无法调用 WebView2 打印接口：{error}")));
                }
            }
        })
        .map_err(|e| e.to_string())?;
    receive(receiver, "打印").await
}

fn save_output(path: &Path, extension: &str, bytes: &[u8]) -> HostResult<()> {
    if !path.is_absolute()
        || !path
            .extension()
            .and_then(OsStr::to_str)
            .is_some_and(|ext| ext.eq_ignore_ascii_case(extension))
        || path
            .file_name()
            .is_some_and(|name| name.to_string_lossy().contains(':'))
    {
        return Err(format!("请选择 .{extension} 导出文件。"));
    }
    windows_host::check_no_reparse(path)?;
    let parent = path.parent().ok_or("无法定位导出目录。")?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(parent).map_err(|e| format!("创建导出文件失败：{e}"))?;
    temporary
        .write_all(bytes)
        .and_then(|_| temporary.as_file().sync_all())
        .map_err(|e| format!("写入导出文件失败：{e}"))?;
    windows_host::check_no_reparse(path)?;
    temporary
        .persist(path)
        .map_err(|e| format!("保存导出文件失败：{}", e.error))?;
    Ok(())
}

pub async fn run(
    window: &WebviewWindow,
    input: ExportInput,
    root: PathBuf,
    preferences: Value,
) -> HostResult<Option<ExportOutput>> {
    if input.title.encode_utf16().count() > 300
        || input.html.len() > MAX_HTML
        || input
            .stylesheet
            .as_ref()
            .is_some_and(|css| css.len() > MAX_STYLESHEET)
    {
        return Err("导出内容无效或超过大小限制。".into());
    }
    let safe_name: String = input
        .title
        .chars()
        .map(|character| {
            if character.is_control() || "<>:\"/\\|?*".contains(character) {
                '_'
            } else {
                character
            }
        })
        .collect();
    let safe_name = safe_name.trim_matches(['.', ' ']);
    let safe_name = if safe_name.is_empty() {
        "文稿"
    } else {
        safe_name
    };
    let layout = Layout::new(&preferences);
    let (layout, destination, printer) = match input.format {
        Format::Print => {
            #[cfg(feature = "qa")]
            if crate::qa::print_cancelled(window)? {
                return Ok(None);
            }
            let handle = window.clone();
            let Some((layout, printer)) =
                on_ui(window.app_handle(), move || choose_printer(&handle, layout)).await?
            else {
                return Ok(None);
            };
            (layout, None, Some(printer))
        }
        Format::Html | Format::Pdf => {
            let (kind, extension) = match input.format {
                Format::Html => (FileDialog::ExportHtml, "html"),
                _ => (FileDialog::ExportPdf, "pdf"),
            };
            let Some(path) =
                dialogs::select(window, kind, root, Some(format!("{safe_name}.{extension}")))
                    .await?
            else {
                return Ok(None);
            };
            (layout, Some((path, extension)), None)
        }
    };
    let html = blocking({
        let layout = layout.clone();
        move || {
            Ok(layout.document(
                &input.title,
                &input.html,
                input.stylesheet.as_deref(),
                input.lang.as_deref(),
            ))
        }
    })
    .await?;
    if let Some(printer) = printer {
        let (_session, output) = render_window(window, html).await?;
        print(&output, layout, printer).await?;
        return Ok(Some(ExportOutput {
            path: "打印机".into(),
        }));
    }
    let (path, extension) = destination.ok_or("缺少导出保存路径。")?;
    let bytes = if extension == "html" {
        html.into_bytes()
    } else {
        let (_session, output) = render_window(window, html).await?;
        pdf(&output, layout).await?
    };
    let output = path.to_string_lossy().into_owned();
    blocking({
        let path = path.clone();
        move || save_output(&path, extension, &bytes)
    })
    .await?;
    if pref(&preferences, "exportOpenAfter") {
        #[cfg(feature = "qa")]
        if crate::qa::active(window) {
            return Ok(Some(ExportOutput { path: output }));
        }
        if let Err(error) = on_ui(window.app_handle(), move || {
            windows_host::open_export(&path)
        })
        .await
        {
            eprintln!("导出已保存，打开输出文件失败：{error}");
        }
    }
    Ok(Some(ExportOutput { path: output }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_math_tables_and_offline_diagrams_while_sanitizing_html() {
        let html = sanitize_fragment(
            r#"<table><tr><td>中文</td></tr></table><span class="katex" style="height:.5em;background:url(https://example.com)"><math><mfrac><mi>x</mi><mn>2</mn></mfrac></math><svg viewBox="0 0 10 10"><path d="M0 0 L1 1" /></svg></span><img src="data:image/svg+xml;base64,YQ==" onerror="bad()"><img src="https://example.com/a.png"><script>bad()</script><a href="data:text/html,hi">link</a><input type="text" checked>"#,
        );
        for kept in [
            "中文",
            "<mfrac>",
            "<svg",
            "viewBox",
            "height:.5em",
            "data:image/svg+xml;base64,YQ==",
            "type=\"checkbox\"",
        ] {
            assert!(html.contains(kept), "missing {kept} in {html}");
        }
        for forbidden in ["example.com", "onerror", "bad()", "data:text/html"] {
            assert!(!html.contains(forbidden), "{html}");
        }
    }
}
