//! Byte protocols of the supported Bluetooth LED controllers.
//!
//! All of them are proprietary and were reverse engineered by the community; the sources are
//! linked per protocol. Encoding is kept free of I/O so it can be tested without hardware.

use btleplug::api::bleuuid::uuid_from_u16;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// A Bluetooth LED controller family that shares one command set.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Protocol {
    /// Triones / HappyLighting and Magic Blue controllers ("Happylight" compatible).
    /// <https://github.com/madhead/saberlight/blob/master/protocols/Triones/protocol.md>
    Triones,
    /// ELK-BLEDOM, MELK and LEDBLE controllers (apps "Lotus Lantern", "duoCo Strip").
    /// <https://github.com/arduino12/ble_rgb_led_strip_controller>
    ElkBledom,
    /// Govee Bluetooth LED strips (H6xxx).
    /// <https://github.com/chvolkmann/govee_btled>
    Govee,
    /// SP110E pixel controllers.
    /// <https://gist.github.com/RufusVS/31e6d3de958e6a6357463bf79ff44556>
    Sp110e,
}

/// Write characteristic of Triones / HappyLighting controllers.
const TRIONES_WRITE: Uuid = uuid_from_u16(0xFFD9);
/// Write characteristic of Magic Blue bulbs and strips (same command set as Triones).
const MAGIC_BLUE_WRITE: Uuid = uuid_from_u16(0xFFE9);
/// Write characteristic of ELK-BLEDOM controllers.
const ELK_WRITE: Uuid = uuid_from_u16(0xFFF3);
/// Write characteristic shared by SP110E and some ELK-BLEDOM variants.
const FFE1_WRITE: Uuid = uuid_from_u16(0xFFE1);
/// Write characteristic of Govee controllers.
const GOVEE_WRITE: Uuid = Uuid::from_u128(0x00010203_0405_0607_0809_0a0b0c0d2b11);
/// Alternative Govee write characteristic used by some models (e.g. H615B).
const GOVEE_WRITE_ALT: Uuid = Uuid::from_u128(0x00010203_0405_0607_0809_0a0b0c0d2b10);

/// Govee packets are always this long, the last byte being an XOR checksum.
const GOVEE_PACKET_LEN: usize = 20;

impl Protocol {
    pub const ALL: [Protocol; 4] = [Self::Triones, Self::ElkBledom, Self::Govee, Self::Sp110e];

    /// Human readable name of the controller family.
    pub fn label(self) -> &'static str {
        match self {
            Self::Triones => "HappyLighting / Triones",
            Self::ElkBledom => "ELK-BLEDOM",
            Self::Govee => "Govee",
            Self::Sp110e => "SP110E",
        }
    }

    /// Detects the protocol from the advertised name and the writable characteristics of a
    /// connected device. Returns the protocol and the characteristic to write commands to.
    pub fn detect(name: Option<&str>, writable: &[Uuid]) -> Option<(Protocol, Uuid)> {
        let has = |uuid: &Uuid| writable.contains(uuid);
        let name = name.unwrap_or_default().to_ascii_uppercase();

        if let Some(uuid) = [GOVEE_WRITE, GOVEE_WRITE_ALT].iter().find(|u| has(u)) {
            return Some((Self::Govee, *uuid));
        }
        if has(&TRIONES_WRITE) {
            return Some((Self::Triones, TRIONES_WRITE));
        }
        if has(&MAGIC_BLUE_WRITE) {
            return Some((Self::Triones, MAGIC_BLUE_WRITE));
        }
        if has(&ELK_WRITE) {
            return Some((Self::ElkBledom, ELK_WRITE));
        }
        if has(&FFE1_WRITE) {
            let protocol = if name.starts_with("SP") { Self::Sp110e } else { Self::ElkBledom };
            return Some((protocol, FFE1_WRITE));
        }
        None
    }

    /// Characteristics that, if present, carry commands for `self`. Used when the protocol is
    /// configured explicitly instead of detected.
    pub fn write_characteristics(self) -> &'static [Uuid] {
        match self {
            Self::Triones => &[TRIONES_WRITE, MAGIC_BLUE_WRITE],
            Self::ElkBledom => &[ELK_WRITE, FFE1_WRITE],
            Self::Govee => &[GOVEE_WRITE, GOVEE_WRITE_ALT],
            Self::Sp110e => &[FFE1_WRITE],
        }
    }

    pub fn power(self, on: bool) -> Vec<u8> {
        match self {
            Self::Triones => vec![0xCC, if on { 0x23 } else { 0x24 }, 0x33],
            Self::ElkBledom if on => vec![0x7E, 0x00, 0x04, 0xF0, 0x00, 0x01, 0xFF, 0x00, 0xEF],
            Self::ElkBledom => vec![0x7E, 0x00, 0x04, 0x00, 0x00, 0x00, 0xFF, 0x00, 0xEF],
            Self::Govee => govee_packet(0x01, &[on as u8]),
            Self::Sp110e => vec![0x00, 0x00, 0x00, if on { 0xAA } else { 0xAB }],
        }
    }

    pub fn color(self, [r, g, b]: [u8; 3]) -> Vec<u8> {
        match self {
            // The fifth byte (white level) is ignored in color mode (0xF0).
            Self::Triones => vec![0x56, r, g, b, 0x19, 0xF0, 0xAA],
            Self::ElkBledom => vec![0x7E, 0x00, 0x05, 0x03, r, g, b, 0x00, 0xEF],
            // 0x02 selects the manual color mode.
            Self::Govee => govee_packet(0x05, &[0x02, r, g, b]),
            Self::Sp110e => vec![r, g, b, 0x1E],
        }
    }

    /// Starts a built-in effect, if the controller family has the effects in [`crate::controller::MODES`].
    pub fn effect(self, mode: u8, speed: u8) -> Option<Vec<u8>> {
        match self {
            Self::Triones => Some(vec![0xBB, mode, speed, 0x44]),
            _ => None,
        }
    }
}

/// Builds a Govee command: `0x33`, command, payload, zero padding and an XOR checksum.
fn govee_packet(command: u8, payload: &[u8]) -> Vec<u8> {
    let mut packet = vec![0u8; GOVEE_PACKET_LEN];
    packet[0] = 0x33;
    packet[1] = command;
    packet[2..2 + payload.len()].copy_from_slice(payload);
    packet[GOVEE_PACKET_LEN - 1] = packet[..GOVEE_PACKET_LEN - 1].iter().fold(0, |acc, b| acc ^ b);
    packet
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn triones_commands_match_the_existing_app() {
        assert_eq!(Protocol::Triones.power(true), [0xCC, 0x23, 0x33]);
        assert_eq!(Protocol::Triones.power(false), [0xCC, 0x24, 0x33]);
        assert_eq!(Protocol::Triones.color([1, 2, 3]), [0x56, 1, 2, 3, 0x19, 0xF0, 0xAA]);
        assert_eq!(Protocol::Triones.effect(0x25, 0), Some(vec![0xBB, 0x25, 0, 0x44]));
    }

    #[test]
    fn elk_bledom_frames() {
        assert_eq!(
            Protocol::ElkBledom.color([0xFF, 0, 0]),
            [0x7E, 0x00, 0x05, 0x03, 0xFF, 0x00, 0x00, 0x00, 0xEF]
        );
        assert_eq!(Protocol::ElkBledom.power(false)[3], 0x00);
        assert_eq!(Protocol::ElkBledom.effect(0x25, 0), None);
    }

    #[test]
    fn govee_packets_match_captured_traffic() {
        // Captures from https://github.com/chvolkmann/govee_btled.
        let on = Protocol::Govee.power(true);
        assert_eq!(on.len(), 20);
        assert_eq!(&on[..3], [0x33, 0x01, 0x01]);
        assert_eq!(on[19], 0x33);
        assert_eq!(Protocol::Govee.power(false)[19], 0x32);

        let red = Protocol::Govee.color([0xFF, 0, 0]);
        assert_eq!(&red[..6], [0x33, 0x05, 0x02, 0xFF, 0x00, 0x00]);
        assert_eq!(red[19], 0xCB);
    }

    #[test]
    fn sp110e_frames() {
        assert_eq!(Protocol::Sp110e.color([1, 2, 3]), [1, 2, 3, 0x1E]);
        assert_eq!(Protocol::Sp110e.power(true), [0, 0, 0, 0xAA]);
    }

    #[test]
    fn detects_protocols_from_characteristics() {
        let detect = |name, uuids: &[Uuid]| Protocol::detect(name, uuids).map(|(p, _)| p);
        assert_eq!(detect(Some("QHM-1234"), &[TRIONES_WRITE]), Some(Protocol::Triones));
        assert_eq!(detect(Some("LEDBLE-1D43"), &[MAGIC_BLUE_WRITE]), Some(Protocol::Triones));
        assert_eq!(detect(Some("ELK-BLEDOM"), &[ELK_WRITE]), Some(Protocol::ElkBledom));
        assert_eq!(detect(Some("ihoment_H6001_1A2B"), &[GOVEE_WRITE]), Some(Protocol::Govee));
        assert_eq!(detect(Some("SP110E"), &[FFE1_WRITE]), Some(Protocol::Sp110e));
        assert_eq!(detect(Some("MELK-OA10"), &[FFE1_WRITE]), Some(Protocol::ElkBledom));
        assert_eq!(detect(None, &[uuid_from_u16(0x2A00)]), None);
    }
}
