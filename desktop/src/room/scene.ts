import _ from "lodash";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { LightStatus, Placement, Point, TV_ASPECT, isStrip, pointAlong, zoneCenters } from "../api";
import { ITEM_CATALOG, RoomItem, buildItem } from "./furniture";

/** The three.js side of the room view; React only hands it lights, items and the selection. */

export const FLOOR_Y = -0.85;
const WALL_Z = -0.3;
const TV_HEIGHT = 1 / TV_ASPECT;
export const LIMITS = { x: [-3, 3], y: [-0.8, 1.6], z: [-0.25, 4.5] } as const;
export const OFF_COLOR = "#3a3a46";

const GOLD = 0xffb35c;
const BACKGROUND = 0x0f0d18;
/** Every point light always exists so shaders are never recompiled; unused ones are dark. */
const MAX_POINT_LIGHTS = 16;
const MAX_SOURCES = MAX_POINT_LIGHTS - 1;
const SCREEN_SOURCE = MAX_SOURCES;
const SOURCE_INTENSITY = 6;
const FLY_MS = 900;

/** Half the picture area shown by a light at the very edge; mirrors `layout::EDGE_HALF_SIZE`. */
const EDGE_HALF_SIZE = 0.15;

export type Region = { x0: number; y0: number; x1: number; y1: number };

/** Mirrors `layout::region_at`. */
export function regionAt(x: number, y: number): Region {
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

export function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}

export type SceneLight = {
  key: string;
  name: string;
  status: LightStatus;
  placement: Placement;
  /** CSS color of each zone. */
  colors: string[];
};

export type Selection = { type: "light"; key: string } | { type: "item"; id: string };

export type CameraPreset = "overview" | "sofa" | "top";

/** What the TV screen shows. */
export type ScreenState = { syncing: boolean; color: string };

type SceneCallbacks = {
  select: (selection: Selection | null) => void;
  moveLight: (key: string, placement: Placement) => void;
  moveItem: (id: string, x: number, z: number) => void;
};

type ColoredMaterial = THREE.MeshBasicMaterial | THREE.SpriteMaterial;

type Drag =
  | { type: "light"; key: string; plane: THREE.Plane; start: THREE.Vector3; placement: Placement; vertical: boolean }
  | { type: "item"; id: string; plane: THREE.Plane; offset: THREE.Vector3 };

type Label = { element: HTMLElement; dot: HTMLElement; text: HTMLElement; anchor: THREE.Vector3; visible: boolean };

type Glow = { material: THREE.SpriteMaterial; sprite: THREE.Sprite; base: number; phase: number };

const OVERVIEW = { position: new THREE.Vector3(1.9, 2.1, 4.6), target: new THREE.Vector3(0, -0.35, 1.1) };

export class RoomScene {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(42, 1, 0.05, 50);
  private controls: OrbitControls;
  private lightGroup = new THREE.Group();
  private itemGroup = new THREE.Group();
  private glowTexture = createGlowTexture();
  private raycaster = new THREE.Raycaster();
  private resizeObserver: ResizeObserver;
  private frame = 0;
  private reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  private lights: SceneLight[] = [];
  private selectedKey: string | null = null;
  private items = new Map<string, { item: RoomItem; model: THREE.Group }>();
  private selectedItem: string | null = null;
  private snap = false;
  /** Layout the light objects were built for; colors alone are updated in place. */
  private builtFor = "";
  private zoneMaterials = new Map<string, ColoredMaterial[][]>();
  private glows: Glow[] = [];
  private syncing = false;
  private drag: Drag | null = null;
  /** A press that orbits the camera; a click without dragging selects `select` (or clears). */
  private pressed: { x: number; y: number; select: Selection | null } | null = null;

  private pool: THREE.PointLight[] = [];
  private targets = Array.from({ length: MAX_POINT_LIGHTS }, () => ({
    position: new THREE.Vector3(),
    color: new THREE.Color(),
    intensity: 0,
  }));

  private screenCanvas = document.createElement("canvas");
  private screenTexture: THREE.CanvasTexture;
  private screenState: ScreenState = { syncing: false, color: "#000000" };
  private marker = new THREE.Group();
  private labels = new Map<string, Label>();
  private tween: { start: number; from: typeof OVERVIEW; to: typeof OVERVIEW } | null = null;

  constructor(
    private mount: HTMLElement,
    private overlay: HTMLElement,
    private callbacks: SceneCallbacks,
  ) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    mount.appendChild(this.renderer.domElement);

    this.scene.background = new THREE.Color(BACKGROUND);
    this.scene.fog = new THREE.Fog(BACKGROUND, 10, 20);
    this.camera.position.copy(OVERVIEW.position);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.copy(OVERVIEW.target);
    this.controls.enableDamping = true;
    this.controls.minDistance = 1.2;
    this.controls.maxDistance = 9;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.05;
    this.controls.addEventListener("start", this.cancelFlight);

    this.screenCanvas.width = 320;
    this.screenCanvas.height = Math.round(320 / TV_ASPECT);
    this.screenTexture = new THREE.CanvasTexture(this.screenCanvas);
    this.screenTexture.colorSpace = THREE.SRGBColorSpace;

    this.buildRoom();
    this.buildMarker();
    this.scene.add(this.lightGroup, this.itemGroup, this.marker);

    const canvas = this.renderer.domElement;
    canvas.addEventListener("pointerdown", this.onPointerDown);
    canvas.addEventListener("pointermove", this.onPointerMove);
    canvas.addEventListener("pointerup", this.onPointerUp);
    canvas.addEventListener("pointercancel", this.onPointerUp);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(mount);
    this.resize();
    this.paintScreen();
    this.animate();
  }

  setSnap(snap: boolean) {
    this.snap = snap;
  }

  /** Adds, moves and removes furniture models to match `items`. */
  setItems(items: RoomItem[], selectedId: string | null) {
    const ids = new Set(items.map((i) => i.id));
    for (const [id, entry] of this.items) {
      if (ids.has(id)) continue;
      disposeTree(entry.model);
      this.itemGroup.remove(entry.model);
      this.items.delete(id);
    }
    for (const item of items) {
      let entry = this.items.get(item.id);
      if (!entry) {
        const model = buildItem(item.kind);
        model.traverse((object) => (object.userData.itemId = item.id));
        this.itemGroup.add(model);
        entry = { item, model };
        this.items.set(item.id, entry);
      }
      entry.item = item;
      entry.model.position.set(item.x, FLOOR_Y, item.z);
      entry.model.rotation.y = item.rotation;
    }
    this.selectedItem = selectedId;
    this.updateMarker();
  }

  setLights(lights: SceneLight[], selectedKey: string | null, screen: ScreenState) {
    this.lights = lights;
    this.selectedKey = selectedKey;
    this.screenState = screen;
    this.syncing = screen.syncing;
    const layout = JSON.stringify([selectedKey, lights.map((l) => [l.key, l.placement])]);
    if (layout !== this.builtFor) {
      this.builtFor = layout;
      disposeChildren(this.lightGroup);
      this.zoneMaterials.clear();
      this.glows = [];
      for (const light of lights) {
        this.lightGroup.add(this.buildLight(light, light.key === selectedKey));
      }
    }
    for (const light of lights) {
      this.zoneMaterials.get(light.key)?.forEach((materials, i) => {
        materials.forEach((material) => material.color.set(light.colors[i] ?? OFF_COLOR));
      });
    }
    this.updateSources();
    this.updateLabels();
    this.paintScreen();
  }

  flyTo(preset: CameraPreset) {
    let to = OVERVIEW;
    if (preset === "top") {
      to = { position: new THREE.Vector3(0, 7, 3.3), target: new THREE.Vector3(0, FLOOR_Y, 1.9) };
    } else if (preset === "sofa") {
      const sofa = [...this.items.values()].find((e) => e.item.kind === "sofa")?.item;
      const eye = new THREE.Vector3(sofa?.x ?? 0, FLOOR_Y + 0.8, sofa?.z ?? 3.2);
      const back = new THREE.Vector3(Math.sin(sofa?.rotation ?? 0), 0, Math.cos(sofa?.rotation ?? 0));
      eye.addScaledVector(back, 0.1);
      to = { position: eye, target: new THREE.Vector3(0, -0.1, 0) };
    }
    this.tween = {
      start: performance.now(),
      from: { position: this.camera.position.clone(), target: this.controls.target.clone() },
      to,
    };
  }

  dispose() {
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    const canvas = this.renderer.domElement;
    canvas.removeEventListener("pointerdown", this.onPointerDown);
    canvas.removeEventListener("pointermove", this.onPointerMove);
    canvas.removeEventListener("pointerup", this.onPointerUp);
    canvas.removeEventListener("pointercancel", this.onPointerUp);
    this.controls.removeEventListener("start", this.cancelFlight);
    this.controls.dispose();
    this.labels.forEach((label) => label.element.remove());
    this.labels.clear();
    this.scene.traverse(disposeObject);
    this.pool.forEach((light) => light.dispose());
    this.glowTexture.dispose();
    this.screenTexture.dispose();
    this.renderer.dispose();
    canvas.remove();
  }

  private buildRoom() {
    this.scene.add(new THREE.HemisphereLight(0x9a96d0, 0x1a1420, 0.7));
    const moon = new THREE.DirectionalLight(0xb8b4ff, 0.25);
    moon.position.set(2, 4, 3);
    this.scene.add(moon);

    for (let i = 0; i < MAX_POINT_LIGHTS; i++) {
      const light = new THREE.PointLight(0xffffff, 0, i === SCREEN_SOURCE ? 6 : 5, 2);
      this.pool.push(light);
      this.scene.add(light);
    }
    this.targets[SCREEN_SOURCE].position.set(0, 0, 0.6);

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(14, 10),
      new THREE.MeshStandardMaterial({ color: 0x15131f, roughness: 0.75 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(0, FLOOR_Y, WALL_Z + 5);
    this.scene.add(floor);

    const grid = new THREE.GridHelper(8, 16, 0x2f2a45, 0x201d31);
    grid.position.set(0, FLOOR_Y + 0.001, WALL_Z + 3);
    this.scene.add(grid);

    const wall = new THREE.Mesh(
      new THREE.PlaneGeometry(14, 3),
      new THREE.MeshStandardMaterial({ color: 0x1c1929, roughness: 1 }),
    );
    wall.position.set(0, FLOOR_Y + 1.5, WALL_Z);
    this.scene.add(wall);

    const tv = new THREE.Mesh(
      new THREE.BoxGeometry(1, TV_HEIGHT, 0.04),
      new THREE.MeshStandardMaterial({ color: 0x0b0a12, roughness: 0.3, metalness: 0.4 }),
    );
    this.scene.add(tv);
    const screen = new THREE.Mesh(
      new THREE.PlaneGeometry(0.97, TV_HEIGHT - 0.03),
      new THREE.MeshBasicMaterial({ map: this.screenTexture }),
    );
    screen.position.z = 0.021;
    this.scene.add(screen);

    const board = new THREE.Mesh(
      new THREE.BoxGeometry(1.4, 0.3, 0.35),
      new THREE.MeshStandardMaterial({ color: 0x2a2638, roughness: 0.7 }),
    );
    board.position.set(0, FLOOR_Y + 0.15, 0.02);
    this.scene.add(board);
  }

  /** Gold glow and outline on the floor under the selected item. */
  private buildMarker() {
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.47, 0.5, 48),
      new THREE.MeshBasicMaterial({ color: GOLD, transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide }),
    );
    const glow = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({
        map: this.glowTexture,
        color: GOLD,
        transparent: true,
        opacity: 0.45,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      }),
    );
    ring.rotation.x = glow.rotation.x = -Math.PI / 2;
    ring.name = "ring";
    glow.name = "glow";
    this.marker.add(glow, ring);
    this.marker.visible = false;
  }

  private updateMarker() {
    const entry = this.selectedItem ? this.items.get(this.selectedItem) : undefined;
    this.marker.visible = !!entry;
    if (!entry) return;
    const { w, d } = ITEM_CATALOG[entry.item.kind].size;
    this.marker.position.set(entry.item.x, FLOOR_Y + 0.03, entry.item.z);
    this.marker.rotation.y = entry.item.rotation;
    this.marker.getObjectByName("ring")!.scale.set(w + 0.16, d + 0.16, 1);
    this.marker.getObjectByName("glow")!.scale.set((w + 0.16) * 1.7, (d + 0.16) * 1.7, 1);
  }

  private buildLight(light: SceneLight, selected: boolean): THREE.Group {
    const group = new THREE.Group();
    const centers = zoneCenters(light.placement);
    const strip = isStrip(light.placement);
    const guide = selected ? GOLD : 0x6b6785;

    if (strip) {
      group.add(
        new THREE.Line(
          new THREE.BufferGeometry().setFromPoints(light.placement.points.map(toVector)),
          new THREE.LineBasicMaterial({ color: guide }),
        ),
      );
    } else {
      // A thin pole down to the floor helps to see where the lamp is.
      const anchor = toVector(light.placement.points[0]);
      const height = Math.max(anchor.y - FLOOR_Y, 0.001);
      const pole = new THREE.Mesh(
        new THREE.CylinderGeometry(0.006, 0.006, height),
        new THREE.MeshBasicMaterial({ color: guide }),
      );
      pole.position.set(anchor.x, FLOOR_Y + height / 2, anchor.z);
      group.add(pole);
    }

    const zoneMaterials: ColoredMaterial[][] = [];
    this.zoneMaterials.set(light.key, zoneMaterials);
    centers.forEach((center, i) => {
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
      const sprite = new THREE.Sprite(glowMaterial);
      const base = strip ? 0.3 : 0.7;
      sprite.scale.setScalar(base);
      sprite.position.copy(position);
      group.add(sprite);
      this.glows.push({ material: glowMaterial, sprite, base, phase: i * 0.7 + this.glows.length });
      zoneMaterials.push([bulbMaterial, glowMaterial]);
    });

    if (selected) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.1, 0.125, 40),
        new THREE.MeshBasicMaterial({ color: GOLD, side: THREE.DoubleSide, transparent: true, opacity: 0.9 }),
      );
      const base = toVector(light.placement.points[0]);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(base.x, FLOOR_Y + 0.03, base.z);
      group.add(ring);
    }
    return group;
  }

  /** Assigns the fixed pool of point lights to the connected lights; only targets change. */
  private updateSources() {
    const plan = this.lights
      .filter((l) => l.status === "connected")
      .map((light) => ({ light, count: isStrip(light.placement) ? 3 : 1 }));
    while (_.sumBy(plan, "count") > MAX_SOURCES) {
      const biggest = _.maxBy(plan, "count")!;
      if (biggest.count > 1) biggest.count--;
      else plan.pop();
    }
    const color = new THREE.Color();
    let index = 0;
    for (const { light, count } of plan) {
      const fractions = count === 1 ? [0.5] : count === 2 ? [0.25, 0.75] : [1 / 6, 0.5, 5 / 6];
      for (const f of fractions) {
        const target = this.targets[index++];
        const point = pointAlong(light.placement, f);
        target.position.set(point.x, point.y, point.z);
        color.set(light.colors[Math.min(Math.floor(f * light.colors.length), light.colors.length - 1)] ?? OFF_COLOR);
        setSource(target, color, SOURCE_INTENSITY);
      }
    }
    for (; index < MAX_SOURCES; index++) this.targets[index].intensity = 0;
  }

  private updateLabels() {
    const keys = new Set(this.lights.map((l) => l.key));
    for (const [key, label] of this.labels) {
      if (keys.has(key)) continue;
      label.element.remove();
      this.labels.delete(key);
    }
    for (const light of this.lights) {
      let label = this.labels.get(light.key);
      if (!label) {
        label = createLabel();
        this.overlay.appendChild(label.element);
        this.labels.set(light.key, label);
      }
      const selected = light.key === this.selectedKey;
      const top = _.maxBy(light.placement.points, "y") ?? light.placement.points[0];
      label.anchor.set(top.x, top.y + 0.18, top.z);
      if (label.text.textContent !== light.name) label.text.textContent = light.name;
      const middle = light.colors[Math.floor(light.colors.length / 2)] ?? OFF_COLOR;
      label.dot.style.background =
        light.status === "connected" ? middle : light.status === "failed" ? "#e2489b" : light.status === "connecting" ? "#ffb35c" : "#5b5870";
      label.element.style.borderColor = selected ? "#ffb35c" : "rgba(185, 139, 255, 0.2)";
      label.text.style.color = selected ? "#ffd36b" : "#d9d5ee";
    }
  }

  /** Paints the picture the lights are following, or a dim version of the shown color. */
  private paintScreen() {
    const canvas = this.screenCanvas;
    const context = canvas.getContext("2d")!;
    const { width, height } = canvas;
    const { syncing, color } = this.screenState;
    const average = new THREE.Color(0, 0, 0);
    context.globalAlpha = 1;

    if (syncing) {
      context.fillStyle = "#0c0b14";
      context.fillRect(0, 0, width, height);
      const blobs: { region: Region; color: THREE.Color }[] = [];
      for (const light of this.lights) {
        if (light.status !== "connected") continue;
        zoneCenters(light.placement).forEach((center, i) => {
          const zone = new THREE.Color(light.colors[i] ?? OFF_COLOR);
          blobs.push({ region: regionAt(center.x, center.y), color: zone });
        });
      }
      // Wide areas first so that the detail of the edges stays on top.
      _.sortBy(blobs, ({ region }) => -(region.x1 - region.x0)).forEach(({ region, color: zone }) => {
        const cx = ((region.x0 + region.x1) / 2) * width;
        const cy = ((region.y0 + region.y1) / 2) * height;
        const radius = Math.max((region.x1 - region.x0) * width, (region.y1 - region.y0) * height) * 0.7;
        const gradient = context.createRadialGradient(cx, cy, 0, cx, cy, radius);
        const css = `#${zone.getHexString()}`;
        gradient.addColorStop(0, css + "e6");
        gradient.addColorStop(0.55, css + "88");
        gradient.addColorStop(1, css + "00");
        context.fillStyle = gradient;
        context.fillRect(0, 0, width, height);
        average.add(zone);
      });
      if (blobs.length) average.multiplyScalar(1 / blobs.length);
    } else {
      context.fillStyle = color;
      context.fillRect(0, 0, width, height);
      context.fillStyle = "rgba(10, 9, 18, 0.72)";
      context.fillRect(0, 0, width, height);
    }

    const selected = this.lights.find((l) => l.key === this.selectedKey);
    if (selected) {
      context.fillStyle = "rgba(255, 179, 92, 0.14)";
      context.strokeStyle = "#ffb35c";
      context.lineWidth = 2;
      for (const center of zoneCenters(selected.placement)) {
        const r = regionAt(center.x, center.y);
        context.fillRect(r.x0 * width, r.y0 * height, (r.x1 - r.x0) * width, (r.y1 - r.y0) * height);
        context.strokeRect(r.x0 * width, r.y0 * height, (r.x1 - r.x0) * width, (r.y1 - r.y0) * height);
      }
    }
    this.screenTexture.needsUpdate = true;
    setSource(this.targets[SCREEN_SOURCE], average, syncing ? 2.2 : 0);
  }

  private pointer(event: PointerEvent): THREE.Vector2 {
    const rect = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
  }

  private onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    this.raycaster.setFromCamera(this.pointer(event), this.camera);
    const hit = this.raycaster
      .intersectObjects([this.lightGroup, this.itemGroup], true)
      .find((h) => h.object.userData.key || h.object.userData.itemId);
    if (!hit) {
      this.pressed = { x: event.clientX, y: event.clientY, select: null };
      return;
    }

    const key: string | undefined = hit.object.userData.key;
    const light = key ? this.lights.find((l) => l.key === key) : undefined;
    if (key && light) {
      this.callbacks.select({ type: "light", key });
      const vertical = event.shiftKey;
      const plane = vertical
        ? new THREE.Plane().setFromNormalAndCoplanarPoint(
            this.camera.getWorldDirection(new THREE.Vector3()).setY(0).normalize().negate(),
            hit.point,
          )
        : new THREE.Plane(new THREE.Vector3(0, 1, 0), -hit.point.y);
      this.drag = { type: "light", key, plane, start: hit.point.clone(), placement: light.placement, vertical };
    } else {
      const entry = this.items.get(hit.object.userData.itemId);
      if (!entry) return;
      // The rug covers much of the floor: until it is selected, dragging across it orbits the camera.
      if (entry.item.kind === "rug" && this.selectedItem !== entry.item.id) {
        this.pressed = { x: event.clientX, y: event.clientY, select: { type: "item", id: entry.item.id } };
        return;
      }
      this.callbacks.select({ type: "item", id: entry.item.id });
      const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -FLOOR_Y);
      const grab = new THREE.Vector3();
      this.raycaster.ray.intersectPlane(plane, grab);
      const offset = new THREE.Vector3(entry.item.x - grab.x, 0, entry.item.z - grab.z);
      this.drag = { type: "item", id: entry.item.id, plane, offset };
    }
    this.controls.enabled = false;
    this.renderer.domElement.setPointerCapture(event.pointerId);
  };

  private onPointerMove = (event: PointerEvent) => {
    const drag = this.drag;
    if (!drag) return;
    this.raycaster.setFromCamera(this.pointer(event), this.camera);
    const target = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(drag.plane, target)) return;

    if (drag.type === "item") {
      const snap = (v: number) => (this.snap ? Math.round(v / 0.25) * 0.25 : v);
      this.callbacks.moveItem(
        drag.id,
        round(clamp(snap(target.x + drag.offset.x), LIMITS.x[0], LIMITS.x[1])),
        round(clamp(snap(target.z + drag.offset.z), LIMITS.z[0], LIMITS.z[1])),
      );
      return;
    }

    const { placement, start } = drag;
    const points = placement.points;
    let moved: Point[];
    if (drag.vertical) {
      const ys = points.map((pt) => pt.y);
      const dy = clamp(target.y - start.y, LIMITS.y[0] - Math.min(...ys), LIMITS.y[1] - Math.max(...ys));
      moved = points.map((pt) => ({ ...pt, y: round(pt.y + dy) }));
    } else {
      // Keep the whole light inside the room.
      const xs = points.map((pt) => pt.x);
      const zs = points.map((pt) => pt.z);
      const dx = clamp(target.x - start.x, LIMITS.x[0] - Math.min(...xs), LIMITS.x[1] - Math.max(...xs));
      const dz = clamp(target.z - start.z, LIMITS.z[0] - Math.min(...zs), LIMITS.z[1] - Math.max(...zs));
      moved = points.map((pt) => ({ x: round(pt.x + dx), y: pt.y, z: round(pt.z + dz) }));
    }
    this.callbacks.moveLight(drag.key, { ...placement, points: moved });
  };

  private onPointerUp = (event: PointerEvent) => {
    if (this.pressed) {
      // A click selects (or clears the selection on empty space); a drag only orbited the camera.
      if (Math.hypot(event.clientX - this.pressed.x, event.clientY - this.pressed.y) < 4) {
        this.callbacks.select(this.pressed.select);
      }
      this.pressed = null;
    }
    if (!this.drag) return;
    this.drag = null;
    this.controls.enabled = true;
    this.renderer.domElement.releasePointerCapture(event.pointerId);
  };

  private cancelFlight = () => {
    this.tween = null;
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
    const now = performance.now();

    if (this.tween) {
      const k = clamp((now - this.tween.start) / FLY_MS, 0, 1);
      const eased = k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2;
      this.camera.position.lerpVectors(this.tween.from.position, this.tween.to.position, eased);
      this.controls.target.lerpVectors(this.tween.from.target, this.tween.to.target, eased);
      if (k >= 1) this.tween = null;
    }
    this.controls.update();

    // Colors glide towards their targets instead of jumping between sync updates.
    this.pool.forEach((light, i) => {
      const target = this.targets[i];
      light.position.copy(target.position);
      light.color.lerp(target.color, 0.25);
      light.intensity += (target.intensity - light.intensity) * 0.25;
    });

    if (!this.reducedMotion && !this.syncing) {
      const t = now / 1000;
      for (const glow of this.glows) {
        glow.sprite.scale.setScalar(glow.base * (1 + 0.05 * Math.sin(t * 1.3 + glow.phase)));
        glow.material.opacity = 0.85 + 0.07 * Math.sin(t * 1.3 + glow.phase);
      }
    }

    this.renderer.render(this.scene, this.camera);
    this.projectLabels();
  };

  private projectLabels() {
    const width = this.mount.clientWidth;
    const height = this.mount.clientHeight;
    const v = new THREE.Vector3();
    for (const label of this.labels.values()) {
      v.copy(label.anchor).project(this.camera);
      const visible = v.z < 1 && Math.abs(v.x) < 1.05 && Math.abs(v.y) < 1.05;
      if (visible !== label.visible) {
        label.visible = visible;
        label.element.style.display = visible ? "flex" : "none";
      }
      if (visible) {
        const x = (v.x * 0.5 + 0.5) * width;
        const y = (-v.y * 0.5 + 0.5) * height;
        label.element.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -100%)`;
      }
    }
  }
}

/** Light color normalized to full brightness, with the brightness as intensity. */
function setSource(target: { color: THREE.Color; intensity: number }, color: THREE.Color, intensity: number) {
  const brightness = Math.max(color.r, color.g, color.b);
  if (brightness < 0.004 || intensity === 0) {
    target.intensity = 0;
    return;
  }
  target.color.copy(color).multiplyScalar(1 / brightness);
  target.intensity = intensity * brightness;
}

function createLabel(): Label {
  const element = document.createElement("div");
  Object.assign(element.style, {
    position: "absolute",
    left: "0",
    top: "0",
    display: "none",
    alignItems: "center",
    gap: "5px",
    padding: "2px 8px 2px 6px",
    borderRadius: "9999px",
    border: "1px solid rgba(185, 139, 255, 0.2)",
    background: "rgba(15, 13, 24, 0.72)",
    fontSize: "11px",
    lineHeight: "16px",
    whiteSpace: "nowrap",
    willChange: "transform",
  });
  const dot = document.createElement("span");
  Object.assign(dot.style, { width: "6px", height: "6px", borderRadius: "9999px", background: "#5b5870" });
  const text = document.createElement("span");
  element.append(dot, text);
  return { element, dot, text, anchor: new THREE.Vector3(), visible: false };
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

function disposeTree(root: THREE.Object3D) {
  root.traverse(disposeObject);
}

function disposeChildren(group: THREE.Group) {
  for (const child of [...group.children]) {
    disposeTree(child);
    group.remove(child);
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
