<p align="center"><img src="desktop/src/assets/logo.svg" alt="AureoSync logo" width="128"></p>

# AureoSync

Turn the LED strips and lamps in your living room into an ambilight. AureoSync
mirrors the colors of your screen on the lights around it, live. A lamp left of the TV glows in
the colors of the left edge of the picture, and a strip behind the TV follows every edge.

It works with cheap Bluetooth strips and with Wi-Fi controllers, and you can use as many lights as
you like at the same time. For TVs with a streaming stick (Fire TV, Apple TV, Chromecast) or a
game console, a small Raspberry Pi box does the same from the HDMI signal.

<p>
  <img src="docs/images/lights.png" alt="Lights list with connected Bluetooth and WLED lights" width="300">
  <img src="docs/images/room.png" alt="3D room view: the lights cast their colors on the wall, floor and furniture" width="470">
</p>

## Contents

- [What it can do](#what-it-can-do)
- [Supported lights](#supported-lights)
- [Install the desktop app](#install-the-desktop-app)
- [Using the app](#using-the-app)
- [Ambilight for TV, streaming sticks and consoles](#ambilight-for-tv-streaming-sticks-and-consoles)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Credits](#credits)

## What it can do

- **Screen sync**: the lights follow the picture on your screen, about 15 times per second.
  - Vivid colors win: a red car on a gray street makes the light red instead of a dull pink.
  - Black bars above, below or beside a movie are ignored.
  - Dark scenes are brightened a little so the light does not flicker off, and a fully black
    screen switches the lights off.
  - Seven sliders let you tune saturation, brightness and reaction speed live.
- **Several lights at once**: connect any mix of Bluetooth and Wi-Fi lights. Color, power,
  effects and screen sync apply to all of them together.
- **3D room**: place each light in a 3D model of your room. Every light shows the part of the
  picture closest to it. Strips with individually addressable LEDs (WLED) show several zones,
  so a strip around the TV becomes a real ambilight. The lights cast their live colors into the
  room, so you see how they play together. Furnish the room the way yours looks.
- **Light and dark**: follows the system appearance, or pick one in the top right corner.
- **Colors and effects**: color picker, presets, brightness, and the built-in effects of
  HappyLighting strips.
- **Any display**: on computers with several screens, choose which one to follow.
- **TV box**: a headless version for a Raspberry Pi with an HDMI capture card, for everything
  that is not a computer.

## Supported lights

| Light | Connection | Typical names / apps | Zones | Effects | Tested with hardware |
| --- | --- | --- | --- | --- | --- |
| HappyLighting / Triones | Bluetooth | `QHM-…`, `Triones…`, app "HappyLighting" | 1 | yes | yes |
| Magic Blue | Bluetooth | `LEDBLE-…`, Magic Blue bulbs | 1 | yes | no |
| ELK-BLEDOM / MELK | Bluetooth | `ELK-BLEDOM`, `MELK-…`, apps "Lotus Lantern", "duoCo Strip" | 1 | no | no |
| Govee (Bluetooth) | Bluetooth | `ihoment_H6…`, `Govee_H6…` | 1 | no | no |
| SP110E | Bluetooth | `SP110E`, app "LED Hue" | 1 | no | no |
| WLED | Wi-Fi | any ESP8266/ESP32 controller with [WLED](https://kno.wled.ge) | up to 64 | no | no |
| Magic Home | Wi-Fi | controllers for the "Magic Home Pro" app | 1 | no | no |

The app recognizes the Bluetooth type by itself after connecting. All protocols are
reverse engineered by the community (see [Credits](#credits)). Only HappyLighting has been tried
on real hardware so far. If your light connects but does not react, please open an issue with
its name.

> [!TIP]
> For the best ambilight, use a WLED strip behind the TV. It is the only type whose LEDs can show
> different colors at the same time.

> [!NOTE]
> A Bluetooth light can only be connected to one device at a time. Close its phone app before
> connecting it here.

## Install the desktop app

The app runs on macOS, Windows and Linux. There are no prebuilt downloads for this version yet,
so you build it yourself. That takes a few minutes the first time.

**You need:**

- [Rust](https://rustup.rs)
- [Node.js](https://nodejs.org) 18 or newer
- On Linux, the [Tauri system packages](https://tauri.app/start/prerequisites/#linux)

### macOS (recommended way)

```shell
git clone https://github.com/sakimsan/AureoSync.git
cd AureoSync/desktop && npm install && cd ..
scripts/install-macos.sh
```

The script builds the app, signs it and installs it to `/Applications`. Then start
**AureoSync** from Launchpad or Spotlight.

On the first run the script creates a code signing certificate that only lives on your Mac (in
`aureosync-signing.keychain-db`). Every later build is signed with it, so macOS asks for the
screen recording permission only once instead of after every update.

### Windows and Linux

```shell
git clone https://github.com/sakimsan/AureoSync.git
cd AureoSync/desktop
npm install
npx tauri build
```

The installer ends up in `target/release/bundle/`.

### Coming from Home Cinema Ambilight

AureoSync is the new name of Home Cinema Ambilight. Because the app ID changed, the new app
starts without your lights. Start AureoSync once and quit it, so its folder exists, then copy
your old `lights.json` over and start it again:

```shell
cp ~/Library/Application\ Support/io.github.sakimsan.home-cinema-ambilight/lights.json \
   ~/Library/Application\ Support/io.github.sakimsan.aureosync/
```

On Linux the folders are in `~/.config/`, on Windows in `%APPDATA%`. After that you can delete
the old app. On the Pi box, rename `/etc/ambilight-hdmi.json` to `/etc/aureosync-hdmi.json` and
run `scripts/install-pi.sh` again; then remove the old service with
`sudo systemctl disable --now ambilight-hdmi`.

## Using the app

### 1. Add your lights

Switch your lights on. In **Lights**:

- **Bluetooth**: press *Scan for devices* and click your light. Strips often show up as `QHM-…`,
  `ELK-BLEDOM` or similar.
- **Wi-Fi**: choose WLED or Magic Home and enter the IP address of the controller. Your router
  or the controller's own app shows it.

The app remembers your lights and connects them again whenever it starts. The switch next to a
light connects or disconnects it, and clicking the name renames it.

### 2. Colors and effects

**Color** sets one color on all connected lights, with a brightness slider. **Effects** offers the
built-in animations of HappyLighting strips. The power button at the top switches all lights on
or off.

### 3. Screen sync

Open **Sync** and press *Start Screen Sync*. macOS asks once for permission to record the screen;
allow it in *System Settings → Privacy & Security → Screen Recording*.

If several displays are connected, choose the one to follow. Under **Fine-tuning** you can adjust
the colors while sync is running:

| Slider | What it does |
| --- | --- |
| Saturation | How intense the colors are. |
| Color sensitivity | Higher shows color even on mostly gray or white screens. |
| Minimum brightness | How bright dark (not black) scenes stay. |
| Brighten dark scenes | Lifts dim content so the lights do not fade out. |
| Reaction speed | Lower fades more smoothly from color to color. |
| Color stability | Higher avoids flickering between two colors of similar size. |
| Black level | Anything darker counts as black bars or a black screen. |

### 4. Place your lights in the room

Open **Room**. You see your TV, a sofa and all lights with their names. Each light lights up
the room in its current color, and the TV shows the picture while screen sync runs.

- **Drag** a light to move it (hold **Shift** to lift it), drag the background to look around,
  scroll to zoom. **Overview**, **From the sofa** and **Top** fly the camera to a fixed view.
- **Furniture**: add a sofa, armchair, table, rug, shelf, plant, speakers and more, then drag
  them into place. **R** turns the selected piece, **Delete** removes it, arrow keys nudge.
  Furniture is only for looks and does not change screen sync.
- Below the scene, choose whether a light is a **lamp** or a **strip**. Use the quick
  placements ("Left of the TV", "Left, top, right" around the TV, …) or the sliders.
- **Zones** (WLED only): how many separate colors the strip shows along its length.
- **Picture area** shows which part of the picture each light, or each zone, follows.

Positions are saved immediately and used by screen sync right away.

### 5. Light or dark

The three buttons in the top right corner switch between following the system appearance, light
and dark. The 3D room always stays dark, like a cinema at night.

## Ambilight for TV, streaming sticks and consoles

Streaming sticks such as the Fire TV cannot run this app, and streaming apps block screen
capture. A Raspberry Pi with an HDMI capture card takes the picture from the HDMI cable instead:

```
Fire TV / console ──HDMI──▶ HDMI splitter ──HDMI──▶ TV
                                 │
                                 └──HDMI──▶ USB capture card ──USB──▶ Raspberry Pi ──Bluetooth / Wi-Fi──▶ lights
```

### What you need

| Part | Notes |
| --- | --- |
| Raspberry Pi 4 or 5 | A Pi 3B+ works too. It needs Bluetooth for Bluetooth lights. |
| USB HDMI capture card | The cheap "USB 2.0/3.0 HDMI video capture" sticks work (MS2109/MS2130). |
| HDMI splitter (1 in, 2 out) | Sends the same picture to the TV and the capture card. |
| 2 extra HDMI cables | |

> [!IMPORTANT]
> Streaming services protect their picture with HDCP. Whether the capture card gets a picture
> then depends on your splitter. Bypassing copy protection may be illegal where you live; check
> before you buy hardware for this.

### Install on the Pi

On Raspberry Pi OS (64-bit recommended), in a terminal on the Pi:

```shell
git clone https://github.com/sakimsan/AureoSync.git
cd AureoSync
scripts/install-pi.sh
```

The script installs everything needed, builds the program (this takes a few minutes), shows the
Bluetooth devices nearby and asks for the ID of your light. After that, the box starts by itself
whenever the Pi boots.

Update it later with `git pull` and the same command; your configuration is kept.

### Configure

The settings are in `/etc/aureosync-hdmi.json`:

```json
{
  "brightness": 100,
  "lights": [
    {
      "name": "LED strip behind the TV",
      "address": { "type": "bluetooth", "id": "AA:BB:CC:DD:EE:FF" }
    },
    {
      "name": "WLED around the TV",
      "address": { "type": "wled", "host": "192.168.1.50" },
      "placement": {
        "points": [
          { "x": -0.53, "y": -0.31, "z": -0.08 },
          { "x": -0.53, "y": 0.31, "z": -0.08 },
          { "x": 0.53, "y": 0.31, "z": -0.08 },
          { "x": 0.53, "y": -0.31, "z": -0.08 }
        ],
        "zones": 24
      }
    }
  ],
  "capture": { "device": "/dev/video0", "format": "mjpeg", "size": "640x480" },
  "colors": { "saturation": 1.6, "minBrightness": 0.2 }
}
```

- **`lights`**: the same format as the desktop app uses. The easiest way is to place your
  lights in the app's **Room** tab and copy the entries from its `lights.json`:
  - macOS: `~/Library/Application Support/io.github.sakimsan.aureosync/lights.json`
  - Linux: `~/.config/io.github.sakimsan.aureosync/lights.json`
  - Windows: `%APPDATA%\io.github.sakimsan.aureosync\lights.json`
- **`address.type`**: `bluetooth` (with `id`), `wled` or `magic-home` (with `host`). Find
  Bluetooth IDs with `aureosync-hdmi scan`.
- **`placement`** (optional, default: behind the TV, whole picture): positions in TV widths from
  the center of the screen. `x` goes to the right, `y` up, `z` towards you. A single point is a
  lamp; several points form a strip with `zones` colors along it.
- **`capture`**: the capture card. Leave out `format` and `size` if your card does not support
  them.
- **`colors`**: the same settings as the app's fine-tuning sliders (`saturation`,
  `colorSensitivity`, `minBrightness`, `shadowLift`, `reactionSpeed`, `colorStability`,
  `blackLevel`).

After changing the file, restart the box with `sudo systemctl restart aureosync-hdmi`.

### Check that it works

```shell
aureosync-hdmi --dry-run                  # prints the colors in the terminal instead of sending them
journalctl -u aureosync-hdmi -f           # live log of the running service
sudo systemctl status aureosync-hdmi      # is it running?
```

## Troubleshooting

| Problem | Try this |
| --- | --- |
| The light does not appear in the scan | Switch it off and on, close its phone app, move closer. On macOS, allow Bluetooth for the app in *System Settings → Privacy & Security → Bluetooth*. |
| The light connects but does not react | Its protocol may differ. Open an issue with the name shown in the scan. |
| Screen sync stays white or gray | Raise *Color sensitivity*, or check that the right display is selected. |
| Screen sync is black on macOS | Allow screen recording in *System Settings → Privacy & Security → Screen Recording*, then restart the app. |
| WLED or Magic Home cannot be added | Check the IP address; computer and controller must be in the same network. |
| Pi box: "no picture from the capture card" | Check `ls /dev/video*` and the HDMI splitter. For protected content, see the HDCP note above. |

## Development

```
crates/aureosync-core   LED protocols (Bluetooth, WLED, Magic Home), color analysis, room layout
crates/aureosync-hdmi   the Raspberry Pi box (command line program and systemd service)
desktop/                the Tauri desktop app (Rust backend in src-tauri, React UI in src)
scripts/                install scripts for macOS and the Pi
```

```shell
cargo test --workspace                   # Rust tests
cd desktop && npx tsc --noEmit           # type check the UI
cd desktop && npx tauri dev              # run the app with hot reload
cargo run -p aureosync-hdmi -- --help    # the Pi box, also runs on macOS for testing
```

The Pi box can be tried on a computer with a video file instead of a capture card. Put
`"capture": { "ffmpegInput": ["-re", "-i", "movie.mp4"] }` in a config file and run it with
`--dry-run --config that-file.json`.

## Credits

Based on [happy](https://github.com/thewh1teagle/happy) by thewh1teagle.

The light protocols come from community reverse engineering:
[Triones](https://github.com/madhead/saberlight/blob/master/protocols/Triones/protocol.md),
[Magic Blue](https://github.com/Betree/magicblue),
[ELK-BLEDOM](https://github.com/arduino12/ble_rgb_led_strip_controller) and
[elkbledom](https://github.com/dave-code-ruiz/elkbledom),
[Govee](https://github.com/chvolkmann/govee_btled),
[SP110E](https://gist.github.com/RufusVS/31e6d3de958e6a6357463bf79ff44556),
[WLED UDP realtime](https://kno.wled.ge/interfaces/udp-realtime/) and
[Magic Home / flux_led](https://github.com/Danielhiversen/flux_led).
