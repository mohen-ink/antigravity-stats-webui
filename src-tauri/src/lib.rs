pub mod collector;
pub mod models;
pub mod pricing;
pub mod protobuf;
pub mod session_detail;

use collector::CollectorEngine;
use models::{
    CallsQuery, CallsResponse, HealthResponse, OverviewResponse, PricingConfigResponse,
    PricingMutationResponse, PricingRule, SessionDetailResponse, SessionsQuery, SessionsResponse,
};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, State, Window};
use tauri_plugin_window_state::StateFlags;

pub struct AppState {
    pub engine: Arc<Mutex<CollectorEngine>>,
}

#[cfg(windows)]
fn apply_windows_dwm_chrome(window: &tauri::WebviewWindow, dark: bool) {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_USE_IMMERSIVE_DARK_MODE,
        DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
    };

    if let Ok(hwnd_raw) = window.hwnd() {
        let hwnd = HWND(hwnd_raw.0);
        unsafe {
            let corner_pref = DWMWCP_ROUND;
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &corner_pref as *const _ as *const _,
                std::mem::size_of_val(&corner_pref) as u32,
            );

            let dark_flag: i32 = if dark { 1 } else { 0 };
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_USE_IMMERSIVE_DARK_MODE,
                &dark_flag as *const _ as *const _,
                std::mem::size_of_val(&dark_flag) as u32,
            );

            // COLORREF is 0x00BBGGRR: zinc-800 (#27272a) in dark, zinc-200 (#e4e4e7) in light
            let border_color: u32 = if dark { 0x002a2727 } else { 0x00e7e4e4 };
            let _ = DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR,
                &border_color as *const _ as *const _,
                std::mem::size_of_val(&border_color) as u32,
            );
        }
    }
}

#[cfg(not(windows))]
fn apply_windows_dwm_chrome(_window: &tauri::WebviewWindow, _dark: bool) {}

fn resolve_custom_pricing_path(app: &tauri::App) -> PathBuf {
    let target = app
        .path()
        .app_data_dir()
        .map(|d| d.join("custom-pricing.json"))
        .unwrap_or_else(|_| PathBuf::from("data").join("custom-pricing.json"));

    if !target.exists() {
        // One-time migration from legacy WebUI data/custom-pricing.json if present
        let legacy = PathBuf::from("data").join("custom-pricing.json");
        if legacy.exists() {
            if let Some(parent) = target.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::copy(&legacy, &target);
        }
    }
    target
}

#[tauri::command]
async fn get_health(
    state: State<'_, AppState>,
    force: Option<bool>,
) -> Result<HealthResponse, String> {
    let engine = Arc::clone(&state.engine);
    let force_val = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = engine.lock().map_err(|e| format!("锁异常: {}", e))?;
        Ok(guard.get_health(force_val))
    })
    .await
    .map_err(|e| format!("任务执行失败: {}", e))?
}

#[tauri::command]
async fn get_overview(
    state: State<'_, AppState>,
    period: Option<String>,
    source: Option<String>,
    force: Option<bool>,
) -> Result<OverviewResponse, String> {
    let engine = Arc::clone(&state.engine);
    let p = period.unwrap_or_else(|| "all".into());
    let s = source.unwrap_or_else(|| "all".into());
    let f = force.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = engine.lock().map_err(|e| format!("锁异常: {}", e))?;
        Ok(guard.get_overview(&p, &s, f))
    })
    .await
    .map_err(|e| format!("任务执行失败: {}", e))?
}

#[tauri::command]
async fn get_sessions(
    state: State<'_, AppState>,
    query: Option<SessionsQuery>,
) -> Result<SessionsResponse, String> {
    let engine = Arc::clone(&state.engine);
    let q = query.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = engine.lock().map_err(|e| format!("锁异常: {}", e))?;
        Ok(guard.get_sessions(q))
    })
    .await
    .map_err(|e| format!("任务执行失败: {}", e))?
}

#[tauri::command]
async fn get_session_detail(
    state: State<'_, AppState>,
    session_id: String,
    source: Option<String>,
) -> Result<SessionDetailResponse, String> {
    let engine = Arc::clone(&state.engine);
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = engine.lock().map_err(|e| format!("锁异常: {}", e))?;
        guard.get_session_detail(&session_id, source.as_deref())
    })
    .await
    .map_err(|e| format!("任务执行失败: {}", e))?
}

#[tauri::command]
async fn get_calls(
    state: State<'_, AppState>,
    query: Option<CallsQuery>,
) -> Result<CallsResponse, String> {
    let engine = Arc::clone(&state.engine);
    let q = query.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = engine.lock().map_err(|e| format!("锁异常: {}", e))?;
        Ok(guard.get_calls(q))
    })
    .await
    .map_err(|e| format!("任务执行失败: {}", e))?
}

#[tauri::command]
async fn get_pricing_config(state: State<'_, AppState>) -> Result<PricingConfigResponse, String> {
    let engine = Arc::clone(&state.engine);
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = engine.lock().map_err(|e| format!("锁异常: {}", e))?;
        Ok(guard.get_pricing_config())
    })
    .await
    .map_err(|e| format!("任务执行失败: {}", e))?
}

#[tauri::command]
async fn save_custom_pricing(
    state: State<'_, AppState>,
    model_key: String,
    rules: Vec<PricingRule>,
) -> Result<PricingMutationResponse, String> {
    let engine = Arc::clone(&state.engine);
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = engine.lock().map_err(|e| format!("锁异常: {}", e))?;
        guard.save_custom_pricing(&model_key, rules)
    })
    .await
    .map_err(|e| format!("任务执行失败: {}", e))?
}

#[tauri::command]
async fn delete_custom_pricing(
    state: State<'_, AppState>,
    model_key: String,
) -> Result<PricingMutationResponse, String> {
    let engine = Arc::clone(&state.engine);
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = engine.lock().map_err(|e| format!("锁异常: {}", e))?;
        guard.delete_custom_pricing(&model_key)
    })
    .await
    .map_err(|e| format!("任务执行失败: {}", e))?
}

#[tauri::command]
async fn reset_all_custom_pricing(
    state: State<'_, AppState>,
) -> Result<PricingMutationResponse, String> {
    let engine = Arc::clone(&state.engine);
    tauri::async_runtime::spawn_blocking(move || {
        let mut guard = engine.lock().map_err(|e| format!("锁异常: {}", e))?;
        guard.reset_all_custom_pricing()
    })
    .await
    .map_err(|e| format!("任务执行失败: {}", e))?
}

#[tauri::command]
fn sync_window_theme(window: Window, dark: bool) {
    if let Some(wv) = window.app_handle().get_webview_window(window.label()) {
        apply_windows_dwm_chrome(&wv, dark);
    }
}

#[tauri::command]
fn reveal_main_window(window: Window, dark: Option<bool>) {
    if let Some(wv) = window.app_handle().get_webview_window(window.label()) {
        apply_windows_dwm_chrome(&wv, dark.unwrap_or(true));
        let _ = wv.show();
        let _ = wv.set_focus();
    }
}

fn show_and_focus_main(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_and_focus_main(app);
        }))
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(StateFlags::all() - StateFlags::VISIBLE)
                .build(),
        )
        .setup(|app| {
            let custom_pricing_path = resolve_custom_pricing_path(app);
            let engine = Arc::new(Mutex::new(CollectorEngine::new(custom_pricing_path)));
            app.manage(AppState { engine });

            if let Some(main_win) = app.get_webview_window("main") {
                apply_windows_dwm_chrome(&main_win, true);
            }

            // Build system tray icon & menu
            let show_item = MenuItem::with_id(app, "show", "显示观测台", true, None::<&str>)?;
            let hide_item = MenuItem::with_id(app, "hide", "隐藏到托盘", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &hide_item, &sep, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("Antigravity Stats — 本地观测台")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_and_focus_main(app),
                    "hide" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.hide();
                        }
                    }
                    "quit" => {
                        app.exit(0);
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
                        let app = tray.app_handle();
                        if let Some(win) = app.get_webview_window("main") {
                            let visible = win.is_visible().unwrap_or(false);
                            let minimized = win.is_minimized().unwrap_or(false);
                            if visible && !minimized {
                                let _ = win.hide();
                            } else {
                                show_and_focus_main(app);
                            }
                        }
                    }
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let _ = tray_builder.build(app)?;

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_health,
            get_overview,
            get_sessions,
            get_session_detail,
            get_calls,
            get_pricing_config,
            save_custom_pricing,
            delete_custom_pricing,
            reset_all_custom_pricing,
            sync_window_theme,
            reveal_main_window,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Antigravity Stats");
}
