use std::hint::black_box;
use criterion::{criterion_group, criterion_main, Criterion};
use spotibai_audio::dsp::{DspChain, GraphicEq15, CANONICAL_SAMPLE_RATE};
use spotibai_core::EQ_BAND_COUNT;

fn bench_dsp(c: &mut Criterion) {
    let bands: [f32; EQ_BAND_COUNT] = [
        0.4, 0.3, 0.15, 0.0, -0.05, -0.08, 0.0, 0.1, 0.25, 0.35, 0.3, 0.2, 0.15, 0.25, 0.4,
    ];
    let mut base = vec![0.0f32; 960]; // 480 stereo frames (10 ms @ 48 kHz)
    for (i, s) in base.iter_mut().enumerate() {
        *s = (i as f32 * 0.041).sin() * 0.5;
    }

    c.bench_function("eq15_scalar_480f", |b| {
        let mut eq = GraphicEq15::new(CANONICAL_SAMPLE_RATE as f32);
        eq.set_bands_immediate(&bands);
        let mut buf = base.clone();
        b.iter(|| {
            eq.process_buffer_scalar(black_box(&mut buf));
        });
    });

    c.bench_function("eq15_simd_480f", |b| {
        let mut eq = GraphicEq15::new(CANONICAL_SAMPLE_RATE as f32);
        eq.set_bands_immediate(&bands);
        let mut buf = base.clone();
        b.iter(|| {
            eq.process_buffer(black_box(&mut buf));
        });
    });

    c.bench_function("dsp_chain_full_fx_480f", |b| {
        let mut dsp = DspChain::new(CANONICAL_SAMPLE_RATE);
        dsp.eq.set_bands_immediate(&bands);
        dsp.reverb.set_enabled(true);
        dsp.pitch_shifter.set_pitch_ratio(1.1);
        dsp.extra_fx.set_enabled(true, true);
        let mut buf = base.clone();
        b.iter(|| {
            black_box(dsp.process_in_place(black_box(&mut buf)));
        });
    });
}

criterion_group!(benches, bench_dsp);
criterion_main!(benches);
