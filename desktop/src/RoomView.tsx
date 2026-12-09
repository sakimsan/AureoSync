import { invoke } from "@tauri-apps/api/core";
import _ from "lodash";
import { CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { LightInfo, LiveColors, Placement, Point, Rgb, TV_ASPECT, isStrip, zoneCenters } from "./api";
import {
  ITEM_CATALOG,
  ITEM_KINDS,
  ItemKind,
  RoomItem,
  defaultItems,
  freeSpot,
  loadItems,
  newItemId,
  saveItems,
} from "./room/furniture";
import { CameraPreset, LIMITS, OFF_COLOR, RoomScene, Selection, clamp, regionAt } from "./room/scene";
import { Icon, ICONS, cx, errorText } from "./ui";

/**
 * The room in 3D: the TV, furniture you can arrange and every light at its place. Lights can be
 * dragged across the room; the panel below edits height, shape and zones. Each light shows the
 * part of the picture next to it (see `layout.rs`), previewed on the small screen below.
 *
 * World coordinates are the layout coordinates (TV widths, TV center at the origin).
 */

const TV_HEIGHT = 1 / TV_ASPECT;
/** Zones used to average single color lights that are placed as a strip. */
const AVERAGED_ZONES = 8;
const MAX_ITEMS = 60;
const NUDGE = 0.05;
const TURN = Math.PI / 12;

const PRESETS: { id: CameraPreset; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "sofa", label: "From the sofa" },
  { id: "top", label: "Top" },
];

function rgbCss([r, g, b]: Rgb): string {
  return `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`;
}

const p = (x: number, y: number, z: number): Point => ({ x, y, z });
const EDGE_X = 0.53;
const EDGE_Y = TV_HEIGHT / 2 + 0.03;
const BEHIND = -0.08;

const LAMP_PRESETS: { label: string; point: Point }[] = [
  { label: "Behind the TV", point: p(0, 0, -0.1) },
  { label: "Left of the TV", point: p(-1, -0.2, 0.1) },
  { label: "Right of the TV", point: p(1, -0.2, 0.1) },
  { label: "Behind the sofa", point: p(0, 0, 3.4) },
];

const STRIP_PRESETS: { label: string; points: Point[] }[] = [
  { label: "Top edge", points: [p(-EDGE_X, EDGE_Y, BEHIND), p(EDGE_X, EDGE_Y, BEHIND)] },
  {
    label: "Left, top, right",
    points: [
      p(-EDGE_X, -EDGE_Y, BEHIND),
      p(-EDGE_X, EDGE_Y, BEHIND),
      p(EDGE_X, EDGE_Y, BEHIND),
      p(EDGE_X, -EDGE_Y, BEHIND),
    ],
  },
  {
    label: "All around",
    points: [
      p(0, -EDGE_Y, BEHIND),
      p(-EDGE_X, -EDGE_Y, BEHIND),
      p(-EDGE_X, EDGE_Y, BEHIND),
      p(EDGE_X, EDGE_Y, BEHIND),
      p(EDGE_X, -EDGE_Y, BEHIND),
      p(0, -EDGE_Y, BEHIND),
    ],
  },
  { label: "Under the TV", points: [p(-0.6, -EDGE_Y - 0.05, 0.05), p(0.6, -EDGE_Y - 0.05, 0.05)] },
];

type Props = {
  lights: LightInfo[];
  /** Zone colors while screen sync runs. */
  live: LiveColors | null;
  /** Color shown by connected lights when sync is off. */
  color: string;
};

/** Colors to draw for each zone of a light. */
function zoneColors(light: LightInfo, placement: Placement, live: LiveColors | null, color: string): string[] {
  const zones = zoneCenters(placement).length;
  if (light.status !== "connected") return Array(zones).fill(OFF_COLOR);
  const liveZones = live?.[light.key];
  if (!liveZones?.length) return Array(zones).fill(color);
  if (light.leds === null) {
    // Single color lights show the average of their zones.
    const average = [0, 1, 2].map(
      (c) => liveZones.reduce((sum, zone) => sum + zone[c], 0) / liveZones.length,
    ) as Rgb;
    return Array(zones).fill(rgbCss(average));
  }
  return Array.from({ length: zones }, (_unused, i) =>
    rgbCss(liveZones[Math.min(i, liveZones.length - 1)]),
  );
}

/** Moves a placement by the given offset while keeping it inside the room. */
function shifted(placement: Placement, dx: number, dz: number): Placement {
  const xs = placement.points.map((pt) => pt.x);
  const zs = placement.points.map((pt) => pt.z);
  const mx = clamp(dx, LIMITS.x[0] - Math.min(...xs), LIMITS.x[1] - Math.max(...xs));
  const mz = clamp(dz, LIMITS.z[0] - Math.min(...zs), LIMITS.z[1] - Math.max(...zs));
  const points = placement.points.map((pt) => ({ x: round(pt.x + mx), y: pt.y, z: round(pt.z + mz) }));
  return { ...placement, points };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function turned(rotation: number, delta: number): number {
  const full = Math.PI * 2;
  return Math.round((((rotation + delta) % full) + full) % full * 10000) / 10000;
}

function isTyping(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
}

export function RoomView({ lights, live, color }: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<RoomScene | null>(null);
  const hoverRef = useRef(false);
  const keysRef = useRef<(event: KeyboardEvent) => void>(() => {});
  const [selection, setSelection] = useState<Selection | null>(
    lights[0] ? { type: "light", key: lights[0].key } : null,
  );
  const [items, setItems] = useState<RoomItem[]>(loadItems);
  const [preset, setPreset] = useState<CameraPreset>("overview");
  const [snap, setSnap] = useState(false);
  /** Placements being edited, ahead of the backend. */
  const [drafts, setDrafts] = useState<Record<string, Placement>>({});

  const placements = useMemo(
    () => Object.fromEntries(lights.map((l) => [l.key, drafts[l.key] ?? l.placement])),
    [lights, drafts],
  );
  const selectedKey = selection?.type === "light" ? selection.key : null;
  const selectedId = selection?.type === "item" ? selection.id : null;
  const selectedLight = lights.find((l) => l.key === selectedKey) ?? null;
  const selectedItem = items.find((i) => i.id === selectedId) ?? null;
  const syncing = lights.some((l) => l.status === "connected" && live?.[l.key]?.length);

  const persist = useMemo(
    () =>
      _.debounce((key: string, placement: Placement) => {
        invoke("set_light_placement", { key, placement })
          .then(() =>
            setDrafts((d) => {
              const { [key]: _, ...rest } = d;
              return d[key] === placement ? rest : d;
            }),
          )
          .catch((e) => alert(`Could not save the position: ${errorText(e)}`));
      }, 150),
    [],
  );
  useEffect(() => () => persist.flush(), [persist]);

  const saveRoom = useMemo(() => _.debounce(saveItems, 300), []);
  useEffect(() => () => saveRoom.flush(), [saveRoom]);

  function update(key: string, placement: Placement) {
    setDrafts((d) => ({ ...d, [key]: placement }));
    persist(key, placement);
  }

  function patchItem(id: string, patch: Partial<RoomItem>) {
    setItems((all) => all.map((i) => (i.id === id ? { ...i, ...patch } : i)));
  }

  function addItem(kind: ItemKind, base?: RoomItem) {
    if (items.length >= MAX_ITEMS) return;
    const spot = base
      ? { x: clamp(base.x + 0.4, LIMITS.x[0], LIMITS.x[1]), z: clamp(base.z + 0.4, LIMITS.z[0], LIMITS.z[1]) }
      : freeSpot(items, LIMITS);
    const item: RoomItem = { id: newItemId(), kind, x: round(spot.x), z: round(spot.z), rotation: base?.rotation ?? 0 };
    setItems([...items, item]);
    setSelection({ type: "item", id: item.id });
  }

  function removeItem(id: string) {
    setItems((all) => all.filter((i) => i.id !== id));
    setSelection(null);
  }

  function resetRoom() {
    setItems(defaultItems());
    if (selection?.type === "item") setSelection(null);
  }

  function nudge(dx: number, dz: number) {
    if (selectedItem) {
      patchItem(selectedItem.id, {
        x: round(clamp(selectedItem.x + dx, LIMITS.x[0], LIMITS.x[1])),
        z: round(clamp(selectedItem.z + dz, LIMITS.z[0], LIMITS.z[1])),
      });
    } else if (selectedLight) {
      update(selectedLight.key, shifted(placements[selectedLight.key], dx, dz));
    }
  }

  keysRef.current = (event) => {
    if (!hoverRef.current || isTyping(event.target) || event.metaKey || event.ctrlKey || event.altKey) return;
    const arrows: Record<string, [number, number]> = {
      ArrowLeft: [-NUDGE, 0],
      ArrowRight: [NUDGE, 0],
      ArrowUp: [0, -NUDGE],
      ArrowDown: [0, NUDGE],
    };
    if (event.key in arrows && selection) {
      event.preventDefault();
      nudge(...arrows[event.key]);
    } else if (event.key === "Escape") {
      setSelection(null);
    } else if (selectedItem && (event.key === "Delete" || event.key === "Backspace")) {
      event.preventDefault();
      removeItem(selectedItem.id);
    } else if (selectedItem && event.key.toLowerCase() === "r") {
      patchItem(selectedItem.id, { rotation: turned(selectedItem.rotation, event.shiftKey ? -TURN : TURN) });
    }
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => keysRef.current(event);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const scene = new RoomScene(mountRef.current!, overlayRef.current!, {
      select: setSelection,
      moveLight: (key, placement) => update(key, placement),
      moveItem: (id, x, z) => patchItem(id, { x, z }),
    });
    sceneRef.current = scene;
    return () => {
      scene.dispose();
      sceneRef.current = null;
    };
    // The scene lives as long as the view; the callbacks only use stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    sceneRef.current?.setItems(items, selectedId);
    saveRoom(items);
  }, [items, selectedId, saveRoom]);

  useEffect(() => sceneRef.current?.setSnap(snap), [snap]);

  useEffect(() => {
    sceneRef.current?.setLights(
      lights.map((light) => ({
        key: light.key,
        name: light.name,
        status: light.status,
        placement: placements[light.key],
        colors: zoneColors(light, placements[light.key], live, color),
      })),
      selectedKey,
      { syncing, color },
    );
  }, [lights, placements, live, color, selectedKey, syncing]);

  function flyTo(next: CameraPreset) {
    setPreset(next);
    sceneRef.current?.flyTo(next);
  }

  return (
    <>
      <section
        className="panel overflow-hidden p-0"
        onPointerEnter={() => (hoverRef.current = true)}
        onPointerLeave={() => (hoverRef.current = false)}
      >
        {/* The room is a cinema at night, so its controls use the dark theme in both themes. */}
        <div className="relative" data-theme="dark">
          <div ref={mountRef} className="room-canvas" />
          <div ref={overlayRef} className="pointer-events-none absolute inset-0 overflow-hidden" />
          <nav
            className="segmented absolute left-3 top-3 w-72 max-w-[calc(100%-1.5rem)]"
            style={{ "--count": PRESETS.length } as CSSProperties}
          >
            <span
              className="segment-lens"
              style={{ "--index": PRESETS.findIndex((x) => x.id === preset) } as CSSProperties}
            />
            {PRESETS.map((x) => (
              <button
                key={x.id}
                className={cx("segment", preset === x.id && "segment-selected")}
                onClick={() => flyTo(x.id)}
              >
                <span className="segment-label">{x.label}</span>
              </button>
            ))}
          </nav>
        </div>
        <p className="px-5 pb-4 pt-3 text-xs text-muted">
          Drag a light or a piece of furniture to move it; hold Shift to lift a light. Drag the room to look
          around, scroll to zoom. R turns, Delete removes, arrow keys nudge. Furniture is only for looks and
          does not change the sync.
        </p>
      </section>

      {selectedLight ? (
        <LightEditor
          light={selectedLight}
          placement={placements[selectedLight.key]}
          onChange={(placement) => update(selectedLight.key, placement)}
        />
      ) : selectedItem ? (
        <ItemEditor
          item={selectedItem}
          onRotate={(delta) => patchItem(selectedItem.id, { rotation: turned(selectedItem.rotation, delta) })}
          onDuplicate={() => addItem(selectedItem.kind, selectedItem)}
          onRemove={() => removeItem(selectedItem.id)}
        />
      ) : (
        <section className="panel text-sm text-muted">
          {lights.length ? "Select a light or a piece of furniture." : "Add a light to place it in the room."}
        </section>
      )}

      {lights.length > 0 && (
        <section className="panel">
          <span className="caption">Lights</span>
          <div className="mt-3 flex flex-col gap-1">
            {lights.map((light) => {
              const colors = zoneColors(light, placements[light.key], live, color);
              return (
                <button
                  key={light.key}
                  className={cx(
                    "flex items-center gap-3 rounded-xl px-3 py-2 text-left text-sm transition-colors",
                    light.key === selectedKey ? "bg-accent/15" : "hover:bg-fg/5",
                  )}
                  onClick={() => setSelection({ type: "light", key: light.key })}
                >
                  <span
                    className="h-3 w-3 shrink-0 rounded-full ring-1 ring-fg/20"
                    style={{ background: colors[Math.floor(colors.length / 2)] }}
                  />
                  <span className="min-w-0 flex-1 truncate">{light.name}</span>
                  <span className="shrink-0 text-xs capitalize text-fg/60">{light.status}</span>
                </button>
              );
            })}
          </div>
        </section>
      )}
      <section className="panel">
        <div className="flex items-center justify-between gap-3">
          <span className="caption">Add furniture</span>
          <div className="flex items-center gap-2 text-xs text-fg/60">
            Snap to grid
            <button
              className={cx("toggle", snap && "toggle-on")}
              role="switch"
              aria-checked={snap}
              aria-label="Snap furniture to the grid"
              onClick={() => setSnap(!snap)}
            />
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          {ITEM_KINDS.map((kind) => (
            <button key={kind} className="chip" disabled={items.length >= MAX_ITEMS} onClick={() => addItem(kind)}>
              <Icon d={ICONS.plus} className="h-3.5 w-3.5 text-accent" />
              {ITEM_CATALOG[kind].label}
            </button>
          ))}
        </div>
        <div className="mt-3">
          <button className="button-ghost" onClick={resetRoom}>
            Reset room
          </button>
        </div>
      </section>
    </>
  );
}

function ItemEditor({
  item,
  onRotate,
  onDuplicate,
  onRemove,
}: {
  item: RoomItem;
  onRotate: (delta: number) => void;
  onDuplicate: () => void;
  onRemove: () => void;
}) {
  const degrees = Math.round((item.rotation * 180) / Math.PI) % 360;
  return (
    <section className="panel">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="truncate text-base font-semibold">{ITEM_CATALOG[item.kind].label}</h2>
        <span className="shrink-0 text-xs text-muted">Furniture</span>
      </div>
      <div className="mt-4 flex flex-col gap-4">
        <RangeField
          label="Rotation"
          min={0}
          max={359}
          step={1}
          value={degrees}
          format={(v) => `${v}°`}
          onChange={(v) => onRotate(((v - degrees) * Math.PI) / 180)}
        />
        <div className="flex flex-wrap gap-2">
          <button className="button-secondary" onClick={() => onRotate(-TURN)}>
            -15°
          </button>
          <button className="button-secondary" onClick={() => onRotate(TURN)}>
            +15°
          </button>
          <button className="button-secondary" onClick={() => onRotate(Math.PI / 2)}>
            Turn 90°
          </button>
          <button className="button-secondary" onClick={onDuplicate}>
            Duplicate
          </button>
          <button className="button-ghost" onClick={onRemove}>
            <Icon d={ICONS.trash} className="h-4 w-4" />
            Delete
          </button>
        </div>
      </div>
    </section>
  );
}

function LightEditor({
  light,
  placement,
  onChange,
}: {
  light: LightInfo;
  placement: Placement;
  onChange: (placement: Placement) => void;
}) {
  const strip = isStrip(placement);
  const anchor = placement.points[0] ?? p(0, 0, 0);
  const maxZones = Math.min(64, light.leds ?? 1);

  function setShape(toStrip: boolean) {
    if (toStrip === strip) return;
    onChange(
      toStrip
        ? { points: STRIP_PRESETS[1].points, zones: stripZones() }
        : { points: [LAMP_PRESETS[0].point], zones: 1 },
    );
  }

  function stripZones() {
    return light.leds !== null ? Math.min(maxZones, 16) : AVERAGED_ZONES;
  }

  function moveLamp(axis: keyof Point, value: number) {
    onChange({ ...placement, points: [{ ...anchor, [axis]: value }] });
  }

  return (
    <section className="panel">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="truncate text-base font-semibold">{light.name}</h2>
        <span className="shrink-0 text-xs text-muted">
          {light.leds !== null ? `${light.leds} LEDs` : "One color"}
        </span>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-2">
        <button className={cx("chip justify-center", !strip && "chip-selected")} onClick={() => setShape(false)}>
          Lamp / spot
        </button>
        <button className={cx("chip justify-center", strip && "chip-selected")} onClick={() => setShape(true)}>
          Strip
        </button>
      </div>

      <div className="mt-4 flex flex-col gap-5 sm:flex-row">
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          {strip ? (
            <>
              <div>
                <span className="caption">Where does the strip run?</span>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  {STRIP_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      className={cx(
                        "chip justify-center",
                        _.isEqual(preset.points, placement.points) && "chip-selected",
                      )}
                      onClick={() => onChange({ ...placement, points: preset.points })}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
              {light.leds !== null ? (
                <RangeField
                  label="Zones"
                  hint="More zones follow the picture more finely."
                  min={1}
                  max={maxZones}
                  step={1}
                  value={Math.min(placement.zones, maxZones)}
                  format={(v) => `${v}`}
                  onChange={(zones) => onChange({ ...placement, zones })}
                />
              ) : (
                <p className="text-xs text-muted">
                  This light shows one color: the average along the strip.
                </p>
              )}
            </>
          ) : (
            <>
              <div>
                <span className="caption">Quick placement</span>
                <div className="mt-2 grid grid-cols-2 gap-2">
                  {LAMP_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      className={cx("chip justify-center", _.isEqual(preset.point, anchor) && "chip-selected")}
                      onClick={() => onChange({ points: [preset.point], zones: 1 })}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>
              <RangeField label="Left – right" min={LIMITS.x[0]} max={LIMITS.x[1]} step={0.01} value={anchor.x} format={(v) => v.toFixed(2)} onChange={(v) => moveLamp("x", v)} />
              <RangeField label="Height" min={LIMITS.y[0]} max={LIMITS.y[1]} step={0.01} value={anchor.y} format={(v) => v.toFixed(2)} onChange={(v) => moveLamp("y", v)} />
              <RangeField label="Distance from the wall" min={LIMITS.z[0]} max={LIMITS.z[1]} step={0.01} value={anchor.z} format={(v) => v.toFixed(2)} onChange={(v) => moveLamp("z", v)} />
            </>
          )}
        </div>
        <ScreenPreview placement={placement} />
      </div>
    </section>
  );
}

function RangeField(props: {
  label: string;
  hint?: string;
  min: number;
  max: number;
  step: number;
  value: number;
  format: (value: number) => string;
  onChange: (value: number) => void;
}) {
  return (
    <label className="block">
      <span className="flex items-baseline justify-between text-sm">
        <span className="font-medium">{props.label}</span>
        <span className="tabular-nums text-muted">{props.format(props.value)}</span>
      </span>
      <input
        type="range"
        className="slider mt-1"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        onChange={(e) => props.onChange(e.target.valueAsNumber)}
      />
      {props.hint && <span className="mt-1 block text-xs text-muted">{props.hint}</span>}
    </label>
  );
}

/** The picture with the area each zone of the light shows. */
function ScreenPreview({ placement }: { placement: Placement }) {
  const regions = zoneCenters(placement).map((c) => regionAt(c.x, c.y));
  return (
    <div className="shrink-0 sm:w-48">
      <span className="caption">Picture area</span>
      <div className="relative mt-2 aspect-video overflow-hidden rounded-lg bg-fg/10 ring-1 ring-fg/15">
        {regions.map((r, i) => (
          <span
            key={i}
            className="absolute rounded-sm border border-accent/70 bg-accent/15"
            style={{
              left: `${r.x0 * 100}%`,
              top: `${r.y0 * 100}%`,
              width: `${(r.x1 - r.x0) * 100}%`,
              height: `${(r.y1 - r.y0) * 100}%`,
            }}
          />
        ))}
      </div>
    </div>
  );
}
