// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use aureosync_core::layout::Placement;
use aureosync_core::light::Address;
use aureosync_core::{color_analysis, controller, scanner};
use lights::{LightInfo, Lights};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_window_state::StateFlags;
mod lights;
mod screen_sync;

#[tauri::command]
async fn show_main_window(window: tauri::Window) {
    window.set_decorations(true).unwrap();
    window.show().unwrap();
}

/// Lists nearby Bluetooth devices.
#[tauri::command]
async fn scan(lights: State<'_, Lights>) -> Result<Vec<scanner::DeviceInfo>, String> {
    lights.scanner()?.scan().await.map_err(|e| e.to_string())
}

#[tauri::command]
fn get_lights(lights: State<'_, Lights>) -> Vec<LightInfo> {
    lights.infos()
}

/// Remembers a light and connects it; updates arrive as `lights_changed` events.
#[tauri::command]
async fn add_light(app: AppHandle, name: String, address: Address, lights: State<'_, Lights>) -> Result<(), String> {
    lights.add(&app, name, address).await
}

#[tauri::command]
async fn connect_light(app: AppHandle, key: String, lights: State<'_, Lights>) -> Result<(), String> {
    lights.connect(&app, &key).await
}

#[tauri::command]
async fn disconnect_light(app: AppHandle, key: String, lights: State<'_, Lights>) -> Result<(), String> {
    lights.disconnect(&app, &key).await
}

#[tauri::command]
async fn remove_light(app: AppHandle, key: String, lights: State<'_, Lights>) -> Result<(), String> {
    lights.remove(&app, &key).await
}

#[tauri::command]
fn rename_light(app: AppHandle, key: String, name: String, lights: State<'_, Lights>) -> Result<(), String> {
    lights.rename(&app, &key, name)
}

#[tauri::command]
fn set_light_placement(
    app: AppHandle,
    key: String,
    placement: Placement,
    lights: State<'_, Lights>,
) -> Result<(), String> {
    lights.set_placement(&app, &key, placement)
}

/// Switches all connected lights on or off.
#[tauri::command]
async fn set_power(app: AppHandle, state: bool, lights: State<'_, Lights>) -> Result<(), String> {
    lights.for_each(&app, |light| async move { light.set_power(state).await }).await
}

/// Shows a color on all connected lights.
#[tauri::command]
async fn set_rgb(app: AppHandle, r: u8, g: u8, b: u8, lights: State<'_, Lights>) -> Result<(), String> {
    lights.for_each(&app, |light| async move { light.set_rgb([r, g, b]).await }).await
}

/// Starts a built-in effect on the connected lights that have one.
#[tauri::command]
async fn set_mode(app: AppHandle, mode: u8, lights: State<'_, Lights>) -> Result<(), String> {
    lights
        .for_each(&app, |light| async move {
            if light.supports_effects() {
                light.set_mode(mode, 0).await
            } else {
                Ok(())
            }
        })
        .await
}

#[tauri::command]
fn get_modes() -> Vec<controller::Mode> {
    controller::MODES.to_vec()
}

/// Starts or stops screen sync and returns whether it is running afterwards.
#[tauri::command]
fn toggle_screen_sync(app: tauri::AppHandle, sync: State<'_, screen_sync::ScreenSync>) -> bool {
    sync.toggle(&app)
}

#[tauri::command]
fn stop_screen_sync(sync: State<'_, screen_sync::ScreenSync>) {
    sync.stop();
}

#[tauri::command]
fn get_sync_settings(sync: State<'_, screen_sync::ScreenSync>) -> color_analysis::Settings {
    sync.settings()
}

/// Applies the settings live and persists them. Returns the values actually applied (clamped).
#[tauri::command]
fn set_sync_settings(
    app: tauri::AppHandle,
    settings: color_analysis::Settings,
    sync: State<'_, screen_sync::ScreenSync>,
) -> Result<color_analysis::Settings, String> {
    sync.set_settings(&app, settings)
}

#[tauri::command]
fn reset_sync_settings(
    app: tauri::AppHandle,
    sync: State<'_, screen_sync::ScreenSync>,
) -> Result<color_analysis::Settings, String> {
    sync.set_settings(&app, color_analysis::Settings::default())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DisplayList {
    displays: Vec<screen_sync::DisplayInfo>,
    /// Selected display index, `None` for the main display.
    selected: Option<usize>,
}

// Async so the monitor query does not run on (and wait for) the main thread.
#[tauri::command]
async fn get_displays(
    app: tauri::AppHandle,
    sync: State<'_, screen_sync::ScreenSync>,
) -> Result<DisplayList, String> {
    let displays = screen_sync::list_displays(&app)?;
    let selected = sync.display().filter(|&index| index < displays.len());
    Ok(DisplayList { displays, selected })
}

#[tauri::command]
fn set_sync_display(
    app: tauri::AppHandle,
    index: Option<usize>,
    sync: State<'_, screen_sync::ScreenSync>,
) -> Result<(), String> {
    sync.set_display(&app, index)
}

#[tauri::command]
fn set_sync_brightness(brightness: u8, sync: State<'_, screen_sync::ScreenSync>) {
    sync.set_brightness(brightness);
}


#[tokio::main]
async fn main() {
    tracing_subscriber::fmt::init();
    let scanner = match scanner::Scanner::try_create().await {
        Ok(scanner) => Some(scanner),
        Err(e) => {
            tracing::warn!("Bluetooth is not available: {e}");
            None
        }
    };
    tauri::Builder::default()
        // The frontend sizes the window to its content and shows it once laid out,
        // so only the position is restored.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::POSITION)
                .build(),
        )
        .manage(Lights::new(scanner))
        .manage(screen_sync::ScreenSync::new())
        .setup(|app| {
            app.state::<screen_sync::ScreenSync>().load(app.handle());
            app.state::<Lights>().load(app.handle());
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                handle.state::<Lights>().connect_all(&handle).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            show_main_window,
            scan,
            get_lights,
            add_light,
            connect_light,
            disconnect_light,
            remove_light,
            rename_light,
            set_light_placement,
            set_power,
            set_rgb,
            get_modes,
            set_mode,
            toggle_screen_sync,
            stop_screen_sync,
            get_sync_settings,
            set_sync_settings,
            reset_sync_settings,
            get_displays,
            set_sync_display,
            set_sync_brightness
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
