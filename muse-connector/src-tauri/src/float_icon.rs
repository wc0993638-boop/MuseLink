//! 桌面悬浮图标：小乖头像球，置顶显示连接状态，单击打开主窗口，可拖动，
//! 右键菜单打开 / 暂停连接 / 退出。显隐由设置页「桌面悬浮图标」开关控制
//! （DesktopState.floating_icon_enabled，默认开启）。
use crate::Services;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use tauri::menu::{ContextMenu, Menu, MenuItem, PredefinedMenuItem};
use tauri::{AppHandle, Emitter, Manager};

pub const FLOAT_LABEL: &str = "float";
const FLOAT_WIDTH: f64 = 120.0;
const FLOAT_HEIGHT: f64 = 40.0;
/// 弹回后与屏幕工作区边缘保持的距离（逻辑像素）；0 表示贴到屏幕边缘才弹回、弹回后贴边。
const EDGE_MARGIN: f64 = 0.0;
static MOVE_GENERATION: AtomicU64 = AtomicU64::new(0);
static SNAPPING: AtomicBool = AtomicBool::new(false);

/// 悬浮图标被移动（拖动）后：等拖动停稳且鼠标松开，若图标越出屏幕
/// 工作区边缘，动画弹回工作区内（留 EDGE_MARGIN 边距）。
pub fn on_moved(app: &AppHandle) {
    if SNAPPING.load(Ordering::Relaxed) {
        return;
    }
    let generation = MOVE_GENERATION.fetch_add(1, Ordering::Relaxed) + 1;
    let handle = app.clone();
    std::thread::spawn(move || {
        // 位置连续约 250ms 不变且左键已松开，才算拖动结束；
        // 拖动中途停顿或按住不放时不抢位置，避免和原生拖动打架。
        let mut stable = 0;
        for _ in 0..200 {
            std::thread::sleep(std::time::Duration::from_millis(50));
            if MOVE_GENERATION.load(Ordering::Relaxed) != generation {
                return;
            }
            stable += 1;
            if stable >= 5 && !left_button_down() {
                snap_back(&handle);
                return;
            }
        }
    });
}

#[cfg(windows)]
fn left_button_down() -> bool {
    // VK_LBUTTON = 0x01；高位为 1 表示按下。
    unsafe { windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(0x01) < 0 }
}

#[cfg(not(windows))]
fn left_button_down() -> bool {
    false
}

fn snap_back(app: &AppHandle) {
    if SNAPPING.swap(true, Ordering::Relaxed) {
        return;
    }
    snap_back_inner(app);
    SNAPPING.store(false, Ordering::Relaxed);
}

fn snap_back_inner(app: &AppHandle) {
    let Some(window) = app.get_webview_window(FLOAT_LABEL) else {
        return;
    };
    let (Ok(position), Ok(size)) = (window.outer_position(), window.outer_size()) else {
        return;
    };
    let center = (
        position.x + size.width as i32 / 2,
        position.y + size.height as i32 / 2,
    );
    let Some(monitor) = nearest_monitor(app, center) else {
        return;
    };
    let work = monitor.work_area();
    let margin = (EDGE_MARGIN * monitor.scale_factor()).round() as i32;
    let target_x = position.x.clamp(
        work.position.x + margin,
        (work.position.x + work.size.width as i32 - size.width as i32 - margin)
            .max(work.position.x + margin),
    );
    let target_y = position.y.clamp(
        work.position.y + margin,
        (work.position.y + work.size.height as i32 - size.height as i32 - margin)
            .max(work.position.y + margin),
    );
    if target_x == position.x && target_y == position.y {
        return;
    }
    // 约 240ms ease-out 动画滑回，不瞬间跳变。
    let start = std::time::Instant::now();
    let duration = std::time::Duration::from_millis(240);
    loop {
        let elapsed = start.elapsed();
        let t = (elapsed.as_secs_f64() / duration.as_secs_f64()).min(1.0);
        let eased = 1.0 - (1.0 - t).powi(3);
        let x = position.x + ((target_x - position.x) as f64 * eased).round() as i32;
        let y = position.y + ((target_y - position.y) as f64 * eased).round() as i32;
        let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
        if t >= 1.0 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(16));
    }
    if let Some(state) = app.try_state::<Services>() {
        let _ = state.save_float_position(target_x, target_y);
    }
}

/// 离图标中心最近的显示器（图标被拖出屏幕时 current_monitor 可能为空）。
fn nearest_monitor(app: &AppHandle, center: (i32, i32)) -> Option<tauri::Monitor> {
    let monitors = app.available_monitors().ok()?;
    monitors.into_iter().min_by_key(|monitor| {
        let work = monitor.work_area();
        let dx = center
            .0
            .clamp(work.position.x, work.position.x + work.size.width as i32)
            - center.0;
        let dy = center
            .1
            .clamp(work.position.y, work.position.y + work.size.height as i32)
            - center.1;
        (dx as i64) * (dx as i64) + (dy as i64) * (dy as i64)
    })
}

/// 按当前设置显示或隐藏悬浮图标（启动时与设置开关变化后调用）。
pub fn sync(app: &AppHandle) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || sync_inner(&handle));
}

fn sync_inner(app: &AppHandle) {
    let Some(state) = app.try_state::<Services>() else {
        return;
    };
    if state.exiting.load(std::sync::atomic::Ordering::Relaxed) {
        return;
    }
    let desktop = state.desktop_state();
    if !desktop.floating_icon_enabled {
        if let Some(window) = app.get_webview_window(FLOAT_LABEL) {
            let _ = window.hide();
        }
        return;
    }
    let window = match app.get_webview_window(FLOAT_LABEL) {
        Some(window) => window,
        None => match create_float_window(app) {
            Ok(window) => window,
            Err(error) => {
                state.logs.runtime_entry(
                    "error",
                    &crate::profile::msgf(
                        "无法创建悬浮图标：{}",
                        "Could not create the floating icon: {}",
                        "フローティングアイコンを作成できませんでした: {}",
                        "플로팅 아이콘을 만들지 못했습니다: {}",
                        &[&error],
                    ),
                );
                return;
            }
        },
    };
    let _ = window.set_always_on_top(true);
    let _ = window.set_skip_taskbar(true);
    let actual = window.outer_size().ok().map(|size| (size.width as i32, size.height as i32));
    if let Some((x, y)) = float_position(app, desktop.float_x, desktop.float_y, actual) {
        let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
    }
    let _ = window.show();
    let _ = window.emit("bridge-snapshot", state.snapshot());
}

fn create_float_window(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    // 优先用 tauri.conf.json / tauri.windows.conf.json 里的 float 窗口配置；
    // 平台配置合并后若缺失该条目，退回手动构建，保证悬浮图标始终能出现。
    if let Some(config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == FLOAT_LABEL)
    {
        return tauri::WebviewWindowBuilder::from_config(app, config)?.build();
    }
    tauri::WebviewWindowBuilder::new(
        app,
        FLOAT_LABEL,
        tauri::WebviewUrl::App("index.html?float=1".into()),
    )
    .title("MuseLink")
    .inner_size(FLOAT_WIDTH, FLOAT_HEIGHT)
    .resizable(false)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .focused(false)
    .visible(false)
    .build()
}

/// 悬浮图标位置：优先上次拖到的位置（夹回主显示器工作区内，留边距），
/// 否则主显示器右下角。
fn float_position(
    app: &AppHandle,
    saved_x: Option<i32>,
    saved_y: Option<i32>,
    actual_size: Option<(i32, i32)>,
) -> Option<(i32, i32)> {
    let monitor = match (saved_x, saved_y) {
        (Some(x), Some(y)) => {
            nearest_monitor(app, (x, y)).or_else(|| app.primary_monitor().ok().flatten())?
        }
        _ => app.primary_monitor().ok().flatten()?,
    };
    let work = monitor.work_area();
    let scale = monitor.scale_factor();
    // 窗口已由前端缩到与胶囊同宽同高，夹回时用实际尺寸，贴边零间隙。
    let (ball_w, ball_h) = actual_size.unwrap_or((
        (FLOAT_WIDTH * scale).round() as i32,
        (FLOAT_HEIGHT * scale).round() as i32,
    ));
    let margin = (24.0 * scale).round() as i32;
    let edge = (EDGE_MARGIN * scale).round() as i32;
    let default = (
        work.position.x + work.size.width as i32 - ball_w - margin,
        work.position.y + work.size.height as i32 - ball_h - margin,
    );
    match (saved_x, saved_y) {
        (Some(x), Some(y)) => Some((
            x.clamp(
                work.position.x + edge,
                (work.position.x + work.size.width as i32 - ball_w - edge)
                    .max(work.position.x + edge),
            ),
            y.clamp(
                work.position.y + edge,
                (work.position.y + work.size.height as i32 - ball_h - edge)
                    .max(work.position.y + edge),
            ),
        )),
        _ => Some(default),
    }
}

/// 处理悬浮图标右键菜单点击；返回是否已处理（托盘菜单事件不走这里）。
pub fn handle_menu_event(app: &AppHandle, id: &str) -> bool {
    match id {
        "float-open" => {
            crate::tray::show_main(app);
            true
        }
        "float-toggle" => {
            toggle_connection(app);
            true
        }
        "float-quit" => {
            app.exit(0);
            true
        }
        _ => false,
    }
}

fn toggle_connection(app: &AppHandle) {
    let Some(state) = app.try_state::<Services>() else {
        return;
    };
    let state = state.inner().clone();
    tauri::async_runtime::spawn(async move {
        let enable = !state.desktop_state().desired_enabled;
        if let Err(error) = state.toggle(enable).await {
            state.logs.runtime_entry("error", &error);
        }
    });
}

#[tauri::command]
pub fn float_open_main(app: AppHandle) {
    crate::tray::show_main(&app);
}

#[tauri::command]
pub fn float_toggle_connection(app: AppHandle) {
    toggle_connection(&app);
}

#[tauri::command]
pub fn float_quit(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
pub fn float_save_position(x: i32, y: i32, state: tauri::State<'_, Services>) {
    let _ = state.save_float_position(x, y);
}

/// 右键菜单：打开主窗口 / 暂停或开启连接 / 退出，文案随界面语言。
#[tauri::command]
pub fn float_menu(
    app: AppHandle,
    window: tauri::Window,
    state: tauri::State<'_, Services>,
) -> Result<(), String> {
    let language = state.desktop_state().language;
    let toggle_text = if state.status().enabled {
        language.text(
            "暂停连接",
            "Pause connection",
            "接続を一時停止",
            "연결 일시 중지",
        )
    } else {
        language.text("开启连接", "Start connection", "接続を開始", "연결 시작")
    };
    let open = MenuItem::with_id(
        &app,
        "float-open",
        language.text(
            "打开主窗口",
            "Open main window",
            "メインウィンドウを開く",
            "메인 창 열기",
        ),
        true,
        None::<&str>,
    )
    .map_err(|error| error.to_string())?;
    let toggle = MenuItem::with_id(&app, "float-toggle", toggle_text, true, None::<&str>)
        .map_err(|error| error.to_string())?;
    let separator = PredefinedMenuItem::separator(&app).map_err(|error| error.to_string())?;
    let quit = MenuItem::with_id(
        &app,
        "float-quit",
        language.text("退出", "Quit", "終了", "종료"),
        true,
        None::<&str>,
    )
    .map_err(|error| error.to_string())?;
    let menu = Menu::with_items(&app, &[&open, &toggle, &separator, &quit])
        .map_err(|error| error.to_string())?;
    menu.popup(window).map_err(|error| error.to_string())
}
