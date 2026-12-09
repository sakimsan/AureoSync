//! Sends colors to the lights, reconnecting whenever a light goes away.

use std::sync::Arc;
use std::time::Duration;

use ambilight_core::light::{Address, Light};
use ambilight_core::scanner::Scanner;
use tokio::sync::watch;
use tokio::time::{interval_at, sleep, Instant};

/// Wait before connecting again after a failure.
const RETRY_DELAY: Duration = Duration::from_secs(5);
/// How often the connection of an idle light is checked.
const HEALTH_CHECK: Duration = Duration::from_secs(5);

/// Keeps one light connected and shows the latest colors on it until `shutdown` fires, then
/// switches it off.
pub async fn drive(
    label: String,
    address: Address,
    scanner: Option<Arc<Scanner>>,
    mut colors: watch::Receiver<Vec<[u8; 3]>>,
    mut shutdown: watch::Receiver<bool>,
) {
    loop {
        let light = tokio::select! {
            result = connect(&address, scanner.as_deref()) => match result {
                Ok(light) => light,
                Err(e) => {
                    tracing::warn!("{label}: {e}; retrying in {} s", RETRY_DELAY.as_secs());
                    tokio::select! {
                        _ = sleep(RETRY_DELAY) => continue,
                        _ = shutdown.changed() => return,
                    }
                }
            },
            _ = shutdown.changed() => return,
        };
        tracing::info!("{label}: connected ({})", light.kind());

        // Show the current colors right away, also after a reconnect.
        colors.mark_changed();
        let mut health = interval_at(Instant::now() + HEALTH_CHECK, HEALTH_CHECK);
        loop {
            tokio::select! {
                changed = colors.changed() => {
                    if changed.is_err() {
                        break; // capture stopped
                    }
                    let zones = colors.borrow_and_update().clone();
                    if zones.is_empty() {
                        continue;
                    }
                    if let Err(e) = light.stream(&zones).await {
                        tracing::warn!("{label}: sending failed: {e}");
                        break;
                    }
                }
                _ = health.tick() => {
                    if !light.is_connected().await {
                        tracing::warn!("{label}: connection lost");
                        break;
                    }
                }
                _ = shutdown.changed() => {
                    if let Err(e) = light.set_power(false).await {
                        tracing::debug!("{label}: switching off failed: {e}");
                    }
                    let _ = light.disconnect().await;
                    return;
                }
            }
        }
        let _ = light.disconnect().await;
        if colors.has_changed().is_err() {
            return;
        }
        sleep(Duration::from_secs(1)).await;
    }
}

async fn connect(address: &Address, scanner: Option<&Scanner>) -> Result<Light, String> {
    let light = Light::connect(address, scanner).await.map_err(|e| e.to_string())?;
    light.set_power(true).await.map_err(|e| format!("switching on failed: {e}"))?;
    Ok(light)
}

/// Prints the colors of every light as colored blocks instead of sending them.
pub async fn print(labels: Vec<String>, receivers: Vec<watch::Receiver<Vec<[u8; 3]>>>, mut shutdown: watch::Receiver<bool>) {
    let width = labels.iter().map(|l| l.chars().count()).max().unwrap_or(0);
    let mut tick = interval_at(Instant::now(), Duration::from_millis(250));
    loop {
        tokio::select! {
            _ = tick.tick() => {}
            _ = shutdown.changed() => return,
        }
        for (label, receiver) in labels.iter().zip(&receivers) {
            let zones = receiver.borrow().clone();
            println!("{label:width$}  {}", swatches(&zones));
        }
        if labels.len() > 1 {
            println!();
        }
    }
}

/// Zone colors as terminal blocks with 24-bit background colors, followed by the first value.
fn swatches(zones: &[[u8; 3]]) -> String {
    let blocks: String =
        zones.iter().map(|[r, g, b]| format!("\x1b[48;2;{r};{g};{b}m  ")).collect();
    let first = zones.first().map_or(String::new(), |[r, g, b]| format!(" {r:3} {g:3} {b:3}"));
    format!("{blocks}\x1b[0m{first}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn swatches_reset_the_terminal_color() {
        let text = swatches(&[[255, 0, 0], [0, 0, 255]]);
        assert!(text.starts_with("\x1b[48;2;255;0;0m  \x1b[48;2;0;0;255m  \x1b[0m"));
        assert!(text.ends_with(" 255   0   0"));
        assert_eq!(swatches(&[]), "\x1b[0m");
    }
}
