mod geometry;
use geometry::{fit, intersects};
use tauri::{PhysicalPosition, PhysicalSize};

/// 按当前主屏可用工作区自适应窗口尺寸：先设定舒适的还原尺寸（工作区 ~88%），再自动最大化，
/// 彻底告别固定 1240×680 扁平比例，适配 768p / 1080p / 2K / 4K 各类屏幕且不遮挡任务栏。
pub(super) fn adapt_main_window_to_screen(win: &tauri::WebviewWindow) {
    let mon = win
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| win.primary_monitor().ok().flatten())
        .or_else(|| {
            win.available_monitors()
                .ok()
                .and_then(|v| v.into_iter().next())
        });
    let Some(mon) = mon else {
        let _ = win.maximize();
        return;
    };
    let wa = mon.work_area();
    let scale = mon.scale_factor().max(1.0);
    let (w, h) = fit(wa.size.width, wa.size.height, scale);
    let x = wa.position.x + ((wa.size.width.saturating_sub(w)) / 2) as i32;
    let y = wa.position.y + ((wa.size.height.saturating_sub(h)) / 2) as i32;

    let _ = win.set_size(PhysicalSize::new(w, h));
    let _ = win.set_position(PhysicalPosition::new(x, y));
    let _ = win.maximize();
}

/// 若主窗口完全落在所有显示器之外，拉回主显示器居中。
pub(super) fn ensure_main_on_screen(win: &tauri::WebviewWindow) {
    if win.is_minimized().unwrap_or(false) {
        return;
    }
    let Ok(pos) = win.outer_position() else {
        return;
    };
    let Ok(size) = win.outer_size() else {
        return;
    };
    let monitors = win.available_monitors().unwrap_or_default();
    if monitors.is_empty() {
        return;
    }
    let on_any = monitors.iter().any(|m| {
        let mp = m.position();
        let ms = m.size();
        intersects(
            (pos.x, pos.y, size.width, size.height),
            (mp.x, mp.y, ms.width, ms.height),
        )
    });
    if on_any {
        return;
    }
    let mon = win
        .primary_monitor()
        .ok()
        .flatten()
        .or_else(|| monitors.into_iter().next());
    let Some(mon) = mon else {
        return;
    };
    let mp = mon.position();
    let ms = mon.size();
    let w = size.width.min(ms.width).max(800);
    let h = size.height.min(ms.height).max(600);
    let x = mp.x + ((ms.width.saturating_sub(w)) / 2) as i32;
    let y = mp.y + ((ms.height.saturating_sub(h)) / 2) as i32;
    let _ = win.set_size(PhysicalSize::new(w, h));
    let _ = win.set_position(PhysicalPosition::new(x, y));
}
