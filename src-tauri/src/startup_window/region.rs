//! The clipping region belongs to the Wry container returned by the controller.
//! Cutting a hole in the top-level window would expose the desktop instead.

use std::mem;

use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller;
use windows::Win32::{
    Foundation::{HWND, POINT, RECT},
    Graphics::Gdi::{
        ClientToScreen, CombineRgn, CreateRectRgnIndirect, DeleteObject, EqualRgn, GetWindowRgn,
        SetWindowRgn, HRGN, RGN_COMBINE_MODE, RGN_COPY, RGN_DIFF, RGN_ERROR, RGN_OR,
    },
    UI::{
        Input::KeyboardAndMouse::IsWindowEnabled,
        WindowsAndMessaging::{
            GetClassNameW, GetParent, GetWindow, GetWindowLongPtrW, GetWindowRect,
            GetWindowThreadProcessId, SetWindowPos, ShowWindow, GWL_STYLE, GW_CHILD, GW_HWNDNEXT,
            SWP_NOACTIVATE, SWP_NOZORDER, SW_HIDE, SW_SHOWNOACTIVATE, WS_VISIBLE,
        },
    },
};

use super::{client, error, owner, startup_frame, BodyRect};

fn checked(bounds: RECT, rect: &BodyRect) -> Result<RECT, String> {
    let right = i64::from(rect.x) + i64::from(rect.width);
    let bottom = i64::from(rect.y) + i64::from(rect.height);
    if rect.width == 0
        || rect.height == 0
        || rect.x < 0
        || rect.y < 0
        || right > i64::from(bounds.right)
        || bottom > i64::from(bounds.bottom)
    {
        return Err("正文或对话框已超出客户区，请重新测量。".into());
    }
    Ok(RECT {
        left: rect.x,
        top: rect.y,
        right: right as i32,
        bottom: bottom as i32,
    })
}

struct Region(HRGN);

impl Region {
    fn new(rect: RECT) -> Result<Self, String> {
        let handle = unsafe { CreateRectRgnIndirect(&rect) };
        if handle.is_invalid() {
            return Err("创建窗口区域失败。".into());
        }
        Ok(Self(handle))
    }

    fn combine(&self, other: &Self, mode: RGN_COMBINE_MODE) -> Result<(), String> {
        if unsafe { CombineRgn(Some(self.0), Some(self.0), Some(other.0), mode) } == RGN_ERROR {
            return Err("合并窗口区域失败。".into());
        }
        Ok(())
    }

    fn matches(&self, child: HWND) -> Result<bool, String> {
        let actual = Self::new(RECT::default())?;
        unsafe {
            Ok(GetWindowRgn(child, actual.0) != RGN_ERROR && EqualRgn(actual.0, self.0).as_bool())
        }
    }

    fn install(&self, child: HWND, redraw: bool) -> Result<(), String> {
        if self.matches(child)? {
            return Ok(());
        }
        let copy = Self::new(RECT::default())?;
        unsafe {
            if CombineRgn(Some(copy.0), Some(self.0), None, RGN_COPY) == RGN_ERROR
                || SetWindowRgn(child, Some(copy.0), redraw) == 0
            {
                return Err("浏览器裁剪失败。".into());
            }
        }
        // Windows owns the region after a successful SetWindowRgn. Keep our
        // independent copy for exact verification, including holes and islands.
        mem::forget(copy);
        if !self.matches(child)? {
            return Err("浏览器裁剪核验失败。".into());
        }
        Ok(())
    }
}

impl Drop for Region {
    fn drop(&mut self) {
        unsafe {
            let _ = DeleteObject(self.0.into());
        }
    }
}

fn class_name(hwnd: HWND) -> String {
    let mut name = [0u16; 64];
    let len = unsafe { GetClassNameW(hwnd, &mut name) };
    String::from_utf16_lossy(&name[..len.max(0) as usize])
}

fn visible(hwnd: HWND) -> bool {
    unsafe { GetWindowLongPtrW(hwnd, GWL_STYLE) & WS_VISIBLE.0 as isize != 0 }
}

fn container(parent: HWND, controller: &ICoreWebView2Controller) -> Result<HWND, String> {
    let mut hwnd = HWND::default();
    let mut pid = 0;
    unsafe {
        controller.ParentWindow(&mut hwnd).map_err(error)?;
        if GetParent(hwnd).map_err(error)? != parent
            || class_name(hwnd) != "WRY_WEBVIEW"
            || GetWindowThreadProcessId(hwnd, Some(&mut pid))
                != GetWindowThreadProcessId(parent, None)
            || pid != std::process::id()
        {
            return Err("浏览器容器不属于当前主窗口。".into());
        }
    }
    Ok(hwnd)
}

fn controller_visible(controller: &ICoreWebView2Controller) -> Result<bool, String> {
    let mut value = windows::core::BOOL::default();
    unsafe { controller.IsVisible(&mut value) }.map_err(error)?;
    Ok(value.as_bool())
}

fn relative_rect(parent: HWND, hwnd: HWND) -> Result<RECT, String> {
    let mut rect = RECT::default();
    let mut origin = POINT::default();
    unsafe {
        GetWindowRect(hwnd, &mut rect).map_err(error)?;
        if !ClientToScreen(parent, &mut origin).as_bool() {
            return Err("无法定位主窗口客户区。".into());
        }
    }
    Ok(RECT {
        left: rect.left - origin.x,
        top: rect.top - origin.y,
        right: rect.right - origin.x,
        bottom: rect.bottom - origin.y,
    })
}

/// Only open a modal island when the real, visible Rich Edit has already been
/// disabled. The host owns the modal lifetime and the focus/IME handshake.
fn validate_editor(parent: HWND, body: Option<RECT>, modal: bool) -> Result<(), String> {
    let mut found = false;
    let mut next = unsafe { GetWindow(parent, GW_CHILD) };
    while let Ok(hwnd) = next {
        next = unsafe { GetWindow(hwnd, GW_HWNDNEXT) };
        if !visible(hwnd)
            || !class_name(hwnd)
                .to_ascii_lowercase()
                .starts_with("richedit")
        {
            continue;
        }
        let actual = relative_rect(parent, hwnd)?;
        if !body.is_some_and(|r| {
            r.left <= actual.left
                && r.top <= actual.top
                && r.right >= actual.right
                && r.bottom >= actual.bottom
        }) {
            return Err("正文位置已变更，保留现有裁剪。".into());
        }
        if modal && unsafe { IsWindowEnabled(hwnd).as_bool() } {
            return Err("正文输入尚未锁定。".into());
        }
        found = true;
    }
    if modal && !found {
        return Err("未找到受保护的正文。".into());
    }
    Ok(())
}

pub(super) fn apply(
    parent: HWND,
    controller: ICoreWebView2Controller,
    body: Option<BodyRect>,
    modal: Option<BodyRect>,
    stage: bool,
) -> Result<(), String> {
    let owner_id = owner(parent)?.id;
    let hwnd = container(parent, &controller)?;
    let bounds = client(parent)?;
    let body = body.as_ref().map(|r| checked(bounds, r)).transpose()?;
    let modal = modal.as_ref().map(|r| checked(bounds, r)).transpose()?;
    if modal.is_some() && body.is_none() {
        return Err("未指定正文，无法开放对话框区域。".into());
    }
    validate_editor(parent, body, modal.is_some())?;
    let region = Region::new(bounds)?;
    if let Some(rect) = body {
        region.combine(&Region::new(rect)?, RGN_DIFF)?;
    }
    if let Some(rect) = modal {
        region.combine(&Region::new(rect)?, RGN_OR)?;
    }
    if stage {
        unsafe {
            let _ = ShowWindow(hwnd, SW_HIDE);
            controller.SetIsVisible(false).map_err(error)?;
        }
        if visible(hwnd) || controller_visible(&controller)? {
            return Err("浏览器初始化期间未隐藏。".into());
        }
    }
    // On failure the previous region remains in force. Do not enlarge or show
    // anything until the clip can be read back from the actual child HWND.
    region.install(hwnd, visible(hwnd))?;
    let mut controller_bounds = RECT::default();
    unsafe {
        controller.Bounds(&mut controller_bounds).map_err(error)?;
        if controller_bounds != bounds {
            controller.SetBounds(bounds).map_err(error)?;
        }
        if relative_rect(parent, hwnd)? != bounds {
            SetWindowPos(
                hwnd,
                None,
                0,
                0,
                bounds.right,
                bounds.bottom,
                SWP_NOACTIVATE | SWP_NOZORDER,
            )
            .map_err(error)?;
        }
        controller
            .NotifyParentWindowPositionChanged()
            .map_err(error)?;
        controller.Bounds(&mut controller_bounds).map_err(error)?;
    }
    if owner(parent)?.id != owner_id
        || container(parent, &controller)? != hwnd
        || client(parent)? != bounds
        || controller_bounds != bounds
        || relative_rect(parent, hwnd)? != bounds
        || !region.matches(hwnd)?
        || startup_frame::cancel_requested()
    {
        return Err("浏览器布局已变更，需重新核验。".into());
    }
    validate_editor(parent, body, modal.is_some())?;
    if stage {
        if visible(hwnd) || controller_visible(&controller)? {
            return Err("浏览器外围提前显示。".into());
        }
        return Ok(());
    }
    if !controller_visible(&controller)? {
        unsafe { controller.SetIsVisible(true) }.map_err(error)?;
    }
    if !visible(hwnd) {
        unsafe {
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        }
    }
    if !visible(hwnd)
        || !controller_visible(&controller)?
        || !region.matches(hwnd)?
        || owner(parent)?.id != owner_id
        || client(parent)? != bounds
        || startup_frame::cancel_requested()
    {
        return Err("浏览器外围尚不可见。".into());
    }
    if body.is_none() {
        // Leaving native mode after the host has disposed the text control.
        // A fixed full-size region would clip pixels on the next enlargement.
        validate_editor(parent, None, false)?;
        if unsafe { SetWindowRgn(hwnd, None, true) } == 0 {
            return Err("无法撤销浏览器裁剪。".into());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::Graphics::Gdi::PtInRegion;

    #[test]
    fn rejects_stale_or_overflowing_physical_rects() {
        let client = RECT {
            right: 900,
            bottom: 600,
            ..Default::default()
        };
        for (x, y, width, height) in [
            (-1, 0, 20, 50),
            (0, -2, 20, 40),
            (1, 0, u32::MAX, 1),
            (0, 0, 900, 601),
            (0, 0, 0, 100),
        ] {
            assert!(checked(
                client,
                &BodyRect {
                    x,
                    y,
                    width,
                    height
                }
            )
            .is_err());
        }
    }

    #[test]
    fn only_the_modal_can_overlap_the_native_text() {
        let region = Region::new(RECT {
            left: 0,
            top: 0,
            right: 1000,
            bottom: 600,
        })
        .unwrap();
        let body = Region::new(RECT {
            left: 200,
            top: 40,
            right: 980,
            bottom: 570,
        })
        .unwrap();
        let modal = Region::new(RECT {
            left: 80,
            top: 80,
            right: 430,
            bottom: 360,
        })
        .unwrap();
        region.combine(&body, RGN_DIFF).unwrap();
        let sees = |x, y| unsafe { PtInRegion(region.0, x, y).as_bool() };
        assert!(sees(199, 200) && sees(980, 300) && sees(300, 570));
        assert!(!sees(200, 40) && !sees(979, 569));
        region.combine(&modal, RGN_OR).unwrap();
        assert!(sees(200, 80) && sees(429, 359));
        assert!(!sees(430, 359) && !sees(429, 360));
        region.combine(&body, RGN_DIFF).unwrap();
        assert!(!sees(200, 80));
    }
}
