//! 托盘使用统一的应用图标；连接状态显示在提示和菜单中。
use crate::{
    Services,
    profile::Language,
    tunnel::{Health, TunnelStatus},
    updater::UpdaterRuntime,
};
use std::sync::Mutex;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
struct TrayItems {
    toggle: MenuItem<tauri::Wry>,
    status: MenuItem<tauri::Wry>,
    update: MenuItem<tauri::Wry>,
    show: MenuItem<tauri::Wry>,
    quit: MenuItem<tauri::Wry>,
    cache: Mutex<TrayRenderCache>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct TrayRenderState {
    tooltip: String,
    status_text: String,
    update_text: Option<String>,
    toggle_text: &'static str,
    toggle_enabled: bool,
    show_text: &'static str,
    quit_text: &'static str,
    show_update_item: bool,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct TrayRenderCache {
    tooltip: Option<String>,
    status_text: Option<String>,
    update_text: Option<String>,
    toggle_text: Option<&'static str>,
    toggle_enabled: Option<bool>,
    show_text: Option<&'static str>,
    quit_text: Option<&'static str>,
    has_update_item: bool,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct TrayRenderDiff {
    tooltip: bool,
    status_text: bool,
    update_text: bool,
    toggle_text: bool,
    toggle_enabled: bool,
    show_text: bool,
    quit_text: bool,
    menu_structure: bool,
}

impl TrayRenderDiff {
    fn is_empty(self) -> bool {
        !(self.tooltip
            || self.status_text
            || self.update_text
            || self.toggle_text
            || self.toggle_enabled
            || self.show_text
            || self.quit_text
            || self.menu_structure)
    }
}

#[derive(Debug, Default, Clone, Copy)]
struct TrayApplyResult {
    tooltip: bool,
    status_text: bool,
    update_text: bool,
    toggle_text: bool,
    toggle_enabled: bool,
    show_text: bool,
    quit_text: bool,
    menu_structure: bool,
}

impl TrayRenderCache {
    fn diff(&self, next: &TrayRenderState) -> TrayRenderDiff {
        TrayRenderDiff {
            tooltip: self.tooltip.as_deref() != Some(next.tooltip.as_str()),
            status_text: self.status_text.as_deref() != Some(next.status_text.as_str()),
            update_text: next.update_text.is_some() && self.update_text != next.update_text,
            toggle_text: self.toggle_text != Some(next.toggle_text),
            toggle_enabled: self.toggle_enabled != Some(next.toggle_enabled),
            show_text: self.show_text != Some(next.show_text),
            quit_text: self.quit_text != Some(next.quit_text),
            menu_structure: self.has_update_item != next.show_update_item,
        }
    }

    fn matches(&self, next: &TrayRenderState) -> bool {
        self.diff(next).is_empty()
    }

    fn commit(&mut self, next: &TrayRenderState, applied: TrayApplyResult) {
        if applied.tooltip {
            self.tooltip = Some(next.tooltip.clone());
        }
        if applied.status_text {
            self.status_text = Some(next.status_text.clone());
        }
        if applied.update_text {
            self.update_text = next.update_text.clone();
        }
        if applied.toggle_text {
            self.toggle_text = Some(next.toggle_text);
        }
        if applied.toggle_enabled {
            self.toggle_enabled = Some(next.toggle_enabled);
        }
        if applied.show_text {
            self.show_text = Some(next.show_text);
        }
        if applied.quit_text {
            self.quit_text = Some(next.quit_text);
        }
        if applied.menu_structure {
            self.has_update_item = next.show_update_item;
        }
    }
}

pub fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", "", false, None::<&str>)?;
    let update = MenuItem::with_id(app, "update", "", true, None::<&str>)?;
    let toggle = MenuItem::with_id(app, "toggle", "", true, None::<&str>)?;
    let show = MenuItem::with_id(app, "show", "", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&status, &toggle, &show, &sep, &quit])?;
    app.manage(TrayItems {
        toggle,
        status,
        update,
        show,
        quit,
        cache: Mutex::new(TrayRenderCache::default()),
    });
    TrayIconBuilder::with_id("main")
        .icon(tauri::include_image!("icons/32x32.png"))
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show_main(app),
            "update" => crate::updater::open_update_prompt(app),
            "quit" => app.exit(0),
            "toggle" => {
                let state = app.state::<Services>().inner().clone();
                tauri::async_runtime::spawn(async move {
                    let enable = !state.desktop_state().desired_enabled;
                    if let Err(e) = state.toggle(enable).await {
                        state.logs.runtime_entry("error", &e);
                    }
                });
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    refresh_inner(app);
    Ok(())
}
pub fn spawn_status_watcher(app: AppHandle, mut rx: tokio::sync::watch::Receiver<TunnelStatus>) {
    tauri::async_runtime::spawn(async move {
        while rx.changed().await.is_ok() {
            refresh(&app);
        }
    });
}
pub fn refresh(app: &AppHandle) {
    // 后台巡检每 15 秒刷新一次 TunnelStatus（含 last_check 时间戳），但托盘展示文案大多未变。
    // 先在当前线程做一次纯数据比对，无变化时直接跳过 run_on_main_thread 调度与 GTK/D-Bus 调用。
    if let Some(next) = compute_render_state(app)
        && let Some(items) = app.try_state::<TrayItems>()
        && let Ok(cache) = items.cache.lock()
        && cache.matches(&next)
    {
        return;
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        refresh_inner(&handle);
    });
}
fn update_menu_label(language: Language, version: &str) -> String {
    crate::profile::msgf_for(
        language,
        "发现新版本 v{}",
        "New version v{}",
        "新しいバージョン v{}",
        "새 버전 v{}",
        &[&version],
    )
}
fn build_render_state(
    language: Language,
    status: &TunnelStatus,
    available_version: Option<&str>,
    pending_approvals: usize,
    task_counts: (usize, usize),
    has_pending_switch: bool,
    grant_count: usize,
    has_full_grant: bool,
) -> TrayRenderState {
    let health = health_label(&status.health, language);
    let mut tooltip = format!("{} · {health}", language.product_name());
    if let Some(version) = available_version {
        tooltip.push('\n');
        tooltip.push_str(&update_menu_label(language, version));
    }
    if pending_approvals > 0 {
        tooltip.push('\n');
        tooltip.push_str(&crate::profile::msgf_for(
            language,
            "待审批命令：{} 条",
            "Pending approvals: {}",
            "承認待ちコマンド：{} 件",
            "승인 대기 명령: {}건",
            &[&pending_approvals],
        ));
    }
    let (queued_tasks, attention_tasks) = task_counts;
    if attention_tasks > 0 {
        tooltip.push('\n');
        tooltip.push_str(&crate::profile::msgf_for(
            language,
            "协作任务待处理：{} 项",
            "Collaboration tasks needing attention: {}",
            "対応待ちの連携タスク：{} 件",
            "확인 필요한 협업 작업: {}건",
            &[&attention_tasks],
        ));
    }
    if queued_tasks > 0 {
        tooltip.push('\n');
        tooltip.push_str(&crate::profile::msgf_for(
            language,
            "等待本机 Agent 接取：{} 项",
            "Tasks awaiting local Agent claim: {}",
            "ローカル Agent 受注待ち：{} 件",
            "로컬 Agent 수락 대기: {}건",
            &[&queued_tasks],
        ));
    }
    if has_pending_switch {
        tooltip.push('\n');
        tooltip.push_str(language.text(
            "待确认连接方式切换：1 条",
            "Pending connection switch confirmation",
            "接続方式の切り替え確認待ち：1 件",
            "연결 방식 전환 확인 대기: 1건",
        ));
    }
    if grant_count > 0 {
        tooltip.push('\n');
        if grant_count == 1 {
            tooltip.push_str(if has_full_grant {
                language.text(
                    "⚠ 高风险限时免审批进行中",
                    "⚠ High-risk full auto-approve active",
                    "⚠ 高リスク期限付き自動承認が有効",
                    "⚠ 고위험 시간 제한 자동 승인 활성 중",
                )
            } else {
                language.text(
                    "沙箱内限时免审批进行中",
                    "Sandbox timed auto-approve active",
                    "サンドボックス期限付き自動承認が有効",
                    "샌드박스 시간 제한 자동 승인 활성 중",
                )
            });
        } else {
            let line = if has_full_grant {
                crate::profile::msgf_for(
                    language,
                    "⚠ 高风险限时免审批进行中（共 {} 个令牌）",
                    "⚠ High-risk full auto-approve active ({} tokens)",
                    "⚠ 高リスク期限付き自動承認が有効（計 {} トークン）",
                    "⚠ 고위험 시간 제한 자동 승인 활성 중(총 {}개 토큰)",
                    &[&grant_count],
                )
            } else {
                crate::profile::msgf_for(
                    language,
                    "沙箱内限时免审批进行中（共 {} 个令牌）",
                    "Sandbox timed auto-approve active ({} tokens)",
                    "サンドボックス期限付き自動承認が有効（計 {} トークン）",
                    "샌드박스 시간 제한 자동 승인 활성 중(총 {}개 토큰)",
                    &[&grant_count],
                )
            };
            tooltip.push_str(&line);
        }
    }
    if language == Language::Chinese {
        tooltip.push('\n');
        tooltip.push_str(&status.note);
    }
    let status_text = crate::profile::msgf_for(
        language,
        "状态：{}",
        "Status: {}",
        "ステータス：{}",
        "상태: {}",
        &[&health],
    );
    let update_text = available_version.map(|version| update_menu_label(language, version));
    let toggle_text = if status.enabled {
        language.text(
            "暂停连接",
            "Pause connection",
            "接続を一時停止",
            "연결 일시 중지",
        )
    } else {
        language.text("开启连接", "Start connection", "接続を開始", "연결 시작")
    };
    let toggle_enabled = !matches!(status.health, Health::Starting | Health::Stopping);
    let show_text = language.text(
        "打开主窗口",
        "Open main window",
        "メインウィンドウを開く",
        "메인 창 열기",
    );
    let quit_text = language.text("退出", "Quit", "終了", "종료");
    TrayRenderState {
        tooltip,
        status_text,
        update_text,
        toggle_text,
        toggle_enabled,
        show_text,
        quit_text,
        show_update_item: available_version.is_some(),
    }
}
fn compute_render_state(app: &AppHandle) -> Option<TrayRenderState> {
    let state = app.try_state::<Services>()?;
    let language = state.desktop_state().language;
    let status = state.status();
    let available_version = app
        .try_state::<UpdaterRuntime>()
        .and_then(|runtime| runtime.available_version());
    let pending = state.pending_approval_count();
    let task_counts = state.agent_tasks().attention_counts();
    let has_switch = state.has_pending_connection_switch();
    let (grant_count, has_full) = state.active_timed_grant_summary();
    Some(build_render_state(
        language,
        &status,
        available_version.as_deref(),
        pending,
        task_counts,
        has_switch,
        grant_count,
        has_full,
    ))
}
fn refresh_inner(app: &AppHandle) {
    let Some(next) = compute_render_state(app) else {
        return;
    };
    let Some(items) = app.try_state::<TrayItems>() else {
        return;
    };
    let diff = {
        let Ok(cache) = items.cache.lock() else {
            return;
        };
        cache.diff(&next)
    };
    if diff.is_empty() {
        return;
    }
    let mut applied = TrayApplyResult::default();
    let tray = app.tray_by_id("main");
    if diff.tooltip
        && let Some(tray) = tray.as_ref()
    {
        applied.tooltip = tray.set_tooltip(Some(next.tooltip.clone())).is_ok();
    }
    if diff.status_text {
        applied.status_text = items.status.set_text(&next.status_text).is_ok();
    }
    if diff.update_text
        && let Some(text) = next.update_text.as_deref()
    {
        applied.update_text = items.update.set_text(text).is_ok();
    }
    if diff.toggle_text {
        applied.toggle_text = items.toggle.set_text(next.toggle_text).is_ok();
    }
    if diff.toggle_enabled {
        applied.toggle_enabled = items.toggle.set_enabled(next.toggle_enabled).is_ok();
    }
    if diff.show_text {
        applied.show_text = items.show.set_text(next.show_text).is_ok();
    }
    if diff.quit_text {
        applied.quit_text = items.quit.set_text(next.quit_text).is_ok();
    }
    if diff.menu_structure
        && let Some(tray) = tray.as_ref()
        && let Ok(sep) = PredefinedMenuItem::separator(app)
    {
        let menu = if next.show_update_item {
            Menu::with_items(
                app,
                &[
                    &items.status,
                    &items.update,
                    &items.toggle,
                    &items.show,
                    &sep,
                    &items.quit,
                ],
            )
        } else {
            Menu::with_items(
                app,
                &[&items.status, &items.toggle, &items.show, &sep, &items.quit],
            )
        };
        if let Ok(menu) = menu {
            applied.menu_structure = tray.set_menu(Some(menu)).is_ok();
        }
    }
    if let Ok(mut cache) = items.cache.lock() {
        cache.commit(&next, applied);
    }
}

fn health_label(health: &Health, language: Language) -> &'static str {
    match health {
        Health::Up => language.text(
            "连接已配置",
            "Connection configured",
            "接続が設定済み",
            "연결 구성됨",
        ),
        Health::Degraded => {
            language.text("需要检查", "Needs attention", "確認が必要です", "확인 필요")
        }
        Health::Down => language.text(
            "文件服务异常",
            "File service error",
            "ファイルサービスエラー",
            "파일 서비스 오류",
        ),
        Health::Paused => language.text("本应用已暂停", "Paused", "一時停止済み", "일시 중지됨"),
        Health::Unknown => language.text("尚未探测", "Unchecked", "未確認", "확인 전"),
        Health::Starting => language.text("正在开启", "Starting", "開始中", "시작 중"),
        Health::Stopping => language.text("正在暂停", "Pausing", "一時停止中", "일시 중지 중"),
        Health::Conflict => language.text("端口冲突", "Port conflict", "ポートの競合", "포트 충돌"),
    }
}
pub fn show_main(app: &AppHandle) {
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        let Some(state) = handle.try_state::<Services>() else {
            return;
        };
        if state.exiting.load(std::sync::atomic::Ordering::Relaxed) {
            return;
        }
        if let Err(error) = open_main(&handle) {
            state.logs.runtime_entry(
                "error",
                &crate::profile::msgf(
                    "无法打开主窗口：{}",
                    "Could not open the main window: {}",
                    "メインウィンドウを開けませんでした: {}",
                    "메인 창을 열지 못했습니다: {}",
                    &[&error],
                ),
            );
        }
    }) && let Some(state) = app.try_state::<Services>()
    {
        state.logs.runtime_entry(
            "error",
            &crate::profile::msgf(
                "无法调度主窗口：{}",
                "Could not schedule the main window: {}",
                "メインウィンドウをスケジュールできませんでした: {}",
                "메인 창을 예약하지 못했습니다: {}",
                &[&error],
            ),
        );
    }
}

pub(crate) fn open_main(app: &AppHandle) -> tauri::Result<tauri::WebviewWindow> {
    let window = if let Some(window) = app.get_webview_window("main") {
        window
    } else {
        let config = app
            .config()
            .app
            .windows
            .iter()
            .find(|window| window.label == "main")
            .expect("main window is configured");
        tauri::WebviewWindowBuilder::from_config(app, config)?.build()?
    };
    let state = app.state::<Services>();
    let _ = window.set_title(&state.profile.window_title(state.desktop_state().language));
    window.unminimize()?;
    window.show()?;
    crate::set_main_window_visible(app, true);
    let _ = window.emit("desktop-visibility", true);
    let _ = window.emit("bridge-snapshot", state.snapshot());
    let _ = window.set_focus();
    Ok(window)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_status(health: Health, enabled: bool, note: &str) -> TunnelStatus {
        TunnelStatus {
            health,
            enabled,
            note: note.to_string(),
            last_check: "2026-12-15T10:00:00Z".to_string(),
            ..TunnelStatus::default()
        }
    }

    fn all_applied(diff: TrayRenderDiff) -> TrayApplyResult {
        TrayApplyResult {
            tooltip: diff.tooltip,
            status_text: diff.status_text,
            update_text: diff.update_text,
            toggle_text: diff.toggle_text,
            toggle_enabled: diff.toggle_enabled,
            show_text: diff.show_text,
            quit_text: diff.quit_text,
            menu_structure: diff.menu_structure,
        }
    }

    #[test]
    fn tray_cache_skips_unchanged_ticks_when_only_last_check_changes() {
        let mut cache = TrayRenderCache::default();
        let first = build_render_state(
            Language::English,
            &sample_status(Health::Up, true, "Ready"),
            None,
            0,
            (0, 0),
            false,
            0,
            false,
        );
        let initial_diff = cache.diff(&first);
        assert!(initial_diff.tooltip);
        assert!(initial_diff.status_text);
        assert!(!initial_diff.update_text);
        assert!(initial_diff.toggle_text);
        assert!(initial_diff.toggle_enabled);
        assert!(initial_diff.show_text);
        assert!(initial_diff.quit_text);
        assert!(!initial_diff.menu_structure);
        cache.commit(&first, all_applied(initial_diff));

        let mut next_tick_status = sample_status(Health::Up, true, "Ready");
        next_tick_status.last_check = "2026-12-15T10:00:15Z".to_string();
        let second = build_render_state(
            Language::English,
            &next_tick_status,
            None,
            0,
            (0, 0),
            false,
            0,
            false,
        );
        assert!(cache.matches(&second));
        assert!(cache.diff(&second).is_empty());
    }

    #[test]
    fn tray_cache_only_marks_changed_fields_and_retries_failed_apply() {
        let mut cache = TrayRenderCache::default();
        let baseline = build_render_state(
            Language::Chinese,
            &sample_status(Health::Up, true, "连接正常"),
            None,
            0,
            (0, 0),
            false,
            0,
            false,
        );
        let initial_diff = cache.diff(&baseline);
        cache.commit(&baseline, all_applied(initial_diff));

        let with_update = build_render_state(
            Language::Chinese,
            &sample_status(Health::Up, true, "连接正常"),
            Some("0.6.7"),
            1,
            (1, 2),
            false,
            0,
            false,
        );
        let diff = cache.diff(&with_update);
        assert!(diff.tooltip);
        assert!(!diff.status_text);
        assert!(diff.update_text);
        assert!(!diff.toggle_text);
        assert!(!diff.toggle_enabled);
        assert!(!diff.show_text);
        assert!(!diff.quit_text);
        assert!(diff.menu_structure);

        // Simulate tooltip failing while update text & menu structure succeed.
        cache.commit(
            &with_update,
            TrayApplyResult {
                tooltip: false,
                update_text: true,
                menu_structure: true,
                ..TrayApplyResult::default()
            },
        );
        let retry_diff = cache.diff(&with_update);
        assert!(retry_diff.tooltip);
        assert!(!retry_diff.update_text);
        assert!(!retry_diff.menu_structure);

        cache.commit(
            &with_update,
            TrayApplyResult {
                tooltip: true,
                ..TrayApplyResult::default()
            },
        );
        assert!(cache.matches(&with_update));
    }

    #[test]
    fn tray_cache_updates_only_menu_structure_when_update_clears() {
        let mut cache = TrayRenderCache::default();
        let with_update = build_render_state(
            Language::English,
            &sample_status(Health::Up, true, "Ready"),
            Some("0.6.7"),
            0,
            (0, 0),
            false,
            0,
            false,
        );
        let diff = cache.diff(&with_update);
        cache.commit(&with_update, all_applied(diff));

        let cleared = build_render_state(
            Language::English,
            &sample_status(Health::Up, true, "Ready"),
            None,
            0,
            (0, 0),
            false,
            0,
            false,
        );
        let clear_diff = cache.diff(&cleared);
        assert!(clear_diff.tooltip);
        assert!(!clear_diff.update_text);
        assert!(clear_diff.menu_structure);
        assert!(!clear_diff.status_text);
    }
}
