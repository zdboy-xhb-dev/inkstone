//! The sole live text HWND. Host owns the top-level window, its DWM cloak,
//! clipping WebView siblings, activation, and the final presentation receipt.
use super::{
    events::Signals,
    text::{self, Selection, CONTROL_LIMIT},
    BodyRect,
};
use std::{mem::size_of, rc::Rc, sync::OnceLock};
use windows::{
    core::{w, Interface, PCWSTR},
    Win32::{
        Foundation::{COLORREF, HWND, LPARAM, POINT, RECT, WPARAM},
        Graphics::{
            Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
            Gdi::*,
        },
        System::{
            LibraryLoader::{LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32},
            Threading::GetCurrentThreadId,
        },
        UI::{
            Controls::{
                RichEdit::*, EM_EMPTYUNDOBUFFER, EM_GETFIRSTVISIBLELINE, EM_GETLINECOUNT,
                EM_LINEINDEX, EM_LINESCROLL, EM_SETMODIFY, EM_SETREADONLY,
            },
            HiDpi::GetDpiForWindow,
            Input::KeyboardAndMouse::{EnableWindow, GetFocus, SetFocus},
            WindowsAndMessaging::*,
        },
    },
};

fn error(e: windows::core::Error) -> String {
    e.to_string()
}

#[derive(Clone)]
pub(super) struct Style {
    pub face: String,
    pub size: u32,
    pub line: u32,
    pub tabs: u32,
    pub wrap: bool,
}

impl Default for Style {
    fn default() -> Self {
        Self {
            face: "Cascadia Code".into(),
            size: 14,
            line: 25,
            tabs: 2,
            wrap: true,
        }
    }
}

pub(super) struct Control {
    pub hwnd: HWND,
    parent: HWND,
    pub signals: Rc<Signals>,
    pub rect: BodyRect,
    pub dpi: u32,
    pub style: Style,
    pub font_metrics: String,
    pub background: u32,
    pub foreground: u32,
    font: HFONT,
}

impl Drop for Control {
    fn drop(&mut self) {
        unsafe {
            if self.signals.alive.get() {
                let _ = DestroyWindow(self.hwnd);
            }
            if !self.font.is_invalid() {
                let _ = DeleteObject(self.font.into());
            }
        }
    }
}

pub(super) struct Freeze(ITextDocument);
impl Drop for Freeze {
    fn drop(&mut self) {
        unsafe {
            let _ = self.0.Unfreeze();
        }
    }
}

fn validate(parent: HWND, rect: &BodyRect) -> Result<(), String> {
    let mut client = RECT::default();
    unsafe {
        if GetWindowThreadProcessId(parent, None) != GetCurrentThreadId() {
            return Err("native text must run on the parent UI thread".into());
        }
        GetClientRect(parent, &mut client).map_err(error)?;
    }
    if rect.x < 0
        || rect.y < 0
        || rect.width < 48
        || rect.height < 48
        || rect.width as i64 + rect.x as i64 > client.right as i64
        || rect.height as i64 + rect.y as i64 > client.bottom as i64
        || rect.width as u64 * rect.height as u64 > 32 * 1024 * 1024
    {
        return Err("invalid native body rectangle".into());
    }
    Ok(())
}

impl Control {
    pub(super) fn new(parent: HWND, rect: BodyRect, dark: bool) -> Result<Self, String> {
        validate(parent, &rect)?;
        // This process-wide class must remain registered while any control is
        // alive, including during re-entrant destruction of a parent window.
        static RICH_EDIT: OnceLock<Result<(), String>> = OnceLock::new();
        RICH_EDIT
            .get_or_init(|| unsafe {
                LoadLibraryExW(w!("msftedit.dll"), None, LOAD_LIBRARY_SEARCH_SYSTEM32)
                    .map(|_| ())
                    .map_err(error)
            })
            .clone()?;
        let style = WS_CHILD
            | WS_CLIPSIBLINGS
            | WS_TABSTOP
            | WINDOW_STYLE(
                (ES_MULTILINE | ES_AUTOVSCROLL | ES_WANTRETURN | ES_NOHIDESEL | ES_READONLY) as u32
                    | ES_NOOLEDRAGDROP,
            );
        let hwnd = unsafe {
            CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                MSFTEDIT_CLASS,
                w!(""),
                style,
                rect.x,
                rect.y,
                rect.width as i32,
                rect.height as i32,
                Some(parent),
                None,
                None,
                None,
            )
        }
        .map_err(error)?;
        let signals = Rc::new(Signals::default());
        if let Err(e) = signals.attach(hwnd) {
            unsafe {
                let _ = DestroyWindow(hwnd);
            }
            return Err(e);
        }
        let control = Self {
            hwnd,
            parent,
            rect,
            signals,
            dpi: 0,
            font: HFONT::default(),
            style: Style::default(),
            font_metrics: String::new(),
            background: if dark { 0x222420 } else { 0xf9fcfd },
            foreground: if dark { 0xdce5e4 } else { 0x2a2b29 },
        };
        if control.send(EM_SETTEXTMODE, TM_PLAINTEXT.0 as usize, 0) != 0
            || control.send(EM_GETTEXTMODE, 0, 0) & TM_PLAINTEXT.0 as isize == 0
        {
            return Err("Rich Edit plain text mode unavailable".into());
        }
        control.send(EM_EXLIMITTEXT, 0, CONTROL_LIMIT as isize);
        control.send(EM_SETUNDOLIMIT, 0, 0);
        control.send(EM_SETBKGNDCOLOR, 0, control.background as isize);
        control.read_only(true)?;
        unsafe {
            control.tom()?.GetSelection().map_err(error)?;
        }
        Ok(control)
    }

    pub(super) fn live(&self) -> Result<(), String> {
        if !self.signals.alive.get() {
            return Err("native text window closed".into());
        }
        Ok(())
    }

    fn send(&self, msg: u32, wp: usize, lp: isize) -> isize {
        if !self.signals.alive.get() {
            return 0;
        }
        unsafe { SendMessageW(self.hwnd, msg, Some(WPARAM(wp)), Some(LPARAM(lp))).0 }
    }

    pub(super) fn tom(&self) -> Result<ITextDocument, String> {
        let mut ole: Option<IRichEditOle> = None;
        if self.send(
            EM_GETOLEINTERFACE,
            0,
            (&mut ole as *mut Option<IRichEditOle>) as isize,
        ) == 0
        {
            return Err("Rich Edit text object model unavailable".into());
        }
        ole.ok_or("missing Rich Edit object")?.cast().map_err(error)
    }

    pub(super) fn freeze(&self) -> Result<Freeze, String> {
        let doc = self.tom()?;
        unsafe {
            doc.Freeze().map_err(error)?;
        }
        Ok(Freeze(doc))
    }

    pub(super) fn set_font(&mut self) -> Result<(), String> {
        self.live()?;
        let dpi = unsafe { GetDpiForWindow(self.hwnd) };
        let style = &self.style;
        if !(48..=960).contains(&dpi)
            || !(10..=72).contains(&style.size)
            || style.line < style.size
            || style.line > 180
            || !matches!(style.tabs, 2 | 4 | 8)
            || style.face.contains('\0')
            || !(1..32).contains(&style.face.encode_utf16().count())
        {
            return Err("unsupported native text metrics".into());
        }
        let face: Vec<_> = style.face.encode_utf16().chain([0]).collect();
        let size = ((style.size * dpi + 48) / 96) as i32;
        let font = unsafe {
            CreateFontW(
                -size,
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
                DEFAULT_PITCH.0 as u32 | FF_DONTCARE.0 as u32,
                PCWSTR(face.as_ptr()),
            )
        };
        if font.is_invalid() {
            return Err("native font unavailable".into());
        }
        let old = std::mem::replace(&mut self.font, font);
        self.send(WM_SETFONT, font.0 as usize, 0);
        let mut actual = [0; 32];
        let mut tm = TEXTMETRICW::default();
        let ok = unsafe {
            if !old.is_invalid() {
                let _ = DeleteObject(old.into());
            }
            let dc = GetDC(Some(self.hwnd));
            if dc.is_invalid() {
                return Err("missing Rich Edit device context".into());
            }
            let saved = SelectObject(dc, font.into());
            let ok = !saved.is_invalid()
                && GetTextMetricsW(dc, &mut tm).as_bool()
                && GetTextFaceW(dc, Some(&mut actual)) > 0;
            if !saved.is_invalid() {
                SelectObject(dc, saved);
            }
            ReleaseDC(Some(self.hwnd), dc);
            ok
        };
        if !ok || tm.tmAveCharWidth <= 0 {
            return Err("cannot measure native font".into());
        }
        self.dpi = dpi;
        self.font_metrics = format!(
            "{:?}/{}/{}/{}/{}",
            actual, tm.tmHeight, tm.tmAscent, tm.tmDescent, tm.tmAveCharWidth
        );
        let fmt = CHARFORMATW {
            cbSize: size_of::<CHARFORMATW>() as u32,
            dwMask: CFM_MASK(CFM_COLOR.0 | CFM_FACE.0 | CFM_SIZE.0),
            crTextColor: COLORREF(self.foreground),
            szFaceName: actual,
            yHeight: style.size as i32 * 15,
            ..Default::default()
        };
        let mut paragraph = PARAFORMAT2::default();
        paragraph.Base.cbSize = size_of::<PARAFORMAT2>() as u32;
        paragraph.Base.dwMask = PARAFORMAT_MASK(PFM_LINESPACING.0 | PFM_TABSTOPS.0);
        paragraph.bLineSpacingRule = 4; // exact twips
        paragraph.dyLineSpacing = style.line as i32 * 15;
        paragraph.Base.cTabCount = 1;
        let tab = (tm.tmAveCharWidth as u32 * style.tabs * 1440 + dpi / 2) / dpi;
        paragraph.Base.rgxTabs[0] = 0x8000_0000 | tab;
        if self.send(
            EM_SETCHARFORMAT,
            SCF_ALL as usize,
            (&fmt as *const CHARFORMATW) as isize,
        ) == 0
        {
            return Err("Rich Edit rejected EM_SETCHARFORMAT".into());
        }
        // TM_PLAINTEXT has one default paragraph style. Applying formatting
        // to the selection fails even if the read-only flag is cleared.
        let applied = self.send(
            EM_SETPARAFORMAT,
            SPF_SETDEFAULT as usize,
            (&paragraph as *const PARAFORMAT2) as isize,
        );
        let mut actual = PARAFORMAT2::default();
        actual.Base.cbSize = size_of::<PARAFORMAT2>() as u32;
        self.send(
            EM_GETPARAFORMAT,
            SPF_SETDEFAULT as usize,
            (&mut actual as *mut PARAFORMAT2) as isize,
        );
        if applied == 0
            || actual.dyLineSpacing != paragraph.dyLineSpacing
            || actual.bLineSpacingRule != paragraph.bLineSpacingRule
            || actual.Base.cTabCount != 1
            || actual.Base.rgxTabs[0] != paragraph.Base.rgxTabs[0]
        {
            return Err("Rich Edit did not apply default paragraph spacing or tabs".into());
        }
        if !style.wrap && self.send(EM_SETTARGETDEVICE, 0, 1) == 0 {
            return Err("unwrapped source unavailable".into());
        }
        Ok(())
    }

    pub(super) fn set_theme(&mut self, dark: bool) -> Result<(), String> {
        let (background, foreground) = if dark {
            (0x222420, 0xdce5e4)
        } else {
            (0xf9fcfd, 0x2a2b29)
        };
        self.live()?;
        if (self.background, self.foreground) == (background, foreground) {
            return Ok(());
        }
        // Do not reload the control, move the selection or change any metrics.
        // Freeze both changes together so a light foreground never flashes on
        // the old light background (and vice versa).
        {
            let _freeze = self.freeze()?;
            let fmt = CHARFORMATW {
                cbSize: size_of::<CHARFORMATW>() as u32,
                dwMask: CFM_MASK(CFM_COLOR.0),
                crTextColor: COLORREF(foreground),
                ..Default::default()
            };
            if self.send(
                EM_SETCHARFORMAT,
                SCF_ALL as usize,
                (&fmt as *const CHARFORMATW) as isize,
            ) == 0
            {
                return Err("Rich Edit did not apply text color".into());
            }
            self.send(EM_SETBKGNDCOLOR, 0, background as isize);
            self.background = background;
            self.foreground = foreground;
        }
        self.paint()
    }

    pub(super) fn read_only(&self, read_only: bool) -> Result<(), String> {
        self.live()?;
        if self.send(EM_SETREADONLY, read_only as usize, 0) == 0
            || (self.send(EM_GETOPTIONS, 0, 0) as u32 & ECO_READONLY != 0) != read_only
        {
            return Err("Rich Edit did not accept read-only state".into());
        }
        self.signals.editable.set(!read_only);
        Ok(())
    }

    pub(super) fn load(&self, text: &str) -> Result<(), String> {
        let z = text::to_control(text);
        self.signals.writing(|| {
            if self.send(WM_SETTEXT, 0, z.as_ptr() as isize) == 0 || self.text()? != text {
                return Err("Rich Edit changed or truncated page text".into());
            }
            self.send(EM_EMPTYUNDOBUFFER, 0, 0);
            self.send(EM_SETMODIFY, 0, 0);
            Ok(())
        })
    }

    pub(super) fn text(&self) -> Result<String, String> {
        self.live()?;
        let length = GETTEXTLENGTHEX {
            flags: GETTEXTLENGTHEX_FLAGS(GTL_PRECISE.0 | GTL_NUMCHARS.0),
            codepage: 1200,
        };
        let n = self.send(
            EM_GETTEXTLENGTHEX,
            (&length as *const GETTEXTLENGTHEX) as usize,
            0,
        ) as usize;
        if n > CONTROL_LIMIT {
            return Err("invalid Rich Edit length".into());
        }
        let mut buf = vec![0u16; n + 2];
        let get = GETTEXTEX {
            cb: (buf.len() * 2) as u32,
            flags: GT_RAWTEXT,
            codepage: 1200,
            ..Default::default()
        };
        let count = self.send(
            EM_GETTEXTEX,
            (&get as *const GETTEXTEX) as usize,
            buf.as_mut_ptr() as isize,
        );
        if count != n as isize {
            return Err("incomplete Rich Edit readback".into());
        }
        self.live()?;
        text::from_control(&buf[..n])
    }

    pub(super) fn selection(&self, base: u64, length: u64) -> Result<Selection, String> {
        let selection = unsafe { self.tom()?.GetSelection().map_err(error)? };
        let (start, end, reversed) = unsafe {
            (
                selection.GetStart().map_err(error)?,
                selection.GetEnd().map_err(error)?,
                selection.GetFlags().map_err(error)? & tomSelStartActive.0 != 0,
            )
        };
        if start < 0 || end < start || end as u64 > length + 1 {
            return Err("invalid Rich Edit selection".into());
        }
        // TOM may include its implicit, non-document final paragraph mark.
        let lo = base + (start as u64).min(length);
        let hi = base + (end as u64).min(length);
        Ok(if reversed {
            Selection {
                anchor: hi,
                head: lo,
            }
        } else {
            Selection {
                anchor: lo,
                head: hi,
            }
        })
    }

    pub(super) fn select(&self, page: &text::Page, target: Selection) -> Result<(), String> {
        let anchor = page.local(target.anchor)? as i32;
        let head = page.local(target.head)? as i32;
        unsafe {
            let selection = self.tom()?.GetSelection().map_err(error)?;
            // TOM takes the active end first. Do not lose a backwards selection
            // on implementations that keep direction separately in GetFlags.
            selection.SetRange(head, anchor).map_err(error)?;
            let actual = selection.GetFlags().map_err(error)?;
            let flags = actual & !tomSelStartActive.0;
            if anchor != head && (actual != flags) != (head < anchor) {
                selection
                    .SetFlags(if head < anchor {
                        flags | tomSelStartActive.0
                    } else {
                        flags
                    })
                    .map_err(error)?;
            }
        }
        if self.selection(page.start, page.length)? != target {
            return Err("selection direction changed".into());
        }
        Ok(())
    }

    // EM_POSFROMCHAR reports the end of the preceding line for the empty
    // paragraph following a final CR. TOM locates the actual insertion point.
    pub(super) fn text_point(&self, at: u64, edge: TEXT_ALIGN_OPTIONS) -> Result<POINT, String> {
        let cp = i32::try_from(at).map_err(|_| "native text position out of range")?;
        let mut point = POINT {
            x: i32::MIN,
            y: i32::MIN,
        };
        let flags =
            tomConstants(tomStart.0 | tomAllowOffClient.0 | tomClientCoord.0 | edge.0 as i32);
        unsafe {
            let range = self.tom()?.Range(cp, cp).map_err(error)?;
            if range.GetStart().map_err(error)? != cp {
                return Err("native text position was clamped".into());
            }
            range
                .GetPoint(flags, &mut point.x, &mut point.y)
                .map_err(error)?;
        }
        if point.x == i32::MIN || point.y == i32::MIN {
            return Err("no native character position".into());
        }
        Ok(point)
    }

    pub(super) fn position(&self, at: u64) -> Result<POINT, String> {
        self.text_point(at, TA_TOP)
    }

    pub(super) fn first(&self) -> isize {
        self.send(EM_GETFIRSTVISIBLELINE, 0, 0)
    }
    pub(super) fn count(&self) -> isize {
        self.send(EM_GETLINECOUNT, 0, 0)
    }
    pub(super) fn index(&self, line: isize) -> Result<u64, String> {
        u64::try_from(self.send(EM_LINEINDEX, line as usize, 0))
            .map_err(|_| "invalid native line".into())
    }
    pub(super) fn scroll(&self) -> POINT {
        let mut point = POINT::default();
        self.send(EM_GETSCROLLPOS, 0, (&mut point as *mut POINT) as isize);
        point
    }
    pub(super) fn align(&self, at: u64, y: i32) -> Result<(), String> {
        let last = self.count() - 1;
        let line = if last >= 0 && self.index(last)? == at {
            last
        } else {
            self.send(EM_EXLINEFROMCHAR, 0, at as isize)
        };
        if line < 0 || line > last {
            return Err("missing native anchor line".into());
        }
        let delta = line - self.first();
        if delta != 0 {
            self.send(EM_LINESCROLL, 0, delta);
        }
        let remaining = self.position(at)?.y.saturating_sub(y);
        if remaining != 0 {
            let mut point = self.scroll();
            point.y = point.y.saturating_add(remaining).max(0);
            self.send(EM_SETSCROLLPOS, 0, (&point as *const POINT) as isize);
        }
        self.live()
    }

    pub(super) fn show_cloaked(&self) -> Result<(), String> {
        self.live()?;
        let mut cloaked = 0u32;
        unsafe {
            DwmGetWindowAttribute(
                self.parent,
                DWMWA_CLOAKED,
                (&mut cloaked as *mut u32).cast(),
                4,
            )
            .map_err(error)?;
            if cloaked & 1 == 0
                || GetWindowLongW(self.parent, GWL_STYLE) as u32 & WS_CLIPCHILDREN.0 == 0
            {
                return Err(
                    "main window must be cloaked and clip children before native paint".into(),
                );
            }
            let _ = ShowWindow(self.hwnd, SW_SHOWNOACTIVATE);
        }
        self.live()
    }

    pub(super) fn resize(&mut self, rect: BodyRect) -> Result<(), String> {
        self.live()?;
        validate(self.parent, &rect)?;
        unsafe {
            SetWindowPos(
                self.hwnd,
                None,
                rect.x,
                rect.y,
                rect.width as i32,
                rect.height as i32,
                SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOREDRAW,
            )
            .map_err(error)?;
        }
        self.rect = rect;
        if self.dpi != unsafe { GetDpiForWindow(self.hwnd) } {
            self.set_font()?;
        }
        Ok(())
    }

    pub(super) fn focused(&self) -> bool {
        self.signals.alive.get() && unsafe { GetFocus() == self.hwnd }
    }
    pub(super) fn focus(&self) -> Result<(), String> {
        self.live()?;
        if self.signals.modal.get() || unsafe { GetForegroundWindow() } != self.parent {
            return Err("native focus not available".into());
        }
        unsafe {
            let _ = SetFocus(Some(self.hwnd));
        }
        if !self.focused() {
            return Err("native focus not accepted".into());
        }
        Ok(())
    }
    pub(super) fn modal(&self, enabled: bool) -> Result<(), String> {
        self.live()?;
        self.signals.modal.set(enabled);
        unsafe {
            let _ = EnableWindow(self.hwnd, !enabled);
        }
        self.live()
    }
    pub(super) fn clipboard(&self, cut: bool) {
        self.send(if cut { WM_CUT } else { WM_COPY }, 0, 0);
    }
}
