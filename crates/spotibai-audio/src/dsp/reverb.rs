use std::sync::Arc;
use realfft::num_complex::Complex;
use realfft::{RealFftPlanner, RealToComplex, ComplexToReal};
use spotibai_core::generate_room_impulse_response;

const BLOCK_SIZE: usize = 1024;
const FFT_SIZE: usize = BLOCK_SIZE * 2; // 2048-point overlap-save
const SPECTRUM_LEN: usize = FFT_SIZE / 2 + 1;

/// Partitioned overlap-save stereo room reverb using `realfft` with
/// **pre-allocated scratch buffers** (0 heap allocations in render loop!)
/// and zero-cost hard bypass when disabled.
pub struct PartitionedReverb {
    enabled: bool,
    dry_gain: f32,
    wet_gain: f32,
    target_dry: f32,
    target_wet: f32,
    mix_coeff: f32,
    num_partitions: usize,
    ir_fft_l: Vec<Vec<Complex<f32>>>,
    ir_fft_r: Vec<Vec<Complex<f32>>>,
    fdl_l: Vec<Vec<Complex<f32>>>,
    fdl_r: Vec<Vec<Complex<f32>>>,
    fdl_pos: usize,
    in_buf_l: Vec<f32>,
    in_buf_r: Vec<f32>,
    out_buf_l: Vec<f32>,
    out_buf_r: Vec<f32>,
    hop_pos: usize,
    // Pre-allocated scratch buffers (zero heap allocations in render loop!)
    fft_time: Vec<f32>,
    fwd_scratch: Vec<Complex<f32>>,
    inv_scratch: Vec<Complex<f32>>,
    acc_freq_l: Vec<Complex<f32>>,
    acc_freq_r: Vec<Complex<f32>>,
    ifft_out: Vec<f32>,
    fwd: Arc<dyn RealToComplex<f32>>,
    inv: Arc<dyn ComplexToReal<f32>>,
}

impl PartitionedReverb {
    pub fn new(sample_rate: u32) -> Self {
        let ir = generate_room_impulse_response(sample_rate, 2.1, 2.6);
        let mut planner = RealFftPlanner::<f32>::new();
        let fwd = planner.plan_fft_forward(FFT_SIZE);
        let inv = planner.plan_fft_inverse(FFT_SIZE);
        let norm_scale = 1.0 / FFT_SIZE as f32;

        let num_partitions = ir.length.div_ceil(BLOCK_SIZE).max(1);
        let mut ir_fft_l = Vec::with_capacity(num_partitions);
        let mut ir_fft_r = Vec::with_capacity(num_partitions);
        let mut time_tmp = vec![0.0f32; FFT_SIZE];

        for p in 0..num_partitions {
            let start = p * BLOCK_SIZE;
            let end = (start + BLOCK_SIZE).min(ir.length);

            time_tmp.fill(0.0);
            time_tmp[..end - start].copy_from_slice(&ir.left[start..end]);
            let mut spec_l = vec![Complex::default(); SPECTRUM_LEN];
            let _ = fwd.process(&mut time_tmp, &mut spec_l);
            for c in &mut spec_l {
                c.re *= norm_scale;
                c.im *= norm_scale;
            }
            ir_fft_l.push(spec_l);

            time_tmp.fill(0.0);
            time_tmp[..end - start].copy_from_slice(&ir.right[start..end]);
            let mut spec_r = vec![Complex::default(); SPECTRUM_LEN];
            let _ = fwd.process(&mut time_tmp, &mut spec_r);
            for c in &mut spec_r {
                c.re *= norm_scale;
                c.im *= norm_scale;
            }
            ir_fft_r.push(spec_r);
        }

        let fdl_l = vec![vec![Complex::default(); SPECTRUM_LEN]; num_partitions];
        let fdl_r = vec![vec![Complex::default(); SPECTRUM_LEN]; num_partitions];
        let fwd_scratch = fwd.make_scratch_vec();
        let inv_scratch = inv.make_scratch_vec();

        Self {
            enabled: false,
            dry_gain: 1.0,
            wet_gain: 0.0,
            target_dry: 1.0,
            target_wet: 0.0,
            mix_coeff: 1.0 - (-1.0 / (0.05 * sample_rate.max(8000) as f32)).exp(),
            num_partitions,
            ir_fft_l,
            ir_fft_r,
            fdl_l,
            fdl_r,
            fdl_pos: 0,
            in_buf_l: vec![0.0; FFT_SIZE],
            in_buf_r: vec![0.0; FFT_SIZE],
            out_buf_l: vec![0.0; BLOCK_SIZE],
            out_buf_r: vec![0.0; BLOCK_SIZE],
            hop_pos: 0,
            fft_time: vec![0.0; FFT_SIZE],
            fwd_scratch,
            inv_scratch,
            acc_freq_l: vec![Complex::default(); SPECTRUM_LEN],
            acc_freq_r: vec![Complex::default(); SPECTRUM_LEN],
            ifft_out: vec![0.0; FFT_SIZE],
            fwd,
            inv,
        }
    }

    pub fn set_enabled(&mut self, enabled: bool) {
        if self.enabled == enabled {
            return;
        }
        self.enabled = enabled;
        if enabled {
            self.target_dry = 0.86;
            self.target_wet = 0.32;
        } else {
            self.target_dry = 1.0;
            self.target_wet = 0.0;
            self.dry_gain = 1.0;
            self.wet_gain = 0.0;
            self.reset();
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    pub fn reset(&mut self) {
        for p in &mut self.fdl_l { p.fill(Complex::default()); }
        for p in &mut self.fdl_r { p.fill(Complex::default()); }
        self.in_buf_l.fill(0.0);
        self.in_buf_r.fill(0.0);
        self.out_buf_l.fill(0.0);
        self.out_buf_r.fill(0.0);
        self.fdl_pos = 0;
        self.hop_pos = 0;
    }

    fn process_block_fft(&mut self) {
        // Forward FFT left (zero-alloc via pre-allocated scratch)
        self.fft_time.copy_from_slice(&self.in_buf_l);
        let _ = self.fwd.process_with_scratch(&mut self.fft_time, &mut self.fdl_l[self.fdl_pos], &mut self.fwd_scratch);

        // Forward FFT right
        self.fft_time.copy_from_slice(&self.in_buf_r);
        let _ = self.fwd.process_with_scratch(&mut self.fft_time, &mut self.fdl_r[self.fdl_pos], &mut self.fwd_scratch);

        // Accumulate complex multiplications across partitions
        self.acc_freq_l.fill(Complex::default());
        self.acc_freq_r.fill(Complex::default());
        let n_p = self.num_partitions;
        for k in 0..n_p {
            let idx = (self.fdl_pos + n_p - k) % n_p;
            let xl = &self.fdl_l[idx];
            let xr = &self.fdl_r[idx];
            let hl = &self.ir_fft_l[k];
            let hr = &self.ir_fft_r[k];
            for bin in 0..SPECTRUM_LEN {
                let a = xl[bin];
                let b = hl[bin];
                self.acc_freq_l[bin].re += a.re * b.re - a.im * b.im;
                self.acc_freq_l[bin].im += a.re * b.im + a.im * b.re;

                let ar = xr[bin];
                let br = hr[bin];
                self.acc_freq_r[bin].re += ar.re * br.re - ar.im * br.im;
                self.acc_freq_r[bin].im += ar.re * br.im + ar.im * br.re;
            }
        }

        // Inverse FFT left (keep second half — overlap-save valid samples)
        let _ = self.inv.process_with_scratch(&mut self.acc_freq_l, &mut self.ifft_out, &mut self.inv_scratch);
        self.out_buf_l.copy_from_slice(&self.ifft_out[BLOCK_SIZE..]);

        // Inverse FFT right
        let _ = self.inv.process_with_scratch(&mut self.acc_freq_r, &mut self.ifft_out, &mut self.inv_scratch);
        self.out_buf_r.copy_from_slice(&self.ifft_out[BLOCK_SIZE..]);

        // Slide input buffer (last BLOCK_SIZE becomes first BLOCK_SIZE)
        self.in_buf_l.copy_within(BLOCK_SIZE.., 0);
        self.in_buf_r.copy_within(BLOCK_SIZE.., 0);
        self.fdl_pos = (self.fdl_pos + 1) % n_p;
    }

    pub fn process_buffer(&mut self, interleaved_stereo: &mut [f32]) {
        if !self.enabled {
            return;
        }
        let frames = interleaved_stereo.len() / 2;
        for f in 0..frames {
            self.dry_gain += (self.target_dry - self.dry_gain) * self.mix_coeff;
            self.wet_gain += (self.target_wet - self.wet_gain) * self.mix_coeff;

            let in_l = interleaved_stereo[f * 2];
            let in_r = interleaved_stereo[f * 2 + 1];
            let wet_l = self.out_buf_l[self.hop_pos];
            let wet_r = self.out_buf_r[self.hop_pos];

            self.in_buf_l[BLOCK_SIZE + self.hop_pos] = in_l;
            self.in_buf_r[BLOCK_SIZE + self.hop_pos] = in_r;

            interleaved_stereo[f * 2] = in_l * self.dry_gain + wet_l * self.wet_gain;
            interleaved_stereo[f * 2 + 1] = in_r * self.dry_gain + wet_r * self.wet_gain;

            self.hop_pos += 1;
            if self.hop_pos >= BLOCK_SIZE {
                self.hop_pos = 0;
                self.process_block_fft();
            }
        }
    }
}
