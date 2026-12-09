#!/usr/bin/env bash
#
# Builds the HDMI sync box (aureosync-hdmi) on a Raspberry Pi or another Debian based Linux
# machine and installs it as a service that starts on boot.
#
# Run it from a checkout of this repository on the Pi:
#   scripts/install-pi.sh
#
# Safe to run again for updates: an existing configuration is kept.

set -euo pipefail

readonly BINARY="aureosync-hdmi"
readonly CONFIG="/etc/aureosync-hdmi.json"
readonly SERVICE="aureosync-hdmi.service"

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly repo_root
readonly crate_dir="$repo_root/crates/$BINARY"

log() {
  printf '\033[1m==> %s\033[0m\n' "$*"
}

install_packages() {
  log "Installing system packages"
  sudo apt-get update
  sudo apt-get install -y --no-install-recommends \
    build-essential pkg-config libdbus-1-dev ffmpeg bluez curl ca-certificates
}

ensure_rust() {
  if [[ -f "$HOME/.cargo/env" ]]; then
    # shellcheck source=/dev/null
    source "$HOME/.cargo/env"
  fi
  if command -v cargo >/dev/null; then
    return
  fi
  log "Installing Rust"
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs |
    sh -s -- -y --profile minimal
  # shellcheck source=/dev/null
  source "$HOME/.cargo/env"
}

build() {
  log "Building $BINARY (takes a few minutes on a Raspberry Pi)"
  (cd "$repo_root" && cargo build --release --locked -p "$BINARY")
}

install_files() {
  log "Installing to /usr/local/bin"
  sudo install -m 755 "$repo_root/target/release/$BINARY" /usr/local/bin/
  sudo install -m 644 "$crate_dir/$SERVICE" /etc/systemd/system/
}

configure() {
  if [[ -f "$CONFIG" ]]; then
    log "Keeping the existing configuration $CONFIG"
    return
  fi
  sudo install -m 644 "$crate_dir/config.example.json" "$CONFIG"
  if [[ ! -t 0 ]]; then
    log "Created $CONFIG; add your lights there"
    return
  fi

  log "Looking for Bluetooth lights (switch them on now)"
  sudo "/usr/local/bin/$BINARY" scan || true
  echo
  echo "Enter the ID of your LED controller from the list above."
  echo "Leave it empty to edit $CONFIG yourself later (e.g. for WLED or several lights)."
  local id
  read -rp "ID: " id
  if [[ -z "$id" ]]; then
    return
  fi
  if [[ ! "$id" =~ ^[A-Za-z0-9:/_.-]+$ ]]; then
    echo "That does not look like a device ID; edit $CONFIG yourself." >&2
    return
  fi
  sudo sed -i "s|\"id\": \"AA:BB:CC:DD:EE:FF\"|\"id\": \"$id\"|" "$CONFIG"
}

start_service() {
  log "Starting $SERVICE"
  sudo systemctl daemon-reload
  sudo systemctl enable "$SERVICE"
  sudo systemctl restart "$SERVICE"
}

main() {
  if [[ "$(uname -s)" != "Linux" ]]; then
    echo "This script installs the HDMI sync box on Linux (e.g. a Raspberry Pi)." >&2
    exit 1
  fi

  install_packages
  ensure_rust
  build
  install_files
  configure
  start_service

  log "Done. Logs: journalctl -u $BINARY -f   Settings: $CONFIG"
}

main "$@"
