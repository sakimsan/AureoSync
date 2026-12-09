/** Types shared with the Rust backend (see `lights.rs`, `ambilight_core`). */

export type Rgb = [number, number, number];

/** Position in TV widths from the center of the screen: x right, y up, z towards the viewer. */
export type Point = { x: number; y: number; z: number };

/** A path of one point (lamp) or several (strip), split evenly into zones. */
export type Placement = { points: Point[]; zones: number };

export type Protocol = "triones" | "elk-bledom" | "govee" | "sp110e";

export type Address =
  | { type: "bluetooth"; id: string; protocol?: Protocol }
  | { type: "wled"; host: string }
  | { type: "magic-home"; host: string };

export type LightStatus = "disconnected" | "connecting" | "connected" | "failed";

export type LightInfo = {
  key: string;
  name: string;
  address: Address;
  placement: Placement;
  status: LightStatus;
  error: string | null;
  kind: string | null;
  leds: number | null;
  supportsEffects: boolean;
};

export type DeviceInfo = { id: string; address: string; name: string; rssi: number | null };

export type Mode = { name: string; value: number };

/** Color detection settings for screen sync; mirrors `color_analysis::Settings`. */
export type SyncSettings = {
  saturation: number;
  colorSensitivity: number;
  minBrightness: number;
  shadowLift: number;
  reactionSpeed: number;
  colorStability: number;
  blackLevel: number;
};

export type DisplayInfo = { index: number; name: string; width: number; height: number };
export type DisplayList = { displays: DisplayInfo[]; selected: number | null };

/** Zone colors per light key, as emitted while screen sync runs. */
export type LiveColors = Record<string, Rgb[]>;

/** Aspect ratio used to place lights around the screen; matches `layout::TV_ASPECT`. */
export const TV_ASPECT = 16 / 9;

/** The point at fraction `t` (0..1) of the path length; mirrors `Placement::point_along`. */
export function pointAlong(placement: Placement, t: number): Point {
  const { points } = placement;
  if (points.length === 0) return { x: 0, y: 0, z: 0 };
  const lengths = points.slice(1).map((p, i) => distance(points[i], p));
  const total = lengths.reduce((a, b) => a + b, 0);
  if (total <= 1e-6) return points[0];
  let remaining = Math.min(Math.max(t, 0), 1) * total;
  for (let i = 0; i < lengths.length; i++) {
    if (remaining <= lengths[i]) {
      const f = lengths[i] > 0 ? remaining / lengths[i] : 0;
      const [a, b] = [points[i], points[i + 1]];
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f };
    }
    remaining -= lengths[i];
  }
  return points[points.length - 1];
}

/** Center of each zone along the path. */
export function zoneCenters(placement: Placement): Point[] {
  const zones = Math.max(1, placement.zones);
  return Array.from({ length: zones }, (_, i) => pointAlong(placement, (i + 0.5) / zones));
}

function distance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
}

export function isStrip(placement: Placement): boolean {
  return placement.points.length > 1;
}

export function lightIcon(address: Address): "bluetooth" | "wifi" {
  return address.type === "bluetooth" ? "bluetooth" : "wifi";
}

export function addressLabel(address: Address): string {
  switch (address.type) {
    case "bluetooth":
      return address.id;
    case "wled":
      return `WLED · ${address.host}`;
    case "magic-home":
      return `Magic Home · ${address.host}`;
  }
}
