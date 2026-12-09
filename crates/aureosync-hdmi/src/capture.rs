//! Reads the picture of the capture card through ffmpeg and turns it into LED colors.
//!
//! ffmpeg does the device handling, decoding (MJPEG, YUYV, ...) and scaling, and delivers small
//! raw BGRA frames on stdout. Scaling with area averaging means every grid cell of the analysis
//! sees the mean of its part of the picture.

use std::io::{self, Read};
use std::ops::Range;
use std::process::{Command, Stdio};
use std::thread;
use std::time::Duration;

use aureosync_core::color_analysis::{Analyzer, ColorSmoother, FrameView, Region, Settings};
use tokio::sync::watch;

use crate::config::{Capture, Config};

/// Frame size requested from ffmpeg; matches the analysis grid.
pub const WIDTH: usize = 64;
pub const HEIGHT: usize = 36;
const FRAME_BYTES: usize = WIDTH * HEIGHT * 4;
/// Analysis rate; also the rate colors are sent at.
const FPS: u32 = 15;
/// Delay before restarting ffmpeg after the picture was lost (no signal, unplugged card).
const RESTART_DELAY: Duration = Duration::from_secs(2);

pub fn ffmpeg_args(capture: &Capture) -> Vec<String> {
    let mut args: Vec<String> = ["-hide_banner", "-loglevel", "error", "-nostdin"].map(String::from).to_vec();
    match &capture.ffmpeg_input {
        Some(input) => args.extend(input.iter().cloned()),
        None => {
            args.extend(["-f", "v4l2"].map(String::from));
            if let Some(format) = &capture.format {
                args.extend(["-input_format".to_owned(), format.clone()]);
            }
            if let Some(size) = &capture.size {
                args.extend(["-video_size".to_owned(), size.clone()]);
            }
            args.extend(["-i".to_owned(), capture.device.clone()]);
        }
    }
    args.extend([
        "-an".to_owned(),
        "-vf".to_owned(),
        format!("fps={FPS},scale={WIDTH}:{HEIGHT}:flags=area"),
        "-pix_fmt".to_owned(),
        "bgra".to_owned(),
        "-f".to_owned(),
        "rawvideo".to_owned(),
        "pipe:1".to_owned(),
    ]);
    args
}

/// Checks that ffmpeg can be started, so a missing install is reported right away.
pub fn check_ffmpeg() -> Result<(), String> {
    match Command::new("ffmpeg").arg("-version").stdout(Stdio::null()).status() {
        Ok(status) if status.success() => Ok(()),
        Ok(status) => Err(format!("ffmpeg -version failed ({status})")),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            Err("ffmpeg is not installed. Install it with `sudo apt install ffmpeg`.".to_owned())
        }
        Err(e) => Err(format!("Cannot start ffmpeg: {e}")),
    }
}

/// Turns frames into zone colors for every light.
pub struct Pipeline {
    analyzer: Analyzer,
    settings: Settings,
    brightness: u8,
    regions: Vec<Region>,
    /// Zones of each light, as a range of `regions`.
    lights: Vec<Range<usize>>,
    smoothers: Vec<ColorSmoother>,
}

impl Pipeline {
    /// `zones` holds the picture regions of each light.
    pub fn new(settings: Settings, brightness: u8, zones: Vec<Vec<Region>>) -> Self {
        let mut regions = Vec::new();
        let mut lights = Vec::new();
        for light in zones {
            let start = regions.len();
            regions.extend(light);
            lights.push(start..regions.len());
        }
        let smoothers = regions.iter().map(|_| ColorSmoother::new()).collect();
        Self { analyzer: Analyzer::default(), settings, brightness, regions, lights, smoothers }
    }

    /// Analyzes one BGRA frame of [`WIDTH`] × [`HEIGHT`] and returns the colors of each light.
    pub fn push(&mut self, frame: &[u8]) -> Vec<Vec<[u8; 3]>> {
        let view = FrameView::with_stride(frame, WIDTH, HEIGHT, WIDTH * 4);
        let targets = self.analyzer.analyze_regions(&view, &self.settings, &self.regions);
        let colors: Vec<[u8; 3]> = self
            .smoothers
            .iter_mut()
            .zip(targets)
            .map(|(smoother, target)| {
                smoother.set_target(target);
                smoother.step(self.brightness, &self.settings).unwrap_or_default()
            })
            .collect();
        self.lights.iter().map(|range| colors[range.clone()].to_vec()).collect()
    }

    /// Forgets the history, e.g. after the signal was lost.
    pub fn reset(&mut self) {
        self.analyzer = Analyzer::default();
        self.smoothers.iter_mut().for_each(|s| *s = ColorSmoother::new());
    }

    /// All lights dark.
    pub fn black(&self) -> Vec<Vec<[u8; 3]>> {
        self.lights.iter().map(|range| vec![[0; 3]; range.len()]).collect()
    }
}

/// Reads frames until the stream ends and hands the colors of each frame to `on_colors`.
/// Returns the number of frames read.
pub fn pump(
    mut reader: impl Read,
    pipeline: &mut Pipeline,
    mut on_colors: impl FnMut(Vec<Vec<[u8; 3]>>),
) -> io::Result<u64> {
    let mut frame = vec![0; FRAME_BYTES];
    let mut frames = 0;
    loop {
        match reader.read_exact(&mut frame) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(frames),
            Err(e) => return Err(e),
        }
        frames += 1;
        on_colors(pipeline.push(&frame));
    }
}

/// Runs ffmpeg and the analysis until all receivers are gone, restarting ffmpeg whenever the
/// picture is lost. Each light gets its colors on its own channel.
pub fn run(config: &Config, mut pipeline: Pipeline, outputs: Vec<watch::Sender<Vec<[u8; 3]>>>) {
    let args = ffmpeg_args(&config.capture);
    let publish = |colors: Vec<Vec<[u8; 3]>>| {
        for (output, zones) in outputs.iter().zip(colors) {
            output.send_if_modified(|current| {
                let changed = *current != zones;
                *current = zones;
                changed
            });
        }
    };

    loop {
        tracing::debug!("starting ffmpeg {}", args.join(" "));
        let result = Command::new("ffmpeg")
            .args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .and_then(|mut child| {
                let stdout = child.stdout.take().expect("stdout is piped");
                let frames = pump(stdout, &mut pipeline, publish);
                let _ = child.kill();
                let _ = child.wait();
                frames
            });
        if outputs.iter().all(|o| o.is_closed()) {
            return;
        }
        match result {
            Ok(0) => tracing::warn!("no picture from the capture card, retrying"),
            Ok(frames) => tracing::warn!("picture lost after {frames} frames, retrying"),
            Err(e) => tracing::warn!("capture failed: {e}, retrying"),
        }
        // Lights go dark until the picture is back.
        pipeline.reset();
        publish(pipeline.black());
        thread::sleep(RESTART_DELAY);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn solid(rgb: [u8; 3]) -> Vec<u8> {
        [rgb[2], rgb[1], rgb[0], 255].repeat(WIDTH * HEIGHT)
    }

    fn halves(left: [u8; 3], right: [u8; 3]) -> Vec<u8> {
        let mut frame = Vec::with_capacity(FRAME_BYTES);
        for _ in 0..HEIGHT {
            for x in 0..WIDTH {
                let [r, g, b] = if x < WIDTH / 2 { left } else { right };
                frame.extend([b, g, r, 255]);
            }
        }
        frame
    }

    #[test]
    fn default_args_read_the_capture_card() {
        let capture = Capture { format: Some("mjpeg".into()), size: Some("640x480".into()), ..Capture::default() };
        let args = ffmpeg_args(&capture).join(" ");
        assert!(args.contains("-f v4l2 -input_format mjpeg -video_size 640x480 -i /dev/video0"), "{args}");
        assert!(args.ends_with(&format!("scale={WIDTH}:{HEIGHT}:flags=area -pix_fmt bgra -f rawvideo pipe:1")), "{args}");
    }

    #[test]
    fn custom_input_replaces_the_device() {
        let capture = Capture { ffmpeg_input: Some(vec!["-i".into(), "movie.mp4".into()]), ..Capture::default() };
        let args = ffmpeg_args(&capture).join(" ");
        assert!(args.contains("-nostdin -i movie.mp4 -an"), "{args}");
        assert!(!args.contains("v4l2"), "{args}");
    }

    #[test]
    fn each_light_gets_its_part_of_the_picture() {
        let left = Region { x0: 0.0, y0: 0.0, x1: 0.3, y1: 1.0 };
        let right = Region { x0: 0.7, y0: 0.0, x1: 1.0, y1: 1.0 };
        let mut pipeline = Pipeline::new(Settings::default(), 100, vec![vec![left], vec![right, left]]);
        let colors = pipeline.push(&halves([220, 10, 10], [10, 10, 220]));
        assert_eq!(colors.len(), 2);
        assert_eq!(colors[1].len(), 2);
        assert!(colors[0][0][0] > 150 && colors[0][0][2] < 60, "{colors:?}");
        assert!(colors[1][0][2] > 150 && colors[1][0][0] < 60, "{colors:?}");
        assert_eq!(colors[1][1], colors[0][0]);
    }

    #[test]
    fn black_picture_switches_lights_off() {
        let mut pipeline = Pipeline::new(Settings::default(), 100, vec![vec![Region::FULL]]);
        assert_eq!(pipeline.push(&solid([0, 0, 0])), vec![vec![[0, 0, 0]]]);
        assert_eq!(pipeline.black(), vec![vec![[0, 0, 0]]]);
    }

    #[test]
    fn pump_reads_whole_frames_until_the_end() {
        let mut stream = solid([200, 30, 30]);
        stream.extend(solid([30, 30, 200]));
        stream.extend([0u8; 100]); // truncated last frame
        let mut pipeline = Pipeline::new(Settings::default(), 100, vec![vec![Region::FULL]]);
        let mut seen = Vec::new();
        let frames = pump(Cursor::new(stream), &mut pipeline, |c| seen.push(c[0][0])).unwrap();
        assert_eq!(frames, 2);
        assert_eq!(seen.len(), 2);
        assert!(seen[0][0] > seen[0][2], "first frame is red: {seen:?}");
    }
}
