use std::f32::consts::TAU;

const BUF_SIZE: usize = 8192;
const BUF_MASK: usize = BUF_SIZE - 1;
const WINDOW_SIZE: f32 = 2400.0; // 50 ms @ 48 kHz
const BASE_DELAY: f32 = 64.0;

#[inline]
fn hermite4(y0: f32, y1: f32, y2: f32, y3: f32, frac: f32) -> f32 {
    let c0 = y1;
    let c1 = 0.5 * (y2 - y0);
    let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    ((c3 * frac + c2) * frac + c1) * frac + c0
}

/// Exact port of `SpotibaiPitchShifterProcessor` (`pitchShifterWorklet.ts`):
/// Dual-window Hann-modulated 4-point cubic Hermite delay pitch shifter
/// with zero-latency true bypass when `|smoothed_ratio - 1.0| < 0.0005`.
pub struct HannHermitePitchShifter {
    buf_l: Box<[f32; BUF_SIZE]>,
    buf_r: Box<[f32; BUF_SIZE]>,
    write_pos: usize,
    phase: f32,
    target_ratio: f32,
    smoothed_ratio: f32,
}

impl Default for HannHermitePitchShifter {
    fn default() -> Self {
        Self::new()
    }
}

impl HannHermitePitchShifter {
    pub fn new() -> Self {
        Self {
            buf_l: Box::new([0.0; BUF_SIZE]),
            buf_r: Box::new([0.0; BUF_SIZE]),
            write_pos: 0,
            phase: 0.0,
            target_ratio: 1.0,
            smoothed_ratio: 1.0,
        }
    }

    pub fn set_pitch_ratio(&mut self, ratio: f32) {
        self.target_ratio = ratio.clamp(0.5, 2.0);
    }

    pub fn reset(&mut self) {
        self.buf_l.fill(0.0);
        self.buf_r.fill(0.0);
        self.write_pos = 0;
        self.phase = 0.0;
        self.smoothed_ratio = self.target_ratio;
    }

    #[inline]
    fn read_tap(buf: &[f32; BUF_SIZE], write_pos: usize, delay: f32) -> f32 {
        let read_pos = write_pos as f32 - delay;
        let idx1 = read_pos.floor() as isize;
        let frac = read_pos - idx1 as f32;
        let i0 = (idx1 - 1).rem_euclid(BUF_SIZE as isize) as usize;
        let i1 = idx1.rem_euclid(BUF_SIZE as isize) as usize;
        let i2 = (idx1 + 1).rem_euclid(BUF_SIZE as isize) as usize;
        let i3 = (idx1 + 2).rem_euclid(BUF_SIZE as isize) as usize;
        hermite4(buf[i0], buf[i1], buf[i2], buf[i3], frac)
    }

    pub fn process_buffer(&mut self, interleaved_stereo: &mut [f32]) {
        let frames = interleaved_stereo.len() / 2;
        // Smooth ratio per block (matches AudioWorklet render quantum)
        let diff = self.target_ratio - self.smoothed_ratio;
        if diff.abs() < 0.0002 {
            self.smoothed_ratio = self.target_ratio;
        } else {
            self.smoothed_ratio += diff * 0.25;
        }

        let bypass = (self.smoothed_ratio - 1.0).abs() < 0.0005;
        let phase_inc = (1.0 - self.smoothed_ratio) / WINDOW_SIZE;

        for f in 0..frames {
            let in_l = interleaved_stereo[f * 2];
            let in_r = interleaved_stereo[f * 2 + 1];

            let wp = self.write_pos;
            self.buf_l[wp] = in_l;
            self.buf_r[wp] = in_r;

            if !bypass {
                let ph1 = self.phase;
                let ph2 = (ph1 + 0.5).rem_euclid(1.0);
                let d1 = ph1 * WINDOW_SIZE + BASE_DELAY;
                let d2 = ph2 * WINDOW_SIZE + BASE_DELAY;
                let w1 = 0.5 * (1.0 - (TAU * ph1).cos());
                let w2 = 1.0 - w1;

                let out_l = Self::read_tap(&self.buf_l, wp, d1) * w1
                    + Self::read_tap(&self.buf_l, wp, d2) * w2;
                let out_r = Self::read_tap(&self.buf_r, wp, d1) * w1
                    + Self::read_tap(&self.buf_r, wp, d2) * w2;

                interleaved_stereo[f * 2] = out_l;
                interleaved_stereo[f * 2 + 1] = out_r;

                self.phase = (ph1 + phase_inc).rem_euclid(1.0);
            }

            self.write_pos = (wp + 1) & BUF_MASK;
        }
    }
}
