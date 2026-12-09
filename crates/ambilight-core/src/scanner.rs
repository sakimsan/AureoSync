//! Finding Bluetooth LED controllers.

use std::time::Duration;

use btleplug::api::{Central, Manager as _, Peripheral as _, ScanFilter};
use btleplug::platform::{Adapter, Manager, Peripheral};
use serde::Serialize;
use tokio::time::{self, Instant};

use crate::Error;

/// How long a scan listens for advertisements.
const SCAN_DURATION: Duration = Duration::from_secs(2);
/// How long [`Scanner::find`] looks for a specific device.
const FIND_TIMEOUT: Duration = Duration::from_secs(15);
const FIND_POLL: Duration = Duration::from_millis(500);

/// A device seen during a scan.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    /// Platform id used to connect (a UUID on macOS, a BlueZ path on Linux).
    pub id: String,
    /// Bluetooth address; all zeros on macOS, which hides it.
    pub address: String,
    pub name: String,
    pub rssi: Option<i16>,
}

pub struct Scanner {
    adapter: Adapter,
}

impl Scanner {
    pub async fn try_create() -> Result<Self, Error> {
        let manager = Manager::new().await?;
        let adapter = manager
            .adapters()
            .await?
            .into_iter()
            .next()
            .ok_or("No Bluetooth adapter found")?;
        Ok(Self { adapter })
    }

    /// The Bluetooth adapter used for scanning.
    pub fn adapter(&self) -> &Adapter {
        &self.adapter
    }

    /// Lists nearby devices, strongest signal first.
    pub async fn scan(&self) -> Result<Vec<DeviceInfo>, Error> {
        self.adapter.start_scan(ScanFilter::default()).await?;
        time::sleep(SCAN_DURATION).await;
        let mut devices = Vec::new();
        for peripheral in self.adapter.peripherals().await? {
            devices.push(device_info(&peripheral).await?);
        }
        devices.sort_by_key(|d| std::cmp::Reverse(d.rssi.unwrap_or(i16::MIN)));
        Ok(devices)
    }

    /// Finds a device by id, address or name (case-insensitive) and connects to it.
    pub async fn connect(&self, query: &str) -> Result<Peripheral, Error> {
        let peripheral = self.find(query).await?;
        if !peripheral.is_connected().await.unwrap_or(false) {
            peripheral.connect().await?;
        }
        Ok(peripheral)
    }

    async fn find(&self, query: &str) -> Result<Peripheral, Error> {
        self.adapter.start_scan(ScanFilter::default()).await?;
        let deadline = Instant::now() + FIND_TIMEOUT;
        let found = 'scan: loop {
            for peripheral in self.adapter.peripherals().await? {
                if matches(query, &device_info(&peripheral).await?) {
                    break 'scan Some(peripheral);
                }
            }
            if Instant::now() >= deadline {
                break None;
            }
            time::sleep(FIND_POLL).await;
        };
        let _ = self.adapter.stop_scan().await;
        found.ok_or_else(|| format!("Bluetooth device \"{query}\" not found").into())
    }
}

async fn device_info(peripheral: &Peripheral) -> Result<DeviceInfo, Error> {
    let properties = peripheral.properties().await?.unwrap_or_default();
    Ok(DeviceInfo {
        id: peripheral.id().to_string(),
        address: properties.address.to_string(),
        name: properties.local_name.unwrap_or_else(|| "unknown".to_owned()),
        rssi: properties.rssi,
    })
}

/// Whether `query` names the device by id, address or advertised name.
pub fn matches(query: &str, device: &DeviceInfo) -> bool {
    let query = query.trim();
    !query.is_empty()
        && [&device.id, &device.address, &device.name]
            .iter()
            .any(|value| value.eq_ignore_ascii_case(query))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_by_id_address_or_name() {
        let device = DeviceInfo {
            id: "hci0/dev_AA_BB_CC_DD_EE_FF".into(),
            address: "AA:BB:CC:DD:EE:FF".into(),
            name: "QHM-0A1B".into(),
            rssi: Some(-60),
        };
        assert!(matches("aa:bb:cc:dd:ee:ff", &device));
        assert!(matches("hci0/dev_AA_BB_CC_DD_EE_FF", &device));
        assert!(matches(" qhm-0a1b ", &device));
        assert!(!matches("QHM", &device));
        assert!(!matches("", &device));
    }
}
