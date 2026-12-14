//! A child-window subclass never borrows NativeBody. Only the posted drain may
//! call the host. This also lets the host synchronously drain before any save.
use std::{
    cell::{Cell, OnceCell, RefCell},
    collections::VecDeque,
    rc::Rc,
};
use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
    UI::{
        Controls::{
            RichEdit::{CHARRANGE, EM_EXGETSEL, EM_REDO, EM_SETTEXTEX},
            EM_GETFIRSTVISIBLELINE, EM_LINESCROLL, EM_REPLACESEL, EM_UNDO,
        },
        Input::KeyboardAndMouse::{GetKeyState, VK_CONTROL, VK_MENU, VK_SHIFT},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::*,
    },
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NativeEvent {
    /// Drain changes and view. Coalescing does not change save semantics.
    Update,
    /// Dispatch once through the same host route as a menu command.
    Shortcut(&'static str),
    /// Continue reading from the adjacent page if the edge is still current.
    Boundary(i8),
}

const DRAIN: u32 = WM_APP + 0x5d5;
const CHILD_ID: usize = 0x696e6b;

#[derive(Default)]
pub(super) struct Signals {
    pub alive: Cell<bool>,
    pub composing: Cell<bool>,
    pub editable: Cell<bool>,
    pub reading: Cell<bool>,
    pub arrow_step: Cell<u32>,
    pub line_dip: Cell<u32>,
    pub modal: Cell<bool>,
    pub failed_restore: Cell<bool>,
    pub generation: Cell<u32>,
    pub paint: Cell<u64>,
    pub internal: Cell<bool>,
    queue: RefCell<VecDeque<NativeEvent>>,
    dispatch: OnceCell<Box<dyn Fn(u32, NativeEvent)>>,
    posted: Cell<bool>,
}

impl Signals {
    pub(super) fn attach(self: &Rc<Self>, hwnd: HWND) -> Result<(), String> {
        let raw = Rc::into_raw(self.clone());
        if !unsafe { SetWindowSubclass(hwnd, Some(subclass), CHILD_ID, raw as usize) }.as_bool() {
            unsafe { drop(Rc::from_raw(raw)) };
            return Err("cannot subclass native text window".into());
        }
        self.alive.set(true);
        Ok(())
    }

    pub(super) fn connect(
        &self,
        dispatch: impl Fn(u32, NativeEvent) + 'static,
    ) -> Result<(), String> {
        self.dispatch
            .set(Box::new(dispatch))
            .map_err(|_| "native dispatch already installed".into())
    }

    pub(super) fn connected(&self) -> bool {
        self.dispatch.get().is_some()
    }

    pub(super) fn post(&self, hwnd: HWND, event: NativeEvent) {
        if !self.connected() || !self.alive.get() || self.internal.get() {
            return;
        }
        {
            let mut queue = self.queue.borrow_mut();
            if queue.back() != Some(&event) || !matches!(event, NativeEvent::Update) {
                queue.push_back(event);
            }
        }
        if !self.posted.replace(true)
            && unsafe { PostMessageW(Some(hwnd), DRAIN, WPARAM(0), LPARAM(0)) }.is_err()
        {
            self.posted.set(false);
        }
    }

    /// Mark only explicit, validated control writes. Do not toggle visibility
    /// via WM_SETREDRAW, which changes WS_VISIBLE on default windows.
    pub(super) fn writing<T>(&self, action: impl FnOnce() -> T) -> T {
        let previous = self.internal.replace(true);
        let result = action();
        self.internal.set(previous);
        result
    }
}

fn shortcut(vk: usize, ctrl: bool, shift: bool) -> Option<&'static str> {
    Some(match (ctrl, shift, vk) {
        (false, false, 0x77) => "focus", // F8
        (false, false, 0x78) => "typewriter",
        (false, false, 0x7a) => "fullscreen",
        (false, false, 0x72) => "find-next",
        (false, true, 0x72) => "find-previous",
        (true, false, 0x24) => "jump-top",
        (true, false, 0x23) => "jump-bottom",
        (true, false, 0x5a) => "undo",
        (true, true, 0x5a) | (true, false, 0x59) => "redo",
        (true, false, 0x53) => "save",
        (true, true, 0x53) => "save-as",
        (true, false, 0x4e) => "new",
        (true, false, 0x4f) => "open",
        (true, true, 0x4f) => "folder",
        (true, false, 0x57) => "close",
        (true, false, 0x46) => "find",
        (true, false, 0x48) => "replace",
        (true, false, 0x50) => "print",
        (true, false, 0xbc) => "preferences",
        (true, false, 0xbf) => "source",
        (true, false, 0x56) | (false, true, 0x2d) => "paste",
        (true, true, 0x56) => "paste-plain",
        _ => return None,
    })
}

unsafe extern "system" fn subclass(
    hwnd: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    data: usize,
) -> LRESULT {
    // The subclass owns one reference until NCDESTROY. An independent guard
    // survives DefSubclassProc or a posted callback destroying the window.
    let raw = data as *const Signals;
    Rc::increment_strong_count(raw);
    let state = Rc::from_raw(raw);
    if msg == WM_NCDESTROY {
        state.alive.set(false);
        let _ = RemoveWindowSubclass(hwnd, Some(subclass), id);
        drop(Rc::from_raw(raw));
        return DefSubclassProc(hwnd, msg, wp, lp);
    }
    if msg == DRAIN {
        state.posted.set(false);
        if !state.internal.get() {
            let events = state.queue.take();
            if let Some(dispatch) = state.dispatch.get() {
                for event in events {
                    if !state.alive.get() {
                        break;
                    }
                    if !state.modal.get() || event == NativeEvent::Update {
                        dispatch(state.generation.get(), event);
                    }
                }
            }
        }
        return LRESULT(0);
    }
    if msg == WM_IME_STARTCOMPOSITION && state.editable.get() {
        state.composing.set(true);
    }
    if !state.internal.get() && !state.composing.get() {
        if matches!(msg, WM_SETTEXT | EM_SETTEXTEX)
            || (!state.editable.get()
                && matches!(msg, EM_REPLACESEL | WM_CUT | WM_CLEAR | WM_PASTE))
        {
            return LRESULT(0);
        }
        let connected = state.connected() && !state.modal.get();
        let command = match msg {
            WM_UNDO | EM_UNDO => Some("undo"),
            EM_REDO => Some("redo"),
            WM_PASTE => Some("paste"),
            WM_KEYDOWN if connected && GetKeyState(VK_MENU.0 as i32) >= 0 => shortcut(
                wp.0,
                GetKeyState(VK_CONTROL.0 as i32) < 0,
                GetKeyState(VK_SHIFT.0 as i32) < 0,
            ),
            // TranslateMessage can have queued WM_CHAR before WM_KEYDOWN.
            WM_CHAR
                if connected
                    && matches!(wp.0, 6 | 8 | 14 | 15 | 16 | 19 | 22 | 23 | 25 | 26)
                    && GetKeyState(VK_CONTROL.0 as i32) < 0
                    && GetKeyState(VK_MENU.0 as i32) >= 0 =>
            {
                return LRESULT(0)
            }
            _ => None,
        };
        if let Some(id) = command {
            if connected {
                state.post(hwnd, NativeEvent::Shortcut(id));
            }
            return LRESULT(0);
        }
    }
    let reading_arrow = msg == WM_KEYDOWN
        && state.reading.get()
        && !state.internal.get()
        && !state.composing.get()
        && !state.modal.get()
        && (0x25..=0x28).contains(&wp.0)
        && [VK_CONTROL, VK_SHIFT, VK_MENU]
            .iter()
            .all(|key| GetKeyState(key.0 as i32) >= 0);
    let direction = match msg {
        WM_KEYDOWN if reading_arrow => {
            if wp.0 <= 0x26 {
                -1
            } else {
                1
            }
        }
        WM_MOUSEWHEEL => -((wp.0 >> 16) as i16).signum() as i8,
        WM_KEYDOWN if wp.0 == 0x21 || wp.0 == 0x26 => -1,
        WM_KEYDOWN if wp.0 == 0x22 || wp.0 == 0x28 => 1,
        _ => 0,
    };
    let first = || SendMessageW(hwnd, EM_GETFIRSTVISIBLELINE, None, None).0;
    let edge = direction != 0
        && !state.composing.get()
        && !state.internal.get()
        && GetKeyState(VK_SHIFT.0 as i32) >= 0
        && GetKeyState(VK_CONTROL.0 as i32) >= 0;
    let previous = edge.then(first);
    let selected = || {
        let mut range = CHARRANGE::default();
        SendMessageW(
            hwnd,
            EM_EXGETSEL,
            None,
            Some(LPARAM((&mut range as *mut CHARRANGE) as isize)),
        );
        (range.cpMin, range.cpMax)
    };
    let caret = (edge && msg == WM_KEYDOWN && !reading_arrow).then(selected);
    let result = if reading_arrow {
        // EM_GETSCROLLPOS can wrap at 16 bits for many short paragraphs.
        // Relative line scrolling remains monotonic across that boundary.
        let mut client = RECT::default();
        let step = if matches!(wp.0, 0x25 | 0x27) && GetClientRect(hwnd, &mut client).is_ok() {
            let dpi = windows::Win32::UI::HiDpi::GetDpiForWindow(hwnd).max(1);
            client.bottom.max(0) as u32 * 96 * 9 / (dpi * 10)
        } else {
            state.arrow_step.get()
        };
        let height = state.line_dip.get().max(1);
        let lines = ((step + height / 2) / height).max(1) as isize;
        SendMessageW(
            hwnd,
            EM_LINESCROLL,
            None,
            Some(LPARAM(direction as isize * lines)),
        );
        LRESULT(0)
    } else {
        DefSubclassProc(hwnd, msg, wp, lp)
    };
    if !state.alive.get() {
        return result;
    }
    match msg {
        WM_PAINT => state.paint.set(state.paint.get().wrapping_add(1)),
        WM_IME_ENDCOMPOSITION => {
            state.composing.set(false);
            state.post(hwnd, NativeEvent::Update);
        }
        WM_CHAR
        | WM_KEYDOWN
        | WM_IME_CHAR
        | WM_IME_COMPOSITION
        | WM_IME_STARTCOMPOSITION
        | EM_REPLACESEL
        | WM_CLEAR
        | WM_CUT
        | WM_PASTE
        | WM_MOUSEWHEEL
        | WM_VSCROLL
        | WM_HSCROLL
        | WM_LBUTTONUP
        | WM_SETFOCUS
        | WM_KILLFOCUS => state.post(hwnd, NativeEvent::Update),
        _ => {}
    }
    if previous.is_some_and(|line| line == first()) && caret.is_none_or(|range| range == selected())
    {
        state.post(hwnd, NativeEvent::Boundary(direction));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_shortcuts_have_one_host_route() {
        assert_eq!(shortcut(0x77, false, false), Some("focus"));
        assert_eq!(shortcut(0x53, true, false), Some("save"));
        assert_eq!(shortcut(0x5a, true, true), Some("redo"));
        assert_eq!(shortcut(0x5a, true, false), Some("undo"));
        assert_eq!(shortcut(0x5a, false, false), None);
        assert_eq!(shortcut(0x43, true, false), None); // native copy
    }
}
