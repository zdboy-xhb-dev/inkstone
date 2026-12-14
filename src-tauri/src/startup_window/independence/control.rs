//! In-process QA only. HWNDs are looked up anew on the UI thread for each
//! operation. The handles in the report are identities, never message targets.
use super::{error, HostResult, Run};
use crate::startup_window::{client, cloak_flags, owner};
use serde::Serialize;
use tauri::Window;
use windows::{
    core::PCWSTR,
    Win32::{
        Foundation::{HWND, LPARAM, POINT, RECT, WPARAM},
        Graphics::Gdi::ClientToScreen,
        System::Threading::GetCurrentThreadId,
        UI::{
            Controls::{
                RichEdit::{
                    CHARRANGE, ECO_READONLY, EM_EXGETSEL, EM_EXSETSEL, EM_GETOPTIONS, EM_GETTEXTEX,
                    GETTEXTEX, GT_RAWTEXT, MSFTEDIT_CLASS,
                },
                EM_GETFIRSTVISIBLELINE, EM_LINEINDEX, EM_LINESCROLL,
            },
            WindowsAndMessaging::{
                FindWindowExW, GetParent, GetWindowRect, GetWindowThreadProcessId, IsWindowVisible,
                SendMessageW, WM_CHAR, WM_USER,
            },
        },
    },
};

// RichEdit's POINTL message (richedit.h), not the packed plain EDIT message.
const RE_POS_FROM_CHAR: u32 = WM_USER + 38;
const SELECTION_LINE: usize = 6;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct View {
    pub(super) parent: usize,
    pub(super) editor: usize,
    first_line: usize,
    first_offset: usize,
    x: i32,
    y: i32,
    pub(super) start: u64,
    pub(super) end: u64,
    pub(super) read_only: bool,
}

pub(super) struct Control {
    parent: HWND,
    editor: HWND,
    prefix: String,
}

impl Control {
    pub(super) fn checked(window: &Window, run: &Run) -> HostResult<Self> {
        let parent = window.hwnd().map_err(error)?;
        if !owner(parent)?.revealed || cloak_flags(parent)? != 0 || window.label() != "main" {
            return Err("原生主窗未揭示。".into());
        }
        client(parent)?;
        let editor = unsafe {
            let editor =
                FindWindowExW(Some(parent), None, MSFTEDIT_CLASS, PCWSTR::null()).map_err(error)?;
            if FindWindowExW(Some(parent), Some(editor), MSFTEDIT_CLASS, PCWSTR::null()).is_ok()
                || GetParent(editor).map_err(error)? != parent
            {
                return Err("需要主窗唯一直接 Rich Edit 子窗。".into());
            }
            for hwnd in [parent, editor] {
                let mut pid = 0;
                if GetWindowThreadProcessId(hwnd, Some(&mut pid)) != GetCurrentThreadId()
                    || pid != std::process::id()
                    || !IsWindowVisible(hwnd).as_bool()
                {
                    return Err("主窗或正文不属于当前测试进程和 UI 线程。".into());
                }
            }
            editor
        };
        let mut control = Self {
            parent,
            editor,
            prefix: String::new(),
        };
        control.prefix = control.read_matching_prefix(&run.prefix())?;
        Ok(control)
    }

    pub(super) fn target_lines(&self) -> Vec<&str> {
        self.prefix.lines().take(4).collect()
    }

    fn send(&self, id: u32, w: usize, l: isize) -> isize {
        unsafe { SendMessageW(self.editor, id, Some(WPARAM(w)), Some(LPARAM(l))).0 }
    }

    fn read_matching_prefix(&self, expected: &str) -> HostResult<String> {
        let mut data = [0u16; 1024];
        let request = GETTEXTEX {
            cb: std::mem::size_of_val(&data) as u32,
            flags: GT_RAWTEXT,
            codepage: 1200,
            ..Default::default()
        };
        let n = self.send(
            EM_GETTEXTEX,
            (&request as *const GETTEXTEX) as usize,
            data.as_mut_ptr() as isize,
        ) as usize;
        if n >= data.len() {
            return Err("Rich Edit 返回了无效长度。".into());
        }
        let mut actual = String::from_utf16(&data[..n])
            .map_err(error)?
            .replace('\r', "\n");
        if !actual.starts_with(expected) {
            return Err("Rich Edit 未返回本轮夹具的目标多行。".into());
        }
        actual.truncate(expected.len());
        Ok(actual)
    }

    fn offset(&self, line: usize) -> HostResult<usize> {
        let mut rows = self.prefix.split_inclusive('\n');
        let index = rows
            .by_ref()
            .take(line)
            .map(|v| v.encode_utf16().count())
            .sum::<usize>();
        if rows.next().is_none() || self.send(EM_LINEINDEX, line, 0) != index as isize {
            return Err(format!("第 {line} 行不是目标夹具行。"));
        }
        Ok(index)
    }

    fn point(&self, index: usize) -> HostResult<POINT> {
        let mut p = POINT {
            x: i32::MIN,
            y: i32::MIN,
        };
        self.send(
            RE_POS_FROM_CHAR,
            (&mut p as *mut POINT) as usize,
            index as isize,
        );
        if p.x == i32::MIN || p.y == i32::MIN {
            return Err("Rich Edit 字符坐标读取失败。".into());
        }
        Ok(p)
    }

    pub(super) fn view(&self) -> HostResult<View> {
        let first_line = usize::try_from(self.send(EM_GETFIRSTVISIBLELINE, 0, 0)).map_err(error)?;
        if first_line > SELECTION_LINE {
            return Err("首行已离开测试正文。".into());
        }
        let first_offset = self.offset(first_line)?;
        let mut pos = self.point(first_offset)?;
        let bounds = client(self.editor)?;
        let mut previous_y = pos.y;
        // Three full, nonempty, expected fixture lines below the top edge.
        for line in first_line + 1..=first_line + 3 {
            let begin = self.point(self.offset(line)?)?;
            let end = self.point(self.offset(line + 1)? - 2)?;
            if begin.x < 0
                || begin.y < 0
                || begin.y <= previous_y
                || end.y != begin.y
                || end.x <= begin.x
                || end.x >= bounds.right
                || begin.y >= bounds.bottom
            {
                return Err(format!("夹具行 {line} 未在正文视口内实排。"));
            }
            previous_y = begin.y;
        }
        if self.point(self.offset(first_line + 4)?)?.y > bounds.bottom {
            return Err("可读正文不足三行。".into());
        }
        let mut outer = RECT::default();
        unsafe {
            GetWindowRect(self.parent, &mut outer).map_err(error)?;
            if !ClientToScreen(self.editor, &mut pos).as_bool() {
                return Err("无法换算首行外框相对坐标。".into());
            }
        }
        let mut range = CHARRANGE::default();
        self.send(EM_EXGETSEL, 0, (&mut range as *mut CHARRANGE) as isize);
        Ok(View {
            parent: self.parent.0 as usize,
            editor: self.editor.0 as usize,
            first_line,
            first_offset,
            x: pos.x - outer.left,
            y: pos.y - outer.top,
            start: range.cpMin as u64,
            end: range.cpMax as u64,
            read_only: self.send(EM_GETOPTIONS, 0, 0) as u32 & ECO_READONLY != 0,
        })
    }

    pub(super) fn initial(&self) -> HostResult<View> {
        let view = self.view()?;
        if view.first_line != 0 || !view.read_only {
            return Err(format!("首屏不是只读首页 {view:?}"));
        }
        Ok(view)
    }

    pub(super) fn unchanged(&self, previous: View, read_only: bool) -> HostResult<View> {
        let expected = View {
            read_only,
            ..previous
        };
        let now = self.view()?;
        if now != expected {
            return Err(format!(
                "正文换窗、跳位、选区或写入状态错误 {expected:?} -> {now:?}"
            ));
        }
        Ok(now)
    }

    pub(super) fn exercise(&self, initial: View) -> HostResult<View> {
        self.unchanged(initial, true)?;
        let start = self.offset(SELECTION_LINE)? as i32;
        let range = CHARRANGE {
            cpMin: start,
            cpMax: start + 2,
        };
        self.send(EM_EXSETSEL, 0, (&range as *const CHARRANGE) as isize);
        self.send(EM_LINESCROLL, 0, 4);
        let now = self.view()?;
        if !now.read_only
            || now.first_line <= initial.first_line
            || now.start != start as u64
            || now.end != now.start + 2
            || now.editor != initial.editor
            || now.parent != initial.parent
        {
            return Err(format!("原生只读选择或页内滚动失败 {now:?}"));
        }
        Ok(now)
    }

    pub(super) fn first_input(&self, previous: View) -> HostResult<()> {
        let current = self.unchanged(previous, false)?;
        let mut expected: Vec<_> = self.prefix.encode_utf16().collect();
        expected.splice(current.start as usize..current.end as usize, ['测' as u16]);
        // Target the verified child directly, without activating a window,
        // translating keyboard input, synthesizing a shortcut or using paste.
        self.send(WM_CHAR, '测' as usize, 1);
        self.read_matching_prefix(&String::from_utf16(&expected).map_err(error)?)?;
        Ok(())
    }
}
