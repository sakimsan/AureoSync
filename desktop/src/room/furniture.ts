import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";

/**
 * Furniture for the 3D room: a catalog of low-poly builders plus the persisted item list.
 * Items are purely visual. Layout coordinates are TV widths; a builder's origin is the center of
 * the footprint on the floor, and rotation 0 looks towards the TV (the back is at +z).
 */

export type ItemKind =
  | "sofa"
  | "armchair"
  | "coffeeTable"
  | "rug"
  | "sideTable"
  | "sideboard"
  | "bookshelf"
  | "plant"
  | "speaker"
  | "beanBag"
  | "floorLamp";

export type RoomItem = { id: string; kind: ItemKind; x: number; z: number; rotation: number };

export type ItemSpec = {
  label: string;
  /** Footprint width (x) and depth (z) before rotation. */
  size: { w: number; d: number };
  build: () => THREE.Group;
};

const FABRIC = 0x3a3750;
const FABRIC_LIGHT = 0x4a4663;
const WOOD = 0x6b4a36;
const WOOD_DARK = 0x4a3427;
const METAL = 0x23212e;
const GREEN = 0x3f5c4c;

function material(color: number, roughness = 0.9, metalness = 0): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color, roughness, metalness });
}

function place<T extends THREE.Mesh>(mesh: T, x: number, y: number, z: number): T {
  mesh.position.set(x, y, z);
  return mesh;
}

/** Rounded box with its bottom at `y`. */
function block(w: number, h: number, d: number, mat: THREE.Material, x: number, y: number, z: number, radius = 0.03) {
  const geometry = new RoundedBoxGeometry(w, h, d, 3, Math.min(radius, w / 2.01, h / 2.01, d / 2.01));
  return place(new THREE.Mesh(geometry, mat), x, y + h / 2, z);
}

function cylinder(rTop: number, rBottom: number, h: number, mat: THREE.Material, x: number, y: number, z: number, segments = 24) {
  return place(new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBottom, h, segments), mat), x, y + h / 2, z);
}

function group(...children: THREE.Object3D[]): THREE.Group {
  return new THREE.Group().add(...children);
}

function buildSofa(): THREE.Group {
  const fabric = material(FABRIC, 1);
  const cushion = material(FABRIC_LIGHT, 1);
  const w = 1.8;
  return group(
    block(w, 0.16, 0.76, fabric, 0, 0.06, 0, 0.04),
    block(0.2, 0.34, 0.76, fabric, -(w / 2 - 0.1), 0.14, 0, 0.06),
    block(0.2, 0.34, 0.76, fabric, w / 2 - 0.1, 0.14, 0, 0.06),
    block(w - 0.4, 0.46, 0.2, fabric, 0, 0.14, 0.28, 0.07),
    block((w - 0.4) / 2 - 0.01, 0.12, 0.54, cushion, -(w - 0.4) / 4, 0.22, -0.06, 0.05),
    block((w - 0.4) / 2 - 0.01, 0.12, 0.54, cushion, (w - 0.4) / 4, 0.22, -0.06, 0.05),
    block(0.5, 0.26, 0.1, cushion, -0.5, 0.34, 0.14, 0.05),
    ...[-0.8, 0.8].flatMap((x) => [-0.3, 0.3].map((z) => cylinder(0.025, 0.02, 0.06, material(WOOD_DARK), x, 0, z, 10))),
  );
}

function buildArmchair(): THREE.Group {
  const fabric = material(0x5a4a45, 1);
  const cushion = material(0x6b5a52, 1);
  return group(
    block(0.8, 0.16, 0.76, fabric, 0, 0.06, 0, 0.04),
    block(0.16, 0.3, 0.76, fabric, -0.32, 0.14, 0, 0.06),
    block(0.16, 0.3, 0.76, fabric, 0.32, 0.14, 0, 0.06),
    block(0.8, 0.46, 0.18, fabric, 0, 0.14, 0.29, 0.07),
    block(0.48, 0.12, 0.54, cushion, 0, 0.22, -0.05, 0.05),
    ...[-0.32, 0.32].flatMap((x) => [-0.3, 0.3].map((z) => cylinder(0.022, 0.018, 0.06, material(WOOD_DARK), x, 0, z, 10))),
  );
}

function buildCoffeeTable(): THREE.Group {
  const wood = material(WOOD, 0.6);
  const legs = material(METAL, 0.5, 0.4);
  return group(
    block(0.9, 0.04, 0.5, wood, 0, 0.26, 0, 0.02),
    block(0.78, 0.02, 0.38, material(WOOD_DARK, 0.7), 0, 0.1, 0, 0.01),
    ...[-0.4, 0.4].flatMap((x) => [-0.2, 0.2].map((z) => block(0.035, 0.26, 0.035, legs, x, 0, z, 0.01))),
  );
}

function buildRug(): THREE.Group {
  return group(
    block(2.2, 0.012, 1.5, material(0x34304a, 1), 0, 0, 0, 0.005),
    block(1.9, 0.016, 1.2, material(0x2a2740, 1), 0, 0, 0, 0.005),
    block(1.5, 0.02, 0.8, material(0x453a52, 1), 0, 0, 0, 0.005),
  );
}

function buildSideTable(): THREE.Group {
  const metal = material(METAL, 0.4, 0.5);
  return group(
    cylinder(0.2, 0.2, 0.025, material(WOOD, 0.6), 0, 0.37, 0),
    cylinder(0.02, 0.02, 0.37, metal, 0, 0, 0, 10),
    cylinder(0.14, 0.14, 0.02, metal, 0, 0, 0),
  );
}

function buildSideboard(): THREE.Group {
  const wood = material(WOOD, 0.65);
  const dark = material(WOOD_DARK, 0.7);
  return group(
    block(1.4, 0.34, 0.38, wood, 0, 0.1, 0, 0.02),
    ...[-0.35, 0.35].map((x) => block(0.66, 0.28, 0.01, dark, x, 0.13, -0.19, 0.005)),
    ...[-0.04, 0.04].map((x) => block(0.015, 0.1, 0.012, material(0xb59a73, 0.4, 0.6), x, 0.22, -0.2, 0.005)),
    ...[-0.62, 0.62].flatMap((x) => [-0.14, 0.14].map((z) => cylinder(0.018, 0.014, 0.1, dark, x, 0, z, 8))),
  );
}

function buildBookshelf(): THREE.Group {
  const wood = material(WOOD_DARK, 0.7);
  const palette = [0x5a4a6b, 0x7a5a45, 0x3f5c4c, 0x8a6a3a, 0x4a5568];
  const parts: THREE.Object3D[] = [
    block(0.04, 1.3, 0.3, wood, -0.4, 0, 0, 0.01),
    block(0.04, 1.3, 0.3, wood, 0.4, 0, 0, 0.01),
    block(0.84, 0.03, 0.3, wood, 0, 1.28, 0, 0.01),
    block(0.8, 1.28, 0.02, wood, 0, 0, 0.14, 0.005),
  ];
  [0, 0.42, 0.84].forEach((y, row) => {
    parts.push(block(0.8, 0.03, 0.3, wood, 0, y, 0, 0.01));
    let x = -0.34;
    for (let i = 0; i < 7; i++) {
      const w = 0.04 + ((i * 7 + row * 3) % 4) * 0.012;
      const h = 0.22 + ((i * 5 + row) % 3) * 0.05;
      parts.push(block(w, h, 0.2, material(palette[(i + row) % palette.length], 0.8), x + w / 2, y + 0.03, 0, 0.004));
      x += w + 0.012;
    }
  });
  return group(...parts);
}

function buildPlant(): THREE.Group {
  const leaf = material(GREEN, 0.85);
  const leaves = [
    [0, 0.62, 0, 0.17],
    [0.1, 0.5, 0.05, 0.13],
    [-0.1, 0.46, -0.04, 0.14],
    [0.02, 0.4, -0.1, 0.11],
  ].map(([x, y, z, r]) => {
    const mesh = place(new THREE.Mesh(new THREE.IcosahedronGeometry(r, 1), leaf), x, y, z);
    mesh.scale.y = 1.25;
    return mesh;
  });
  return group(
    cylinder(0.14, 0.1, 0.24, material(0x6d6a78, 0.7), 0, 0, 0),
    cylinder(0.012, 0.016, 0.4, material(WOOD_DARK), 0, 0.2, 0, 8),
    ...leaves,
  );
}

function buildSpeaker(): THREE.Group {
  const body = material(0x1b1a24, 0.5, 0.2);
  const cone = material(0x303040, 0.6, 0.3);
  const front = -0.125;
  const driver = (y: number, r: number) => {
    const mesh = cylinder(r, r * 0.8, 0.02, cone, 0, y, front - 0.004, 20);
    mesh.rotation.x = Math.PI / 2;
    return mesh;
  };
  return group(
    block(0.22, 0.9, 0.25, body, 0, 0.04, 0, 0.02),
    block(0.26, 0.04, 0.29, material(METAL, 0.4, 0.5), 0, 0, 0, 0.01),
    driver(0.28, 0.07),
    driver(0.6, 0.045),
  );
}

function buildBeanBag(): THREE.Group {
  const body = new THREE.Mesh(new THREE.SphereGeometry(0.4, 20, 14), material(0x7a5a52, 1));
  body.scale.set(1, 0.62, 1);
  body.position.y = 0.25;
  const top = new THREE.Mesh(new THREE.SphereGeometry(0.28, 16, 12), material(0x8a6a60, 1));
  top.scale.set(1, 0.5, 1);
  top.position.set(0, 0.4, 0.12);
  return group(body, top);
}

function buildFloorLamp(): THREE.Group {
  const metal = material(METAL, 0.4, 0.5);
  const shade = new THREE.MeshStandardMaterial({
    color: 0xd9c6a0,
    emissive: 0xffb35c,
    emissiveIntensity: 0.35,
    roughness: 0.9,
  });
  return group(
    cylinder(0.12, 0.12, 0.02, metal, 0, 0, 0),
    cylinder(0.01, 0.01, 1.05, metal, 0, 0.02, 0, 8),
    cylinder(0.1, 0.14, 0.24, shade, 0, 1.0, 0),
  );
}

export const ITEM_CATALOG: Record<ItemKind, ItemSpec> = {
  sofa: { label: "Sofa", size: { w: 1.8, d: 0.76 }, build: buildSofa },
  armchair: { label: "Armchair", size: { w: 0.8, d: 0.76 }, build: buildArmchair },
  coffeeTable: { label: "Coffee table", size: { w: 0.9, d: 0.5 }, build: buildCoffeeTable },
  rug: { label: "Rug", size: { w: 2.2, d: 1.5 }, build: buildRug },
  sideTable: { label: "Side table", size: { w: 0.4, d: 0.4 }, build: buildSideTable },
  sideboard: { label: "Sideboard", size: { w: 1.4, d: 0.38 }, build: buildSideboard },
  bookshelf: { label: "Bookshelf", size: { w: 0.84, d: 0.3 }, build: buildBookshelf },
  plant: { label: "Plant", size: { w: 0.34, d: 0.34 }, build: buildPlant },
  speaker: { label: "Speaker", size: { w: 0.26, d: 0.29 }, build: buildSpeaker },
  beanBag: { label: "Bean bag", size: { w: 0.8, d: 0.8 }, build: buildBeanBag },
  floorLamp: { label: "Floor lamp", size: { w: 0.28, d: 0.28 }, build: buildFloorLamp },
};

export const ITEM_KINDS = Object.keys(ITEM_CATALOG) as ItemKind[];

/** Builds the model of an item, standing on y = 0. */
export function buildItem(kind: ItemKind): THREE.Group {
  return ITEM_CATALOG[kind].build();
}

export function newItemId(): string {
  return Math.random().toString(36).slice(2, 10);
}

export function defaultItems(): RoomItem[] {
  return [
    { id: "rug", kind: "rug", x: 0, z: 2.2, rotation: 0 },
    { id: "table", kind: "coffeeTable", x: 0, z: 1.9, rotation: 0 },
    { id: "sofa", kind: "sofa", x: 0, z: 3, rotation: 0 },
  ];
}

/** A spot near (0, 1.8) that is not too close to other items. */
export function freeSpot(items: RoomItem[], bounds: { x: readonly number[]; z: readonly number[] }) {
  const candidates: { x: number; z: number }[] = [];
  for (let ix = -6; ix <= 6; ix++) {
    for (let iz = -3; iz <= 6; iz++) {
      candidates.push({ x: ix * 0.5, z: 1.8 + iz * 0.5 });
    }
  }
  candidates.sort((a, b) => Math.hypot(a.x, a.z - 1.8) - Math.hypot(b.x, b.z - 1.8));
  const inside = (c: { x: number; z: number }) =>
    c.x >= bounds.x[0] && c.x <= bounds.x[1] && c.z >= Math.max(bounds.z[0], 0.7) && c.z <= bounds.z[1];
  const free = (c: { x: number; z: number }) => items.every((item) => Math.hypot(item.x - c.x, item.z - c.z) > 0.7);
  return candidates.find((c) => inside(c) && free(c)) ?? { x: 0, z: 1.8 };
}

const STORAGE_KEY = "aureosync.room.v1";
const MAX_ITEMS = 60;

function isItem(value: unknown): value is RoomItem {
  const item = value as RoomItem;
  return (
    typeof item === "object" &&
    item !== null &&
    typeof item.id === "string" &&
    item.id.length > 0 &&
    item.kind in ITEM_CATALOG &&
    Number.isFinite(item.x) &&
    Number.isFinite(item.z) &&
    Number.isFinite(item.rotation)
  );
}

/** The saved room, or the default one if nothing valid is stored. */
export function loadItems(): RoomItem[] {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (data?.version === 1 && Array.isArray(data.items) && data.items.length <= MAX_ITEMS && data.items.every(isItem)) {
      const ids = new Set(data.items.map((i: RoomItem) => i.id));
      if (ids.size === data.items.length) {
        return data.items.map(({ id, kind, x, z, rotation }: RoomItem) => ({ id, kind, x, z, rotation }));
      }
    }
  } catch {
    // Fall through to the defaults.
  }
  return defaultItems();
}

export function saveItems(items: RoomItem[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, items }));
  } catch {
    // Storage may be full or unavailable; the room is then simply not remembered.
  }
}
