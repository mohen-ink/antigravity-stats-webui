pub mod collector;
pub mod models;
pub mod pricing;
pub mod protobuf;
pub mod session_detail;
pub mod updater;

use collector::CollectorEngine;
use models::{
    CallsQuery, CallsResponse, HealthResponse, OverviewResponse, PricingConfigResponse,
    PricingMutationResponse, PricingRule, SessionDetailResponse, SessionsQuery, SessionsResponse,
};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, Window, WindowEvent};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

pub struct AppState {
    pub engine: Arc<Mutex<CollectorEngine>>,
    pub minimize_to_tray: AtomicBool,
    pub close_behavior: Mutex<String>,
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

#[tauri::command]
fn sync_desktop_behavior(
    state: State<'_, AppState>,
    minimize_to_tray: bool,
    close_behavior: String,
) {
    state
        .minimize_to_tray
        .store(minimize_to_tray, Ordering::Relaxed);
    let normalized = match close_behavior.as_str() {
        "tray" => "tray",
        "exit" => "exit",
        _ => "ask",
    };
    if let Ok(mut guard) = state.close_behavior.lock() {
        *guard = normalized.to_string();
    }
}

#[tauri::command]
fn hide_to_tray(window: Window) {
    let _ = window.hide();
}

fn quit_application(app: &AppHandle) {
    let _ = app.save_window_state(StateFlags::all() - StateFlags::VISIBLE);
    app.exit(0);
}

#[tauri::command]
fn quit_app(app: AppHandle) {
    quit_application(&app);
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct AppMetaResponse {
    version: String,
    install_mode: String,
    repo_url: String,
    manifest_url: String,
}

#[tauri::command]
fn get_app_meta() -> AppMetaResponse {
    AppMetaResponse {
        version: updater::current_app_version(),
        install_mode: updater::detect_install_mode().to_string(),
        repo_url: format!("https://github.com/{}/{}", updater::REPO_OWNER, updater::REPO_NAME),
        manifest_url: updater::MANIFEST_URL.to_string(),
    }
}

#[tauri::command]
async fn check_for_updates(mirror_url: Option<String>) -> Result<updater::UpdateCheckResult, String> {
    updater::check_for_updates(mirror_url).await
}

#[tauri::command]
async fn install_update(
    app: AppHandle,
    download_url: String,
    asset_name: String,
    expected_sha256: String,
    install_mode: String,
) -> Result<(), String> {
    updater::download_and_install_update(
        &app,
        download_url,
        asset_name,
        expected_sha256,
        install_mode,
    )
    .await?;
    quit_application(&app);
    Ok(())
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return Err("仅支持打开 http/https 链接".to_string());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", trimmed])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| format!("无法打开浏览器: {}", e))?;
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("无法打开浏览器: {}", e))?;
        return Ok(());
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(trimmed)
            .spawn()
            .map_err(|e| format!("无法打开浏览器: {}", e))?;
        Ok(())
    }
}

fn show_and_focus_main(app: &AppHandle) {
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
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let app = window.app_handle();
                    let behavior = app
                        .try_state::<AppState>()
                        .and_then(|s| s.close_behavior.lock().ok().map(|g| g.clone()))
                        .unwrap_or_else(|| "ask".to_string());

                    match behavior.as_str() {
                        "tray" => {
                            let _ = window.hide();
                        }
                        "exit" => {
                            quit_application(app);
                        }
                        _ => {
                            show_and_focus_main(app);
                            let _ = window.emit("app-close-requested", ());
                        }
                    }
                }
                WindowEvent::Resized(_) => {
                    let minimize_to_tray = window
                        .app_handle()
                        .try_state::<AppState>()
                        .map(|s| s.minimize_to_tray.load(Ordering::Relaxed))
                        .unwrap_or(true);
                    if minimize_to_tray && window.is_minimized().unwrap_or(false) {
                        let _ = window.hide();
                    }
                }
                _ => {}
            }
        })
        .setup(|app| {
            let custom_pricing_path = resolve_custom_pricing_path(app);
            let engine = Arc::new(Mutex::new(CollectorEngine::new(custom_pricing_path)));
            app.manage(AppState {
                engine,
                minimize_to_tray: AtomicBool::new(true),
                close_behavior: Mutex::new("ask".to_string()),
            });

            if let Some(main_win) = app.get_webview_window("main") {
                apply_windows_dwm_chrome(&main_win, true);
            }

            // Build system tray icon & menu
            let show_item = MenuItem::with_id(app, "show", "显示观测台", true, None::<&str>)?;
            let hide_item = MenuItem::with_id(app, "hide", "隐藏到托盘", true, None::<&str>)?;
            let settings_item =
                MenuItem::with_id(app, "settings", "应用设置", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[&show_item, &hide_item, &settings_item, &sep, &quit_item],
            )?;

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
                    "settings" => {
                        show_and_focus_main(app);
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.emit("app-open-settings", ());
                        }
                    }
                    "quit" => {
                        quit_application(app);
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
            sync_desktop_behavior,
            hide_to_tray,
            quit_app,
            get_app_meta,
            check_for_updates,
            install_update,
            open_external_url,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Antigravity Stats");
}
