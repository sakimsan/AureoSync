//! The lights the app knows about.
//!
//! Lights are remembered in `lights.json` in the app's config directory together with their
//! name and their place in the room, and are connected again when the app starts. Several
//! lights can be connected at the same time; commands go to all of them.
//!
//! The list lives behind a synchronous mutex that is never held across an `await`; connected
//! lights are shared as `Arc<Light>` so slow Bluetooth writes never block the list.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};

use aureosync_core::color_analysis::Region;
use aureosync_core::layout::Placement;
use aureosync_core::light::{Address, Light};
use aureosync_core::scanner::Scanner;
use futures::future::join_all;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

/// Emitted whenever a light is added, removed, renamed, moved or changes its connection.
/// Payload: the full list of [`LightInfo`].
pub const LIGHTS_EVENT: &str = "lights_changed";
const LIGHTS_FILE: &str = "lights.json";

/// What is remembered about a light.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedLight {
    pub name: String,
    pub address: Address,
    #[serde(default)]
    pub placement: Placement,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Disconnected,
    Connecting,
    Connected,
    Failed,
}

/// A light as shown in the UI.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LightInfo {
    pub key: String,
    pub name: String,
    pub address: Address,
    pub placement: Placement,
    pub status: Status,
    /// Why the last connection attempt or command failed.
    pub error: Option<String>,
    /// Controller family, known once connected.
    pub kind: Option<&'static str>,
    /// Number of addressable LEDs, for lights that can show several zones.
    pub leds: Option<usize>,
    pub supports_effects: bool,
}

struct Entry {
    saved: SavedLight,
    status: Status,
    error: Option<String>,
    light: Option<Arc<Light>>,
}

impl Entry {
    fn key(&self) -> String {
        self.saved.address.key()
    }

    fn info(&self) -> LightInfo {
        let light = self.light.as_deref();
        LightInfo {
            key: self.key(),
            name: self.saved.name.clone(),
            address: self.saved.address.clone(),
            placement: self.saved.placement.clone(),
            status: self.status,
            error: self.error.clone(),
            kind: light.map(Light::kind),
            leds: light.and_then(Light::leds),
            supports_effects: light.is_some_and(Light::supports_effects),
        }
    }
}

pub struct Lights {
    entries: Mutex<Vec<Entry>>,
    scanner: Option<Arc<Scanner>>,
}

impl Lights {
    pub fn new(scanner: Option<Scanner>) -> Self {
        Self { entries: Mutex::new(Vec::new()), scanner: scanner.map(Arc::new) }
    }

    pub fn scanner(&self) -> Result<&Scanner, String> {
        self.scanner.as_deref().ok_or_else(|| "No Bluetooth adapter found".to_owned())
    }

    pub fn infos(&self) -> Vec<LightInfo> {
        self.lock().iter().map(Entry::info).collect()
    }

    /// Connected lights by key.
    pub fn connected(&self) -> Vec<(String, Arc<Light>)> {
        self.lock()
            .iter()
            .filter_map(|e| Some((e.key(), e.light.clone()?)))
            .collect()
    }

    /// The picture regions of every connected light, for screen sync.
    pub fn sync_targets(&self) -> Vec<(String, Vec<Region>)> {
        self.lock()
            .iter()
            .filter(|e| e.light.is_some())
            .map(|e| (e.key(), e.saved.placement.regions()))
            .collect()
    }

    /// Loads the remembered lights. Missing or invalid files leave the list empty.
    pub fn load(&self, app: &AppHandle) {
        let Ok(path) = lights_path(app) else { return };
        let saved: Vec<SavedLight> = match std::fs::read_to_string(&path) {
            Ok(json) => serde_json::from_str(&json).unwrap_or_else(|e| {
                tracing::warn!("ignoring invalid {}: {e}", path.display());
                Vec::new()
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => {
                tracing::warn!("cannot read {}: {e}", path.display());
                Vec::new()
            }
        };
        *self.lock() = saved
            .into_iter()
            .map(|saved| Entry { saved, status: Status::Disconnected, error: None, light: None })
            .collect();
    }

    /// Connects every remembered light, one after the other (Bluetooth scans do not overlap).
    pub async fn connect_all(&self, app: &AppHandle) {
        let keys: Vec<String> = self.lock().iter().map(Entry::key).collect();
        for key in keys {
            let _ = self.connect(app, &key).await;
        }
    }

    /// Remembers a light (or renames a known one) and connects it.
    pub async fn add(&self, app: &AppHandle, name: String, address: Address) -> Result<(), String> {
        let key = address.key();
        {
            let mut entries = self.lock();
            match entries.iter_mut().find(|e| e.key() == key) {
                Some(entry) => entry.saved.name = name,
                None => entries.push(Entry {
                    saved: SavedLight { name, address, placement: Placement::default() },
                    status: Status::Disconnected,
                    error: None,
                    light: None,
                }),
            }
        }
        self.save(app)?;
        self.connect(app, &key).await
    }

    pub async fn connect(&self, app: &AppHandle, key: &str) -> Result<(), String> {
        let address = self.update(app, key, |entry| {
            if entry.light.is_some() || entry.status == Status::Connecting {
                return None;
            }
            entry.status = Status::Connecting;
            entry.error = None;
            Some(entry.saved.address.clone())
        })?;
        let Some(address) = address else { return Ok(()) };

        let scanner = self.scanner.as_deref();
        let result = async {
            let light = Light::connect(&address, scanner).await.map_err(|e| e.to_string())?;
            light.set_power(true).await.map_err(|e| e.to_string())?;
            Ok::<_, String>(light)
        }
        .await;

        let outcome = result.as_ref().map(|_| ()).map_err(Clone::clone);
        self.update(app, key, move |entry| match result {
            Ok(light) => {
                tracing::info!("connected {} ({})", entry.saved.name, light.kind());
                entry.light = Some(Arc::new(light));
                entry.status = Status::Connected;
            }
            Err(e) => {
                tracing::warn!("connecting {} failed: {e}", entry.saved.name);
                entry.status = Status::Failed;
                entry.error = Some(e);
            }
        })?;
        outcome
    }

    pub async fn disconnect(&self, app: &AppHandle, key: &str) -> Result<(), String> {
        let light = self.update(app, key, |entry| {
            entry.status = Status::Disconnected;
            entry.error = None;
            entry.light.take()
        })?;
        if let Some(light) = light {
            light.disconnect().await.map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    /// Forgets a light, disconnecting it first.
    pub async fn remove(&self, app: &AppHandle, key: &str) -> Result<(), String> {
        self.disconnect(app, key).await?;
        self.lock().retain(|e| e.key() != key);
        self.save(app)?;
        self.emit(app);
        Ok(())
    }

    pub fn rename(&self, app: &AppHandle, key: &str, name: String) -> Result<(), String> {
        self.update(app, key, |entry| entry.saved.name = name)?;
        self.save(app)
    }

    pub fn set_placement(&self, app: &AppHandle, key: &str, placement: Placement) -> Result<(), String> {
        self.update(app, key, |entry| entry.saved.placement = placement)?;
        self.save(app)
    }

    /// Marks a connected light as failed after a command could not be sent; it is dropped so it
    /// can be connected again.
    pub fn fail(&self, app: &AppHandle, key: &str, error: String) {
        let _ = self.update(app, key, |entry| {
            tracing::warn!("{}: {error}", entry.saved.name);
            entry.light = None;
            entry.status = Status::Failed;
            entry.error = Some(error);
        });
    }

    /// Runs a command on every connected light at the same time. Lights that fail are marked;
    /// the error lists them by name.
    pub async fn for_each<F, Fut>(&self, app: &AppHandle, command: F) -> Result<(), String>
    where
        F: Fn(Arc<Light>) -> Fut,
        Fut: std::future::Future<Output = Result<(), aureosync_core::Error>>,
    {
        let lights = self.connected();
        if lights.is_empty() {
            return Err("No light is connected".to_owned());
        }
        let results = join_all(lights.iter().map(|(_, light)| command(light.clone()))).await;
        let mut failures = Vec::new();
        for ((key, _), result) in lights.iter().zip(results) {
            if let Err(e) = result {
                let name = self.name(key);
                failures.push(format!("{name}: {e}"));
                self.fail(app, key, e.to_string());
            }
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(failures.join("\n"))
        }
    }

    fn name(&self, key: &str) -> String {
        self.lock()
            .iter()
            .find(|e| e.key() == key)
            .map_or_else(|| key.to_owned(), |e| e.saved.name.clone())
    }

    /// Changes one entry and notifies the UI.
    fn update<T>(&self, app: &AppHandle, key: &str, change: impl FnOnce(&mut Entry) -> T) -> Result<T, String> {
        let result = {
            let mut entries = self.lock();
            let entry = entries
                .iter_mut()
                .find(|e| e.key() == key)
                .ok_or_else(|| format!("Unknown light {key}"))?;
            change(entry)
        };
        self.emit(app);
        Ok(result)
    }

    fn emit(&self, app: &AppHandle) {
        let _ = app.emit(LIGHTS_EVENT, self.infos());
    }

    fn save(&self, app: &AppHandle) -> Result<(), String> {
        let saved: Vec<SavedLight> = self.lock().iter().map(|e| e.saved.clone()).collect();
        let path = lights_path(app)?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("Cannot save lights: {e}"))?;
        }
        let json = serde_json::to_string_pretty(&saved).map_err(|e| e.to_string())?;
        std::fs::write(&path, json).map_err(|e| format!("Cannot save lights: {e}"))
    }

    fn lock(&self) -> MutexGuard<'_, Vec<Entry>> {
        self.entries.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn lights_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    Ok(dir.join(LIGHTS_FILE))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_lights_without_placement_get_the_default() {
        let saved: SavedLight = serde_json::from_str(
            r#"{"name": "Strip", "address": {"type": "wled", "host": "10.0.0.5"}}"#,
        )
        .unwrap();
        assert_eq!(saved.placement, Placement::default());
        assert_eq!(saved.address.key(), "wled:10.0.0.5");
    }
}
