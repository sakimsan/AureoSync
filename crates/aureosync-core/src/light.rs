//! One interface for every supported LED controller, Bluetooth or network.

use serde::{Deserialize, Serialize};

use crate::controller::Controller;
use crate::network::{MagicHome, Wled};
use crate::protocol::Protocol;
use crate::scanner::Scanner;
use crate::Error;

/// How to reach a light.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum Address {
    /// A Bluetooth controller, by id, address or advertised name. The protocol is detected
    /// unless given.
    Bluetooth {
        id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        protocol: Option<Protocol>,
    },
    /// A WLED controller, by IP address or host name.
    Wled { host: String },
    /// A Magic Home Wi-Fi controller, by IP address or host name.
    MagicHome { host: String },
}

impl Address {
    /// A stable identifier, e.g. to remember settings per light.
    pub fn key(&self) -> String {
        match self {
            Self::Bluetooth { id, .. } => format!("bluetooth:{id}"),
            Self::Wled { host } => format!("wled:{host}"),
            Self::MagicHome { host } => format!("magic-home:{host}"),
        }
    }
}

/// A connected light.
pub enum Light {
    Bluetooth(Controller),
    Wled(Wled),
    MagicHome(MagicHome),
}

impl Light {
    /// Connects to a light. Bluetooth lights need a scanner.
    pub async fn connect(address: &Address, scanner: Option<&Scanner>) -> Result<Self, Error> {
        Ok(match address {
            Address::Bluetooth { id, protocol } => {
                let scanner = scanner.ok_or("No Bluetooth adapter available")?;
                let peripheral = scanner.connect(id).await?;
                Self::Bluetooth(Controller::attach(&peripheral, *protocol).await?)
            }
            Address::Wled { host } => Self::Wled(Wled::connect(host).await?),
            Address::MagicHome { host } => Self::MagicHome(MagicHome::connect(host).await?),
        })
    }

    /// Controller family, for display.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Bluetooth(controller) => controller.protocol().label(),
            Self::Wled(_) => "WLED",
            Self::MagicHome(_) => "Magic Home",
        }
    }

    /// Number of individually addressable LEDs, if the light has any.
    pub fn leds(&self) -> Option<usize> {
        match self {
            Self::Wled(wled) => Some(wled.leds()),
            _ => None,
        }
    }

    pub fn supports_effects(&self) -> bool {
        matches!(self, Self::Bluetooth(c) if c.protocol().effect(0, 0).is_some())
    }

    pub async fn is_connected(&self) -> bool {
        match self {
            Self::Bluetooth(controller) => controller.is_connected().await,
            // Connectionless or reconnecting on demand.
            Self::Wled(_) | Self::MagicHome(_) => true,
        }
    }

    pub async fn set_power(&self, on: bool) -> Result<(), Error> {
        match self {
            Self::Bluetooth(controller) => controller.set_power(on).await,
            Self::Wled(wled) => wled.set_power(on).await,
            Self::MagicHome(magic_home) => magic_home.set_power(on).await,
        }
    }

    /// Sets a color the light keeps.
    pub async fn set_rgb(&self, color: [u8; 3]) -> Result<(), Error> {
        match self {
            Self::Bluetooth(controller) => controller.set_rgb(color[0], color[1], color[2]).await,
            Self::Wled(wled) => wled.set_rgb(color).await,
            Self::MagicHome(magic_home) => magic_home.set_rgb(color, true).await,
        }
    }

    /// Shows live colors, one per zone. Lights without zones show their average.
    pub async fn stream(&self, zones: &[[u8; 3]]) -> Result<(), Error> {
        match self {
            Self::Wled(wled) => wled.stream(zones).await,
            Self::Bluetooth(controller) => {
                let [r, g, b] = average(zones);
                controller.set_rgb(r, g, b).await
            }
            Self::MagicHome(magic_home) => magic_home.set_rgb(average(zones), false).await,
        }
    }

    pub async fn set_mode(&self, mode: u8, speed: u8) -> Result<(), Error> {
        match self {
            Self::Bluetooth(controller) => controller.set_mode(mode, speed).await,
            _ => Err(format!("{} lights have no built-in effects here", self.kind()).into()),
        }
    }

    pub async fn disconnect(&self) -> Result<(), Error> {
        match self {
            Self::Bluetooth(controller) => controller.disconnect().await,
            Self::Wled(_) | Self::MagicHome(_) => Ok(()),
        }
    }
}

/// Mean of the zone colors.
pub fn average(zones: &[[u8; 3]]) -> [u8; 3] {
    if zones.is_empty() {
        return [0; 3];
    }
    let mut sum = [0u32; 3];
    for zone in zones {
        for (s, &v) in sum.iter_mut().zip(zone) {
            *s += v as u32;
        }
    }
    sum.map(|s| (s as f32 / zones.len() as f32).round() as u8)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn averages_zones() {
        assert_eq!(average(&[[0, 100, 255], [100, 100, 0]]), [50, 100, 128]);
        assert_eq!(average(&[]), [0, 0, 0]);
    }

    #[test]
    fn addresses_serialize_with_a_type_tag() {
        let address = Address::Wled { host: "192.168.1.20".into() };
        let json = serde_json::to_string(&address).unwrap();
        assert_eq!(json, r#"{"type":"wled","host":"192.168.1.20"}"#);
        let ble: Address = serde_json::from_str(r#"{"type":"bluetooth","id":"AA:BB"}"#).unwrap();
        assert_eq!(ble, Address::Bluetooth { id: "AA:BB".into(), protocol: None });
        let forced: Address =
            serde_json::from_str(r#"{"type":"bluetooth","id":"x","protocol":"elk-bledom"}"#).unwrap();
        assert_eq!(forced, Address::Bluetooth { id: "x".into(), protocol: Some(Protocol::ElkBledom) });
    }
}
