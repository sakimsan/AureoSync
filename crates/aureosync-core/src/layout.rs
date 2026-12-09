//! Where the lights are in the room, and which part of the picture each of them shows.
//!
//! Positions are measured in TV widths from the center of the screen: `x` to the right, `y` up and
//! `z` towards the viewer. A light is a path through one or more points (a single point for a
//! lamp, a line or a U around the TV for a strip) split evenly into `zones`; each zone shows the
//! part of the picture nearest to it. A lamp behind the middle of the TV shows the whole picture,
//! a lamp far to the left shows the left edge, and a strip around the TV becomes a classic
//! ambilight. Depth (`z`) does not change the picture region.

use serde::{Deserialize, Serialize};

use crate::color_analysis::Region;

/// Aspect ratio of the picture used to place lights relative to the screen.
pub const TV_ASPECT: f32 = 16.0 / 9.0;
/// Half the size of the picture area a light at the very edge shows (fraction of the picture).
const EDGE_HALF_SIZE: f32 = 0.15;
/// Zones are capped so a misconfigured strip cannot make the analysis expensive.
pub const MAX_ZONES: usize = 64;

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub x: f32,
    pub y: f32,
    pub z: f32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Placement {
    /// Path of the light; a single point for lamps.
    pub points: Vec<Point>,
    /// Number of independently colored zones along the path (1 for single color lights).
    pub zones: usize,
}

impl Default for Placement {
    /// Directly behind the TV, showing the whole picture.
    fn default() -> Self {
        Self { points: vec![Point { x: 0.0, y: 0.0, z: -0.1 }], zones: 1 }
    }
}

impl Placement {
    /// The picture region of each zone, in order along the path.
    pub fn regions(&self) -> Vec<Region> {
        let zones = self.zones.clamp(1, MAX_ZONES);
        (0..zones)
            .map(|i| {
                let point = self.point_along((i as f32 + 0.5) / zones as f32);
                region_at(point.x, point.y)
            })
            .collect()
    }

    /// The point at fraction `t` (0..1) of the path length.
    pub fn point_along(&self, t: f32) -> Point {
        let Some(&first) = self.points.first() else {
            return Point::default();
        };
        let segments: Vec<(Point, Point, f32)> = self
            .points
            .windows(2)
            .map(|w| (w[0], w[1], distance(w[0], w[1])))
            .collect();
        let total: f32 = segments.iter().map(|s| s.2).sum();
        if total <= f32::EPSILON {
            return first;
        }
        let mut remaining = t.clamp(0.0, 1.0) * total;
        for &(a, b, length) in &segments {
            if remaining <= length {
                let f = if length > 0.0 { remaining / length } else { 0.0 };
                return Point {
                    x: a.x + (b.x - a.x) * f,
                    y: a.y + (b.y - a.y) * f,
                    z: a.z + (b.z - a.z) * f,
                };
            }
            remaining -= length;
        }
        *self.points.last().expect("not empty")
    }
}

fn distance(a: Point, b: Point) -> f32 {
    ((b.x - a.x).powi(2) + (b.y - a.y).powi(2) + (b.z - a.z).powi(2)).sqrt()
}

/// The picture region shown by a light at (`x`, `y`) in front of or behind the screen plane.
pub fn region_at(x: f32, y: f32) -> Region {
    if !x.is_finite() || !y.is_finite() {
        return Region::FULL;
    }
    // Picture coordinates: u to the right, v down, both 0..1 over the screen.
    let u = (0.5 + x).clamp(0.0, 1.0);
    let v = (0.5 - y * TV_ASPECT).clamp(0.0, 1.0);
    // 0 at the center of the screen, 1 at or beyond its edge.
    let edge = ((u - 0.5).abs().max((v - 0.5).abs()) * 2.0).clamp(0.0, 1.0);
    let half = 0.5 + (EDGE_HALF_SIZE - 0.5) * edge;
    let span = |c: f32| {
        // Keep the full size inside the picture instead of cutting it at the border.
        let lo = (c - half).clamp(0.0, 1.0 - 2.0 * half);
        (lo, lo + 2.0 * half)
    };
    let (x0, x1) = span(u);
    let (y0, y1) = span(v);
    Region { x0, y0, x1, y1 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-4
    }

    #[test]
    fn light_behind_the_center_shows_the_whole_picture() {
        let region = region_at(0.0, 0.0);
        assert!(close(region.x0, 0.0) && close(region.x1, 1.0));
        assert!(close(region.y0, 0.0) && close(region.y1, 1.0));
    }

    #[test]
    fn light_far_left_shows_the_left_edge() {
        let region = region_at(-3.0, 0.0);
        assert!(close(region.x0, 0.0) && close(region.x1, 2.0 * EDGE_HALF_SIZE), "{region:?}");
        // Vertically it is at the edge too, so it uses the same band size centered on the middle.
        assert!(close(region.y0, 0.5 - EDGE_HALF_SIZE), "{region:?}");
    }

    #[test]
    fn light_above_the_tv_shows_the_top_edge() {
        let region = region_at(0.0, 1.0);
        assert!(close(region.y0, 0.0) && close(region.y1, 2.0 * EDGE_HALF_SIZE), "{region:?}");
    }

    #[test]
    fn strip_zones_follow_the_line() {
        let strip = Placement {
            points: vec![Point { x: -0.5, y: 0.3, z: -0.1 }, Point { x: 0.5, y: 0.3, z: -0.1 }],
            zones: 4,
        };
        let regions = strip.regions();
        assert_eq!(regions.len(), 4);
        assert!(regions.windows(2).all(|w| w[0].x0 < w[1].x0), "{regions:?}");
        assert!(regions.iter().all(|r| close(r.y0, 0.0)), "all at the top edge: {regions:?}");
    }

    #[test]
    fn zones_are_spread_evenly_along_a_path_around_the_tv() {
        // Up the left side, along the top and down the right side. The sides are 0.5 long and
        // the top 1, so 8 zones put 2 on each side and 4 on top.
        let p = |x, y| Point { x, y, z: -0.1 };
        let around = Placement {
            points: vec![p(-0.5, -0.25), p(-0.5, 0.25), p(0.5, 0.25), p(0.5, -0.25)],
            zones: 8,
        };
        let regions = around.regions();
        let left = regions.iter().filter(|r| close(r.x0, 0.0)).count();
        let top = regions.iter().filter(|r| close(r.y0, 0.0)).count();
        assert_eq!(regions.len(), 8);
        assert!(left >= 2 && top >= 4, "{regions:?}");
        assert!(close(around.point_along(0.5).y, 0.25));
    }

    #[test]
    fn empty_or_single_point_paths() {
        let empty = Placement { points: vec![], zones: 3 };
        assert_eq!(empty.regions().len(), 3);
        let lamp = Placement { points: vec![Point { x: -2.0, y: 0.0, z: 1.0 }], zones: 1 };
        assert!(close(lamp.regions()[0].x0, 0.0));
    }

    #[test]
    fn zones_are_clamped() {
        let none = Placement { zones: 0, ..Placement::default() };
        assert_eq!(none.regions().len(), 1);
        let many = Placement { zones: 10_000, ..Placement::default() };
        assert_eq!(many.regions().len(), MAX_ZONES);
    }
}
