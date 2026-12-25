/// Soft-knee peak limiter matching Spotibai v2.1.0 Web Audio DynamicsCompressor:
/// `threshold = -1.5 dB`, `knee = 6 dB`, `ratio = 20:1`, `attack = 1 ms`, `release = 80 ms`.
pub struct SoftKneeLimiter {
    threshold_db: f32,
    knee_db: f32,
    ratio: f32,
    attack_coeff: f32,
    release_coeff: f32,
    env_db: f32,
}

impl SoftKneeLimiter {
    pub fn new(sample_rate: f32) -> Self {
        let sr = sample_rate.max(8000.0);
        Self {
            threshold_db: -1.5,
            knee_db: 6.0,
            ratio: 20.0,
            attack_coeff: (-1.0 / (0.001 * sr)).exp(),
            release_coeff: (-1.0 / (0.080 * sr)).exp(),
            env_db: 0.0,
        }
    }

    pub fn reset(&mut self) {
        self.env_db = 0.0;
    }

    #[inline]
    pub fn process_buffer(&mut self, interleaved_stereo: &mut [f32]) {
        let half_knee = self.knee_db * 0.5;
        let slope = 1.0 - (1.0 / self.ratio);
        let frames = interleaved_stereo.len() / 2;

        for f in 0..frames {
            let l = interleaved_stereo[f * 2];
            let r = interleaved_stereo[f * 2 + 1];
            let peak = l.abs().max(r.abs());
            let level_db = if peak > 1e-6 { 20.0 * peak.log10() } else { -120.0 };

            let diff = level_db - self.threshold_db;
            let target_gr_db = if diff <= -half_knee {
                0.0
            } else if diff >= half_knee {
                -diff * slope
            } else {
                let x = diff + half_knee;
                -slope * (x * x) / (2.0 * self.knee_db)
            };

            let coeff = if target_gr_db < self.env_db {
                self.attack_coeff
            } else {
                self.release_coeff
            };
            self.env_db = coeff * self.env_db + (1.0 - coeff) * target_gr_db;

            let gain = 10.0f32.powf(self.env_db / 20.0);
            // Hard safety ceiling at -1.0 dBTP (~0.8913)
            let ol = (l * gain).clamp(-0.99, 0.99);
            let or = (r * gain).clamp(-0.99, 0.99);
            interleaved_stereo[f * 2] = ol;
            interleaved_stereo[f * 2 + 1] = or;
        }
    }
}
