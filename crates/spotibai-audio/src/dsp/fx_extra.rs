use std::f32::consts::TAU;

/// Zero-cost-bypass native DSP for `8d` stereo auto-panning and `karaoke`
/// mid/side vocal reduction (preserving sub-bass `< 180 Hz` so tracks stay punchy).
pub struct ExtraFilterFx {
    eight_d_enabled: bool,
    karaoke_enabled: bool,
    lfo_phase: f32,
    lfo_inc: f32,
    lp_alpha: f32,
    lp_l: f32,
    lp_r: f32,
}

impl ExtraFilterFx {
    pub fn new(sample_rate: f32) -> Self {
        let sr = sample_rate.max(8000.0);
        Self {
            eight_d_enabled: false,
            karaoke_enabled: false,
            lfo_phase: 0.0,
            lfo_inc: TAU * 0.12 / sr, // 8.3 s smooth orbital pan cycle
            lp_alpha: 1.0 - (-TAU * 180.0 / sr).exp(),
            lp_l: 0.0,
            lp_r: 0.0,
        }
    }

    pub fn set_enabled(&mut self, eight_d: bool, karaoke: bool) {
        self.eight_d_enabled = eight_d;
        self.karaoke_enabled = karaoke;
        if !karaoke {
            self.lp_l = 0.0;
            self.lp_r = 0.0;
        }
    }

    pub fn process_buffer(&mut self, interleaved_stereo: &mut [f32]) {
        if !self.eight_d_enabled && !self.karaoke_enabled {
            return;
        }
        let frames = interleaved_stereo.len() / 2;
        for f in 0..frames {
            let mut l = interleaved_stereo[f * 2];
            let mut r = interleaved_stereo[f * 2 + 1];

            if self.karaoke_enabled {
                // Separate sub-bass (<180 Hz) to keep kick & bass intact
                self.lp_l += self.lp_alpha * (l - self.lp_l);
                self.lp_r += self.lp_alpha * (r - self.lp_r);
                let hi_l = l - self.lp_l;
                let hi_r = r - self.lp_r;
                let mid = (hi_l + hi_r) * 0.5;
                let side = (hi_l - hi_r) * 0.5;
                // Attenuate centered vocals while slightly widening stereo side
                let reduced_mid = mid * 0.12;
                l = self.lp_l + reduced_mid + side * 1.15;
                r = self.lp_r + reduced_mid - side * 1.15;
            }

            if self.eight_d_enabled {
                // Constant-power sinusoidal azimuth panner
                let pan = self.lfo_phase.sin() * 0.72; // [-0.72, +0.72]
                let angle = (pan + 1.0) * (std::f32::consts::FRAC_PI_4);
                let g_l = angle.cos() * std::f32::consts::SQRT_2;
                let g_r = angle.sin() * std::f32::consts::SQRT_2;
                l *= g_l;
                r *= g_r;
                self.lfo_phase = (self.lfo_phase + self.lfo_inc) % TAU;
            }

            interleaved_stereo[f * 2] = l;
            interleaved_stereo[f * 2 + 1] = r;
        }
    }
}
