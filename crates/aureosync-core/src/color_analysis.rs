//! Color detection for screen sync.
//!
//! Reduces a screen frame (BGRA, as delivered by `scrap`) to a single color for the LED strip:
//!
//! 1. **Sampling** on a coarse grid instead of every pixel; plenty for a single output color.
//! 2. **Black bars** (letterbox top/bottom, pillarbox left/right) are cropped so they do not
//!    darken the strip.
//! 3. **Hue**: the dominant color family. Hues go into a histogram weighted by chroma squared, so
//!    vivid colors win over white, gray and black areas; only pixels of the strongest family are
//!    averaged, so different hues (e.g. orange and blue) never mix into a dull gray. Hysteresis
//!    keeps the family stable between frames. When the screen is barely colorful overall (e.g. a
//!    bright desktop) the result blends towards the plain mean and the strip stays neutral.
//! 4. **Level**: brightness of the content area, lifted for dim scenes so the strip stays lit.
//! 5. [`ColorSmoother`] adds temporal smoothing, a saturation boost and the brightness setting.
//!
//! The user-facing knobs live in [`Settings`] and can be changed while sync is running.

use std::ops::Range;

use serde::{Deserialize, Serialize};

/// Sampling grid (columns × rows).
const GRID_COLS: usize = 64;
const GRID_ROWS: usize = 36;

/// Share of dark pixels from which a row/column counts as a bar (tolerates subtitles and logos).
const BAR_DARK_FRACTION: f32 = 0.85;
/// Maximum share cropped per side. Real bars are smaller; the cap keeps dark scenes from being
/// cropped almost entirely, which would make them too bright.
const BAR_MAX_FRACTION: f32 = 0.25;

/// Number of hue buckets (15° each) used to find the dominant color family.
const HUE_BINS: usize = 24;
/// Buckets on each side of the peak that belong to the same color family (±22.5°).
const HUE_SPREAD: usize = 1;

/// User-adjustable tuning of the color detection.
///
/// Values are expressed in user terms (mostly 0..1) and mapped to the algorithm's parameters by
/// the methods below. Use [`Settings::sanitized`] before applying values from outside.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// Saturation multiplier applied before sending (1 = unchanged).
    pub saturation: f32,
    /// How readily color is shown on moderately colorful screens (0 = rarely, 1 = almost always).
    pub color_sensitivity: f32,
    /// Output level of the darkest content that is not black (0..1).
    pub min_brightness: f32,
    /// How strongly dim scenes are brightened (0 = not at all, 1 = strongly).
    pub shadow_lift: f32,
    /// Fraction by which the output approaches the target per step (higher = faster).
    pub reaction_speed: f32,
    /// How much stronger another color family must be before switching (0 = immediately).
    pub color_stability: f32,
    /// Pixels with no channel above this count as black (bars, black screens).
    pub black_level: u8,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            saturation: 1.6,
            color_sensitivity: 0.7,
            min_brightness: 0.2,
            shadow_lift: 0.6,
            reaction_speed: 0.3,
            color_stability: 0.3,
            black_level: 24,
        }
    }
}

impl Settings {
    /// Returns a copy with every value inside its supported range (non-finite values reset).
    pub fn sanitized(self) -> Self {
        let defaults = Self::default();
        let clamp = |value: f32, min: f32, max: f32, default: f32| {
            if value.is_finite() {
                value.clamp(min, max)
            } else {
                default
            }
        };
        Self {
            saturation: clamp(self.saturation, 1.0, 2.5, defaults.saturation),
            color_sensitivity: clamp(self.color_sensitivity, 0.0, 1.0, defaults.color_sensitivity),
            min_brightness: clamp(self.min_brightness, 0.0, 0.6, defaults.min_brightness),
            shadow_lift: clamp(self.shadow_lift, 0.0, 1.0, defaults.shadow_lift),
            reaction_speed: clamp(self.reaction_speed, 0.05, 1.0, defaults.reaction_speed),
            color_stability: clamp(self.color_stability, 0.0, 1.0, defaults.color_stability),
            black_level: self.black_level.min(60),
        }
    }

    /// Average chroma from which the dominant hue is used fully.
    fn colorfulness_full(&self) -> f32 {
        0.1 - 0.09 * self.color_sensitivity
    }

    /// Average chroma below which the light stays neutral. Between the two the result is blended.
    fn colorfulness_neutral(&self) -> f32 {
        self.colorfulness_full() / 7.0
    }

    /// Exponent of the curve that lifts dim scenes (1 = linear).
    fn level_gamma(&self) -> f32 {
        1.0 - 0.7 * self.shadow_lift
    }

    /// Factor by which another color family must beat the current one.
    fn hue_hysteresis(&self) -> f32 {
        1.0 + self.color_stability
    }
}

/// View of a BGRA frame with row stride.
pub struct FrameView<'a> {
    data: &'a [u8],
    width: usize,
    height: usize,
    stride: usize,
}

impl<'a> FrameView<'a> {
    /// `scrap` does not expose the row stride, so it is estimated from the buffer size. On Windows
    /// the buffer is exactly `height * stride` bytes. On macOS it may be slightly larger; samples
    /// then shift by at most a few rows, which does not matter for an average color. Reads never
    /// go past the end of the buffer.
    pub fn new(data: &'a [u8], width: usize, height: usize) -> Self {
        let stride = if height == 0 { 0 } else { (data.len() / height) & !3 };
        Self::with_stride(data, width, height, stride)
    }

    pub fn with_stride(data: &'a [u8], width: usize, height: usize, stride: usize) -> Self {
        Self {
            data,
            width: width.min(stride / 4),
            height,
            stride,
        }
    }

    fn rgb(&self, x: usize, y: usize) -> [u8; 3] {
        let i = y * self.stride + x * 4;
        match self.data.get(i..i + 3) {
            Some(p) => [p[2], p[1], p[0]],
            None => [0; 3],
        }
    }
}

struct Samples {
    cols: usize,
    rows: usize,
    px: Vec<[u8; 3]>,
}

impl Samples {
    fn at(&self, col: usize, row: usize) -> [u8; 3] {
        self.px[row * self.cols + col]
    }
}

fn sample_grid(frame: &FrameView) -> Option<Samples> {
    if frame.width == 0 || frame.height == 0 {
        return None;
    }
    let cols = GRID_COLS.min(frame.width);
    let rows = GRID_ROWS.min(frame.height);
    let mut px = Vec::with_capacity(cols * rows);
    for r in 0..rows {
        let y = (2 * r + 1) * frame.height / (2 * rows);
        for c in 0..cols {
            let x = (2 * c + 1) * frame.width / (2 * cols);
            px.push(frame.rgb(x, y));
        }
    }
    Some(Samples { cols, rows, px })
}

fn is_dark(p: [u8; 3], black_level: u8) -> bool {
    p.iter().all(|&v| v <= black_level)
}

fn is_bar(pixels: impl Iterator<Item = [u8; 3]>, black_level: u8) -> bool {
    let (mut dark, mut total) = (0usize, 0usize);
    for p in pixels {
        total += 1;
        dark += is_dark(p, black_level) as usize;
    }
    total > 0 && dark as f32 >= BAR_DARK_FRACTION * total as f32
}

/// Content area without black bars, as (rows, columns) of the sampling grid.
fn content_area(s: &Samples, black_level: u8) -> (Range<usize>, Range<usize>) {
    let max_rows = (s.rows as f32 * BAR_MAX_FRACTION) as usize;
    let max_cols = (s.cols as f32 * BAR_MAX_FRACTION) as usize;

    let row_is_bar = |r: usize| is_bar((0..s.cols).map(|c| s.at(c, r)), black_level);
    let mut top = 0;
    while top < max_rows && row_is_bar(top) {
        top += 1;
    }
    let mut bottom = s.rows;
    while s.rows - bottom < max_rows && row_is_bar(bottom - 1) {
        bottom -= 1;
    }

    // Check columns only within the remaining rows (handles letterbox and pillarbox together).
    let col_is_bar = |c: usize| is_bar((top..bottom).map(|r| s.at(c, r)), black_level);
    let mut left = 0;
    while left < max_cols && col_is_bar(left) {
        left += 1;
    }
    let mut right = s.cols;
    while s.cols - right < max_cols && col_is_bar(right - 1) {
        right -= 1;
    }

    (top..bottom, left..right)
}

/// Part of the picture, in fractions (0..1) of the content area (the frame without black bars).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Region {
    pub x0: f32,
    pub y0: f32,
    pub x1: f32,
    pub y1: f32,
}

impl Region {
    pub const FULL: Region = Region { x0: 0.0, y0: 0.0, x1: 1.0, y1: 1.0 };

    /// The grid cells of `range` covered by `[from, to)`, at least one cell.
    fn cells(range: &Range<usize>, from: f32, to: f32) -> Range<usize> {
        let len = range.len() as f32;
        let start = (from.clamp(0.0, 1.0) * len).floor() as usize;
        let end = ((to.clamp(0.0, 1.0) * len).ceil() as usize).max(start + 1);
        let end = end.min(range.len());
        let start = start.min(end.saturating_sub(1));
        range.start + start..range.start + end
    }
}

/// Derives LED colors from screen frames, one per region. Keeps the dominant color family of
/// each region between frames.
#[derive(Default)]
pub struct Analyzer {
    hue_families: Vec<Option<usize>>,
}

/// A sampled pixel that has a hue.
struct HuedSample {
    linear: [f32; 3],
    weight: f32,
    hue_bin: usize,
}

impl Analyzer {
    /// Computes the target color of the whole frame as sRGB values in 0..1.
    pub fn analyze(&mut self, frame: &FrameView, settings: &Settings) -> [f32; 3] {
        self.analyze_regions(frame, settings, &[Region::FULL])[0]
    }

    /// Computes the target color of each region of a frame as sRGB values in 0..1.
    ///
    /// Black bars are detected on the whole frame, so regions are placed within the picture.
    pub fn analyze_regions(
        &mut self,
        frame: &FrameView,
        settings: &Settings,
        regions: &[Region],
    ) -> Vec<[f32; 3]> {
        self.hue_families.resize(regions.len(), None);
        let black = vec![[0.0; 3]; regions.len()];
        let Some(samples) = sample_grid(frame) else {
            return black;
        };
        if samples.px.iter().all(|&p| is_dark(p, settings.black_level)) {
            return black;
        }
        let (rows, cols) = content_area(&samples, settings.black_level);

        regions
            .iter()
            .zip(&mut self.hue_families)
            .map(|(region, family)| {
                let rows = Region::cells(&rows, region.y0, region.y1);
                let cols = Region::cells(&cols, region.x0, region.x1);
                region_color(&samples, rows, cols, settings, family)
            })
            .collect()
    }
}

/// Target color of one area of the sampling grid. `hue_family` carries the dominant color
/// family of this area from the previous frame.
fn region_color(
    samples: &Samples,
    rows: Range<usize>,
    cols: Range<usize>,
    settings: &Settings,
    hue_family: &mut Option<usize>,
) -> [f32; 3] {
    let mut sum = [0.0f32; 3];
    let mut chroma_total = 0.0f32;
    let mut n = 0usize;
    let mut histogram = [0.0f32; HUE_BINS];
    let mut hued = Vec::with_capacity(rows.len() * cols.len());

    for r in rows {
        for c in cols.clone() {
            let p = samples.at(c, r);
            let linear = p.map(|v| srgb_to_linear(v as f32 / 255.0));
            let chroma = chroma(p);
            for i in 0..3 {
                sum[i] += linear[i];
            }
            chroma_total += chroma;
            n += 1;
            if chroma > 0.0 {
                let sample = HuedSample {
                    linear,
                    weight: chroma * chroma,
                    hue_bin: hue_bin(p),
                };
                histogram[sample.hue_bin] += sample.weight;
                hued.push(sample);
            }
        }
    }
    if n == 0 {
        return [0.0; 3];
    }

    let mean = sum.map(|v| v / n as f32);
    let tint = dominant_family(hue_family, &histogram, settings.hue_hysteresis())
        .and_then(|family| family_mean(&hued, family))
        .unwrap_or(mean);
    let colorfulness = chroma_total / n as f32;
    let (neutral, full) = (settings.colorfulness_neutral(), settings.colorfulness_full());
    let t = ((colorfulness - neutral) / (full - neutral)).clamp(0.0, 1.0);
    let direction = lerp(mean, tint, t);

    let level = max3(mean);
    let dir_max = max3(direction);
    if level <= 1e-6 || dir_max <= 1e-6 {
        return [0.0; 3];
    }
    let min_level = settings.min_brightness;
    let value = min_level + (1.0 - min_level) * linear_to_srgb(level).powf(settings.level_gamma());
    direction.map(|v| linear_to_srgb(v / dir_max) * value)
}

/// Picks the hue bucket whose family (bucket ± spread) carries the most weight, preferring the
/// previous family unless another one is clearly stronger.
fn dominant_family(
    previous: &mut Option<usize>,
    histogram: &[f32; HUE_BINS],
    hysteresis: f32,
) -> Option<usize> {
    let score = |bin: usize| -> f32 {
        (0..=2 * HUE_SPREAD)
            .map(|offset| histogram[(bin + HUE_BINS + offset - HUE_SPREAD) % HUE_BINS])
            .sum()
    };
    let best = (0..HUE_BINS).max_by(|&a, &b| score(a).total_cmp(&score(b)))?;
    if score(best) <= 1e-6 {
        *previous = None;
        return None;
    }
    let family = match *previous {
        Some(prev) if score(prev) * hysteresis >= score(best) => prev,
        _ => best,
    };
    *previous = Some(family);
    Some(family)
}

/// Chroma-weighted mean (linear light) of the samples belonging to a color family.
fn family_mean(samples: &[HuedSample], family: usize) -> Option<[f32; 3]> {
    let mut sum = [0.0f32; 3];
    let mut weight = 0.0f32;
    for sample in samples.iter().filter(|s| hue_distance(s.hue_bin, family) <= HUE_SPREAD) {
        for i in 0..3 {
            sum[i] += sample.weight * sample.linear[i];
        }
        weight += sample.weight;
    }
    (weight > 1e-6).then(|| sum.map(|v| v / weight))
}

/// Chroma (max − min) of an sRGB pixel in 0..1.
fn chroma(p: [u8; 3]) -> f32 {
    let max = *p.iter().max().unwrap();
    let min = *p.iter().min().unwrap();
    (max - min) as f32 / 255.0
}

/// HSV hue of a pixel with non-zero chroma, as a bucket index.
fn hue_bin(p: [u8; 3]) -> usize {
    let [r, g, b] = p.map(f32::from);
    let max = r.max(g).max(b);
    let delta = max - r.min(g).min(b);
    let sextant = if max == r {
        ((g - b) / delta).rem_euclid(6.0)
    } else if max == g {
        (b - r) / delta + 2.0
    } else {
        (r - g) / delta + 4.0
    };
    ((sextant / 6.0 * HUE_BINS as f32) as usize).min(HUE_BINS - 1)
}

/// Distance between two hue buckets around the color wheel.
fn hue_distance(a: usize, b: usize) -> usize {
    let d = a.abs_diff(b);
    d.min(HUE_BINS - d)
}

/// Smooths target colors over time and prepares them for the strip.
pub struct ColorSmoother {
    target: Option<[f32; 3]>,
    current: Option<[f32; 3]>,
}

impl ColorSmoother {
    pub fn new() -> Self {
        Self {
            target: None,
            current: None,
        }
    }

    pub fn set_target(&mut self, srgb: [f32; 3]) {
        self.target = Some(srgb);
    }

    /// Advances one step. Returns `None` until the first frame has been analyzed.
    pub fn step(&mut self, brightness_percent: u8, settings: &Settings) -> Option<[u8; 3]> {
        let target = self.target?;
        let current = match self.current {
            Some(c) => lerp(c, target, settings.reaction_speed),
            None => target,
        };
        self.current = Some(current);
        Some(to_led(current, brightness_percent, settings.saturation))
    }
}

fn to_led(srgb: [f32; 3], brightness_percent: u8, saturation: f32) -> [u8; 3] {
    let scale = brightness_percent.min(100) as f32 / 100.0;
    boost_saturation(srgb, saturation).map(|v| (v * scale * 255.0).round().clamp(0.0, 255.0) as u8)
}

/// Scales HSV saturation by `factor` (capped at 1) while keeping hue and value.
fn boost_saturation(c: [f32; 3], factor: f32) -> [f32; 3] {
    let max = max3(c);
    let min = c[0].min(c[1]).min(c[2]);
    if max <= 0.0 || max == min {
        return c;
    }
    let saturation = (max - min) / max;
    let k = factor.min(1.0 / saturation);
    c.map(|v| (max - (max - v) * k).max(0.0))
}

fn srgb_to_linear(v: f32) -> f32 {
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

fn linear_to_srgb(v: f32) -> f32 {
    let v = v.clamp(0.0, 1.0);
    if v <= 0.003_130_8 {
        v * 12.92
    } else {
        1.055 * v.powf(1.0 / 2.4) - 0.055
    }
}

fn lerp(a: [f32; 3], b: [f32; 3], t: f32) -> [f32; 3] {
    [0, 1, 2].map(|i| a[i] + (b[i] - a[i]) * t)
}

fn max3(c: [f32; 3]) -> f32 {
    c[0].max(c[1]).max(c[2])
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: usize = 160;
    const H: usize = 90;

    /// Builds a BGRA frame; padding bytes are filled with 0xFF (garbage).
    fn frame(w: usize, h: usize, stride: usize, f: impl Fn(usize, usize) -> [u8; 3]) -> Vec<u8> {
        let mut data = vec![0xFF; stride * h];
        for y in 0..h {
            for x in 0..w {
                let [r, g, b] = f(x, y);
                let i = y * stride + x * 4;
                data[i..i + 4].copy_from_slice(&[b, g, r, 255]);
            }
        }
        data
    }

    fn analyze(f: impl Fn(usize, usize) -> [u8; 3]) -> [u8; 3] {
        let data = frame(W, H, W * 4, f);
        to_u8(Analyzer::default().analyze(&FrameView::new(&data, W, H), &Settings::default()))
    }

    fn to_u8(c: [f32; 3]) -> [u8; 3] {
        c.map(|v| (v * 255.0).round() as u8)
    }

    fn saturation(c: [u8; 3]) -> f32 {
        let max = *c.iter().max().unwrap() as f32;
        let min = *c.iter().min().unwrap() as f32;
        if max == 0.0 { 0.0 } else { (max - min) / max }
    }

    fn assert_close(actual: [u8; 3], expected: [u8; 3]) {
        for i in 0..3 {
            assert!(
                (actual[i] as i32 - expected[i] as i32).abs() <= 2,
                "{actual:?} != {expected:?}"
            );
        }
    }

    #[test]
    fn channel_order_is_bgra() {
        let [r, g, b] = analyze(|_, _| [200, 50, 10]);
        assert!(r > g && g > b, "{:?}", [r, g, b]);
    }

    #[test]
    fn uniform_gray_stays_neutral() {
        let [r, g, b] = analyze(|_, _| [128, 128, 128]);
        assert!(r > 0 && r == g && g == b, "{:?}", [r, g, b]);
    }

    #[test]
    fn black_screen_is_off() {
        assert_eq!(analyze(|_, _| [5, 5, 5]), [0, 0, 0]);
    }

    #[test]
    fn dim_scene_keeps_the_strip_lit() {
        let c = analyze(|_, _| [40, 20, 10]);
        assert!(c[0] >= 100 && c[0] > c[1] && c[1] > c[2], "{c:?}");
    }

    #[test]
    fn letterbox_bars_do_not_darken() {
        let content = [200, 30, 30];
        let plain = analyze(|_, _| content);
        let boxed = analyze(|_, y| if y < 12 || y >= 78 { [0, 0, 0] } else { content });
        assert_close(boxed, plain);
    }

    #[test]
    fn pillarbox_bars_do_not_darken() {
        let content = [30, 30, 200];
        let plain = analyze(|_, _| content);
        let boxed = analyze(|x, _| if x < 20 || x >= 140 { [0, 0, 0] } else { content });
        assert_close(boxed, plain);
    }

    #[test]
    fn letterbox_with_subtitle_row_still_cropped() {
        // Subtitle in the bottom bar: a few bright pixels must not break bar detection.
        let content = [200, 30, 30];
        let plain = analyze(|_, _| content);
        let boxed = analyze(|x, y| {
            if (80..83).contains(&y) && (70..80).contains(&x) {
                [255, 255, 255]
            } else if y < 12 || y >= 78 {
                [0, 0, 0]
            } else {
                content
            }
        });
        assert_close(boxed, plain);
    }

    #[test]
    fn vivid_color_beats_white() {
        let [r, g, b] = analyze(|x, _| if x < 80 { [255, 255, 255] } else { [0, 0, 255] });
        assert!(b >= 250 && r <= 10 && g <= 10, "{:?}", [r, g, b]);
    }

    #[test]
    fn different_hues_do_not_mix() {
        // A plain average would give a dull purple; the dominant family keeps the red pure.
        let [r, g, b] = analyze(|x, _| if x < 96 { [230, 20, 20] } else { [20, 20, 230] });
        assert!(r >= 200 && b <= 40, "{:?}", [r, g, b]);
    }

    #[test]
    fn hue_family_is_sticky_between_frames() {
        let mut analyzer = Analyzer::default();
        let mut run = |red_until: usize| {
            let data = frame(W, H, W * 4, |x, _| if x < red_until { [230, 20, 20] } else { [20, 20, 230] });
            to_u8(analyzer.analyze(&FrameView::new(&data, W, H), &Settings::default()))
        };
        assert!(run(88)[0] > 200); // 55 % red: red family
        assert!(run(72)[0] > 200); // 45 % red: blue is not clearly stronger yet, stay red
        assert!(run(40)[2] > 200); // 25 % red: switch to blue
    }

    #[test]
    fn tiny_color_patch_stays_mostly_neutral() {
        let c = analyze(|x, y| if x < 16 && y < 9 { [255, 0, 0] } else { [200, 200, 200] });
        assert!(saturation(c) < 0.2, "{c:?}");
    }

    #[test]
    fn row_padding_is_ignored() {
        let content = [10, 180, 90];
        let padded = frame(100, 50, 100 * 4 + 48, |_, _| content);
        let tight = frame(100, 50, 100 * 4, |_, _| content);
        let settings = Settings::default();
        let padded_color =
            Analyzer::default().analyze(&FrameView::with_stride(&padded, 100, 50, 448), &settings);
        let tight_color = Analyzer::default().analyze(&FrameView::new(&tight, 100, 50), &settings);
        assert_close(to_u8(padded_color), to_u8(tight_color));
        // Without trailing bytes the estimate equals the real stride.
        assert_eq!(FrameView::new(&padded, 100, 50).stride, 448);
    }

    #[test]
    fn oversized_buffer_does_not_read_out_of_bounds() {
        let mut data = frame(100, 50, 400, |_, _| [10, 180, 90]);
        data.extend(std::iter::repeat(0).take(1000));
        let c = to_u8(Analyzer::default().analyze(&FrameView::new(&data, 100, 50), &Settings::default()));
        assert!(c[1] > c[0] && c[1] > c[2], "{c:?}");
    }

    #[test]
    fn hue_bins_cover_the_color_wheel() {
        assert_eq!(hue_bin([255, 0, 0]), 0);
        assert_eq!(hue_bin([0, 255, 0]), 8);
        assert_eq!(hue_bin([0, 0, 255]), 16);
        assert_eq!(hue_bin([255, 0, 1]), 23);
        assert_eq!(hue_distance(0, 23), 1);
    }

    #[test]
    fn saturation_boost_keeps_hue_and_caps() {
        let c = boost_saturation([0.5, 0.25, 0.25], 1.25);
        assert!((c[0] - 0.5).abs() < 1e-6 && (c[1] - 0.1875).abs() < 1e-6 && (c[2] - 0.1875).abs() < 1e-6);
        let c = boost_saturation([1.0, 0.1, 0.1], 1.25);
        assert!(c[1].abs() < 1e-6 && c[2].abs() < 1e-6);
        assert_eq!(boost_saturation([0.4, 0.4, 0.4], 1.25), [0.4, 0.4, 0.4]);
    }

    #[test]
    fn smoother_starts_at_target_then_eases() {
        let settings = Settings::default();
        let mut s = ColorSmoother::new();
        assert_eq!(s.step(100, &settings), None);
        s.set_target([1.0, 1.0, 1.0]);
        assert_eq!(s.step(100, &settings), Some([255, 255, 255]));
        assert_eq!(s.step(50, &settings), Some([128, 128, 128]));
        s.set_target([0.0, 0.0, 0.0]);
        let first = s.step(100, &settings).unwrap()[0];
        let second = s.step(100, &settings).unwrap()[0];
        assert!(first < 255 && first > 0 && second < first);
    }

    #[test]
    fn settings_change_the_result() {
        let content = |_: usize, _: usize| [60, 40, 30];
        let data = frame(W, H, W * 4, content);
        let view = FrameView::new(&data, W, H);
        let base = Analyzer::default().analyze(&view, &Settings::default());
        let lifted = Analyzer::default().analyze(
            &view,
            &Settings { min_brightness: 0.5, ..Settings::default() },
        );
        assert!(max3(lifted) > max3(base));
        // A higher black level turns the dim frame into a black screen.
        let black = Analyzer::default().analyze(&view, &Settings { black_level: 60, ..Settings::default() });
        assert_eq!(black, [0.0; 3]);
    }

    #[test]
    fn settings_are_sanitized() {
        let s = Settings {
            saturation: 9.0,
            color_sensitivity: f32::NAN,
            min_brightness: -1.0,
            shadow_lift: 2.0,
            reaction_speed: 0.0,
            color_stability: f32::INFINITY,
            black_level: 255,
        }
        .sanitized();
        assert_eq!(s.saturation, 2.5);
        assert_eq!(s.color_sensitivity, Settings::default().color_sensitivity);
        assert_eq!(s.min_brightness, 0.0);
        assert_eq!(s.shadow_lift, 1.0);
        assert_eq!(s.reaction_speed, 0.05);
        assert_eq!(s.color_stability, Settings::default().color_stability);
        assert_eq!(s.black_level, 60);
    }

    #[test]
    fn settings_fill_missing_fields_with_defaults() {
        let s: Settings = serde_json::from_str(r#"{"saturation": 2.0}"#).unwrap();
        assert_eq!(s, Settings { saturation: 2.0, ..Settings::default() });
    }

    fn analyze_regions(regions: &[Region], f: impl Fn(usize, usize) -> [u8; 3]) -> Vec<[u8; 3]> {
        let data = frame(W, H, W * 4, f);
        let view = FrameView::new(&data, W, H);
        let colors = Analyzer::default().analyze_regions(&view, &Settings::default(), regions);
        colors.into_iter().map(to_u8).collect()
    }

    #[test]
    fn regions_take_the_color_of_their_part_of_the_picture() {
        let left = Region { x0: 0.0, y0: 0.0, x1: 0.3, y1: 1.0 };
        let right = Region { x0: 0.7, y0: 0.0, x1: 1.0, y1: 1.0 };
        let colors = analyze_regions(&[left, right, Region::FULL], |x, _| {
            if x < W / 2 { [200, 20, 20] } else { [20, 20, 200] }
        });
        assert!(colors[0][0] > 150 && colors[0][2] < 60, "left is red: {:?}", colors[0]);
        assert!(colors[1][2] > 150 && colors[1][0] < 60, "right is blue: {:?}", colors[1]);
    }

    #[test]
    fn regions_are_placed_inside_black_bars() {
        // Letterbox: 12 black rows at top and bottom, red picture top half, green bottom half.
        let top = Region { x0: 0.0, y0: 0.0, x1: 1.0, y1: 0.1 };
        let colors = analyze_regions(&[top], |_, y| match y {
            y if y < 12 || y >= H - 12 => [0, 0, 0],
            y if y < H / 2 => [200, 20, 20],
            _ => [20, 200, 20],
        });
        assert!(colors[0][0] > 150, "top region sees the picture, not the bar: {:?}", colors[0]);
    }

    #[test]
    fn degenerate_regions_still_cover_a_cell() {
        let point = Region { x0: 0.5, y0: 0.5, x1: 0.5, y1: 0.5 };
        let outside = Region { x0: 1.5, y0: -1.0, x1: 2.0, y1: -0.5 };
        let colors = analyze_regions(&[point, outside], |_, _| [200, 20, 20]);
        assert!(colors.iter().all(|c| c[0] > 150), "{colors:?}");
    }
}
