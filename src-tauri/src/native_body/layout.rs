//! Measured Rich Edit line boxes. Pixel readback is restricted to our own
//! client area. This is a pre-reveal check, not a desktop presentation receipt.
use super::{
    control::Control,
    text::{self, Page},
    PageLayout, VisibleLine,
};
use sha2::{Digest, Sha256};
use windows::Win32::{
    Foundation::{POINT, RECT},
    Graphics::Gdi::*,
    UI::{
        Controls::RichEdit::{tomAllowOffClient, tomClientCoord, tomConstants, tomStart},
        WindowsAndMessaging::{GetClientRect, GetParent, GetWindowRect, IsWindowVisible},
    },
};

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(super) struct Row {
    pub start: u64,
    pub end: u64,
    pub x: i32,
    pub y: i32,
    pub height: i32,
}

pub(super) fn dip64(px: i32, dpi: u32) -> i32 {
    (px as f64 * 6144.0 / dpi as f64).round() as i32
}

pub(super) fn pixel(inset: f64, dpi: u32) -> Result<i32, String> {
    if !inset.is_finite() || inset.abs() > 512.0 {
        return Err("invalid line inset".into());
    }
    Ok((inset * dpi as f64 / 96.0).round() as i32)
}

pub(super) fn same(a: &VisibleLine, b: &VisibleLine) -> bool {
    (a.start, a.end, a.x, a.y, a.baseline, a.height)
        == (b.start, b.end, b.x, b.y, b.baseline, b.height)
}

impl Control {
    pub(super) fn rows(&self, length: u64) -> Result<Vec<Row>, String> {
        self.live()?;
        let first = self.first();
        let count = self.count();
        if first < 0 || count <= first {
            return Err("missing Rich Edit lines".into());
        }
        let mut rows = Vec::new();
        let mut start = self.index(first)?;
        let mut origin = self.position(start)?;
        for i in first..count {
            if origin.y >= self.rect.height as i32 {
                break;
            }
            if rows.len() >= 4096 || start > length {
                return Err("invalid native visible range".into());
            }
            let end = if i + 1 == count {
                length
            } else {
                self.index(i + 1)?
            };
            let next = if i + 1 < count {
                self.position(end)?
            } else {
                self.text_point(start, TA_BOTTOM)?
            };
            let detail = |reason: &str| {
                format!(
                "native line {reason}: len={length}, first={first}, last={}, i={i}, {start}..{end}, ({},{}) -> ({},{})",
                count - 1, origin.x, origin.y, next.x, next.y)
            };
            if end < start || end > length {
                return Err(detail("index out of bounds"));
            }
            if next.y <= origin.y {
                return Err(detail("non-increasing y"));
            }
            if next.y.saturating_sub(origin.y) > 2048 {
                return Err(detail("invalid height"));
            }
            if next.y > 0 {
                rows.push(Row {
                    start,
                    end,
                    x: origin.x,
                    y: origin.y,
                    height: next.y - origin.y,
                });
            }
            start = end;
            origin = next;
        }
        if rows.is_empty() {
            return Err("Rich Edit viewport is empty".into());
        }
        Ok(rows)
    }

    fn signature(&self, slice: &str) -> String {
        let r = &self.rect;
        let s = &self.style;
        let mut hash = Sha256::new();
        hash.update(format!(
            "richedit41/v1/{}/{}/{}/{}/{}/{}/{}/{}/{}/{}/{}/",
            self.dpi,
            r.x,
            r.y,
            r.width,
            r.height,
            self.font_metrics,
            s.face,
            s.size,
            s.line,
            s.tabs,
            s.wrap
        ));
        hash.update(slice.as_bytes());
        format!("{:x}", hash.finalize())
    }

    fn lines(&self, rows: &[Row], page_start: u64, slice_start: u64) -> Option<Vec<VisibleLine>> {
        let doc = self.tom().ok()?;
        rows.iter()
            .map(|row| {
                let mut baseline = i32::MIN;
                let mut x = 0;
                unsafe {
                    let range = doc.Range(row.start as i32, row.start as i32).ok()?;
                    let flags = tomConstants(
                        tomStart.0 | tomClientCoord.0 | tomAllowOffClient.0 | TA_BASELINE.0 as i32,
                    );
                    range.GetPoint(flags, &mut x, &mut baseline).ok()?;
                }
                if !(row.y..=row.y + row.height).contains(&baseline) || x != row.x {
                    return None;
                }
                Some(VisibleLine {
                    start: (page_start + row.start).checked_sub(slice_start)?,
                    end: (page_start + row.end).checked_sub(slice_start)?,
                    x: dip64(row.x, self.dpi),
                    y: dip64(row.y, self.dpi),
                    baseline: dip64(baseline, self.dpi),
                    height: dip64(row.height, self.dpi) as u32,
                })
            })
            .collect()
    }

    /// The stored first line and clipping are used only when every recomputed
    /// box agrees, including the last visual wrap. Never insert soft breaks.
    pub(super) fn try_layout(
        &self,
        page: &Page,
        anchor: u64,
        inset: i32,
        candidate: &PageLayout,
    ) -> Option<()> {
        let first = candidate.lines.first()?;
        if first.start != anchor
            || candidate.lines.len() > 4096
            || candidate.key != self.signature(&page.text)
        {
            return None;
        }
        let top = pixel(first.y as f64 / 64.0, self.dpi).ok()?;
        if top != inset {
            return None;
        }
        self.align(first.start, top).ok()?;
        let rows = self.rows(page.length).ok()?;
        let actual = self.lines(&rows, page.start, page.start)?;
        (actual.len() == candidate.lines.len()
            && actual.iter().zip(&candidate.lines).all(|(a, b)| same(a, b)))
        .then_some(())
    }

    pub(super) fn layout(&self, rows: &[Row], page: &Page, full: &str) -> Option<PageLayout> {
        // Storage's history window starts at the physical line containing the
        // anchor, with preceding context near EOF. Offset the measured rows to
        // that window, never to the control's unrelated paging boundary.
        let at = page.byte_start + text::byte(&page.text, rows.first()?.start).ok()?;
        let (start, end) = cache_slice(full, at)?;
        let origin =
            (page.start + rows.first()?.start).checked_sub(text::units(&full[start..at]))?;
        let lines = self.lines(rows, page.start, origin)?;
        if lines.last()?.end > text::units(&full[start..end]) {
            return None;
        }
        Some(PageLayout {
            key: self.signature(&full[start..end]),
            lines,
        })
    }

    pub(super) fn paint(&self) -> Result<(), String> {
        self.live()?;
        let serial = self.signals.paint.get();
        let ok = unsafe {
            IsWindowVisible(self.hwnd).as_bool()
                && RedrawWindow(
                    Some(self.hwnd),
                    None,
                    None,
                    RDW_INVALIDATE | RDW_UPDATENOW | RDW_NOERASE,
                )
                .as_bool()
                && GdiFlush().as_bool()
        };
        if !ok || self.signals.paint.get() == serial {
            return Err("missing native body paint".into());
        }
        self.live()
    }

    pub(super) fn verify_paint(&self, page: &Page, rows: &[Row]) -> Result<(), String> {
        self.paint()?;
        if self.text()? != page.text || self.rows(page.length)? != rows {
            return Err("native page changed during paint".into());
        }
        let r = &self.rect;
        let mut visible = Vec::new();
        let mut byte_start = text::byte(&page.text, rows[0].start)?;
        for row in rows {
            let end = byte_start + text::byte(&page.text[byte_start..], row.end - row.start)?;
            if row.y >= 0
                && row.y + row.height <= r.height as i32
                && !page.text[byte_start..end].trim().is_empty()
            {
                visible.push(*row);
            }
            byte_start = end;
        }
        if visible.is_empty() {
            return Err("no complete line of native body text".into());
        }
        let mut actual = RECT::default();
        let mut client = RECT::default();
        unsafe {
            let parent = GetParent(self.hwnd).map_err(|e| e.to_string())?;
            GetWindowRect(self.hwnd, &mut actual).map_err(|e| e.to_string())?;
            GetClientRect(self.hwnd, &mut client).map_err(|e| e.to_string())?;
            let mut origin = [POINT {
                x: actual.left,
                y: actual.top,
            }];
            MapWindowPoints(None, Some(parent), &mut origin);
            if (origin[0].x, origin[0].y, client.right, client.bottom)
                != (r.x, r.y, r.width as i32, r.height as i32)
            {
                return Err("native page does not occupy the candidate rectangle".into());
            }
        }
        self.verify_ink(&visible)
    }

    fn verify_ink(&self, visible: &[Row]) -> Result<(), String> {
        let width = self.rect.width as i32;
        let height = self.rect.height as i32;
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width,
                biHeight: -height,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let valid = unsafe {
            let dc = GetDC(Some(self.hwnd));
            if dc.is_invalid() {
                return Err("native client pixels unavailable".into());
            }
            let memory = CreateCompatibleDC(Some(dc));
            let mut valid = false;
            if !memory.is_invalid() {
                if let Ok(bitmap) =
                    CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0)
                {
                    let old = SelectObject(memory, bitmap.into());
                    if !old.is_invalid() {
                        if !bits.is_null()
                            && BitBlt(memory, 0, 0, width, height, Some(dc), 0, 0, SRCCOPY).is_ok()
                            && GdiFlush().as_bool()
                        {
                            let pixels = std::slice::from_raw_parts(
                                bits.cast::<u32>(),
                                width as usize * height as usize,
                            );
                            valid = ink_matches(
                                pixels,
                                width as usize,
                                visible,
                                self.background,
                                self.foreground,
                            );
                        }
                        SelectObject(memory, old);
                    }
                    let _ = DeleteObject(bitmap.into());
                }
                let _ = DeleteDC(memory);
            }
            ReleaseDC(Some(self.hwnd), dc);
            valid
        };
        if !valid {
            return Err("native text pixels do not match the expected rows and theme".into());
        }
        Ok(())
    }
}

pub(super) fn cache_slice(full: &str, anchor: usize) -> Option<(usize, usize)> {
    let before = if full.len().checked_sub(anchor)? < 16 * 1024 {
        full.floor_char_boundary(anchor.saturating_sub(8192))
    } else {
        anchor
    };
    let start = full[..before].rfind('\n').map_or(0, |i| i + 1);
    let limit = full.floor_char_boundary((start + 64 * 1024).min(full.len()));
    let end = if limit == full.len() {
        limit
    } else {
        start + full[start..limit].rfind('\n')? + 1
    };
    (start <= anchor && anchor <= end && start < end).then_some((start, end))
}

pub(super) fn ink_matches(pixels: &[u32], width: usize, rows: &[Row], bg: u32, fg: u32) -> bool {
    // COLORREF is BGR; a top-down 32-bpp DIB stores RGB in its low 24 bits.
    let background = bg.swap_bytes() >> 8;
    let light = (fg & 255) < (bg & 255);
    let reference = ((background >> 8) & 255) as i32;
    rows.iter().all(|row| {
        let top = row.y as usize * width;
        let bottom = top + row.height as usize * width;
        let Some(band) = pixels.get(top..bottom) else {
            return false;
        };
        let mut ink = 0;
        let mut fill = 0;
        for &pixel in band {
            if pixel & 0xff_ffff == background {
                fill += 1;
            }
            let green = ((pixel >> 8) & 255) as i32;
            if (light && green < reference - 36) || (!light && green > reference + 36) {
                ink += 1;
            }
            if ink >= 2 && fill >= 8 {
                return true;
            }
        }
        false
    })
}
