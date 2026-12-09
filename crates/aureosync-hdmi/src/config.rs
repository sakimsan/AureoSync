//! Configuration file (JSON).

use std::path::Path;

use aureosync_core::color_analysis::Settings;
use aureosync_core::layout::Placement;
use aureosync_core::light::Address;
use serde::Deserialize;

pub const DEFAULT_PATH: &str = "/etc/aureosync-hdmi.json";

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    /// Maximum brightness in percent.
    #[serde(default = "default_brightness")]
    pub brightness: u8,
    #[serde(default)]
    pub lights: Vec<LightConfig>,
    #[serde(default)]
    pub capture: Capture,
    /// Color detection tuning; same keys as the desktop app's screen sync settings.
    #[serde(default)]
    pub colors: Settings,
}

/// A light and where it is in the room. Same format as the desktop app's `lights.json`, so
/// lights placed in its room view can be copied over.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LightConfig {
    /// Shown in the log; defaults to the address.
    #[serde(default)]
    pub name: Option<String>,
    pub address: Address,
    #[serde(default)]
    pub placement: Placement,
}

impl LightConfig {
    pub fn label(&self) -> String {
        self.name.clone().unwrap_or_else(|| self.address.key())
    }
}

/// Where the picture comes from.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct Capture {
    /// Video4Linux device of the capture card.
    pub device: String,
    /// Pixel format to request, e.g. "mjpeg" (most capture cards) or "yuyv422".
    pub format: Option<String>,
    /// Resolution to request, e.g. "640x480". Small sizes save CPU.
    pub size: Option<String>,
    /// Replaces the input arguments for ffmpeg entirely, e.g. to read a video file for testing.
    pub ffmpeg_input: Option<Vec<String>>,
}

impl Default for Capture {
    fn default() -> Self {
        Self { device: "/dev/video0".to_owned(), format: None, size: None, ffmpeg_input: None }
    }
}

impl Default for Config {
    fn default() -> Self {
        Self {
            brightness: default_brightness(),
            lights: Vec::new(),
            capture: Capture::default(),
            colors: Settings::default(),
        }
    }
}

fn default_brightness() -> u8 {
    100
}

impl Config {
    /// Reads the configuration; a missing file means defaults.
    pub fn load(path: &Path) -> Result<Self, String> {
        let json = match std::fs::read_to_string(path) {
            Ok(json) => json,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                tracing::info!("{} not found, using defaults", path.display());
                return Ok(Self::default());
            }
            Err(e) => return Err(format!("Cannot read {}: {e}", path.display())),
        };
        Self::parse(&json).map_err(|e| format!("Invalid configuration in {}: {e}", path.display()))
    }

    pub fn parse(json: &str) -> Result<Self, serde_json::Error> {
        let mut config: Self = serde_json::from_str(json)?;
        config.brightness = config.brightness.min(100);
        config.colors = config.colors.sanitized();
        Ok(config)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aureosync_core::layout::Point;

    #[test]
    fn example_config_is_valid() {
        let config = Config::parse(include_str!("../config.example.json")).unwrap();
        assert!(!config.lights.is_empty());
        assert_eq!(config.capture.format.as_deref(), Some("mjpeg"));
        assert_eq!(config.colors, Settings::default());
    }

    #[test]
    fn empty_config_uses_defaults() {
        assert_eq!(Config::parse("{}").unwrap(), Config::default());
    }

    #[test]
    fn lights_are_tagged_by_type() {
        let config = Config::parse(
            r#"{"lights": [
                {"address": {"type": "bluetooth", "id": "AA:BB:CC:DD:EE:FF"}},
                {"address": {"type": "wled", "host": "192.168.1.20"}, "name": "TV strip",
                 "placement": {"points": [{"x": -0.5, "y": 0.3, "z": -0.1},
                                          {"x": 0.5, "y": 0.3, "z": -0.1}], "zones": 12}}
            ]}"#,
        )
        .unwrap();
        assert_eq!(config.lights[0].address, Address::Bluetooth { id: "AA:BB:CC:DD:EE:FF".into(), protocol: None });
        assert_eq!(config.lights[0].placement, Placement::default());
        assert_eq!(config.lights[1].label(), "TV strip");
        assert_eq!(config.lights[1].placement.zones, 12);
        assert_eq!(config.lights[1].placement.points[1], Point { x: 0.5, y: 0.3, z: -0.1 });
    }

    #[test]
    fn accepts_the_desktop_apps_lights_file() {
        let lights = r#"[{"name": "Lamp", "address": {"type": "magic-home", "host": "10.0.0.7"},
                          "placement": {"points": [{"x": -1, "y": 0, "z": 0}], "zones": 1}}]"#;
        let config = Config::parse(&format!(r#"{{"lights": {lights}}}"#)).unwrap();
        assert_eq!(config.lights[0].address, Address::MagicHome { host: "10.0.0.7".into() });
    }

    #[test]
    fn typos_are_reported() {
        assert!(Config::parse(r#"{"brightnes": 50}"#).is_err());
        assert!(Config::parse(r#"{"capture": {"devise": "/dev/video1"}}"#).is_err());
    }

    #[test]
    fn values_are_clamped() {
        let config = Config::parse(r#"{"brightness": 250, "colors": {"saturation": 99}}"#).unwrap();
        assert_eq!(config.brightness, 100);
        assert!(config.colors.saturation <= 2.5);
    }
}
