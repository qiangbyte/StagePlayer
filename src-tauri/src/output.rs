use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};

#[derive(Serialize, Clone)]
pub struct MonitorInfo {
    pub index: usize,
    pub name: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub scale_factor: f64,
    pub is_primary: bool,
}

#[cfg(windows)]
fn enumerate_monitors_win32() -> Vec<MonitorInfo> {
    use std::ffi::c_void;

    const MONITORINFOF_PRIMARY: u32 = 1;
    const MDT_EFFECTIVE_DPI: u32 = 0;

    #[repr(C)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    struct MonitorInfoExW {
        cb_size: u32,
        rc_monitor: Rect,
        rc_work: Rect,
        dw_flags: u32,
        sz_device: [u16; 32],
    }

    type MonitorEnumProc = unsafe extern "system" fn(
        hmonitor: *mut c_void,
        hdc: *mut c_void,
        lprect: *mut Rect,
        lparam: isize,
    ) -> i32;

    #[link(name = "user32")]
    extern "system" {
        fn EnumDisplayMonitors(
            hdc: *mut c_void,
            lprc_clip: *const Rect,
            lpfn_enum: MonitorEnumProc,
            dw_data: isize,
        ) -> i32;
        fn GetMonitorInfoW(hmonitor: *mut c_void, lpmi: *mut MonitorInfoExW) -> i32;
    }

    #[link(name = "shcore")]
    extern "system" {
        fn GetDpiForMonitor(
            hmonitor: *mut c_void,
            dpi_type: u32,
            dpi_x: *mut u32,
            dpi_y: *mut u32,
        ) -> i32;
    }

    unsafe extern "system" fn enum_cb(
        hmonitor: *mut c_void,
        _hdc: *mut c_void,
        _lprect: *mut Rect,
        lparam: isize,
    ) -> i32 {
        let out = &mut *(lparam as *mut Vec<MonitorInfo>);
        let mut mi = MonitorInfoExW {
            cb_size: std::mem::size_of::<MonitorInfoExW>() as u32,
            rc_monitor: Rect {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            },
            rc_work: Rect {
                left: 0,
                top: 0,
                right: 0,
                bottom: 0,
            },
            dw_flags: 0,
            sz_device: [0u16; 32],
        };
        if GetMonitorInfoW(hmonitor, &mut mi) != 0 {
            let w = (mi.rc_monitor.right - mi.rc_monitor.left).max(0) as u32;
            let h = (mi.rc_monitor.bottom - mi.rc_monitor.top).max(0) as u32;
            let mut dpi_x: u32 = 96;
            let mut dpi_y: u32 = 96;
            let scale = if GetDpiForMonitor(hmonitor, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y)
                == 0
                && dpi_x > 0
            {
                dpi_x as f64 / 96.0
            } else {
                1.0
            };
            let end = mi
                .sz_device
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(mi.sz_device.len());
            let name = String::from_utf16_lossy(&mi.sz_device[..end]);
            out.push(MonitorInfo {
                index: out.len(),
                name,
                x: mi.rc_monitor.left,
                y: mi.rc_monitor.top,
                width: w,
                height: h,
                scale_factor: scale,
                is_primary: (mi.dw_flags & MONITORINFOF_PRIMARY) != 0,
            });
        }
        1
    }

    let mut list: Vec<MonitorInfo> = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            std::ptr::null_mut(),
            std::ptr::null(),
            enum_cb,
            (&mut list as *mut Vec<MonitorInfo>) as isize,
        );
    }
    list
}

fn collect_monitors(app: &AppHandle) -> Result<Vec<MonitorInfo>, String> {
    #[cfg(windows)]
    {
        let live = enumerate_monitors_win32();
        if !live.is_empty() {
            return Ok(live);
        }
    }
    let monitors = app.available_monitors().map_err(|e| e.to_string())?;
    let primary = app.primary_monitor().ok().flatten();
    Ok(monitors
        .into_iter()
        .enumerate()
        .map(|(i, m)| MonitorInfo {
            index: i,
            name: m.name().cloned().unwrap_or_default(),
            x: m.position().x,
            y: m.position().y,
            width: m.size().width,
            height: m.size().height,
            scale_factor: m.scale_factor(),
            is_primary: primary
                .as_ref()
                .map(|p| p.name() == m.name() && p.position() == m.position())
                .unwrap_or(false),
        })
        .collect())
}

#[derive(Clone, Copy, PartialEq)]
enum Screen {
    Live,
    Prompt,
}

impl Screen {
    fn label(self) -> &'static str {
        match self {
            Self::Live => "output",
            Self::Prompt => "prompt",
        }
    }

    // 每屏独立作废旧的 DPI 校正任务。
    fn generation(self) -> &'static AtomicU64 {
        static LIVE: AtomicU64 = AtomicU64::new(0);
        static PROMPT: AtomicU64 = AtomicU64::new(0);
        match self {
            Self::Live => &LIVE,
            Self::Prompt => &PROMPT,
        }
    }

    fn advance(self) -> u64 {
        self.generation().fetch_add(1, Ordering::SeqCst) + 1
    }

    fn check_target(self, app: &AppHandle, info: &MonitorInfo) -> Result<(), String> {
        let other = if self == Self::Live {
            Self::Prompt
        } else {
            Self::Live
        };
        if let Some(win) = app.get_webview_window(other.label()) {
            let pos = win.outer_position().map_err(|e| e.to_string())?;
            let size = win.outer_size().map_err(|e| e.to_string())?;
            if contains_center(info, pos, size) {
                return Err("两个输出窗口请选择不同的显示器".into());
            }
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn set_prompt_window(
    window: tauri::WebviewWindow,
    monitor_index: Option<usize>,
) -> Result<(), String> {
    if window.label() != "main" && !(window.label() == "prompt" && monitor_index.is_none()) {
        return Err("仅主控可配置提词屏".into());
    }
    let app = window.app_handle().clone();
    if monitor_index.is_some() {
        open_screen(app, monitor_index, Screen::Prompt).await
    } else {
        close_screen(app, Screen::Prompt).await
    }
}

/// 打开（或聚焦）输出窗口；可选在指定显示器上创建
#[tauri::command]
pub async fn open_output_window(
    app: AppHandle,
    monitor_index: Option<usize>,
) -> Result<(), String> {
    open_screen(app, monitor_index, Screen::Live).await
}

fn watch_bounds(app: AppHandle, screen: Screen, info: MonitorInfo, gen: u64) {
    tauri::async_runtime::spawn(
        async move { ensure_fills(&app, screen, info.index, &info, gen).await },
    );
}

async fn open_screen(
    app: AppHandle,
    monitor_index: Option<usize>,
    screen: Screen,
) -> Result<(), String> {
    if let Some(idx) = monitor_index {
        let list = collect_monitors(&app)?;
        screen.check_target(&app, list.get(idx).ok_or("显示器不存在")?)?;
    }
    let gen = screen.advance();
    if let Some(win) = app.get_webview_window(screen.label()) {
        // 二次打开：先退出残留全屏态再重钉目标屏，避免扩展屏只剩黑桌面+任务栏
        let _ = win.set_fullscreen(false);
        let _ = win.set_decorations(false);
        let _ = win.show();
        if let Some(idx) = monitor_index {
            let info = place_on_monitor(&app, screen, idx, false, true)?;
            watch_bounds(app, screen, info, gen);
        } else {
            let _ = win.set_focus();
        }
        return Ok(());
    }

    let mut builder = WebviewWindowBuilder::new(
        &app,
        screen.label(),
        WebviewUrl::App(format!("{}.html", screen.label()).into()),
    )
    .title(if screen == Screen::Live {
        "输出画面"
    } else {
        "提词屏"
    })
    .resizable(true)
    .decorations(false)
    .theme(Some(tauri::Theme::Dark))
    .background_color(tauri::window::Color(0, 0, 0, 255))
    // 指定目标屏时先隐藏创建，待物理坐标钉齐后再 show，避免混合 DPI 闪到副屏/主屏
    .visible(monitor_index.is_none())
    .skip_taskbar(false);

    if let Some(idx) = monitor_index {
        if let Some(info) = collect_monitors(&app)?.into_iter().find(|i| i.index == idx) {
            let scale = if info.scale_factor > 0.0 {
                info.scale_factor
            } else {
                1.0
            };
            // 创建参数使用逻辑像素
            let lx = info.x as f64 / scale;
            let ly = info.y as f64 / scale;
            let lw = (info.width as f64 / scale).max(320.0);
            let lh = (info.height as f64 / scale).max(240.0);
            builder = builder.position(lx, ly).inner_size(lw, lh);
        } else {
            builder = builder.inner_size(1280.0, 720.0);
        }
    } else {
        builder = builder.inner_size(1280.0, 720.0);
    }

    let win = builder.build().map_err(|e| e.to_string())?;
    let emit_app = app.clone();
    win.on_window_event(move |ev| {
        if matches!(ev, WindowEvent::Destroyed) {
            let _ = emit_app.emit(format!("{}:closed", screen.label()).as_str(), ());
        }
    });
    let _ = win.set_focus();

    // 创建后再用物理坐标钉死一次，避免 DPI 换算偏差
    if let Some(idx) = monitor_index {
        // 等窗口句柄就绪
        sleep_ms(80).await;
        if screen.generation().load(Ordering::SeqCst) == gen {
            match place_on_monitor(&app, screen, idx, false, true) {
                Ok(info) => watch_bounds(app, screen, info, gen),
                Err(e) => {
                    let _ = win.destroy();
                    return Err(e);
                }
            }
        }
    }
    Ok(())
}

/// 切换输出窗口全屏（当前所在屏）
#[tauri::command]
pub async fn set_output_fullscreen(app: AppHandle, fullscreen: bool) -> Result<(), String> {
    // 递增代际，防止正在进行的 ensure_fills 在 1.9 秒内把用户刚退出的全屏又拉回去
    Screen::Live.advance();
    let win = app.get_webview_window("output").ok_or("输出窗口未打开")?;
    win.set_fullscreen(fullscreen).map_err(|e| e.to_string())?;
    Ok(())
}

async fn sleep_ms(ms: u64) {
    tauri::async_runtime::spawn_blocking(move || {
        std::thread::sleep(std::time::Duration::from_millis(ms));
    })
    .await
    .ok();
}

/// 输出窗口是否已打开（演前自检用）
#[tauri::command]
pub fn output_window_is_open(app: AppHandle) -> bool {
    app.get_webview_window("output").is_some()
}

/// 关闭输出窗口。
/// 先隐藏（观众立刻看不到），再 destroy 强制销毁：close() 走关闭请求流程，
/// 全屏 / 置顶状态下在 Windows 上偶尔石沉大海，窗口就一直挂在扩展屏上
#[tauri::command]
pub async fn close_output_window(app: AppHandle) -> Result<(), String> {
    close_screen(app, Screen::Live).await
}

async fn close_screen(app: AppHandle, screen: Screen) -> Result<(), String> {
    let gen = screen.advance();
    let Some(win) = app.get_webview_window(screen.label()) else {
        return Ok(());
    };
    let _ = win.set_always_on_top(false);
    let _ = win.set_fullscreen(false);
    let _ = win.hide();
    let _ = win.destroy();
    // 确认真的没了；没了才算关闭成功
    for _ in 0..10 {
        sleep_ms(50).await;
        if screen.generation().load(Ordering::SeqCst) != gen {
            return Ok(());
        }
        match app.get_webview_window(screen.label()) {
            None => {
                return Ok(());
            }
            Some(w) => {
                let _ = w.hide();
                let _ = w.destroy();
            }
        }
    }
    if app.get_webview_window(screen.label()).is_some() {
        return Err("输出窗口未能关闭，请重试".into());
    }
    Ok(())
}

/// 上次「关主窗口」的时间（毫秒）与前端确认状态。
/// 若主界面真正卡死（未回执处理），1.2–8 秒内再次点 ✕ 则强制退出；
/// 若主界面正常弹出确认框或用户点过取消，则不绕过确认直接强退，防止演出误触。
static LAST_CLOSE_ASK: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static CLOSE_HANDLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 第一次关闭先交给前端保存与确认；仅当主界面无响应（未调用 ack）且短时间内再次点击时强制退出。
pub fn should_intercept_close() -> bool {
    let now = now_ms();
    let last = LAST_CLOSE_ASK.load(std::sync::atomic::Ordering::SeqCst);
    let handled = CLOSE_HANDLED.load(std::sync::atomic::Ordering::SeqCst);
    let delta = now.saturating_sub(last);
    // 前端已正常接管（确认框打开中或已处理），或距离上次极短（防手抖双击）：继续拦截，不强退
    if handled || last == 0 || delta < 1200 || delta > 8000 {
        LAST_CLOSE_ASK.store(now, std::sync::atomic::Ordering::SeqCst);
        CLOSE_HANDLED.store(false, std::sync::atomic::Ordering::SeqCst);
        return true;
    }
    false
}

/// 前端接到 main:close-requested 后立即回执 active=true；用户点取消时回执 active=false 复位。
#[tauri::command]
pub fn close_request_handled(active: bool) {
    CLOSE_HANDLED.store(active, std::sync::atomic::Ordering::SeqCst);
    if !active {
        LAST_CLOSE_ASK.store(0, std::sync::atomic::Ordering::SeqCst);
    }
}

/// 用户确认退出：先关大屏再退出程序
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    destroy_output(&app);
    app.exit(0);
}

/// 主窗口关闭时一并销毁输出窗口，避免扩展屏上留下孤儿窗口、程序关不掉
pub fn destroy_output(app: &AppHandle) {
    for screen in [Screen::Live, Screen::Prompt] {
        screen.advance();
        if let Some(win) = app.get_webview_window(screen.label()) {
            let _ = win.set_always_on_top(false);
            let _ = win.hide();
            let _ = win.destroy();
        }
    }
}

/// 输出窗口置顶
#[tauri::command]
pub async fn set_output_always_on_top(app: AppHandle, on_top: bool) -> Result<(), String> {
    let win = app.get_webview_window("output").ok_or("输出窗口未打开")?;
    win.set_always_on_top(on_top).map_err(|e| e.to_string())?;
    Ok(())
}

/// 枚举所有显示器（Windows 实时直查 EnumDisplayMonitors，热切复制→扩展立即可见）
#[tauri::command]
pub async fn list_monitors(app: AppHandle) -> Result<Vec<MonitorInfo>, String> {
    collect_monitors(&app)
}

/// 将输出窗口放置到指定显示器（fullscreen=true 时铺满该屏）
#[tauri::command]
pub async fn place_output_on_monitor(
    app: AppHandle,
    index: usize,
    fullscreen: bool,
) -> Result<MonitorInfo, String> {
    let gen = Screen::Live.advance();
    // 分两步：先无边框铺满，再尝试独占全屏到该监视器
    let info = place_on_monitor(&app, Screen::Live, index, false, true)?;

    if fullscreen {
        tauri::async_runtime::spawn_blocking(|| {
            std::thread::sleep(std::time::Duration::from_millis(120));
        })
        .await
        .ok();
        if Screen::Live.generation().load(Ordering::SeqCst) != gen {
            return Ok(info);
        }

        if let Some(win) = app.get_webview_window("output") {
            let cx = info.x as f64 + info.width as f64 / 2.0;
            let cy = info.y as f64 + info.height as f64 / 2.0;
            // Tauri 2.12+：按监视器位置进入全屏（解决 Windows 跳回主屏）
            if win
                .set_fullscreen_on_monitor(PhysicalPosition::new(cx, cy))
                .is_err()
            {
                // 回退：保持无边框铺满（演出场景同样可用）
                let _ = place_on_monitor(&app, Screen::Live, index, false, false);
            } else {
                // 校验窗口是否落在目标屏；若仍跑偏则强制无边框铺满
                tauri::async_runtime::spawn_blocking(|| {
                    std::thread::sleep(std::time::Duration::from_millis(100));
                })
                .await
                .ok();
                if Screen::Live.generation().load(Ordering::SeqCst) != gen {
                    return Ok(info);
                }
                if !window_on_monitor(&win, &info) {
                    let _ = win.set_fullscreen(false);
                    let _ = place_on_monitor(&app, Screen::Live, index, false, false);
                }
            }
        }
    }

    // 跨屏（两块屏缩放比例不同）时 Windows 会在窗口挪过去后按新 DPI 再改一次窗口大小，
    // 晚到的这一次会把刚铺满的窗口改小 = 画面一圈黑边。后台盯一会儿，发现没铺满就校正
    watch_bounds(app, Screen::Live, info.clone(), gen);

    Ok(info)
}

/// 窗口是否正好铺满该屏（允许 2px 误差）
fn window_fills(win: &tauri::WebviewWindow, info: &MonitorInfo) -> bool {
    let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) else {
        return false;
    };
    (pos.x - info.x).abs() <= 2
        && (pos.y - info.y).abs() <= 2
        && (size.width as i64 - info.width as i64).abs() <= 2
        && (size.height as i64 - info.height as i64).abs() <= 2
}

/// 反复确认窗口铺满目标屏；没铺满就退出全屏改用无边框铺满（效果相同，最稳）
async fn ensure_fills(app: &AppHandle, screen: Screen, index: usize, info: &MonitorInfo, gen: u64) {
    for wait in [150u64, 250, 500, 1000] {
        sleep_ms(wait).await;
        if screen.generation().load(Ordering::SeqCst) != gen {
            return;
        }
        let Some(win) = app.get_webview_window(screen.label()) else {
            return;
        };
        if window_fills(&win, info) {
            continue;
        }
        // HDMI/LED 瞬断重排时优先按稳定显示器名匹配，绝不因序号漂移把大屏挪到主控屏上
        let target_idx = collect_monitors(app).ok().and_then(|list| {
            list.iter()
                .find(|m| !info.name.is_empty() && m.name == info.name)
                .map(|m| m.index)
                .or_else(|| {
                    list.iter()
                        .find(|m| m.index == index && m.is_primary == info.is_primary)
                        .map(|m| m.index)
                })
        });
        if let Some(ti) = target_idx {
            let _ = place_on_monitor(app, screen, ti, false, false);
        }
    }
}

fn contains_center(
    info: &MonitorInfo,
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
) -> bool {
    let x = i64::from(pos.x) - i64::from(info.x) + i64::from(size.width) / 2;
    let y = i64::from(pos.y) - i64::from(info.y) + i64::from(size.height) / 2;
    (0..i64::from(info.width)).contains(&x) && (0..i64::from(info.height)).contains(&y)
}

fn window_on_monitor(win: &tauri::WebviewWindow, info: &MonitorInfo) -> bool {
    let Ok(pos) = win.outer_position() else {
        return false;
    };
    let margin = 80;
    pos.x >= info.x - margin
        && pos.x < info.x + info.width as i32
        && pos.y >= info.y - margin
        && pos.y < info.y + info.height as i32
}

/// 无边框铺满指定显示器（投影/LED 最稳妥的方式）
fn place_on_monitor(
    app: &AppHandle,
    screen: Screen,
    index: usize,
    _fullscreen: bool,
    focus: bool,
) -> Result<MonitorInfo, String> {
    let win = app
        .get_webview_window(screen.label())
        .ok_or("请先打开输出窗口")?;
    let list = collect_monitors(app)?;
    let info = list
        .into_iter()
        .find(|i| i.index == index)
        .ok_or("显示器不存在")?;

    screen.check_target(app, &info)?;
    let _ = win.set_fullscreen(false);
    let _ = win.set_decorations(false);
    let _ = win.unmaximize();

    // Windows 多屏：先挪到监视器内一点，再贴齐原点，促使 DWM 认屏
    let _ = win.set_position(PhysicalPosition::new(info.x + 8, info.y + 8));
    let _ = win.set_size(PhysicalSize::new(
        info.width.saturating_sub(16).max(320),
        info.height.saturating_sub(16).max(240),
    ));
    let _ = win.set_position(PhysicalPosition::new(info.x, info.y));
    let _ = win.set_size(PhysicalSize::new(info.width, info.height));
    win.show().map_err(|e| e.to_string())?;
    if focus {
        let _ = win.set_focus();
    }

    Ok(info)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn win32_enumerate_monitors_returns_live_displays() {
        let list = enumerate_monitors_win32();
        assert!(
            !list.is_empty(),
            "should detect at least one active monitor"
        );
        assert!(list
            .iter()
            .all(|m| m.width > 0 && m.height > 0 && m.scale_factor > 0.0));
        assert!(list.iter().any(|m| m.is_primary));
    }
}

#[cfg(test)]
mod screen_tests {
    use super::*;
    #[test]
    fn negative_origin_and_adjacent_screen() {
        let left = MonitorInfo {
            index: 1,
            name: "left".into(),
            x: -1920,
            y: -200,
            width: 1920,
            height: 1080,
            scale_factor: 1.5,
            is_primary: false,
        };
        let size = PhysicalSize::new(1920, 1080);
        assert!(contains_center(
            &left,
            PhysicalPosition::new(-1920, -200),
            size
        ));
        assert!(!contains_center(&left, PhysicalPosition::new(-8, 0), size));
        assert!(!contains_center(
            &left,
            PhysicalPosition::new(-960, 0),
            size
        ));
    }

    #[test]
    fn independent_placement() {
        let live = Screen::Live.advance();
        let prompt = Screen::Prompt.advance();
        assert_eq!(Screen::Live.generation().load(Ordering::SeqCst), live);
        assert_ne!(Screen::Live.advance(), live);
        assert_eq!(Screen::Prompt.generation().load(Ordering::SeqCst), prompt);
        assert_ne!(Screen::Live.label(), Screen::Prompt.label());
    }
}
