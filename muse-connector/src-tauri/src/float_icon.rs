//! 桌面悬浮图标：小乖头像球，置顶显示连接状态，单击打开主窗口，可拖动，
//! 右键菜单打开 / 暂停连接 / 退出。显隐由设置页「桌面悬浮图标」开关控制
//! （DesktopState.floating_icon_enabled，默认开启）。
use crate::Services;
use tauri::menu::{ContextMenu, Menu, MenuItem, PredefinedMenuItem};
use tauri::{AppHandle, Emitter, Manager};

pub const FLOAT_LABEL: &str = "float";
const FLOAT_SIZE: f64 = 72.0;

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
    if let Some((x, y)) = float_position(app, desktop.float_x, desktop.float_y) {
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
    .inner_size(FLOAT_SIZE, FLOAT_SIZE)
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

/// 悬浮图标位置：优先上次拖到的位置（仍在主显示器范围内），否则主显示器右下角。
fn float_position(
    app: &AppHandle,
    saved_x: Option<i32>,
    saved_y: Option<i32>,
) -> Option<(i32, i32)> {
    let monitor = app.primary_monitor().ok().flatten()?;
    let origin = monitor.position();
    let size = monitor.size();
    let scale = monitor.scale_factor();
    let ball = (FLOAT_SIZE * scale).round() as i32;
    let margin = (24.0 * scale).round() as i32;
    let default = (
        origin.x + size.width as i32 - ball - margin,
        origin.y + size.height as i32 - ball - margin - (48.0 * scale).round() as i32,
    );
    match (saved_x, saved_y) {
        (Some(x), Some(y))
            if x >= origin.x - ball
                && y >= origin.y - ball
                && x <= origin.x + size.width as i32
                && y <= origin.y + size.height as i32 =>
        {
            Some((x, y))
        }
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
        language.text("暂停连接", "Pause connection", "接続を一時停止", "연결 일시 중지")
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
