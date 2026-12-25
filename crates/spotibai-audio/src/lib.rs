pub mod coordinator;
pub mod decoder;
pub mod dsp;
pub mod error;
pub mod source_reader;
pub mod wasapi;

pub use coordinator::{AudioEngineEvent, PlaybackCoordinator};
pub use dsp::{DspChain, GraphicEq15, HannHermitePitchShifter, PartitionedReverb, SoftKneeLimiter, CANONICAL_SAMPLE_RATE};
pub use error::{AudioError, AudioResult};
pub use wasapi::{enumerate_output_devices, AudioOutputDeviceInfo};

#[cfg(test)]
mod tests {
    use super::*;
    use spotibai_core::{EQ_BAND_COUNT, preset_normalized_array, BUILTIN_EQ_PRESETS};

    #[test]
    fn eq_bypass_and_active_response() {
        let mut eq = GraphicEq15::new(48_000.0);
        assert!(eq.is_bypassed());
        let mut buf = vec![0.5f32; 256];
        eq.process_buffer(&mut buf);
        assert_eq!(buf[0], 0.5);

        let bass = preset_normalized_array(&BUILTIN_EQ_PRESETS[6]); // bass-boost
        eq.set_bands_immediate(&bass);
        assert!(!eq.is_bypassed());
        let mut sine = vec![0.0f32; 1024];
        for i in 0..512 {
            let v = (2.0 * std::f32::consts::PI * 60.0 * i as f32 / 48_000.0).sin() * 0.2;
            sine[i * 2] = v;
            sine[i * 2 + 1] = v;
        }
        eq.process_buffer(&mut sine);
        assert!(sine.iter().all(|s| s.is_finite()));

        eq.set_bands_immediate(&[0.0; EQ_BAND_COUNT]);
        assert!(eq.is_bypassed());
    }

    #[test]
    fn pitch_shifter_bypass_and_shift() {
        let mut ps = HannHermitePitchShifter::new();
        let mut buf = vec![0.25f32; 512];
        ps.process_buffer(&mut buf);
        assert_eq!(buf[0], 0.25);

        ps.set_pitch_ratio(1.25);
        for _ in 0..16 {
            let mut block = vec![0.3f32; 512];
            ps.process_buffer(&mut block);
            assert!(block.iter().all(|s| s.is_finite()));
        }
    }

    #[test]
    fn partitioned_reverb_zero_alloc_and_bypass() {
        let mut rev = PartitionedReverb::new(48_000);
        assert!(!rev.is_enabled());
        let mut buf = vec![0.1f32; 4096];
        rev.process_buffer(&mut buf);
        assert_eq!(buf[0], 0.1);

        rev.set_enabled(true);
        assert!(rev.is_enabled());
        // Process > 2 full FFT blocks to exercise process_with_scratch
        let mut impulse = vec![0.0f32; 8192];
        impulse[0] = 0.8;
        impulse[1] = 0.8;
        rev.process_buffer(&mut impulse);
        assert!(impulse.iter().all(|s| s.is_finite()));
        assert!(impulse[4000..].iter().any(|s| s.abs() > 1e-6));
    }

    #[test]
    fn dsp_chain_and_limiter_prevent_clipping() {
        let mut chain = DspChain::new(48_000);
        chain.set_volume(150.0, true);
        chain.extra_fx.set_enabled(true, true);
        let mut loud = vec![1.5f32; 1024];
        let rms = chain.process_in_place(&mut loud);
        assert!(rms > 0.0 && rms <= 1.0);
        assert!(loud.iter().all(|s| s.abs() <= 1.0));
    }

    #[test]
    fn symphonia_decodes_wav_into_spsc_ring() {
        // Generate valid 0.1 s 48 kHz 16-bit stereo WAV in memory
        let sample_rate = 48_000u32;
        let frames = 4800u32;
        let data_len = frames * 4;
        let mut wav = Vec::with_capacity(44 + data_len as usize);
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
        wav.extend_from_slice(&2u16.to_le_bytes()); // stereo
        wav.extend_from_slice(&sample_rate.to_le_bytes());
        wav.extend_from_slice(&(sample_rate * 4).to_le_bytes());
        wav.extend_from_slice(&4u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        for i in 0..frames {
            let s = ((2.0 * std::f32::consts::PI * 440.0 * i as f32 / 48_000.0).sin() * 12000.0) as i16;
            wav.extend_from_slice(&s.to_le_bytes());
            wav.extend_from_slice(&s.to_le_bytes());
        }

        let src = Box::new(source_reader::ArcBytesSource::new(wav.into()));
        let (prod, mut cons) = rtrb::RingBuffer::<f32>::new(decoder::DECK_RING_SAMPLES);
        let (mut handle, info) = decoder::spawn_decoder(src, Some("audio/wav"), Some("wav"), 0, prod).unwrap();
        assert_eq!(info.sample_rate, 48_000);
        assert_eq!(info.duration_ms, 100);
        std::thread::sleep(std::time::Duration::from_millis(60));
        let mut out = vec![0.0f32; 2048];
        let (n_slice, _) = cons.pop_partial_slice(&mut out);
        let n = n_slice.len();
        assert!(n > 0);
        assert!(out[..n].iter().any(|s| s.abs() > 0.1));
        handle.cancel();
    }
}
