use std::hint::black_box;
use criterion::{criterion_group, criterion_main, Criterion};
use spotibai_core::{build_theme_from_palette, extract_palette_from_rgba};

fn bench_palette(c: &mut Criterion) {
    let mut rgba = vec![255u8; 64 * 64 * 4];
    for y in 0..64 {
        for x in 0..64 {
            let idx = (y * 64 + x) * 4;
            rgba[idx] = ((x * 4) % 256) as u8;
            rgba[idx + 1] = ((y * 4) % 256) as u8;
            rgba[idx + 2] = (((x + y) * 2) % 256) as u8;
            rgba[idx + 3] = 255;
        }
    }

    c.bench_function("kmeans_palette_64x64", |b| {
        b.iter(|| {
            let raw = extract_palette_from_rgba(black_box(&rgba), 64, 64);
            black_box(build_theme_from_palette(raw, Some(true)))
        });
    });
}

criterion_group!(benches, bench_palette);
criterion_main!(benches);
