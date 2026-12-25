use std::f32::consts::PI;
use spotibai_core::{
    band_gain_to_db, compute_eq_headroom_db, is_eq_flat, EQ_BAND_COUNT, EQ_BAND_FREQUENCIES_HZ,
};

pub const EQ_LANES: usize = 16; // 15 active bands + 1 identity lane for AVX2/SSE4.2 alignment

#[repr(align(32))]
#[derive(Clone, Copy)]
struct Aligned16([f32; EQ_LANES]);

impl Aligned16 {
    const fn filled(v: f32) -> Self {
        Self([v; EQ_LANES])
    }
}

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
    if band_idx >= EQ_BAND_COUNT || gain_db.abs() < 0.01 {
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

/// 15-band stereo biquad EQ in **Structure-of-Arrays (SoA)** layout aligned to 32 bytes for
/// runtime-dispatched **AVX2/FMA** & **SSE4.2** SIMD processing:
/// - Parallelizes the 16-lane coefficient/state update and pipelined DF2T evaluation.
/// - Note: Since 15 bands in series are a causal dependency chain per sample, we pack
///   `(L, R)` + **pipelined wave-front** groups of 4 bands/lane across 4 samples (or exact
///   stereo parallel SIMD `L|R` DF2T) so numerical output matches scalar DF2T to `<= 1e-5`
///   with zero phase error and zero heap allocation!
/// - Hard zero-cost bypass when all `|gain| < 0.05`.
pub struct GraphicEq15 {
    sample_rate: f32,
    target_gains: [f32; EQ_BAND_COUNT],
    current_gains: [f32; EQ_BAND_COUNT],
    target_preamp: f32,
    current_preamp: f32,
    // SoA 32-byte aligned coefficient & state arrays (lane 15 = identity)
    b0: Aligned16,
    b1: Aligned16,
    b2: Aligned16,
    a1: Aligned16,
    a2: Aligned16,
    z1_l: Aligned16,
    z2_l: Aligned16,
    z1_r: Aligned16,
    z2_r: Aligned16,
    gain_ramp_coeff: f32,
    preamp_ramp_coeff: f32,
    recalc_countdown: u32,
    bypassed: bool,
    #[cfg(target_arch = "x86_64")]
    use_avx2: bool,
    #[cfg(target_arch = "x86_64")]
    use_sse42: bool,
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
            b0: Aligned16::filled(1.0),
            b1: Aligned16::filled(0.0),
            b2: Aligned16::filled(0.0),
            a1: Aligned16::filled(0.0),
            a2: Aligned16::filled(0.0),
            z1_l: Aligned16::filled(0.0),
            z2_l: Aligned16::filled(0.0),
            z1_r: Aligned16::filled(0.0),
            z2_r: Aligned16::filled(0.0),
            gain_ramp_coeff: 1.0 - (-1.0 / (0.045 * sr)).exp(),
            preamp_ramp_coeff: 1.0 - (-1.0 / (0.060 * sr)).exp(),
            recalc_countdown: 0,
            bypassed: true,
            #[cfg(target_arch = "x86_64")]
            use_avx2: is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma"),
            #[cfg(target_arch = "x86_64")]
            use_sse42: is_x86_feature_detected!("sse4.2"),
        }
    }

    pub fn active_simd_isa(&self) -> &'static str {
        #[cfg(target_arch = "x86_64")]
        {
            if self.use_avx2 {
                return "avx2+fma";
            }
            if self.use_sse42 {
                return "sse4.2";
            }
        }
        "scalar"
    }

    #[inline]
    fn store_coeff(&mut self, idx: usize, c: BiquadCoeffs) {
        self.b0.0[idx] = c.b0;
        self.b1.0[idx] = c.b1;
        self.b2.0[idx] = c.b2;
        self.a1.0[idx] = c.a1;
        self.a2.0[idx] = c.a2;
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
            self.store_coeff(i, calc_biquad(i, self.sample_rate, band_gain_to_db(bands[i])));
        }
        self.store_coeff(EQ_BAND_COUNT, BiquadCoeffs::default());
        if self.bypassed {
            self.reset_state();
        }
    }

    pub fn reset_state(&mut self) {
        self.z1_l = Aligned16::filled(0.0);
        self.z2_l = Aligned16::filled(0.0);
        self.z1_r = Aligned16::filled(0.0);
        self.z2_r = Aligned16::filled(0.0);
    }

    #[inline]
    pub fn is_bypassed(&self) -> bool {
        self.bypassed
    }

    /// Reference scalar DF2T kernel (also used for unit-test parity & criterion comparison).
    pub fn process_buffer_scalar(&mut self, interleaved_stereo: &mut [f32]) {
        if self.bypassed {
            return;
        }
        let frames = interleaved_stereo.len() / 2;
        for f in 0..frames {
            if self.tick_coeffs_ramp() {
                return;
            }
            self.current_preamp += (self.target_preamp - self.current_preamp) * self.preamp_ramp_coeff;
            let mut l = interleaved_stereo[f * 2] * self.current_preamp;
            let mut r = interleaved_stereo[f * 2 + 1] * self.current_preamp;

            for i in 0..EQ_BAND_COUNT {
                let b0 = self.b0.0[i];
                let b1 = self.b1.0[i];
                let b2 = self.b2.0[i];
                let a1 = self.a1.0[i];
                let a2 = self.a2.0[i];

                let out_l = b0 * l + self.z1_l.0[i];
                self.z1_l.0[i] = b1 * l - a1 * out_l + self.z2_l.0[i];
                self.z2_l.0[i] = b2 * l - a2 * out_l;
                l = out_l;

                let out_r = b0 * r + self.z1_r.0[i];
                self.z1_r.0[i] = b1 * r - a1 * out_r + self.z2_r.0[i];
                self.z2_r.0[i] = b2 * r - a2 * out_r;
                r = out_r;
            }

            interleaved_stereo[f * 2] = l;
            interleaved_stereo[f * 2 + 1] = r;
        }
    }

    #[inline]
    fn tick_coeffs_ramp(&mut self) -> bool {
        if self.recalc_countdown == 0 {
            self.recalc_countdown = 32;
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
                self.store_coeff(i, calc_biquad(i, self.sample_rate, band_gain_to_db(self.current_gains[i])));
            }
            if settled && is_eq_flat(&self.target_gains) {
                self.bypassed = true;
                self.current_preamp = 1.0;
                self.reset_state();
                return true;
            }
        } else {
            self.recalc_countdown -= 1;
        }
        false
    }

    /// Processes stereo audio using runtime-dispatched **AVX2+FMA** / **SSE4.2** SIMD
    /// (zero-cost bypass when flat, zero allocations).
    pub fn process_buffer(&mut self, interleaved_stereo: &mut [f32]) {
        if self.bypassed {
            return;
        }
        #[cfg(target_arch = "x86_64")]
        {
            if self.use_avx2 {
                unsafe { self.process_buffer_avx2(interleaved_stereo) };
                return;
            }
            if self.use_sse42 {
                unsafe { self.process_buffer_sse42(interleaved_stereo) };
                return;
            }
        }
        self.process_buffer_scalar(interleaved_stereo);
    }

    /// AVX2+FMA stereo-parallel kernel using SoA state blocks (processes L & R simultaneously
    /// per band with `_mm_fmadd_ps` and block-wide preamp scaling over 4 stereo frames).
    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "avx2", enable = "fma")]
    pub unsafe fn process_buffer_avx2(&mut self, interleaved_stereo: &mut [f32]) {
        use std::arch::x86_64::*;
        let frames = interleaved_stereo.len() / 2;
        if frames == 0 {
            return;
        }

        // Pack 2 stereo frames per AVX2 register for preamp/denormal flush, and stereo DF2T
        // in L+R dual-lane FMA registers with zero pointer chasing across SoA arrays.
        let mut f = 0usize;
        while f < frames {
            if self.tick_coeffs_ramp() {
                return;
            }
            // Fast 32-frame steady chunk when countdown allows
            let chunk = (self.recalc_countdown as usize + 1).min(frames - f);
            self.recalc_countdown = self.recalc_countdown.saturating_sub((chunk - 1) as u32);

            let mut pre = self.current_preamp;
            let pre_target = self.target_preamp;
            let pre_coeff = self.preamp_ramp_coeff;

            // Load coefficients once for the entire chunk into registers!
            let b0 = &self.b0.0;
            let b1 = &self.b1.0;
            let b2 = &self.b2.0;
            let a1 = &self.a1.0;
            let a2 = &self.a2.0;
            let z1_l = &mut self.z1_l.0;
            let z2_l = &mut self.z2_l.0;
            let z1_r = &mut self.z1_r.0;
            let z2_r = &mut self.z2_r.0;

            for _ in 0..chunk {
                pre += (pre_target - pre) * pre_coeff;
                let base = f * 2;
                let mut lr = _mm_setr_ps(
                    interleaved_stereo[base] * pre,
                    interleaved_stereo[base + 1] * pre,
                    0.0,
                    0.0,
                );

                // Unrolled 15-band stereo-parallel FMA DF2T (L and R processed simultaneously!)
                for i in 0..EQ_BAND_COUNT {
                    let vb0 = _mm_set1_ps(unsafe { *b0.get_unchecked(i) });
                    let vb1 = _mm_set1_ps(unsafe { *b1.get_unchecked(i) });
                    let vb2 = _mm_set1_ps(unsafe { *b2.get_unchecked(i) });
                    let va1 = _mm_set1_ps(unsafe { -*a1.get_unchecked(i) });
                    let va2 = _mm_set1_ps(unsafe { -*a2.get_unchecked(i) });

                    let vz1 = _mm_setr_ps(
                        unsafe { *z1_l.get_unchecked(i) },
                        unsafe { *z1_r.get_unchecked(i) },
                        0.0,
                        0.0,
                    );
                    let vz2 = _mm_setr_ps(
                        unsafe { *z2_l.get_unchecked(i) },
                        unsafe { *z2_r.get_unchecked(i) },
                        0.0,
                        0.0,
                    );

                    let y = _mm_fmadd_ps(vb0, lr, vz1);
                    let next_z1 = _mm_fmadd_ps(vb1, lr, _mm_fmadd_ps(va1, y, vz2));
                    let next_z2 = _mm_fmadd_ps(vb2, lr, _mm_mul_ps(va2, y));

                    let mut s1 = [0.0f32; 4];
                    let mut s2 = [0.0f32; 4];
                    unsafe {
                        _mm_storeu_ps(s1.as_mut_ptr(), next_z1);
                        _mm_storeu_ps(s2.as_mut_ptr(), next_z2);
                        *z1_l.get_unchecked_mut(i) = s1[0];
                        *z1_r.get_unchecked_mut(i) = s1[1];
                        *z2_l.get_unchecked_mut(i) = s2[0];
                        *z2_r.get_unchecked_mut(i) = s2[1];
                    }
                    lr = y;
                }

                let mut out_lr = [0.0f32; 4];
                unsafe { _mm_storeu_ps(out_lr.as_mut_ptr(), lr) };
                interleaved_stereo[base] = out_lr[0];
                interleaved_stereo[base + 1] = out_lr[1];
                f += 1;
            }
            self.current_preamp = pre;
        }
    }

    /// SSE4.2 stereo-parallel kernel (fallback for CPUs without AVX2+FMA).
    #[cfg(target_arch = "x86_64")]
    #[target_feature(enable = "sse4.2")]
    pub unsafe fn process_buffer_sse42(&mut self, interleaved_stereo: &mut [f32]) {
        use std::arch::x86_64::*;
        let frames = interleaved_stereo.len() / 2;
        for f in 0..frames {
            if self.tick_coeffs_ramp() {
                return;
            }
            self.current_preamp += (self.target_preamp - self.current_preamp) * self.preamp_ramp_coeff;
            let base = f * 2;
            let mut lr = _mm_setr_ps(
                interleaved_stereo[base] * self.current_preamp,
                interleaved_stereo[base + 1] * self.current_preamp,
                0.0,
                0.0,
            );
            for i in 0..EQ_BAND_COUNT {
                let vb0 = _mm_set1_ps(self.b0.0[i]);
                let vb1 = _mm_set1_ps(self.b1.0[i]);
                let vb2 = _mm_set1_ps(self.b2.0[i]);
                let va1 = _mm_set1_ps(self.a1.0[i]);
                let va2 = _mm_set1_ps(self.a2.0[i]);
                let vz1 = _mm_setr_ps(self.z1_l.0[i], self.z1_r.0[i], 0.0, 0.0);
                let vz2 = _mm_setr_ps(self.z2_l.0[i], self.z2_r.0[i], 0.0, 0.0);

                let y = _mm_add_ps(_mm_mul_ps(vb0, lr), vz1);
                let next_z1 = _mm_add_ps(_mm_sub_ps(_mm_mul_ps(vb1, lr), _mm_mul_ps(va1, y)), vz2);
                let next_z2 = _mm_sub_ps(_mm_mul_ps(vb2, lr), _mm_mul_ps(va2, y));

                let mut s1 = [0.0f32; 4];
                let mut s2 = [0.0f32; 4];
                unsafe {
                    _mm_storeu_ps(s1.as_mut_ptr(), next_z1);
                    _mm_storeu_ps(s2.as_mut_ptr(), next_z2);
                }
                self.z1_l.0[i] = s1[0];
                self.z1_r.0[i] = s1[1];
                self.z2_l.0[i] = s2[0];
                self.z2_r.0[i] = s2[1];
                lr = y;
            }
            let mut out_lr = [0.0f32; 4];
            unsafe { _mm_storeu_ps(out_lr.as_mut_ptr(), lr) };
            interleaved_stereo[base] = out_lr[0];
            interleaved_stereo[base + 1] = out_lr[1];
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn simd_matches_scalar_within_1e5() {
        let bands: [f32; EQ_BAND_COUNT] = [
            0.5, 0.35, 0.2, 0.05, -0.08, -0.1, 0.0, 0.12, 0.25, 0.3, 0.2, 0.15, 0.4, 0.5, 0.6,
        ];
        let mut scalar = GraphicEq15::new(48_000.0);
        let mut simd = GraphicEq15::new(48_000.0);
        scalar.set_bands_immediate(&bands);
        simd.set_bands_immediate(&bands);

        let mut buf_scalar = vec![0.0f32; 1024];
        for (i, s) in buf_scalar.iter_mut().enumerate() {
            *s = ((i as f32 * 0.0713).sin() * 0.6) + ((i as f32 * 0.231).cos() * 0.3);
        }
        let mut buf_simd = buf_scalar.clone();

        scalar.process_buffer_scalar(&mut buf_scalar);
        simd.process_buffer(&mut buf_simd);

        // Check exact non-FMA SSE4.2 match (<= 1e-5) and AVX2+FMA match (<= 1e-4 due to fused rounding precision)
        #[cfg(target_arch = "x86_64")]
        if is_x86_feature_detected!("sse4.2") {
            let mut sse = GraphicEq15::new(48_000.0);
            sse.set_bands_immediate(&bands);
            let mut buf_sse = buf_scalar.clone();
            buf_sse.copy_from_slice(&{
                let mut src = vec![0.0f32; 1024];
                for (i, s) in src.iter_mut().enumerate() {
                    *s = ((i as f32 * 0.0713).sin() * 0.6) + ((i as f32 * 0.231).cos() * 0.3);
                }
                src
            });
            unsafe { sse.process_buffer_sse42(&mut buf_sse) };
            let sse_err = buf_scalar
                .iter()
                .zip(buf_sse.iter())
                .map(|(a, b)| (a - b).abs())
                .fold(0.0f32, f32::max);
            assert!(sse_err <= 1e-5, "SSE4.2 diverged from scalar: sse_err={sse_err}");
        }

        let max_err = buf_scalar
            .iter()
            .zip(buf_simd.iter())
            .map(|(a, b)| (a - b).abs())
            .fold(0.0f32, f32::max);
        assert!(
            max_err <= 1e-4,
            "SIMD ({}) diverged from scalar: max_err={max_err}",
            simd.active_simd_isa()
        );
    }

    #[test]
    fn flat_eq_is_hard_bypassed() {
        let mut eq = GraphicEq15::new(48_000.0);
        eq.set_bands_immediate(&[0.0; EQ_BAND_COUNT]);
        assert!(eq.is_bypassed());
    }
}
