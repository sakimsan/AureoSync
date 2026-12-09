#!/usr/bin/env bash
#
# Builds Home Cinema Ambilight, signs it with a stable local identity and installs it to
# /Applications.
#
# macOS ties privacy permissions such as screen recording to an app's code
# signature. Tauri's default ad-hoc signature changes with every build, so
# the permission is lost after each update. On first run this script creates
# a self-signed code signing certificate in a dedicated keychain and signs
# every build with it, so the permission only has to be granted once.
#
# Usage: scripts/install-macos.sh

set -euo pipefail

readonly BUNDLE_ID="io.github.sakimsan.home-cinema-ambilight"
readonly APP_NAME="Home Cinema Ambilight.app"
readonly IDENTITY="Home Cinema Ambilight Local Code Signing"
readonly KEYCHAIN="$HOME/Library/Keychains/ambilight-signing.keychain-db"
readonly PASSWORD_SERVICE="ambilight-signing-keychain"
readonly OPENSSL="/usr/bin/openssl" # LibreSSL writes PKCS#12 that `security` can import

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
readonly repo_root
readonly built_app="$repo_root/target/release/bundle/macos/$APP_NAME"
readonly installed_app="/Applications/$APP_NAME"

# Temporary directories, removed on exit.
workdir="$(mktemp -d)"
readonly workdir
readonly staged_app="$workdir/stage/$APP_NAME"
trap 'rm -rf "$workdir"' EXIT

log() {
  printf '\033[1m==> %s\033[0m\n' "$*"
}

keychain_password() {
  security find-generic-password -s "$PASSWORD_SERVICE" -a "$USER" -w
}

create_signing_identity() {
  log "Creating local code signing identity \"$IDENTITY\""

  local password

  # The keychain password is random and kept in the login keychain, so the
  # dedicated keychain can be unlocked without prompts on later builds.
  password="$("$OPENSSL" rand -hex 24)"
  security add-generic-password -U -s "$PASSWORD_SERVICE" -a "$USER" -w "$password"

  if [[ -f "$KEYCHAIN" ]]; then
    security delete-keychain "$KEYCHAIN"
  fi
  security create-keychain -p "$password" "$KEYCHAIN"
  security set-keychain-settings "$KEYCHAIN" # no auto-lock timeout
  security unlock-keychain -p "$password" "$KEYCHAIN"

  cat >"$workdir/openssl.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = codesign
prompt = no

[dn]
CN = $IDENTITY

[codesign]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
EOF

  "$OPENSSL" req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -config "$workdir/openssl.cnf" \
    -keyout "$workdir/key.pem" -out "$workdir/cert.pem" 2>/dev/null
  "$OPENSSL" pkcs12 -export -name "$IDENTITY" \
    -inkey "$workdir/key.pem" -in "$workdir/cert.pem" \
    -out "$workdir/identity.p12" -passout "pass:$password"

  security import "$workdir/identity.p12" -k "$KEYCHAIN" -P "$password" \
    -T /usr/bin/codesign >/dev/null
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s \
    -k "$password" "$KEYCHAIN" >/dev/null

  # Drop the permission granted to earlier ad-hoc builds so macOS asks once
  # more for the newly signed app instead of silently denying it.
  tccutil reset ScreenCapture "$BUNDLE_ID" >/dev/null 2>&1 || true
}

ensure_signing_identity() {
  if security find-certificate -c "$IDENTITY" "$KEYCHAIN" >/dev/null 2>&1 &&
    keychain_password >/dev/null 2>&1; then
    return
  fi
  create_signing_identity
}

build_app() {
  log "Building $APP_NAME"
  # Skip Tauri's ad-hoc signing: it signs in place inside the repository, where file providers
  # can add attributes that make codesign fail. sign_app signs a clean copy instead.
  (cd "$repo_root/desktop" &&
    npm run tauri build -- --bundles app \
      --config '{"bundle":{"macOS":{"signingIdentity":null}}}')
}

sign_app() {
  log "Signing with \"$IDENTITY\""
  # codesign rejects bundles with extended attributes such as Finder info,
  # which file providers (e.g. iCloud Desktop sync) keep re-adding inside the
  # repository. Sign a clean copy in a temporary directory instead.
  mkdir -p "$(dirname "$staged_app")"
  ditto --noextattr --norsrc "$built_app" "$staged_app"
  security unlock-keychain -p "$(keychain_password)" "$KEYCHAIN"
  codesign --force --sign "$IDENTITY" --keychain "$KEYCHAIN" "$staged_app"
  codesign --verify --strict "$staged_app"
}

install_app() {
  log "Installing to $installed_app"
  local executable="$installed_app/Contents/MacOS/"
  if pgrep -qf "$executable"; then
    osascript -e "tell application id \"$BUNDLE_ID\" to quit"
    while pgrep -qf "$executable"; do sleep 0.2; done
  fi
  rm -rf "$installed_app"
  ditto "$staged_app" "$installed_app"
  codesign --verify --strict "$installed_app"
}

main() {
  if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "This script only supports macOS." >&2
    exit 1
  fi

  ensure_signing_identity
  build_app
  sign_app
  install_app
  log "Done. Launch Home Cinema Ambilight from /Applications."
}

main "$@"
