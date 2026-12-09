//! LED controllers on the local network: WLED and Magic Home.

use std::net::SocketAddr;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{lookup_host, TcpStream, UdpSocket};
use tokio::sync::Mutex;
use tokio::time::timeout;

use crate::Error;

/// Time allowed for connecting to or answering from a network device.
const NETWORK_TIMEOUT: Duration = Duration::from_secs(3);

/// A [WLED](https://kno.wled.ge) controller.
///
/// Static colors and power go through the JSON API. Streaming uses the UDP realtime protocol
/// (DNRGB), which sets every LED individually, so segmented ambilight is possible.
pub struct Wled {
    host: String,
    socket: UdpSocket,
    leds: usize,
}

/// Default UDP port of the WLED realtime protocol.
const WLED_UDP_PORT: u16 = 21324;
/// DNRGB: protocol id, timeout, start index (2 bytes), then RGB per LED.
const WLED_DNRGB: u8 = 4;
const WLED_MAX_LEDS_PER_PACKET: usize = 489;
/// Seconds WLED keeps showing streamed colors before it returns to its own state. Short, so the
/// strip recovers on its own when the app stops streaming.
const WLED_STREAM_TIMEOUT: u8 = 2;

impl Wled {
    pub async fn connect(host: &str) -> Result<Self, Error> {
        let info = http_json(host, "GET", "/json/info", None).await?;
        let leds = info["leds"]["count"]
            .as_u64()
            .filter(|&n| n > 0)
            .ok_or("This device does not look like WLED (no LED count in /json/info)")?
            as usize;
        let port = info["udpport"].as_u64().map_or(WLED_UDP_PORT, |p| p as u16);
        let target = resolve(host, port).await?;
        let socket = UdpSocket::bind(if target.is_ipv4() { "0.0.0.0:0" } else { "[::]:0" }).await?;
        socket.connect(target).await?;
        Ok(Self { host: host.to_owned(), socket, leds })
    }

    /// Number of LEDs on the strip.
    pub fn leds(&self) -> usize {
        self.leds
    }

    pub async fn set_power(&self, on: bool) -> Result<(), Error> {
        http_json(&self.host, "POST", "/json/state", Some(json!({ "on": on }))).await?;
        Ok(())
    }

    /// Sets a static color on the whole strip and leaves realtime mode.
    pub async fn set_rgb(&self, [r, g, b]: [u8; 3]) -> Result<(), Error> {
        let state = json!({ "on": true, "live": false, "seg": [{ "col": [[r, g, b]] }] });
        http_json(&self.host, "POST", "/json/state", Some(state)).await?;
        Ok(())
    }

    /// Streams colors spread evenly over the strip; neighboring zones blend into each other.
    pub async fn stream(&self, zones: &[[u8; 3]]) -> Result<(), Error> {
        for packet in wled_packets(&spread(zones, self.leds)) {
            self.socket.send(&packet).await?;
        }
        Ok(())
    }
}

/// Builds the DNRGB packets for the given per-LED colors.
fn wled_packets(leds: &[[u8; 3]]) -> Vec<Vec<u8>> {
    leds.chunks(WLED_MAX_LEDS_PER_PACKET)
        .enumerate()
        .map(|(i, chunk)| {
            let start = (i * WLED_MAX_LEDS_PER_PACKET) as u16;
            let mut packet = Vec::with_capacity(4 + chunk.len() * 3);
            packet.extend([WLED_DNRGB, WLED_STREAM_TIMEOUT]);
            packet.extend(start.to_be_bytes());
            packet.extend(chunk.iter().flatten());
            packet
        })
        .collect()
}

/// Spreads zone colors over `count` LEDs, interpolating linearly between zone centers.
pub fn spread(zones: &[[u8; 3]], count: usize) -> Vec<[u8; 3]> {
    match zones.len() {
        0 => vec![[0; 3]; count],
        1 => vec![zones[0]; count],
        n => (0..count)
            .map(|i| {
                // Position of the LED in zone units, measured from the first zone's center.
                let pos = ((i as f32 + 0.5) * n as f32 / count as f32 - 0.5).clamp(0.0, (n - 1) as f32);
                let (a, t) = (pos.floor() as usize, pos.fract());
                let b = (a + 1).min(n - 1);
                std::array::from_fn(|c| {
                    (zones[a][c] as f32 * (1.0 - t) + zones[b][c] as f32 * t).round() as u8
                })
            })
            .collect(),
    }
}

/// A Magic Home (LEDENET) Wi-Fi controller on TCP port 5577.
///
/// Uses the 8-byte protocol of the common RGB(W) controllers, see
/// <https://github.com/Danielhiversen/flux_led>.
pub struct MagicHome {
    addr: SocketAddr,
    stream: Mutex<Option<TcpStream>>,
}

const MAGIC_HOME_PORT: u16 = 5577;

impl MagicHome {
    pub async fn connect(host: &str) -> Result<Self, Error> {
        let addr = resolve(host, MAGIC_HOME_PORT).await?;
        let stream = Self::open(addr).await?;
        Ok(Self { addr, stream: Mutex::new(Some(stream)) })
    }

    async fn open(addr: SocketAddr) -> Result<TcpStream, Error> {
        let stream = timeout(NETWORK_TIMEOUT, TcpStream::connect(addr))
            .await
            .map_err(|_| format!("No answer from {addr}"))??;
        stream.set_nodelay(true)?;
        Ok(stream)
    }

    pub async fn set_power(&self, on: bool) -> Result<(), Error> {
        self.send(magic_home_message(&[0x71, if on { 0x23 } else { 0x24 }, 0x0F])).await
    }

    /// Sets a color. `persist` stores it in the controller's flash; streaming must not do that.
    pub async fn set_rgb(&self, [r, g, b]: [u8; 3], persist: bool) -> Result<(), Error> {
        let command = if persist { 0x31 } else { 0x41 };
        self.send(magic_home_message(&[command, r, g, b, 0x00, 0xF0, 0x0F])).await
    }

    /// Sends a message, reconnecting once if the connection was dropped.
    async fn send(&self, message: Vec<u8>) -> Result<(), Error> {
        let mut stream = self.stream.lock().await;
        if let Some(open) = stream.as_mut() {
            if open.write_all(&message).await.is_ok() {
                return Ok(());
            }
        }
        *stream = None;
        let mut fresh = Self::open(self.addr).await?;
        fresh.write_all(&message).await?;
        *stream = Some(fresh);
        Ok(())
    }
}

/// Appends the Magic Home checksum (sum of all bytes, truncated to 8 bits).
fn magic_home_message(bytes: &[u8]) -> Vec<u8> {
    let checksum = bytes.iter().fold(0u8, |sum, b| sum.wrapping_add(*b));
    let mut message = bytes.to_vec();
    message.push(checksum);
    message
}

async fn resolve(host: &str, port: u16) -> Result<SocketAddr, Error> {
    let mut addrs = timeout(NETWORK_TIMEOUT, lookup_host((host, port)))
        .await
        .map_err(|_| format!("Cannot resolve {host}"))??;
    // Prefer IPv4: embedded controllers rarely speak IPv6.
    let all: Vec<_> = addrs.by_ref().collect();
    all.iter()
        .find(|a| a.is_ipv4())
        .or(all.first())
        .copied()
        .ok_or_else(|| format!("Cannot resolve {host}").into())
}

/// Minimal HTTP/1.0 JSON request; enough for embedded web servers and avoids a full HTTP client.
async fn http_json(host: &str, method: &str, path: &str, body: Option<Value>) -> Result<Value, Error> {
    let addr = resolve(host, 80).await?;
    let request = async {
        let mut stream = TcpStream::connect(addr).await?;
        let body = body.map(|b| b.to_string()).unwrap_or_default();
        let request = format!(
            "{method} {path} HTTP/1.0\r\nHost: {host}\r\nContent-Type: application/json\r\n\
             Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(request.as_bytes()).await?;
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await?;
        Ok::<_, Error>(response)
    };
    let response = timeout(NETWORK_TIMEOUT, request)
        .await
        .map_err(|_| format!("No answer from {host}"))??;
    parse_http_json(&response).map_err(|e| format!("{host}: {e}").into())
}

fn parse_http_json(response: &[u8]) -> Result<Value, String> {
    let text = String::from_utf8_lossy(response);
    let (head, body) = text.split_once("\r\n\r\n").ok_or("invalid HTTP response")?;
    let status = head.split_whitespace().nth(1).unwrap_or_default();
    if !status.starts_with('2') {
        return Err(format!("HTTP status {status}"));
    }
    serde_json::from_str(body).map_err(|e| format!("invalid JSON: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spreads_zones_over_leds() {
        assert_eq!(spread(&[[10, 20, 30]], 3), vec![[10, 20, 30]; 3]);
        let leds = spread(&[[0, 0, 0], [100, 100, 100]], 4);
        assert_eq!(leds[0], [0, 0, 0]);
        assert_eq!(leds[3], [100, 100, 100]);
        assert!(leds[1][0] < leds[2][0], "colors blend between zone centers: {leds:?}");
        assert_eq!(spread(&[], 2), vec![[0; 3]; 2]);
    }

    #[test]
    fn wled_packets_are_split_with_start_index() {
        let packets = wled_packets(&vec![[1, 2, 3]; 500]);
        assert_eq!(packets.len(), 2);
        assert_eq!(&packets[0][..4], [WLED_DNRGB, WLED_STREAM_TIMEOUT, 0, 0]);
        assert_eq!(packets[0].len(), 4 + 489 * 3);
        assert_eq!(&packets[1][..4], [WLED_DNRGB, WLED_STREAM_TIMEOUT, 0x01, 0xE9]);
        assert_eq!(&packets[1][4..7], [1, 2, 3]);
    }

    #[test]
    fn magic_home_checksums() {
        // From flux_led: power on is 71 23 0F A3.
        assert_eq!(magic_home_message(&[0x71, 0x23, 0x0F]), [0x71, 0x23, 0x0F, 0xA3]);
        assert_eq!(magic_home_message(&[0x71, 0x24, 0x0F]), [0x71, 0x24, 0x0F, 0xA4]);
    }

    #[test]
    fn parses_http_responses() {
        let ok = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"leds\":{\"count\":30}}";
        assert_eq!(parse_http_json(ok).unwrap()["leds"]["count"], 30);
        assert!(parse_http_json(b"HTTP/1.1 404 Not Found\r\n\r\n").is_err());
    }
}
