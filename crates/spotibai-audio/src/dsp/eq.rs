use std::f32::consts::PI;
use spotibai_core::{
    band_gain_to_db, compute_eq_headroom_db, is_eq_flat, EQ_BAND_COUNT, EQ_BAND_FREQUENCIES_HZ,
};

pub const EQ_LANES: usize = 16; // 15 active bands + 1 identity lane for AVX2/SSE SIMD alignment

#[derive(Debug, Clone, Copy)]
struct BiquadCoeffs {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
}

impl Default for BiquadCoeffs {
    fn default() -> Self {
        Self { b0: 1.0, b1: 0.0, b2: 0.0, a1: 0.0, a2: 0.0 }
    }
}

fn calc_biquad(band_idx: usize, sample_rate: f32, gain_db: f32) -> BiquadCoeffs {
    if gain_db.abs() < 0.01 {
        return BiquadCoeffs::default();
    }
    let freq = EQ_BAND_FREQUENCIES_HZ[band_idx].min(sample_rate * 0.45);
    let a = 10.0f32.powf(gain_db / 40.0);
    let w0 = 2.0 * PI * freq / sample_rate;
    let cos_w0 = w0.cos();
    let sin_w0 = w0.sin();

    let (b0, b1, b2, a0, a1, a2) = if band_idx == 0 {
        // Low-shelf (S = 1.0)
        let sqrt_a = a.sqrt();
        let alpha = sin_w0 * 0.5 * 2.0f32.sqrt();
        let two_sq_alpha = 2.0 * sqrt_a * alpha;
        (
            a * ((a + 1.0) - (a - 1.0) * cos_w0 + two_sq_alpha),
            2.0 * a * ((a - 1.0) - (a + 1.0) * cos_w0),
            a * ((a + 1.0) - (a - 1.0) * cos_w0 - two_sq_alpha),
            (a + 1.0) + (a - 1.0) * cos_w0 + two_sq_alpha,
            -2.0 * ((a - 1.0) + (a + 1.0) * cos_w0),
            (a + 1.0) + (a - 1.0) * cos_w0 - two_sq_alpha,
        )
    } else if band_idx == EQ_BAND_COUNT - 1 {
        // High-shelf (S = 1.0)
        let sqrt_a = a.sqrt();
        let alpha = sin_w0 * 0.5 * 2.0f32.sqrt();
        let two_sq_alpha = 2.0 * sqrt_a * alpha;
        (
            a * ((a + 1.0) + (a - 1.0) * cos_w0 + two_sq_alpha),
            -2.0 * a * ((a - 1.0) + (a + 1.0) * cos_w0),
            a * ((a + 1.0) + (a - 1.0) * cos_w0 - two_sq_alpha),
            (a + 1.0) - (a - 1.0) * cos_w0 + two_sq_alpha,
            2.0 * ((a - 1.0) - (a + 1.0) * cos_w0),
            (a + 1.0) - (a - 1.0) * cos_w0 - two_sq_alpha,
        )
    } else {
        // Peaking EQ (Q = 1.4)
        let q = 1.4f32;
        let alpha = sin_w0 / (2.0 * q);
        (
            1.0 + alpha * a,
            -2.0 * cos_w0,
            1.0 - alpha * a,
            1.0 + alpha / a,
            -2.0 * cos_w0,
            1.0 - alpha / a,
        )
    };

    let inv_a0 = 1.0 / a0;
    BiquadCoeffs {
        b0: b0 * inv_a0,
        b1: b1 * inv_a0,
        b2: b2 * inv_a0,
        a1: a1 * inv_a0,
        a2: a2 * inv_a0,
    }
}

/// 15-band stereo biquad EQ with:
/// - automatic anti-clipping headroom pre-amp (60 ms ramp)
/// - pop-free gain ramping (45 ms ramp)
/// - hard zero-cost bypass when all `|gain| < 0.05`
/// - Phase 1 scalar DF2T & SoA layout ready for Phase 2.1 AVX2/SSE4.2 SIMD
pub struct GraphicEq15 {
    sample_rate: f32,
    target_gains: [f32; EQ_BAND_COUNT],
    current_gains: [f32; EQ_BAND_COUNT],
    target_preamp: f32,
    current_preamp: f32,
    coeffs: [BiquadCoeffs; EQ_BAND_COUNT],
    z1_l: [f32; EQ_BAND_COUNT],
    z2_l: [f32; EQ_BAND_COUNT],
    z1_r: [f32; EQ_BAND_COUNT],
    z2_r: [f32; EQ_BAND_COUNT],
    gain_ramp_coeff: f32,
    preamp_ramp_coeff: f32,
    recalc_countdown: u32,
    bypassed: bool,
}

impl GraphicEq15 {
    pub fn new(sample_rate: f32) -> Self {
        let sr = sample_rate.max(8000.0);
        Self {
            sample_rate: sr,
            target_gains: [0.0; EQ_BAND_COUNT],
            current_gains: [0.0; EQ_BAND_COUNT],
            target_preamp: 1.0,
            current_preamp: 1.0,
            coeffs: [BiquadCoeffs::default(); EQ_BAND_COUNT],
            z1_l: [0.0; EQ_BAND_COUNT],
            z2_l: [0.0; EQ_BAND_COUNT],
            z1_r: [0.0; EQ_BAND_COUNT],
            z2_r: [0.0; EQ_BAND_COUNT],
            gain_ramp_coeff: 1.0 - (-1.0 / (0.045 * sr)).exp(),
            preamp_ramp_coeff: 1.0 - (-1.0 / (0.060 * sr)).exp(),
            recalc_countdown: 0,
            bypassed: true,
        }
    }

    pub fn set_bands(&mut self, bands: &[f32; EQ_BAND_COUNT]) {
        self.target_gains = *bands;
        self.target_preamp = compute_eq_headroom_db(bands).pre_amp_linear;
        self.bypassed = is_eq_flat(bands) && is_eq_flat(&self.current_gains);
        if self.bypassed {
            self.current_gains = [0.0; EQ_BAND_COUNT];
            self.current_preamp = 1.0;
            self.target_preamp = 1.0;
            self.reset_state();
        }
    }

    pub fn set_bands_immediate(&mut self, bands: &[f32; EQ_BAND_COUNT]) {
        self.target_gains = *bands;
        self.current_gains = *bands;
        let pre = compute_eq_headroom_db(bands).pre_amp_linear;
        self.target_preamp = pre;
        self.current_preamp = pre;
        self.bypassed = is_eq_flat(bands);
        for i in 0..EQ_BAND_COUNT {
            self.coeffs[i] = calc_biquad(i, self.sample_rate, band_gain_to_db(bands[i]));
        }
        if self.bypassed {
            self.reset_state();
        }
    }

    pub fn reset_state(&mut self) {
        self.z1_l = [0.0; EQ_BAND_COUNT];
        self.z2_l = [0.0; EQ_BAND_COUNT];
        self.z1_r = [0.0; EQ_BAND_COUNT];
        self.z2_r = [0.0; EQ_BAND_COUNT];
    }

    #[inline]
    pub fn is_bypassed(&self) -> bool {
        self.bypassed
    }

    pub fn process_buffer(&mut self, interleaved_stereo: &mut [f32]) {
        if self.bypassed {
            return;
        }
        let frames = interleaved_stereo.len() / 2;
        for f in 0..frames {
            if self.recalc_countdown == 0 {
                self.recalc_countdown = 32; // Update biquad coeffs every 32 frames (~0.66 ms @ 48 kHz)
                let mut settled = true;
                let step = (self.gain_ramp_coeff * 32.0).min(1.0);
                for i in 0..EQ_BAND_COUNT {
                    let diff = self.target_gains[i] - self.current_gains[i];
                    if diff.abs() > 0.0005 {
                        self.current_gains[i] += diff * step;
                        settled = false;
                    } else {
                        self.current_gains[i] = self.target_gains[i];
                    }
                    self.coeffs[i] = calc_biquad(i, self.sample_rate, band_gain_to_db(self.current_gains[i]));
                }
                if settled && is_eq_flat(&self.target_gains) {
                    self.bypassed = true;
                    self.current_preamp = 1.0;
                    self.reset_state();
                    return;
                }
            } else {
                self.recalc_countdown -= 1;
            }

            self.current_preamp += (self.target_preamp - self.current_preamp) * self.preamp_ramp_coeff;
            let mut l = interleaved_stereo[f * 2] * self.current_preamp;
            let mut r = interleaved_stereo[f * 2 + 1] * self.current_preamp;

            for i in 0..EQ_BAND_COUNT {
                let c = self.coeffs[i];
                let out_l = c.b0 * l + self.z1_l[i];
                self.z1_l[i] = c.b1 * l - c.a1 * out_l + self.z2_l[i];
                self.z2_l[i] = c.b2 * l - c.a2 * out_l;
                l = out_l;

                let out_r = c.b0 * r + self.z1_r[i];
                self.z1_r[i] = c.b1 * r - c.a1 * out_r + self.z2_r[i];
                self.z2_r[i] = c.b2 * r - c.a2 * out_r;
                r = out_r;
            }

            interleaved_stereo[f * 2] = l;
            interleaved_stereo[f * 2 + 1] = r;
        }
    }
}
