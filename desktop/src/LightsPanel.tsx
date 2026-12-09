import { invoke } from "@tauri-apps/api/core";
import { FormEvent, useState } from "react";
import { Address, addressLabel, DeviceInfo, LightInfo, lightIcon } from "./api";
import { cx, errorText, Icon, ICONS } from "./ui";

type AddMode = "bluetooth" | "network";
type NetworkType = "wled" | "magic-home";

const NETWORK_TYPES: { id: NetworkType; label: string; hint: string }[] = [
  { id: "wled", label: "WLED", hint: "ESP controllers with WLED firmware; supports zones." },
  { id: "magic-home", label: "Magic Home", hint: "Wi-Fi controllers for the Magic Home app." },
];

function statusText(light: LightInfo): string {
  switch (light.status) {
    case "connected":
      return [light.kind, light.leds ? `${light.leds} LEDs` : null].filter(Boolean).join(" · ");
    case "connecting":
      return "Connecting…";
    case "failed":
      return light.error ?? "Connection failed";
    case "disconnected":
      return "Not connected";
  }
}

function deviceName(device: DeviceInfo): string {
  return device.name === "unknown" ? "Unknown device" : device.name;
}

/** The remembered lights with their connection, and adding new ones. */
export function LightsPanel({ lights }: { lights: LightInfo[] }) {
  const [adding, setAdding] = useState(lights.length === 0);

  return (
    <>
      {lights.length > 0 && (
        <section className="panel">
          <div className="flex items-center justify-between">
            <span className="caption flex items-center gap-1.5">
              <Icon d={ICONS.lights} className="h-3.5 w-3.5" />
              Your lights
            </span>
            {!adding && (
              <button className="button-ghost flex items-center gap-1" onClick={() => setAdding(true)}>
                <Icon d={ICONS.plus} className="h-4 w-4" /> Add
              </button>
            )}
          </div>
          <ul className="mt-3 flex flex-col gap-2">
            {lights.map((light) => (
              <LightRow key={light.key} light={light} />
            ))}
          </ul>
        </section>
      )}
      {adding && (
        <AddLight
          known={lights}
          onClose={lights.length > 0 ? () => setAdding(false) : undefined}
        />
      )}
    </>
  );
}

function LightRow({ light }: { light: LightInfo }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(light.name);
  const connected = light.status === "connected";
  const busy = light.status === "connecting";

  async function run(command: string) {
    try {
      await invoke(command, { key: light.key });
    } catch (error) {
      // Connection errors are shown in the row itself.
      if (command !== "connect_light") alert(errorText(error));
    }
  }

  async function saveName(event: FormEvent) {
    event.preventDefault();
    setEditing(false);
    const trimmed = name.trim();
    if (!trimmed || trimmed === light.name) return setName(light.name);
    await invoke("rename_light", { key: light.key, name: trimmed }).catch((e) => alert(errorText(e)));
  }

  return (
    <li className="device">
      <span
        className={cx(
          "grid h-9 w-9 shrink-0 place-items-center rounded-xl",
          connected ? "bg-emerald-400/15 text-emerald-300" : "bg-white/5",
        )}
      >
        <Icon d={ICONS[lightIcon(light.address)]} className="h-4 w-4" />
      </span>
      <span className="min-w-0 flex-1">
        {editing ? (
          <form onSubmit={saveName}>
            <input
              autoFocus
              className="field h-7 w-full text-sm"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onBlur={saveName}
              aria-label="Name"
            />
          </form>
        ) : (
          <button
            className="block max-w-full truncate text-left text-sm font-medium hover:underline"
            onClick={() => setEditing(true)}
            title="Rename"
          >
            {light.name}
          </button>
        )}
        <span
          className={cx(
            "block truncate text-xs",
            light.status === "failed" ? "text-rose-300" : "text-muted",
          )}
          title={light.status === "failed" ? (light.error ?? undefined) : addressLabel(light.address)}
        >
          {statusText(light)}
        </span>
      </span>
      {busy ? (
        <span className="spinner text-white/60" />
      ) : (
        <button
          className={cx("toggle", connected && "toggle-on")}
          role="switch"
          aria-checked={connected}
          aria-label={connected ? "Disconnect" : "Connect"}
          onClick={() => run(connected ? "disconnect_light" : "connect_light")}
        />
      )}
      <button
        className="button-ghost px-2"
        aria-label={`Remove ${light.name}`}
        onClick={() => {
          if (confirm(`Remove ${light.name}?`)) run("remove_light");
        }}
      >
        <Icon d={ICONS.trash} className="h-4 w-4" />
      </button>
    </li>
  );
}

function AddLight({ known, onClose }: { known: LightInfo[]; onClose?: () => void }) {
  const [mode, setMode] = useState<AddMode>("bluetooth");
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null);
  const [scanning, setScanning] = useState(false);
  const [networkType, setNetworkType] = useState<NetworkType>("wled");
  const [host, setHost] = useState("");
  const [networkName, setNetworkName] = useState("");
  const [adding, setAdding] = useState<string | null>(null);

  const knownKeys = new Set(known.map((l) => l.key));
  const newDevices = (devices ?? []).filter((d) => !knownKeys.has(`bluetooth:${d.id}`));

  async function scan() {
    setScanning(true);
    try {
      setDevices(await invoke<DeviceInfo[]>("scan"));
    } catch (error) {
      alert(`Cannot scan: ${errorText(error)}. Check that Bluetooth is turned on.`);
    } finally {
      setScanning(false);
    }
  }

  async function add(name: string, address: Address, id: string) {
    setAdding(id);
    try {
      await invoke("add_light", { name, address });
      onClose?.();
    } catch (error) {
      alert(`Could not connect ${name}: ${errorText(error)}`);
    } finally {
      setAdding(null);
    }
  }

  function addNetwork(event: FormEvent) {
    event.preventDefault();
    const trimmed = host.trim();
    if (!trimmed) return;
    const label = NETWORK_TYPES.find((t) => t.id === networkType)!.label;
    add(networkName.trim() || `${label} ${trimmed}`, { type: networkType, host: trimmed }, "network");
  }

  return (
    <section className="panel">
      <div className="flex items-center justify-between">
        <h2 className="text-base font-semibold">
          {known.length ? "Add a light" : "Add your first light"}
        </h2>
        {onClose && (
          <button className="button-ghost" onClick={onClose}>
            Done
          </button>
        )}
      </div>
      <p className="mt-1 text-sm text-muted">
        Bluetooth strips (HappyLighting, Triones, Magic Blue, ELK-BLEDOM, Govee, SP110E) or Wi-Fi
        controllers (WLED, Magic Home). Add as many as you like; they all play together.
      </p>

      <div className="mt-4 grid grid-cols-2 gap-2">
        {(
          [
            ["bluetooth", "Bluetooth", ICONS.bluetooth],
            ["network", "Wi-Fi", ICONS.wifi],
          ] as const
        ).map(([id, label, icon]) => (
          <button
            key={id}
            className={cx("chip justify-center", mode === id && "chip-selected")}
            onClick={() => setMode(id)}
          >
            <Icon d={icon} className="h-4 w-4" /> {label}
          </button>
        ))}
      </div>

      {mode === "bluetooth" ? (
        <>
          <button className="button-secondary mt-4 w-full" onClick={scan} disabled={scanning}>
            <Icon d={ICONS.refresh} className={cx("h-4 w-4", scanning && "animate-spin")} />
            {scanning ? "Scanning…" : devices ? "Scan again" : "Scan for devices"}
          </button>
          <ul className="mt-3 flex max-h-72 flex-col gap-2 overflow-y-auto">
            {devices !== null && newDevices.length === 0 && (
              <li className="rounded-2xl border border-dashed border-white/10 px-4 py-6 text-center text-sm text-muted">
                No new devices found. Is the light switched on and not connected to its phone app?
              </li>
            )}
            {newDevices.map((device) => (
              <li key={device.id}>
                <button
                  className="device"
                  disabled={adding !== null}
                  onClick={() =>
                    add(deviceName(device), { type: "bluetooth", id: device.id }, device.id)
                  }
                >
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-white/5">
                    <Icon d={ICONS.bluetooth} className="h-4 w-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span
                      className={cx(
                        "block truncate text-sm font-medium",
                        device.name === "unknown" && "text-muted",
                      )}
                    >
                      {deviceName(device)}
                    </span>
                    <span className="block truncate font-mono text-[11px] text-muted">
                      {device.rssi !== null ? `${device.rssi} dBm · ` : ""}
                      {device.id}
                    </span>
                  </span>
                  {adding === device.id ? (
                    <span className="spinner" />
                  ) : (
                    <Icon d={ICONS.plus} className="h-5 w-5 text-white/60" />
                  )}
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <form className="mt-4 flex flex-col gap-3" onSubmit={addNetwork}>
          <div className="grid grid-cols-2 gap-2">
            {NETWORK_TYPES.map((type) => (
              <button
                type="button"
                key={type.id}
                className={cx("chip justify-center", networkType === type.id && "chip-selected")}
                onClick={() => setNetworkType(type.id)}
              >
                {type.label}
              </button>
            ))}
          </div>
          <p className="text-xs text-muted">
            {NETWORK_TYPES.find((t) => t.id === networkType)!.hint}
          </p>
          <input
            className="field"
            placeholder="IP address, e.g. 192.168.1.50"
            value={host}
            onChange={(e) => setHost(e.target.value)}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            aria-label="IP address or host name"
          />
          <input
            className="field"
            placeholder="Name (optional)"
            value={networkName}
            onChange={(e) => setNetworkName(e.target.value)}
            aria-label="Name"
          />
          <button className="button-primary w-full" disabled={!host.trim() || adding !== null}>
            {adding ? (
              <>
                <span className="spinner" /> Connecting…
              </>
            ) : (
              "Add"
            )}
          </button>
        </form>
      )}
    </section>
  );
}
