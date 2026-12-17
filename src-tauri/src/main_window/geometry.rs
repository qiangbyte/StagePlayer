pub fn fit(width: u32, height: u32, scale: f64) -> (u32, u32) {
    let max_w = (1760.0 * scale).round() as u32;
    let max_h = (1080.0 * scale).round() as u32;
    let min_w = (960.0 * scale).round() as u32;
    let min_h = (620.0 * scale).round() as u32;

    let w = ((width as f64 * 0.88).round() as u32)
        .min(max_w)
        .min(width)
        .max(min_w.min(width));
    let h = ((height as f64 * 0.88).round() as u32)
        .min(max_h)
        .min(height)
        .max(min_h.min(height));
    (w, h)
}

// 副屏可能位于主屏左上方，使用有符号宽整数避免边界相加溢出。
type Rect = (i32, i32, u32, u32);
pub fn intersects((x, y, w, h): Rect, (mx, my, mw, mh): Rect) -> bool {
    let dx = i64::from(x) - i64::from(mx);
    let dy = i64::from(y) - i64::from(my);
    dx < i64::from(mw) && dx > -i64::from(w) && dy < i64::from(mh) && dy > -i64::from(h)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fits_work_area_and_respects_scale() {
        assert_eq!(fit(800, 500, 1.0), (800, 500));
        assert_eq!(fit(1920, 1080, 1.0), (1690, 950));
        assert_eq!(fit(3840, 2160, 2.0), (3379, 1901));
        assert_eq!(fit(7680, 4320, 1.0), (1760, 1080));
    }
    #[test]
    fn secondary_screen_and_unplugged_monitor() {
        let window = (-1920, -20, 1920, 1080);
        assert!(intersects(window, (-1920, 0, 1920, 1080)));
        assert!(!intersects(window, (0, 0, 1920, 1080)));
        assert!(intersects(window, (-1, 0, 1920, 1080)));
    }
}
