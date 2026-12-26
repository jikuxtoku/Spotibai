pub mod eq;
pub mod fx_extra;
pub mod limiter;
pub mod pitch_shifter;
pub mod reverb;

pub use eq::GraphicEq15;
pub use fx_extra::ExtraFilterFx;
pub use limiter::SoftKneeLimiter;
pub use pitch_shifter::HannHermitePitchShifter;
pub use reverb::{PartitionedReverb, ReverbEngine};

use spotibai_core::{volume_to_perceptual_gain, EQ_BAND_COUNT};

pub const CANONICAL_SAMPLE_RATE: u32 = 48_000;

/// Full real-time 48 kHz `f32` stereo DSP chain:
/// Speed/Pitch (Hermite) -> Extra FX (`8d`/`karaoke`) -> 15-Band EQ (+auto headroom)
/// -> Room Reverb (partitioned FFT) -> Master Perceptual Volume -> Soft-Knee Limiter
/// -> Peak/RMS Amplitude Tap.
pub struct DspChain {
    pub pitch_shifter: HannHermitePitchShifter,
    pub extra_fx: ExtraFilterFx,
    pub eq: GraphicEq15,
    pub reverb: PartitionedReverb,
    pub limiter: SoftKneeLimiter,
    target_volume_gain: f32,
    current_volume_gain: f32,
    vol_ramp_coeff: f32,
    mute_gain: f32,
    target_mute_gain: f32,
    mute_ramp_coeff: f32,
    declick_gain: f32,
    declick_target: f32,
    declick_coeff: f32,
}

impl DspChain {
    pub fn new(sample_rate: u32) -> Self {
        let sr = sample_rate.max(8000) as f32;
        let def_vol = volume_to_perceptual_gain(80.0);
        Self {
            pitch_shifter: HannHermitePitchShifter::new(),
            extra_fx: ExtraFilterFx::new(sr),
            eq: GraphicEq15::new(sr),
            reverb: PartitionedReverb::new(sample_rate),
            limiter: SoftKneeLimiter::new(sr),
            target_volume_gain: def_vol,
            current_volume_gain: def_vol,
            vol_ramp_coeff: 1.0 - (-1.0 / (0.040 * sr)).exp(),
            mute_gain: 1.0,
            target_mute_gain: 1.0,
            mute_ramp_coeff: 1.0 - (-1.0 / (0.018 * sr)).exp(),
            declick_gain: 1.0,
            declick_target: 1.0,
            declick_coeff: 1.0 - (-1.0 / (0.006 * sr)).exp(),
        }
    }

    pub fn set_volume(&mut self, ui_volume: f32, immediate: bool) {
        let g = volume_to_perceptual_gain(ui_volume);
        self.target_volume_gain = g;
        if immediate {
            self.current_volume_gain = g;
        }
    }

    pub fn set_eq(&mut self, bands: &[f32; EQ_BAND_COUNT]) {
        self.eq.set_bands(bands);
    }

    pub fn set_paused_fade(&mut self, paused: bool) {
        self.target_mute_gain = if paused { 0.0 } else { 1.0 };
    }

    pub fn trigger_seek_declick(&mut self) {
        self.declick_gain = 0.001;
        self.declick_target = 1.0;
    }

    /// Processes interleaved stereo `f32` frames in place. Returns RMS amplitude `[0.0, 1.0]`.
    pub fn process_in_place(&mut self, stereo: &mut [f32]) -> f32 {
        self.pitch_shifter.process_buffer(stereo);
        self.extra_fx.process_buffer(stereo);
        self.eq.process_buffer(stereo);
        self.reverb.process_buffer(stereo);

        let frames = stereo.len() / 2;
        let mut sum_sq = 0.0f32;
        for f in 0..frames {
            self.current_volume_gain +=
                (self.target_volume_gain - self.current_volume_gain) * self.vol_ramp_coeff;
            self.mute_gain += (self.target_mute_gain - self.mute_gain) * self.mute_ramp_coeff;
            self.declick_gain += (self.declick_target - self.declick_gain) * self.declick_coeff;

            let g = self.current_volume_gain * self.mute_gain * self.declick_gain;
            let l = stereo[f * 2] * g;
            let r = stereo[f * 2 + 1] * g;
            stereo[f * 2] = l;
            stereo[f * 2 + 1] = r;
        }

        self.limiter.process_buffer(stereo);

        for &s in stereo.iter() {
            sum_sq += s * s;
        }
        if stereo.is_empty() {
            0.0
        } else {
            ((sum_sq / stereo.len() as f32).sqrt() * 2.4).min(1.0)
        }
    }
}
