use std::f32::consts::PI;
use crate::eq_presets::band_gain_to_db;
use crate::types::{EQ_BAND_COUNT, LoudnessMode};

pub const SPEED_MIN: f32 = 0.5;
pub const SPEED_MAX: f32 = 2.0;
pub const PITCH_SEMITONES_MIN: f32 = -12.0;
pub const PITCH_SEMITONES_MAX: f32 = 12.0;

#[inline]
fn clamp_finite(value: f32, min: f32, max: f32) -> f32 {
    if !value.is_finite() { min } else { value.clamp(min, max) }
}

#[inline]
fn norm_zero(v: f32) -> f32 {
    if v == 0.0 { 0.0 } else { v }
}

#[inline]
pub fn compute_equal_power_gains(t01: f32) -> (f32, f32) {
    let t = clamp_finite(t01, 0.0, 1.0);
    let angle = t * (PI * 0.5);
    (angle.cos(), angle.sin())
}

#[inline]
pub fn is_eq_flat(bands: &[f32; EQ_BAND_COUNT]) -> bool {
    bands.iter().all(|&g| g.abs() < 0.05)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct EqHeadroom {
    pub pre_amp_db: f32,
    pub pre_amp_linear: f32,
}

pub fn compute_eq_headroom_db(bands: &[f32; EQ_BAND_COUNT]) -> EqHeadroom {
    let mut max_boost = 0.0f32;
    for &g in bands {
        let db = band_gain_to_db(g);
        if db > max_boost {
            max_boost = db;
        }
    }
    let pre_amp_db = norm_zero(if max_boost > 0.0 { -max_boost.min(12.0) } else { 0.0 });
    let pre_amp_linear = 10.0f32.powf(pre_amp_db / 20.0);
    EqHeadroom { pre_amp_db, pre_amp_linear }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LoudnessGain {
    pub gain_db: f32,
    pub gain_linear: f32,
}

pub fn compute_loudness_gain(
    loudness_db: Option<f32>,
    enabled: bool,
    mode: LoudnessMode,
) -> LoudnessGain {
    if !enabled {
        return LoudnessGain { gain_db: 0.0, gain_linear: 1.0 };
    }
    let target_lufs = match mode {
        LoudnessMode::Quiet => -18.0,
        LoudnessMode::Normal => -14.0,
        LoudnessMode::Loud => -11.0,
    };
    let measured = loudness_db.filter(|v| v.is_finite()).unwrap_or(0.0);
    let delta_db = target_lufs + 14.0 - measured;
    let gain_db = norm_zero(clamp_finite(delta_db, -12.0, 6.0));
    let gain_linear = 10.0f32.powf(gain_db / 20.0);
    LoudnessGain { gain_db, gain_linear }
}

#[inline]
pub fn volume_to_perceptual_gain(volume: f32) -> f32 {
    let clamped = clamp_finite(volume, 0.0, 150.0);
    if clamped <= 0.0 {
        return 0.0;
    }
    if clamped <= 100.0 {
        let norm = clamped / 100.0;
        norm * norm
    } else {
        1.0 + ((clamped - 100.0) / 50.0) * 0.585
    }
}

pub fn volume_to_db(volume: f32) -> f32 {
    let gain = volume_to_perceptual_gain(volume);
    if gain <= 0.0 {
        f32::NEG_INFINITY
    } else {
        (20.0 * gain.log10() * 10.0).round() / 10.0
    }
}

pub fn clamp_speed(speed: f32) -> f32 {
    if !speed.is_finite() {
        return 1.0;
    }
    (speed.clamp(SPEED_MIN, SPEED_MAX) * 100.0).round() / 100.0
}

pub fn clamp_pitch_semitones(semitones: f32) -> f32 {
    if !semitones.is_finite() {
        return 0.0;
    }
    norm_zero((semitones.clamp(PITCH_SEMITONES_MIN, PITCH_SEMITONES_MAX) * 10.0).round() / 10.0)
}

pub fn speed_to_semitones(speed: f32) -> f32 {
    clamp_pitch_semitones(12.0 * clamp_finite(speed, SPEED_MIN, SPEED_MAX).log2())
}

pub fn semitones_to_speed(semitones: f32) -> f32 {
    let safe = clamp_finite(semitones, PITCH_SEMITONES_MIN, PITCH_SEMITONES_MAX);
    clamp_finite(2.0f32.powf(safe / 12.0), SPEED_MIN, SPEED_MAX)
}

pub fn should_bypass_pitch_shifter(link_speed_to_pitch: bool, pitch_semitones: f32) -> bool {
    link_speed_to_pitch || pitch_semitones.abs() < 0.05
}

/// Exact port of JS `mulberry32` using wrapping u32 arithmetic.
pub struct Mulberry32 {
    state: u32,
}

impl Mulberry32 {
    pub fn new(seed: u32) -> Self {
        Self { state: seed }
    }

    #[inline]
    pub fn next_f32(&mut self) -> f32 {
        self.state = self.state.wrapping_add(0x6d2b_79f5);
        let mut t = (self.state ^ (self.state >> 15)).wrapping_mul(1 | self.state);
        t = (t.wrapping_add((t ^ (t >> 7)).wrapping_mul(61 | t))) ^ t;
        ((t ^ (t >> 14)) as f64 / 4_294_967_296.0) as f32
    }
}

#[derive(Debug, Clone)]
pub struct RoomImpulseResponse {
    pub left: Vec<f32>,
    pub right: Vec<f32>,
    pub length: usize,
    pub sample_rate: u32,
}

/// Deterministic 2.1 s stereo synthetic room IR matching `audioDsp.ts`:
/// 12 ms pre-delay, 8 ms attack, exponential decay 2.6, 6.5 kHz one-pole low-pass damping.
pub fn generate_room_impulse_response(
    sample_rate: u32,
    duration_sec: f32,
    decay: f32,
) -> RoomImpulseResponse {
    let sr = if sample_rate >= 8_000 { sample_rate } else { 48_000 };
    let dur = clamp_finite(duration_sec, 0.25, 6.0);
    let length = ((sr as f32 * dur).round() as usize).max(128);
    let mut left = vec![0.0f32; length];
    let mut right = vec![0.0f32; length];

    let pre_delay = ((sr as f32 * 0.012).round() as usize).min(length - 1);
    let attack = ((sr as f32 * 0.008).round() as usize).max(1);
    let mut rand_l = Mulberry32::new(0x51a7_b001);
    let mut rand_r = Mulberry32::new(0x9e37_79b9);

    let lp_alpha = 1.0 - (-2.0 * PI * 6500.0 / sr as f32).exp();
    let mut prev_l = 0.0f32;
    let mut prev_r = 0.0f32;
    let tail_len = (length - pre_delay).max(1) as f32;

    for i in pre_delay..length {
        let rel = i - pre_delay;
        let t = rel as f32 / tail_len;
        let attack_env = if rel < attack { rel as f32 / attack as f32 } else { 1.0 };
        let decay_env = (1.0 - t).powf(decay) * attack_env;

        let raw_l = (rand_l.next_f32() * 2.0 - 1.0) * decay_env;
        let raw_r = (rand_r.next_f32() * 2.0 - 1.0) * decay_env;

        prev_l += lp_alpha * (raw_l - prev_l);
        prev_r += lp_alpha * (raw_r - prev_r);

        left[i] = prev_l * 0.65;
        right[i] = prev_r * 0.65;
    }

    // Normalize RMS energy similar to Web Audio ConvolverNode(normalize: true)
    let mut energy = 0.0f64;
    for i in 0..length {
        energy += (left[i] as f64) * (left[i] as f64) + (right[i] as f64) * (right[i] as f64);
    }
    let scale = if energy > 1e-12 {
        (0.5 * (length as f64 / energy).sqrt()).min(1.0) as f32
    } else {
        1.0
    };
    for i in 0..length {
        left[i] *= scale;
        right[i] *= scale;
    }

    RoomImpulseResponse { left, right, length, sample_rate: sr }
}
