//! Screen sync: capture the screen, derive colors (see `color_analysis`) and send them to the
//! connected lights. Each light shows the part of the picture that matches its place in the room
//! (see `layout`), one color per zone.
//!
//! A sync session consists of:
//! - a capture thread that grabs the selected display, analyzes each new frame for the regions of
//!   all connected lights, smooths the colors and publishes them on a `watch` channel. The channel
//!   only holds the latest value, so no backlog can build up;
//! - an async task that sends the colors to all lights at the same time. A light that fails is
//!   marked as such and skipped; sync goes on with the others.
//!
//! The color settings and the selected display are read on every frame, so changes apply live.
//! Both are persisted as JSON in the app's config directory.

use std::collections::HashMap;
use std::io::ErrorKind::WouldBlock;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::time::{Duration, Instant};

use scrap::{Capturer, Display};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Monitor};
use tokio::sync::watch;

use aureosync_core::color_analysis::{Analyzer, ColorSmoother, FrameView, Region, Settings};
use futures::future::join_all;

use crate::lights::Lights;

/// Time per iteration (~15 updates per second).
const FRAME_INTERVAL: Duration = Duration::from_millis(66);
/// Delay before reopening the capturer after an error (e.g. a resolution change).
const RECOVER_DELAY: Duration = Duration::from_millis(500);

/// Emitted when sync ends on its own. Payload: error message or `null`.
pub const STOPPED_EVENT: &str = "screen_sync_stopped";
/// Emitted after each update sent to the lights. Payload: zone colors (`[r, g, b]`) by light key.
pub const COLOR_EVENT: &str = "screen_sync_color";
/// File in the app's config directory that stores the screen sync configuration.
const CONFIG_FILE: &str = "screen-sync.json";

/// Persisted screen sync configuration. The settings are flattened, so files written before the
/// display choice existed still load.
#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredConfig {
    #[serde(flatten)]
    settings: Settings,
    #[serde(default)]
    display: Option<usize>,
}

/// A display that screen sync can capture.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInfo {
    /// Position in the capture backend's display list; used to select the display.
    pub index: usize,
    pub name: String,
    pub width: usize,
    pub height: usize,
}

/// Lists the connected displays. Names come from the system's monitor list when a display can be
/// matched unambiguously by its size; otherwise displays are numbered.
pub fn list_displays(app: &AppHandle) -> Result<Vec<DisplayInfo>, String> {
    let displays = Display::all().map_err(|e| format!("Cannot list displays: {e}"))?;
    let monitors = app.available_monitors().unwrap_or_default();
    Ok(displays
        .iter()
        .enumerate()
        .map(|(index, display)| {
            let (width, height) = (display.width(), display.height());
            DisplayInfo {
                index,
                name: monitor_name(&monitors, width, height)
                    .unwrap_or_else(|| format!("Display {}", index + 1)),
                width,
                height,
            }
        })
        .collect())
}

/// Name of the only monitor of the given size (physical or logical pixels), if there is exactly one.
fn monitor_name(monitors: &[Monitor], width: usize, height: usize) -> Option<String> {
    let mut matching = monitors.iter().filter(|monitor| {
        let physical = monitor.size();
        let logical = physical.to_logical::<f64>(monitor.scale_factor());
        (physical.width as usize, physical.height as usize) == (width, height)
            || (logical.width.round() as usize, logical.height.round() as usize) == (width, height)
    });
    let monitor = matching.next()?;
    if matching.next().is_some() {
        return None;
    }
    monitor.name().cloned()
}

pub struct ScreenSync {
    /// Run flag of the active session, `None` when sync is stopped.
    session: Mutex<Option<Arc<AtomicBool>>>,
    /// Brightness setting from the UI, in percent.
    brightness: AtomicU8,
    /// Color detection settings, read by the capture thread on every frame.
    settings: RwLock<Settings>,
    /// Index of the display to capture (see [`DisplayInfo::index`]); `None` = main display.
    display: RwLock<Option<usize>>,
}

impl ScreenSync {
    pub fn new() -> Self {
        Self {
            session: Mutex::new(None),
            brightness: AtomicU8::new(100),
            settings: RwLock::new(Settings::default()),
            display: RwLock::new(None),
        }
    }

    pub fn settings(&self) -> Settings {
        *self.settings.read().unwrap_or_else(|e| e.into_inner())
    }

    /// Applies new settings immediately and persists them. Returns the values actually applied.
    pub fn set_settings(&self, app: &AppHandle, settings: Settings) -> Result<Settings, String> {
        let settings = settings.sanitized();
        *self.settings.write().unwrap_or_else(|e| e.into_inner()) = settings;
        self.save(app)?;
        Ok(settings)
    }

    pub fn display(&self) -> Option<usize> {
        *self.display.read().unwrap_or_else(|e| e.into_inner())
    }

    /// Selects the display to capture (`None` = main display), live and persisted.
    pub fn set_display(&self, app: &AppHandle, display: Option<usize>) -> Result<(), String> {
        *self.display.write().unwrap_or_else(|e| e.into_inner()) = display;
        self.save(app)
    }

    /// Loads the persisted configuration, keeping the defaults if there is none or it is invalid.
    pub fn load(&self, app: &AppHandle) {
        let Ok(path) = config_path(app) else {
            return;
        };
        let config = match std::fs::read_to_string(&path) {
            Ok(json) => match serde_json::from_str::<StoredConfig>(&json) {
                Ok(config) => config,
                Err(e) => {
                    tracing::warn!("ignoring invalid {}: {e}", path.display());
                    return;
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(e) => {
                tracing::warn!("cannot read {}: {e}", path.display());
                return;
            }
        };
        *self.settings.write().unwrap_or_else(|e| e.into_inner()) = config.settings.sanitized();
        *self.display.write().unwrap_or_else(|e| e.into_inner()) = config.display;
    }

    fn save(&self, app: &AppHandle) -> Result<(), String> {
        let config = StoredConfig {
            settings: self.settings(),
            display: self.display(),
        };
        let path = config_path(app)?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("Cannot save settings: {e}"))?;
        }
        let json = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
        std::fs::write(&path, json).map_err(|e| format!("Cannot save settings: {e}"))
    }

    pub fn set_brightness(&self, percent: u8) {
        self.brightness.store(percent.min(100), Ordering::Relaxed);
    }

    /// Starts or stops sync. Returns whether it is running afterwards.
    pub fn toggle(&self, app: &AppHandle) -> bool {
        let mut session = self.lock_session();
        if let Some(running) = session.take() {
            running.store(false, Ordering::Relaxed);
            return false;
        }
        let running = Arc::new(AtomicBool::new(true));
        *session = Some(running.clone());
        start(app.clone(), running);
        true
    }

    pub fn stop(&self) {
        if let Some(running) = self.lock_session().take() {
            running.store(false, Ordering::Relaxed);
        }
    }

    /// Clears a session that ended on its own. Returns `false` if it had already been stopped
    /// through `toggle`/`stop`.
    fn finish(&self, running: &Arc<AtomicBool>) -> bool {
        let mut session = self.lock_session();
        if session.as_ref().is_some_and(|s| Arc::ptr_eq(s, running)) {
            *session = None;
            true
        } else {
            false
        }
    }

    fn lock_session(&self) -> MutexGuard<'_, Option<Arc<AtomicBool>>> {
        self.session.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(CONFIG_FILE))
}

/// Zone colors of each light, by light key.
type Frame = Vec<(String, Vec<[u8; 3]>)>;

fn start(app: AppHandle, running: Arc<AtomicBool>) {
    let (tx, mut rx) = watch::channel::<Frame>(Vec::new());
    let error: Arc<Mutex<Option<String>>> = Arc::default();

    let writer_app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Ends as soon as the capture thread drops the sender.
        while rx.changed().await.is_ok() {
            let frame = rx.borrow_and_update().clone();
            let lights = writer_app.state::<Lights>();
            let connected: HashMap<String, _> = lights.connected().into_iter().collect();
            let sends = frame.iter().filter_map(|(key, zones)| {
                let light = connected.get(key)?.clone();
                Some(async move { (key, light.stream(zones).await) })
            });
            for (key, result) in join_all(sends).await {
                if let Err(e) = result {
                    lights.fail(&writer_app, key, format!("Sending colors failed: {e}"));
                }
            }
            let _ = writer_app.emit(COLOR_EVENT, frame.into_iter().collect::<HashMap<_, _>>());
        }
    });

    std::thread::spawn(move || {
        if let Err(e) = capture_loop(&app, &running, tx) {
            tracing::warn!("screen sync: {e}");
            error.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(e);
        }
        if app.state::<ScreenSync>().finish(&running) {
            let error = error.lock().unwrap_or_else(|e| e.into_inner()).take();
            let _ = app.emit(STOPPED_EVENT, error);
        }
    });
}

/// Opens a capturer for the given display, falling back to the main display when it is not
/// selected or no longer connected.
fn open_capturer(index: Option<usize>) -> Result<Capturer, String> {
    let selected = index.and_then(|i| Display::all().ok()?.into_iter().nth(i));
    if index.is_some() && selected.is_none() {
        tracing::warn!("screen sync: display {index:?} is not connected, using the main display");
    }
    let display = match selected {
        Some(display) => display,
        None => Display::primary().map_err(|e| format!("No display found: {e}"))?,
    };
    Capturer::new(display).map_err(|e| {
        format!("Cannot capture the screen ({e}). On macOS, allow screen recording for this app.")
    })
}

fn capture_loop(app: &AppHandle, running: &AtomicBool, tx: watch::Sender<Frame>) -> Result<(), String> {
    let mut display = app.state::<ScreenSync>().display();
    let mut capturer = open_capturer(display)?;
    let mut analyzer = Analyzer::default();
    let mut smoothers: HashMap<String, Vec<ColorSmoother>> = HashMap::new();
    let mut last_sent: Frame = Vec::new();

    while running.load(Ordering::Relaxed) {
        let tick = Instant::now();

        let selected = app.state::<ScreenSync>().display();
        if selected != display {
            display = selected;
            drop(capturer);
            capturer = open_capturer(display)?;
            analyzer = Analyzer::default();
        }

        // Lights can be connected, disconnected or moved at any time.
        let targets = app.state::<Lights>().sync_targets();
        let regions: Vec<Region> = targets.iter().flat_map(|(_, r)| r.iter().copied()).collect();
        smoothers.retain(|key, zones| {
            targets.iter().any(|(k, regions)| k == key && regions.len() == zones.len())
        });
        for (key, regions) in &targets {
            smoothers
                .entry(key.clone())
                .or_insert_with(|| regions.iter().map(|_| ColorSmoother::new()).collect());
        }

        let (width, height) = (capturer.width(), capturer.height());
        let mut recover = false;
        match capturer.frame() {
            Ok(frame) => {
                let settings = app.state::<ScreenSync>().settings();
                let view = FrameView::new(&frame, width, height);
                let mut colors = analyzer.analyze_regions(&view, &settings, &regions).into_iter();
                for (key, regions) in &targets {
                    let zones = smoothers.get_mut(key).expect("created above");
                    for (smoother, color) in zones.iter_mut().zip(colors.by_ref().take(regions.len())) {
                        smoother.set_target(color);
                    }
                }
            }
            // No new frame (screen unchanged): keep easing towards the last targets.
            Err(ref e) if e.kind() == WouldBlock => {}
            Err(e) => {
                tracing::warn!("screen sync: capture error, reopening: {e}");
                recover = true;
            }
        }
        if recover {
            drop(capturer);
            std::thread::sleep(RECOVER_DELAY);
            capturer = open_capturer(display)?;
            continue;
        }

        let sync = app.state::<ScreenSync>();
        let brightness = sync.brightness.load(Ordering::Relaxed);
        let settings = sync.settings();
        let frame: Frame = targets
            .iter()
            .filter_map(|(key, _)| {
                let zones: Option<Vec<[u8; 3]>> =
                    smoothers.get_mut(key)?.iter_mut().map(|s| s.step(brightness, &settings)).collect();
                Some((key.clone(), zones?))
            })
            .collect();
        if !frame.is_empty() && frame != last_sent {
            if tx.send(frame.clone()).is_err() {
                break;
            }
            last_sent = frame;
        }

        std::thread::sleep(FRAME_INTERVAL.saturating_sub(tick.elapsed()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_config_reads_files_without_display() {
        let config: StoredConfig = serde_json::from_str(r#"{"saturation": 2.0}"#).unwrap();
        assert_eq!(config.settings.saturation, 2.0);
        assert_eq!(config.display, None);
    }

    #[test]
    fn stored_config_round_trips() {
        let stored = StoredConfig {
            settings: Settings::default(),
            display: Some(1),
        };
        let config: StoredConfig =
            serde_json::from_str(&serde_json::to_string(&stored).unwrap()).unwrap();
        assert_eq!(config.display, Some(1));
        assert_eq!(config.settings, Settings::default());
    }
}
