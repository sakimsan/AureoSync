//! Bluetooth LED controllers: connects a peripheral and sends commands in its protocol.

use btleplug::api::{CharPropFlags, Characteristic, Peripheral as _, WriteType};
use btleplug::platform::Peripheral;
use serde::{Deserialize, Serialize};

use crate::protocol::Protocol;
use crate::Error;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Mode {
    name: &'static str,
    value: u8,
}

/// Built-in effects of Triones / HappyLighting controllers.
pub static MODES: &[Mode] = &[
    Mode { name: "Normal", value: 36 },
    Mode { name: "PulsatingRainbow", value: 37 },
    Mode { name: "PulsatingRed", value: 38 },
    Mode { name: "PulsatingGreen", value: 39 },
    Mode { name: "PulsatingBlue", value: 40 },
    Mode { name: "PulsatingYellow", value: 41 },
    Mode { name: "PulsatingCyan", value: 42 },
    Mode { name: "PulsatingPurple", value: 43 },
    Mode { name: "PulsatingWhite", value: 44 },
    Mode { name: "PulsatingRedGreen", value: 45 },
    Mode { name: "PulsatingRedBlue", value: 46 },
    Mode { name: "PulsatingGreenBlue", value: 47 },
    Mode { name: "RainbowStrobe", value: 48 },
    Mode { name: "RedStrobe", value: 49 },
    Mode { name: "GreenStrobe", value: 50 },
    Mode { name: "BlueStrobe", value: 51 },
    Mode { name: "YellowStrobe", value: 52 },
    Mode { name: "CyanStrobe", value: 53 },
    Mode { name: "PurpleStrobe", value: 54 },
    Mode { name: "WhiteStrobe", value: 55 },
    Mode { name: "RainbowJumpingChange", value: 56 },
    Mode { name: "PulsatingRgb", value: 57 },
    Mode { name: "RgbJumpingChange", value: 58 },
];

/// A connected Bluetooth LED controller.
pub struct Controller {
    peripheral: Peripheral,
    char: Characteristic,
    protocol: Protocol,
}

impl Controller {
    /// Uses a connected peripheral: discovers its services and picks the protocol and the
    /// characteristic to send commands to. `protocol` forces a protocol instead of detecting it.
    pub async fn attach(peripheral: &Peripheral, protocol: Option<Protocol>) -> Result<Self, Error> {
        peripheral.discover_services().await?;
        let writable: Vec<Characteristic> = peripheral
            .characteristics()
            .into_iter()
            .filter(|c| {
                c.properties
                    .intersects(CharPropFlags::WRITE_WITHOUT_RESPONSE | CharPropFlags::WRITE)
            })
            .collect();
        if writable.is_empty() {
            return Err("No writable characteristic found on this device".into());
        }
        let uuids: Vec<_> = writable.iter().map(|c| c.uuid).collect();

        let (protocol, uuid) = match protocol {
            Some(protocol) => {
                let uuid = protocol
                    .write_characteristics()
                    .iter()
                    .find(|u| uuids.contains(u))
                    .copied()
                    .unwrap_or(uuids[0]);
                (protocol, uuid)
            }
            None => {
                let name = peripheral.properties().await?.and_then(|p| p.local_name);
                // Unknown devices get the protocol this app started with, on the first
                // writable characteristic, as before.
                Protocol::detect(name.as_deref(), &uuids).unwrap_or((Protocol::Triones, uuids[0]))
            }
        };
        let char = writable.into_iter().find(|c| c.uuid == uuid).expect("uuid comes from writable");

        Ok(Self { peripheral: peripheral.clone(), char, protocol })
    }

    pub fn protocol(&self) -> Protocol {
        self.protocol
    }

    pub fn peripheral(&self) -> &Peripheral {
        &self.peripheral
    }

    /// Whether the peripheral is still connected.
    pub async fn is_connected(&self) -> bool {
        self.peripheral.is_connected().await.unwrap_or(false)
    }

    pub async fn disconnect(&self) -> Result<(), Error> {
        self.peripheral.disconnect().await?;
        Ok(())
    }

    pub async fn set_power(&self, on: bool) -> Result<(), Error> {
        self.write(&self.protocol.power(on)).await
    }

    pub async fn set_rgb(&self, r: u8, g: u8, b: u8) -> Result<(), Error> {
        self.write(&self.protocol.color([r, g, b])).await
    }

    pub async fn set_mode(&self, mode: u8, speed: u8) -> Result<(), Error> {
        let data = self
            .protocol
            .effect(mode, speed)
            .ok_or_else(|| format!("{} controllers have no built-in effects", self.protocol.label()))?;
        self.write(&data).await
    }

    async fn write(&self, data: &[u8]) -> Result<(), Error> {
        let write_type = if self.char.properties.contains(CharPropFlags::WRITE_WITHOUT_RESPONSE) {
            WriteType::WithoutResponse
        } else {
            WriteType::WithResponse
        };
        self.peripheral.write(&self.char, data, write_type).await?;
        Ok(())
    }
}
