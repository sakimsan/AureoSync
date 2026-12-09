import { invoke } from "@tauri-apps/api/core";
import _ from "lodash";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { LightInfo, LiveColors, Placement, Point, Rgb, TV_ASPECT, isStrip, zoneCenters } from "./api";
import { cx, errorText } from "./ui";

/**
 * The room in 3D: the TV, a sofa for orientation and every light at its place. Lights can be
 * dragged across the room; the panel below edits height, shape and zones. Each light shows the
 * part of the picture next to it (see `layout.rs`), previewed on the small screen below.
 *
 * World coordinates are the layout coordinates (TV widths, TV center at the origin).
 */

const FLOOR_Y = -0.85;
const WALL_Z = -0.3;
const TV_HEIGHT = 1 / TV_ASPECT;
const LIMITS = { x: [-3, 3], y: [-0.8, 1.6], z: [-0.25, 4.5] } as const;
/** Zones used to average single color lights that are placed as a strip. */
const AVERAGED_ZONES = 8;
const OFF_COLOR = "#3a3a46";

/** Half the picture area shown by a light at the very edge; mirrors `layout::EDGE_HALF_SIZE`. */
const EDGE_HALF_SIZE = 0.15;

type Region = { x0: number; y0: number; x1: number; y1: number };

/** Mirrors `layout::region_at`. */
function regionAt(x: number, y: number): Region {
  const u = clamp(0.5 + x, 0, 1);
  const v = clamp(0.5 - y * TV_ASPECT, 0, 1);
  const edge = clamp(Math.max(Math.abs(u - 0.5), Math.abs(v - 0.5)) * 2, 0, 1);
  const half = 0.5 + (EDGE_HALF_SIZE - 0.5) * edge;
  const span = (c: number) => {
    const lo = clamp(c - half, 0, 1 - 2 * half);
    return [lo, lo + 2 * half];
  };
  const [x0, x1] = span(u);
  const [y0, y1] = span(v);
  return { x0, y0, x1, y1 };
}

function rgbCss([r, g, b]: Rgb): string {
  return `rgb(${Math.round(r)}, ${Math.round(g)}, ${Math.round(b)})`;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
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

export function RoomView({ lights, live, color }: Props) {
  const mountRef = useRef<HTMLDivElement>(null);
  const sceneRef = useRef<RoomScene | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(lights[0]?.key ?? null);
  /** Placements being edited, ahead of the backend. */
  const [drafts, setDrafts] = useState<Record<string, Placement>>({});

  const placements = useMemo(
    () => Object.fromEntries(lights.map((l) => [l.key, drafts[l.key] ?? l.placement])),
    [lights, drafts],
  );
  const selected = lights.find((l) => l.key === selectedKey) ?? null;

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

  function update(key: string, placement: Placement) {
    setDrafts((d) => ({ ...d, [key]: placement }));
    persist(key, placement);
  }

  useEffect(() => {
    const mount = mountRef.current!;
    const scene = new RoomScene(mount, {
      select: setSelectedKey,
      move: (key, placement) => update(key, placement),
    });
    sceneRef.current = scene;
    return () => {
      scene.dispose();
      sceneRef.current = null;
    };
    // The scene lives as long as the view; `update` only uses stable setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    sceneRef.current?.setLights(
      lights.map((light) => ({
        key: light.key,
        placement: placements[light.key],
        colors: zoneColors(light, placements[light.key], live, color),
      })),
      selectedKey,
    );
  }, [lights, placements, live, color, selectedKey]);

  return (
    <>
      <section className="panel overflow-hidden p-0">
        <div ref={mountRef} className="room-canvas" />
        <p className="px-5 pb-4 pt-3 text-xs text-muted">
          Drag a light to move it. Drag the room to look around, scroll to zoom. Each light shows
          the part of the picture closest to it.
        </p>
      </section>
      {selected ? (
        <LightEditor
          light={selected}
          placement={placements[selected.key]}
          onChange={(placement) => update(selected.key, placement)}
        />
      ) : (
        <section className="panel text-sm text-muted">Add a light to place it in the room.</section>
      )}
      {lights.length > 1 && (
        <section className="panel">
          <span className="caption">Lights</span>
          <div className="mt-3 flex flex-wrap gap-2">
            {lights.map((light) => (
              <button
                key={light.key}
                className={cx("chip", light.key === selectedKey && "chip-selected")}
                onClick={() => setSelectedKey(light.key)}
              >
                {light.name}
              </button>
            ))}
          </div>
        </section>
      )}
    </>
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
      <div className="relative mt-2 aspect-video overflow-hidden rounded-lg bg-black/60 ring-1 ring-white/15">
        {regions.map((r, i) => (
          <span
            key={i}
            className="absolute rounded-sm border border-white/70 bg-white/15"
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

type SceneLight = { key: string; placement: Placement; colors: string[] };

type ColoredMaterial = THREE.MeshBasicMaterial | THREE.SpriteMaterial;

type SceneCallbacks = {
  select: (key: string) => void;
  move: (key: string, placement: Placement) => void;
};

/** Owns the three.js scene; React only hands it the lights to draw. */
class RoomScene {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(42, 1, 0.05, 50);
  private controls: OrbitControls;
  private lightGroup = new THREE.Group();
  private glowTexture = createGlowTexture();
  private raycaster = new THREE.Raycaster();
  private resizeObserver: ResizeObserver;
  private frame = 0;
  private lights: SceneLight[] = [];
  /** Layout the light objects were built for; colors alone are updated in place. */
  private builtFor = "";
  private zoneMaterials = new Map<string, ColoredMaterial[][]>();
  private drag: { key: string; plane: THREE.Plane; start: THREE.Vector3; placement: Placement } | null = null;

  constructor(
    private mount: HTMLElement,
    private callbacks: SceneCallbacks,
  ) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    mount.appendChild(this.renderer.domElement);

    this.scene.background = new THREE.Color(0x15151c);
    this.camera.position.set(1.9, 2.1, 4.6);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, -0.35, 1.1);
    this.controls.enableDamping = true;
    this.controls.minDistance = 1.2;
    this.controls.maxDistance = 9;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.05;

    this.buildRoom();
    this.scene.add(this.lightGroup);

    const canvas = this.renderer.domElement;
    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("pointerup", this.onPointerUp);
    canvas.addEventListener("pointercancel", this.onPointerUp);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(mount);
    this.resize();
    this.animate();
  }

  setLights(lights: SceneLight[], selectedKey: string | null) {
    this.lights = lights;
    const layout = JSON.stringify([selectedKey, lights.map((l) => [l.key, l.placement])]);
    if (layout !== this.builtFor) {
      this.builtFor = layout;
      this.disposeGroup(this.lightGroup);
      this.zoneMaterials.clear();
      for (const light of lights) {
        this.lightGroup.add(this.buildLight(light, light.key === selectedKey));
      }
    }
    for (const light of lights) {
      this.zoneMaterials.get(light.key)?.forEach((materials, i) => {
        materials.forEach((material) => material.color.set(light.colors[i] ?? OFF_COLOR));
      });
    }
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    this.disposeGroup(this.lightGroup);
    this.scene.traverse((object) => disposeObject(object));
    this.glowTexture.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }

  private buildRoom() {
    this.scene.add(new THREE.HemisphereLight(0xbfc8ff, 0x1a1420, 1.2));
    const key = new THREE.DirectionalLight(0xffffff, 0.8);
    key.position.set(2, 4, 3);
    this.scene.add(key);

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(14, 10),
      new THREE.MeshStandardMaterial({ color: 0x1b1b24, roughness: 0.9 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(0, FLOOR_Y, WALL_Z + 5);
    this.scene.add(floor);

    const grid = new THREE.GridHelper(8, 16, 0x3a3a4a, 0x26262f);
    grid.position.set(0, FLOOR_Y + 0.001, WALL_Z + 3);
    this.scene.add(grid);

    const wall = new THREE.Mesh(
      new THREE.PlaneGeometry(14, 3),
      new THREE.MeshStandardMaterial({ color: 0x23232d, roughness: 1 }),
    );
    wall.position.set(0, FLOOR_Y + 1.5, WALL_Z);
    this.scene.add(wall);

    const tv = new THREE.Mesh(
      new THREE.BoxGeometry(1, TV_HEIGHT, 0.04),
      new THREE.MeshStandardMaterial({ color: 0x0b0b10, roughness: 0.3, metalness: 0.4 }),
    );
    this.scene.add(tv);
    const screen = new THREE.Mesh(
      new THREE.PlaneGeometry(0.97, TV_HEIGHT - 0.03),
      new THREE.MeshBasicMaterial({ color: 0x15151f }),
    );
    screen.position.z = 0.021;
    this.scene.add(screen);

    const board = new THREE.Mesh(
      new THREE.BoxGeometry(1.4, 0.3, 0.35),
      new THREE.MeshStandardMaterial({ color: 0x2b2b36, roughness: 0.8 }),
    );
    board.position.set(0, FLOOR_Y + 0.15, 0.02);
    this.scene.add(board);

    const sofaMaterial = new THREE.MeshStandardMaterial({ color: 0x3b3b4c, roughness: 1 });
    const seat = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.35, 0.7), sofaMaterial);
    seat.position.set(0, FLOOR_Y + 0.18, 3);
    const back = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.45, 0.18), sofaMaterial);
    back.position.set(0, FLOOR_Y + 0.55, 3.28);
    this.scene.add(seat, back);
  }

  private buildLight(light: SceneLight, selected: boolean): THREE.Group {
    const group = new THREE.Group();
    const centers = zoneCenters(light.placement);
    const strip = isStrip(light.placement);

    if (strip) {
      const path = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(light.placement.points.map(toVector)),
        new THREE.LineBasicMaterial({ color: selected ? 0xffffff : 0x8a8a9a }),
      );
      group.add(path);
    } else {
      // A thin pole down to the floor helps to see where the lamp is.
      const anchor = toVector(light.placement.points[0]);
      const height = Math.max(anchor.y - FLOOR_Y, 0.001);
      const pole = new THREE.Mesh(
        new THREE.CylinderGeometry(0.006, 0.006, height),
        new THREE.MeshBasicMaterial({ color: selected ? 0xffffff : 0x55556a }),
      );
      pole.position.set(anchor.x, FLOOR_Y + height / 2, anchor.z);
      group.add(pole);
    }

    const zoneMaterials: ColoredMaterial[][] = [];
    this.zoneMaterials.set(light.key, zoneMaterials);
    centers.forEach((center) => {
      const position = toVector(center);
      const bulbMaterial = new THREE.MeshBasicMaterial();
      const bulb = new THREE.Mesh(new THREE.SphereGeometry(strip ? 0.03 : 0.06, 16, 12), bulbMaterial);
      bulb.position.copy(position);
      bulb.userData.key = light.key;
      group.add(bulb);

      const glowMaterial = new THREE.SpriteMaterial({
        map: this.glowTexture,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        transparent: true,
        opacity: 0.9,
      });
      const glow = new THREE.Sprite(glowMaterial);
      glow.scale.setScalar(strip ? 0.3 : 0.7);
      glow.position.copy(position);
      group.add(glow);
      zoneMaterials.push([bulbMaterial, glowMaterial]);
    });

    if (selected) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.09, 0.11, 32),
        new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide }),
      );
      const base = toVector(light.placement.points[0]);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(base.x, FLOOR_Y + 0.003, base.z);
      group.add(ring);
    }
    return group;
  }

  private pointer(event: PointerEvent): THREE.Vector2 {
    const rect = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
  }

  private onPointerDown = (event: PointerEvent) => {
    this.raycaster.setFromCamera(this.pointer(event), this.camera);
    const hit = this.raycaster
      .intersectObjects(this.lightGroup.children, true)
      .find((h) => h.object.userData.key);
    if (!hit) return;
    const key: string = hit.object.userData.key;
    const light = this.lights.find((l) => l.key === key);
    if (!light) return;
    this.callbacks.select(key);
    // Drag across the horizontal plane at the height of the grabbed point.
    const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -hit.point.y);
    this.drag = { key, plane, start: hit.point.clone(), placement: light.placement };
    this.controls.enabled = false;
    this.renderer.domElement.setPointerCapture(event.pointerId);
  };

  private onPointerMove = (event: PointerEvent) => {
    if (!this.drag) return;
    this.raycaster.setFromCamera(this.pointer(event), this.camera);
    const target = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(this.drag.plane, target)) return;
    const { placement, start } = this.drag;
    const points = placement.points;
    // Keep the whole light inside the room.
    const xs = points.map((pt) => pt.x);
    const zs = points.map((pt) => pt.z);
    const dx = clamp(target.x - start.x, LIMITS.x[0] - Math.min(...xs), LIMITS.x[1] - Math.max(...xs));
    const dz = clamp(target.z - start.z, LIMITS.z[0] - Math.min(...zs), LIMITS.z[1] - Math.max(...zs));
    const moved = points.map((pt) => ({ x: round(pt.x + dx), y: pt.y, z: round(pt.z + dz) }));
    this.callbacks.move(this.drag.key, { ...placement, points: moved });
  };

  private onPointerUp = (event: PointerEvent) => {
    if (!this.drag) return;
    this.drag = null;
    this.controls.enabled = true;
    this.renderer.domElement.releasePointerCapture(event.pointerId);
  };

  private resize() {
    const width = this.mount.clientWidth;
    const height = this.mount.clientHeight;
    if (!width || !height) return;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  private animate = () => {
    this.frame = requestAnimationFrame(this.animate);
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
  };

  private disposeGroup(group: THREE.Group) {
    for (const child of [...group.children]) {
      child.traverse((object) => disposeObject(object));
      group.remove(child);
    }
  }
}

function toVector(point: Point): THREE.Vector3 {
  return new THREE.Vector3(point.x, point.y, point.z);
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function disposeObject(object: THREE.Object3D) {
  if (object instanceof THREE.Mesh || object instanceof THREE.Line || object instanceof THREE.Sprite) {
    object.geometry.dispose();
    const materials = Array.isArray(object.material) ? object.material : [object.material];
    materials.forEach((material: THREE.Material) => material.dispose());
  }
}

/** Soft round light for the glow sprites. */
function createGlowTexture(): THREE.Texture {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d")!;
  const gradient = context.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, "rgba(255,255,255,1)");
  gradient.addColorStop(0.25, "rgba(255,255,255,0.5)");
  gradient.addColorStop(1, "rgba(255,255,255,0)");
  context.fillStyle = gradient;
  context.fillRect(0, 0, size, size);
  return new THREE.CanvasTexture(canvas);
}
