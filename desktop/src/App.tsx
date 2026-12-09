import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow, LogicalSize } from "@tauri-apps/api/window";
import _ from "lodash";
import {
  CSSProperties,
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  DisplayInfo,
  DisplayList,
  LightInfo,
  LiveColors,
  Mode,
  SyncSettings,
} from "./api";
import logo from "./assets/logo.svg";
import { LightsPanel } from "./LightsPanel";
import { useTheme } from "./theme";
import { cx, errorText, Icon, ICONS, rgbToHex, ThemeSwitch } from "./ui";
import "./App.css";

type Tab = "lights" | "color" | "effects" | "sync" | "room";

// The 3D view pulls in three.js; load it only when the room is opened.
const RoomView = lazy(() => import("./RoomView").then((module) => ({ default: module.RoomView })));

type TuningControl = {
  key: keyof SyncSettings;
  label: string;
  hint: string;
  min: number;
  max: number;
  step: number;
  format: (value: number) => string;
};

const percent = (value: number) => `${Math.round(value * 100)}%`;

/** Ranges match `Settings::sanitized` in the backend. */
const TUNING_CONTROLS: TuningControl[] = [
  {
    key: "saturation",
    label: "Saturation",
    hint: "How intense the colors on the strip are.",
    min: 1,
    max: 2.5,
    step: 0.05,
    format: (v) => `${v.toFixed(2)}×`,
  },
  {
    key: "colorSensitivity",
    label: "Color sensitivity",
    hint: "Higher shows color even on mostly gray or white screens.",
    min: 0,
    max: 1,
    step: 0.01,
    format: percent,
  },
  {
    key: "minBrightness",
    label: "Minimum brightness",
    hint: "Brightness of dark scenes that are not fully black.",
    min: 0,
    max: 0.6,
    step: 0.01,
    format: percent,
  },
  {
    key: "shadowLift",
    label: "Brighten dark scenes",
    hint: "Lifts dim content so the strip does not fade out.",
    min: 0,
    max: 1,
    step: 0.01,
    format: percent,
  },
  {
    key: "reactionSpeed",
    label: "Reaction speed",
    hint: "Lower fades more smoothly between colors.",
    min: 0.05,
    max: 1,
    step: 0.01,
    format: percent,
  },
  {
    key: "colorStability",
    label: "Color stability",
    hint: "Higher avoids flickering between colors of similar size.",
    min: 0,
    max: 1,
    step: 0.01,
    format: percent,
  },
  {
    key: "blackLevel",
    label: "Black level",
    hint: "Anything darker counts as black bars or a black screen.",
    min: 0,
    max: 60,
    step: 1,
    format: (v) => `${v}`,
  },
];

const PRESETS = [
  "#ff3b30",
  "#ff9500",
  "#ffcc00",
  "#34c759",
  "#00c7be",
  "#007aff",
  "#5856d6",
  "#af52de",
  "#ff2d55",
  "#ffffff",
];

const NAMED_COLORS: Record<string, string> = {
  Red: "#ff3b30",
  Green: "#34c759",
  Blue: "#007aff",
  Yellow: "#ffcc00",
  Cyan: "#00c7be",
  Purple: "#af52de",
  White: "#ffffff",
};

const WINDOW_WIDTH = 440;
/** The room view needs more space for the 3D scene. */
const ROOM_WINDOW_WIDTH = 760;
/** Space kept free above and below the window when content is taller than the screen. */
const SCREEN_MARGIN = 80;

const RAINBOW = "conic-gradient(#ff3b30, #ffcc00, #34c759, #00c7be, #007aff, #af52de, #ff3b30)";
const OFF_GLOW = "#4a3f6b";
const EFFECT_GLOW = "#b98bff";
/** Shown while no color is picked yet: brand violet in the dark theme, gold in the light one. */
const IDLE_GLOW = "var(--idle-glow)";

const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: "lights", label: "Lights", icon: ICONS.lights },
  { id: "color", label: "Color", icon: ICONS.palette },
  { id: "effects", label: "Effects", icon: ICONS.sparkles },
  { id: "sync", label: "Sync", icon: ICONS.monitor },
  { id: "room", label: "Room", icon: ICONS.cube },
];

function hexToRgb(hex: string, brightness: number) {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  if (!result) return null;
  const scale = (channel: string) => Math.round((parseInt(channel, 16) * brightness) / 100);
  return { r: scale(result[1]), g: scale(result[2]), b: scale(result[3]) };
}

function prettyModeName(name: string): string {
  return name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/\bRgb\b/g, "RGB");
}

/** Colors mentioned in a mode name, e.g. "PulsatingRedBlue" -> [red, blue]. */
function modeColors(name: string): string[] {
  return (name.match(/Red|Green|Blue|Yellow|Cyan|Purple|White/g) ?? []).map((c) => NAMED_COLORS[c]);
}

function modeSwatch(name: string): string {
  if (/Rainbow|Rgb/.test(name)) return RAINBOW;
  const colors = modeColors(name);
  if (colors.length >= 2) return `linear-gradient(135deg, ${colors[0]} 50%, ${colors[1]} 50%)`;
  return colors[0] ?? "#ffffff";
}

/** Mean of all zone colors of all lights. */
function averageColor(live: LiveColors): string | null {
  const zones = Object.values(live).flat();
  if (zones.length === 0) return null;
  const mean = [0, 1, 2].map((c) => zones.reduce((sum, z) => sum + z[c], 0) / zones.length);
  return rgbToHex(mean);
}

/**
 * Keeps the window exactly as tall as its content (capped to the screen) and `width` wide, and
 * shows it once the first layout is done, so it never flashes at a wrong size.
 */
function useWindowFitsContent(element: HTMLElement | null, width: number) {
  const shown = useRef(false);
  useLayoutEffect(() => {
    if (!element) return;
    const appWindow = getCurrentWindow();

    const fit = async () => {
      const maxHeight = window.screen.availHeight - SCREEN_MARGIN;
      const height = Math.min(Math.ceil(element.getBoundingClientRect().height), maxHeight);
      await appWindow.setSize(new LogicalSize(width, height));
      if (!shown.current) {
        shown.current = true;
        await invoke("show_main_window");
      }
    };

    const observer = new ResizeObserver(() => fit().catch(console.error));
    observer.observe(element);
    return () => observer.disconnect();
  }, [element, width]);
}

function App() {
  const [theme, setTheme] = useTheme();
  const [lights, setLights] = useState<LightInfo[] | null>(null);
  const [modes, setModes] = useState<Mode[]>([]);
  const [activeMode, setActiveMode] = useState<number | null>(null);
  const [power, setPower] = useState<boolean | null>(null);
  const [color, setColor] = useState("");
  const [colorRevision, setColorRevision] = useState(0);
  const [brightness, setBrightness] = useState(100);
  const [syncRun, setSyncRun] = useState(false);
  const [live, setLive] = useState<LiveColors | null>(null);
  const [tab, setTab] = useState<Tab>("color");
  const [syncSettings, setSyncSettings] = useState<SyncSettings | null>(null);
  const [tuningOpen, setTuningOpen] = useState(false);
  const [displays, setDisplays] = useState<DisplayInfo[]>([]);
  const [selectedDisplay, setSelectedDisplay] = useState<number | null>(null);
  // Kept in state, not a ref: the content only mounts once the lights are loaded, and the
  // window can only be sized and shown after that.
  const [contentElement, setContentElement] = useState<HTMLElement | null>(null);

  useWindowFitsContent(contentElement, tab === "room" ? ROOM_WINDOW_WIDTH : WINDOW_WIDTH);

  useEffect(() => {
    invoke<Mode[]>("get_modes").then(setModes);
    invoke<SyncSettings>("get_sync_settings").then(setSyncSettings);
    invoke<LightInfo[]>("get_lights").then(setLights);
    const unlisten = listen<LightInfo[]>("lights_changed", (event) => setLights(event.payload));
    return () => {
      unlisten.then((u) => u());
    };
  }, []);

  // Sync can end on its own (e.g. missing screen recording permission).
  useEffect(() => {
    const unlistenStopped = listen<string | null>("screen_sync_stopped", (event) => {
      setSyncRun(false);
      setLive(null);
      if (event.payload) alert(event.payload);
    });
    const unlistenColor = listen<LiveColors>("screen_sync_color", (event) => setLive(event.payload));
    return () => {
      unlistenStopped.then((unlisten) => unlisten());
      unlistenColor.then((unlisten) => unlisten());
    };
  }, []);

  // The brightness setting also applies while screen sync is running.
  useEffect(() => {
    invoke("set_sync_brightness", { brightness });
  }, [brightness]);

  const connected = useMemo(() => (lights ?? []).filter((l) => l.status === "connected"), [lights]);
  // Lights that connect later get the current color too.
  const connectedKeys = connected.map((l) => l.key).join(",");
  const effectLights = connected.filter((l) => l.supportsEffects);

  useEffect(() => {
    if (!connectedKeys || syncRun || activeMode !== null || !color) return;
    const sendColor = _.debounce(async (hex: string, level: number) => {
      const rgb = hexToRgb(hex, level);
      if (rgb) await invoke("set_rgb", rgb).catch(console.error);
    }, 5);
    sendColor(color, brightness);
    return () => sendColor.cancel();
  }, [connectedKeys, syncRun, activeMode, color, colorRevision, brightness]);

  const activeModeName = modes.find((m) => m.value === activeMode)?.name;

  async function togglePower() {
    const next = !power;
    try {
      await invoke("set_power", { state: next });
      setPower(next);
    } catch (error) {
      alert(`Could not switch power:\n${errorText(error)}`);
    }
  }

  async function stopSync() {
    if (!syncRun) return;
    await invoke("stop_screen_sync");
    setSyncRun(false);
    setLive(null);
  }

  async function pickColor(hex: string) {
    await stopSync();
    setActiveMode(null);
    setColor(hex);
    setColorRevision((r) => r + 1);
  }

  async function pickMode(mode: number) {
    await stopSync();
    try {
      await invoke("set_mode", { mode });
      setActiveMode(mode);
    } catch (error) {
      alert(`Could not set effect:\n${errorText(error)}`);
    }
  }

  // Displays can be plugged in or out at any time, so refresh the list whenever the tab opens.
  useEffect(() => {
    if (tab !== "sync") return;
    invoke<DisplayList>("get_displays")
      .then(({ displays, selected }) => {
        setDisplays(displays);
        setSelectedDisplay(selected);
      })
      .catch(console.error);
  }, [tab]);

  async function chooseDisplay(index: number | null) {
    const previous = selectedDisplay;
    setSelectedDisplay(index);
    try {
      await invoke("set_sync_display", { index });
    } catch (error) {
      setSelectedDisplay(previous);
      alert(`Could not select display: ${errorText(error)}`);
    }
  }

  // Settings apply live; saving is debounced so dragging a slider does not write on every pixel.
  const saveSyncSettings = useMemo(
    () =>
      _.debounce((settings: SyncSettings) => {
        invoke("set_sync_settings", { settings }).catch((error) =>
          alert(`Could not save settings: ${errorText(error)}`),
        );
      }, 60),
    [],
  );
  useEffect(() => () => saveSyncSettings.flush(), [saveSyncSettings]);

  function updateSyncSetting(key: keyof SyncSettings, value: number) {
    if (!syncSettings) return;
    const next = { ...syncSettings, [key]: value };
    setSyncSettings(next);
    saveSyncSettings(next);
  }

  async function resetSyncSettings() {
    saveSyncSettings.cancel();
    try {
      setSyncSettings(await invoke<SyncSettings>("reset_sync_settings"));
    } catch (error) {
      alert(`Could not reset settings: ${errorText(error)}`);
    }
  }

  async function toggleSync() {
    const running = await invoke<boolean>("toggle_screen_sync");
    setSyncRun(running);
    if (running) setActiveMode(null);
    else setLive(null);
  }

  if (lights === null) return null;

  const liveColor = syncRun && live ? averageColor(live) : null;
  let glow = color || IDLE_GLOW;
  if (power === false) glow = OFF_GLOW;
  else if (syncRun) glow = liveColor ?? "#ffffff";
  else if (activeModeName) glow = modeColors(activeModeName)[0] ?? EFFECT_GLOW;

  let status = "Pick a color or an effect";
  if (syncRun) status = "Screen Sync is running";
  else if (activeModeName) status = prettyModeName(activeModeName);
  else if (color) status = color.toUpperCase();

  let headerStatus = "No lights yet";
  if (lights.length > 0) {
    headerStatus =
      lights.length === 1
        ? connected.length
          ? `${lights[0].name} connected`
          : `${lights[0].name} not connected`
        : `${connected.length} of ${lights.length} lights connected`;
  }

  const brightnessCard = (
    <section className="panel">
      <div className="flex items-center justify-between">
        <span className="caption flex items-center gap-1.5">
          <Icon d={ICONS.sun} className="h-3.5 w-3.5" />
          Brightness
        </span>
        <span className="text-sm font-medium tabular-nums">{brightness}%</span>
      </div>
      <input
        type="range"
        min={0}
        max={100}
        value={brightness}
        onChange={(e) => setBrightness(e.target.valueAsNumber)}
        className="slider mt-4"
        aria-label="Brightness"
      />
    </section>
  );

  const noConnection = (
    <section className="panel text-sm text-muted">
      No light is connected.{" "}
      <button className="font-medium text-fg underline" onClick={() => setTab("lights")}>
        Connect a light
      </button>{" "}
      to use this.
    </section>
  );

  const colorTab = (
    <>
      <section className="panel">
        <span className="caption">Color for all lights</span>
        <div className="color-well mt-3 h-28">
          <input
            type="color"
            className="color-input"
            value={color || "#ffffff"}
            onChange={(e) => pickColor(e.target.value)}
            aria-label="Custom color"
          />
        </div>
        <div className="mt-4 grid grid-cols-10 gap-2">
          {PRESETS.map((preset) => (
            <button
              key={preset}
              className={cx(
                "swatch",
                color === preset && activeMode === null && !syncRun && "swatch-selected",
              )}
              style={{ backgroundColor: preset }}
              onClick={() => pickColor(preset)}
              aria-label={`Color ${preset}`}
            />
          ))}
        </div>
      </section>
      {brightnessCard}
    </>
  );

  const effectsTab =
    effectLights.length === 0 ? (
      <section className="panel text-sm text-muted">
        Built-in effects are available for HappyLighting / Triones lights. None of your connected
        lights has them.
      </section>
    ) : (
      <section className="panel">
        <span className="caption">Effects</span>
        {effectLights.length < connected.length && (
          <p className="mt-1 text-xs text-muted">
            Plays on {effectLights.map((l) => l.name).join(", ")}.
          </p>
        )}
        <div className="mt-3 grid grid-cols-2 gap-2">
          {modes.map((mode) => (
            <button
              key={mode.value}
              className={cx("chip", activeMode === mode.value && "chip-selected")}
              onClick={() => pickMode(mode.value)}
            >
              <span
                className="h-3 w-3 shrink-0 rounded-full"
                style={{ background: modeSwatch(mode.name) }}
              />
              <span className="truncate">{prettyModeName(mode.name)}</span>
            </button>
          ))}
        </div>
      </section>
    );

  const syncTab = (
    <>
      <section className="panel">
        <div className="flex items-center gap-4">
          <div
            className="grid h-16 w-16 shrink-0 place-items-center rounded-2xl border border-fg/10 transition-colors duration-300"
            style={{
              background: liveColor ?? "var(--tile-off)",
              boxShadow: liveColor ? `0 0 32px -6px ${liveColor}` : "none",
            }}
          >
            <Icon d={ICONS.monitor} className={cx("h-7 w-7 drop-shadow", liveColor ? "text-white" : "text-fg/70")} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 font-semibold">
              Screen Sync
              {syncRun && <span className="live-dot" />}
            </div>
            <p className="text-sm text-muted">
              {syncRun
                ? `Following your screen on ${connected.length} ${connected.length === 1 ? "light" : "lights"}`
                : "Mirror the colors of your screen on all lights"}
            </p>
          </div>
        </div>
        <button
          className={cx("mt-5 w-full", syncRun ? "button-secondary h-12" : "button-primary")}
          onClick={toggleSync}
          disabled={!syncRun && connected.length === 0}
        >
          {syncRun ? "Stop Screen Sync" : "Start Screen Sync"}
        </button>
        <ul className="mt-4 space-y-1.5 text-xs text-muted">
          <li>
            Each light shows the part of the picture next to it.{" "}
            <button className="underline" onClick={() => setTab("room")}>
              Place your lights
            </button>
            .
          </li>
          <li>Vivid colors win, plain white and black areas barely count.</li>
          <li>Black bars around movies are ignored.</li>
          <li>macOS asks once for screen recording permission.</li>
        </ul>
      </section>
      {displays.length > 1 && (
        <section className="panel">
          <span className="caption flex items-center gap-1.5">
            <Icon d={ICONS.monitor} className="h-3.5 w-3.5" />
            Display
          </span>
          <div className="mt-3 flex flex-col gap-2">
            {[
              { index: null, name: "Main display", detail: "Follows the system's main display" },
              ...displays.map((d) => ({
                index: d.index,
                name: d.name,
                detail: `${d.width} × ${d.height}`,
              })),
            ].map((option) => (
              <button
                key={option.index ?? "main"}
                className={cx("device", selectedDisplay === option.index && "device-selected")}
                onClick={() => chooseDisplay(option.index)}
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-fg/5">
                  <Icon d={ICONS.monitor} className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{option.name}</span>
                  <span className="block truncate text-xs text-muted">{option.detail}</span>
                </span>
                {selectedDisplay === option.index && <Icon d={ICONS.check} className="h-5 w-5" />}
              </button>
            ))}
          </div>
        </section>
      )}
      {brightnessCard}
      {syncSettings && (
        <section className="panel">
          <button
            className="flex w-full items-center justify-between"
            onClick={() => setTuningOpen((open) => !open)}
            aria-expanded={tuningOpen}
          >
            <span className="caption flex items-center gap-1.5">
              <Icon d={ICONS.sliders} className="h-3.5 w-3.5" />
              Fine-tuning
            </span>
            <Icon
              d={ICONS.chevronDown}
              className={cx("h-4 w-4 text-fg/60 transition-transform", tuningOpen && "rotate-180")}
            />
          </button>
          {tuningOpen && (
            <div className="mt-5 flex flex-col gap-5">
              {TUNING_CONTROLS.map((control) => (
                <label key={control.key} className="block">
                  <span className="flex items-baseline justify-between text-sm">
                    <span className="font-medium">{control.label}</span>
                    <span className="tabular-nums text-muted">
                      {control.format(syncSettings[control.key])}
                    </span>
                  </span>
                  <input
                    type="range"
                    min={control.min}
                    max={control.max}
                    step={control.step}
                    value={syncSettings[control.key]}
                    onChange={(e) => updateSyncSetting(control.key, e.target.valueAsNumber)}
                    className="slider mt-2"
                  />
                  <span className="mt-1 block text-xs text-muted">{control.hint}</span>
                </label>
              ))}
              <button className="button-secondary w-full" onClick={resetSyncSettings}>
                Reset to defaults
              </button>
            </div>
          )}
        </section>
      )}
    </>
  );

  const needsConnection = tab === "color" || tab === "effects";
  const content = {
    lights: <LightsPanel lights={lights} />,
    color: colorTab,
    effects: effectsTab,
    sync: syncTab,
    room: (
      <Suspense fallback={<section className="panel room-canvas" />}>
        <RoomView lights={lights} live={syncRun ? live : null} color={color || "#ffffff"} />
      </Suspense>
    ),
  }[tab];

  return (
    <div className="app" style={{ "--glow": glow } as CSSProperties}>
      <div className="aura" />
      <div className="glow" />
      <main
        ref={setContentElement}
        className={cx(
          "relative mx-auto flex w-full flex-col gap-4 px-5 pb-6 pt-12",
          tab === "room" ? "max-w-3xl" : "max-w-md",
        )}
      >
        {/* Room for the traffic lights; lets the window be dragged like a title bar. */}
        <div data-tauri-drag-region className="absolute inset-x-0 top-0 h-11" />
        <header data-tauri-drag-region className="flex items-center gap-3">
          <img src={logo} alt="" className="h-11 w-11 rounded-2xl shadow-lg" />
          <div data-tauri-drag-region className="min-w-0 flex-1">
            <h1 className="truncate text-lg font-semibold leading-tight">AureoSync</h1>
            <div className="flex items-center gap-1.5 text-xs text-muted">
              <span
                className={cx(
                  "h-1.5 w-1.5 rounded-full",
                  connected.length ? "bg-emerald-400" : "bg-fg/30",
                )}
              />
              <span className="truncate">{headerStatus}</span>
            </div>
          </div>
          <ThemeSwitch value={theme} onChange={setTheme} />
        </header>

        {lights.length === 0 ? (
          <LightsPanel lights={lights} />
        ) : (
          <>
            <section className="panel flex items-center gap-5">
              <button
                className={cx("power", power && "power-on")}
                onClick={togglePower}
                disabled={connected.length === 0}
                aria-label={power ? "Switch off" : "Switch on"}
              >
                <Icon d={ICONS.power} className="h-8 w-8" />
              </button>
              <div className="min-w-0">
                <span className="caption">Power · all lights</span>
                <div className="text-2xl font-semibold">
                  {power === null ? "–" : power ? "On" : "Off"}
                </div>
                <div className="mt-0.5 truncate text-sm text-muted">{status}</div>
              </div>
            </section>

            <nav className="segmented" style={{ "--count": TABS.length } as CSSProperties}>
              <span
                className="segment-lens"
                style={{ "--index": TABS.findIndex((t) => t.id === tab) } as CSSProperties}
              />
              {TABS.map((t) => (
                <button
                  key={t.id}
                  className={cx("segment", tab === t.id && "segment-selected")}
                  onClick={() => setTab(t.id)}
                  title={t.label}
                >
                  <Icon d={t.icon} className="h-4 w-4 shrink-0" />
                  <span className="segment-label">{t.label}</span>
                  {t.id === "sync" && syncRun && <span className="live-dot" />}
                </button>
              ))}
            </nav>

            {needsConnection && connected.length === 0 ? noConnection : content}
          </>
        )}
      </main>
    </div>
  );
}

export default App;
