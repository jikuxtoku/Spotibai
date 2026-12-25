use std::alloc::{GlobalAlloc, Layout, System};
use std::sync::atomic::{AtomicUsize, Ordering};
use spotibai_audio::dsp::{DspChain, CANONICAL_SAMPLE_RATE};
use spotibai_core::EQ_BAND_COUNT;

struct CountingAlloc;
static ALLOC_COUNT: AtomicUsize = AtomicUsize::new(0);

unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static GLOBAL: CountingAlloc = CountingAlloc;

/// Proves the real-time 48 kHz WASAPI DSP hot path performs **ZERO heap allocations**
/// with 15-band EQ, Hermite pitch shifter, partitioned FFT reverb, 8D/karaoke FX,
/// perceptual volume ramp, and soft-knee limiter all active simultaneously!
#[test]
fn dsp_hot_path_zero_heap_allocations() {
    let mut dsp = DspChain::new(CANONICAL_SAMPLE_RATE);
    let bands: [f32; EQ_BAND_COUNT] = [
        0.4, 0.3, 0.15, 0.0, -0.05, -0.08, 0.0, 0.1, 0.25, 0.35, 0.3, 0.2, 0.15, 0.25, 0.4,
    ];
    dsp.eq.set_bands_immediate(&bands);
    dsp.pitch_shifter.set_pitch_ratio(1.12);
    dsp.extra_fx.set_enabled(true, true);
    dsp.reverb.set_enabled(true);
    dsp.set_volume(95.0, false);

    let mut stereo = vec![0.0f32; 960]; // 480 stereo frames (10 ms @ 48 kHz)
    for (i, s) in stereo.iter_mut().enumerate() {
        *s = (i as f32 * 0.045).sin() * 0.5;
    }

    // Warm up once
    let _ = dsp.process_in_place(&mut stereo);

    // Measure 50 consecutive 10 ms render callbacks (~500 ms of audio)
    ALLOC_COUNT.store(0, Ordering::SeqCst);
    for _ in 0..50 {
        let rms = dsp.process_in_place(&mut stereo);
        assert!(rms.is_finite());
    }
    let allocs = ALLOC_COUNT.load(Ordering::SeqCst);
    assert_eq!(allocs, 0, "RT DSP render path performed {allocs} heap allocations!");
}
