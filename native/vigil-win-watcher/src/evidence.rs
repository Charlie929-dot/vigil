// One-shot, interactive helper. Never called by the foreground sampling loop.
use crate::win32;
use std::io::{self, Write};
use windows::core::{w, HSTRING};
use windows::Win32::Foundation::{HWND, RECT};
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, SelectObject,
    BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::WindowsAndMessaging::{
    GetWindowRect, IsIconic, MessageBoxW, IDYES, MB_DEFBUTTON2, MB_ICONQUESTION, MB_SETFOREGROUND,
    MB_TOPMOST, MB_YESNO,
};

struct Surface(HDC, HBITMAP, HGDIOBJ);
impl Drop for Surface {
    fn drop(&mut self) {
        unsafe {
            let _ = SelectObject(self.0, self.2);
            let _ = DeleteObject(self.1);
            let _ = DeleteDC(self.0);
        }
    }
}

fn dimensions(width: i32, height: i32) -> Option<(usize, usize)> {
    if width <= 0 || height <= 0 || width.checked_mul(height)? > 16_777_216 {
        return None;
    }
    let scale = i64::from(width.max(height).max(384));
    Some((
        (i64::from(width) * 384 / scale).max(1) as usize,
        (i64::from(height) * 384 / scale).max(1) as usize,
    ))
}

pub fn capture_once() -> Option<()> {
    let mut args = std::env::args().skip(2);
    let raw: i64 = args.next()?.parse().ok()?;
    let pid: u32 = args.next()?.parse().ok()?;
    let process = args.next()?;
    let hwnd = win32::i64_to_hwnd(raw);
    let matches = || {
        // Exclude hosted windows: a child process does not own the whole surface.
        win32::get_window_pid(hwnd) == pid
            && !unsafe { IsIconic(hwnd).as_bool() }
            && win32::list_visible_windows()
                .iter()
                .any(|v| v.hwnd == raw && v.pid == pid && v.process == process)
    };
    if !matches() {
        return None;
    }
    let title = win32::get_window_title(hwnd);
    let message = HSTRING::from(format!(
        "仅截取一次下列窗口供本机预览？\n进程 {} · PID {} · 窗口 {}\n预览后请核对审核模型和发送地址，确认后才会提交。\n\n{}",
        process, pid, raw, title.chars().take(120).collect::<String>()
    ));
    let answer = unsafe {
        MessageBoxW(
            HWND::default(),
            &message,
            w!("VIGIL · 确认窗口截图"),
            MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION | MB_SETFOREGROUND | MB_TOPMOST,
        )
    };
    if answer != IDYES || !matches() || win32::get_window_title(hwnd) != title {
        return None;
    }
    let mut rect = RECT::default();
    unsafe {
        GetWindowRect(hwnd, &mut rect).ok()?;
    }
    let width = rect.right.checked_sub(rect.left)?;
    let height = rect.bottom.checked_sub(rect.top)?;
    let (w, h) = dimensions(width, height)?;
    let info = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits = std::ptr::null_mut();
    // Memory-only top-down DIB. PrintWindow targets the verified HWND directly.
    // Never obtain a desktop framebuffer, even for unsupported or blank windows.
    let surface = unsafe {
        let dc = CreateCompatibleDC(HDC::default());
        if dc.is_invalid() {
            return None;
        }
        let Ok(bmp) = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, None, 0) else {
            let _ = DeleteDC(dc);
            return None;
        };
        let original = SelectObject(dc, bmp);
        Surface(dc, bmp, original)
    };
    if bits.is_null() || surface.2.is_invalid() || !matches() {
        return None;
    }
    let painted = unsafe {
        PrintWindow(hwnd, surface.0, PRINT_WINDOW_FLAGS(2)).as_bool() && GdiFlush().as_bool()
    };
    if !painted || !matches() || win32::get_window_title(hwnd) != title {
        return None;
    }
    // The DIB is still selected and owned by surface. 32-bit rows have no padding.
    let pixels =
        unsafe { std::slice::from_raw_parts(bits.cast::<u32>(), (width * height) as usize) };
    let mut frame = Vec::with_capacity(8 + w * h * 4);
    frame.extend_from_slice(&(w as u32).to_le_bytes());
    frame.extend_from_slice(&(h as u32).to_le_bytes());
    let mut varied = false;
    for y in 0..h {
        for x in 0..w {
            let i = (y * height as usize / h) * width as usize + x * width as usize / w;
            let color = pixels[i] | 0xff000000;
            varied |= color != (pixels[0] | 0xff000000);
            frame.extend_from_slice(&color.to_le_bytes());
        }
    }
    if !varied {
        return None;
    }
    io::stdout().lock().write_all(&frame).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounds_and_preserves_aspect() {
        assert_eq!(dimensions(1920, 1080), Some((384, 216)));
        assert_eq!(dimensions(320, 200), Some((320, 200)));
        assert_eq!(dimensions(0, 100), None);
        assert_eq!(dimensions(i32::MAX, 2048), None);
        assert_eq!(dimensions(8000, 5000), None);
    }
}
