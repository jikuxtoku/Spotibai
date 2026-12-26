use std::io::Cursor;
use fast_image_resize::{images::Image as FirImage, FilterType as FirFilter, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
use sha1::{Digest, Sha1};
use spotibai_core::{
    build_theme_from_palette, extract_palette_from_rgba, extract_pastel_theme_from_rgba,
    ExtractedPalette, Mulberry32, PastelAccentTheme, TexturePreset,
};

fn simd_resize_rgba(src: &DynamicImage, dst_w: u32, dst_h: u32, filter: FirFilter) -> DynamicImage {
    let w = dst_w.max(1);
    let h = dst_h.max(1);
    let rgba = src.to_rgba8();
    let (sw, sh) = (rgba.width(), rgba.height());
    if sw == w && sh == h {
        return DynamicImage::ImageRgba8(rgba);
    }
    let src_fir = match FirImage::from_vec_u8(sw, sh, rgba.into_raw(), PixelType::U8x4) {
        Ok(img) => img,
        Err(_) => return src.resize_exact(w, h, image::imageops::FilterType::Triangle),
    };
    let mut dst_fir = FirImage::new(w, h, PixelType::U8x4);
    let mut resizer = Resizer::new();
    let opts = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(filter));
    if resizer.resize(&src_fir, &mut dst_fir, &opts).is_ok() {
        if let Some(out) = RgbaImage::from_raw(w, h, dst_fir.into_vec()) {
            return DynamicImage::ImageRgba8(out);
        }
    }
    src.resize_exact(w, h, image::imageops::FilterType::Triangle)
}

fn simd_fit_max(src: &DynamicImage, max_dim: u32, filter: FirFilter) -> DynamicImage {
    let (w, h) = (src.width(), src.height());
    if w <= max_dim && h <= max_dim {
        return src.clone();
    }
    let scale = (max_dim as f32 / w.max(h) as f32).min(1.0);
    let dw = (w as f32 * scale).round().max(1.0) as u32;
    let dh = (h as f32 * scale).round().max(1.0) as u32;
    simd_resize_rgba(src, dw, dh, filter)
}

/// Center-crops & downscales an avatar to `256x256` PNG bytes via SIMD `fast_image_resize`.
pub fn process_avatar_bytes(raw: &[u8]) -> Result<(Vec<u8>, String), String> {
    let img = image::load_from_memory(raw).map_err(|e| format!("Invalid image: {e}"))?;
    let w = img.width();
    let h = img.height();
    let side = w.min(h);
    let x = (w - side) / 2;
    let y = (h - side) / 2;
    let cropped = img.crop_imm(x, y, side, side);
    let resized = simd_resize_rgba(&cropped, 256, 256, FirFilter::Lanczos3);
    let mut out = Vec::new();
    resized
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .map_err(|e| e.to_string())?;
    let hash = hex::encode(Sha1::digest(&out));
    Ok((out, format!("avatar-{}.png", &hash[..12])))
}

/// Downscales custom background to `<= 1920px` and returns `(bytes, ext, width, height)`.
pub fn import_background_bytes(raw: &[u8]) -> Result<(Vec<u8>, &'static str, u32, u32), String> {
    let img = image::load_from_memory(raw).map_err(|e| format!("Invalid background image: {e}"))?;
    let resized = simd_fit_max(&img, 1920, FirFilter::CatmullRom);
    let (rw, rh) = (resized.width(), resized.height());
    let mut out = Vec::new();
    resized
        .write_to(&mut Cursor::new(&mut out), ImageFormat::WebP)
        .map_err(|e| e.to_string())?;
    Ok((out, "webp", rw, rh))
}

/// Pre-bakes Gaussian blur + dark/light dim scrim into a single static WebP image in native Rust.
pub fn bake_background_webp(
    raw: &[u8],
    blur_px: f32,
    dim_percent: f32,
    dark: bool,
) -> Result<Vec<u8>, String> {
    let img = image::load_from_memory(raw).map_err(|e| format!("Decode bg failed: {e}"))?;
    let mut base = simd_fit_max(&img, 1920, FirFilter::CatmullRom);
    if blur_px > 0.25 {
        let sigma = blur_px.clamp(0.0, 32.0);
        base = base.blur(sigma);
    }
    let mut rgba = base.to_rgba8();
    let alpha = (dim_percent.clamp(0.0, 85.0) / 100.0).min(0.85);
    if alpha > 0.0 {
        let (br, bg, bb) = if dark { (8.0f32, 8.0f32, 11.0f32) } else { (244.0f32, 244.0f32, 248.0f32) };
        let inv = 1.0 - alpha;
        for px in rgba.pixels_mut() {
            px[0] = (px[0] as f32 * inv + br * alpha).round().clamp(0.0, 255.0) as u8;
            px[1] = (px[1] as f32 * inv + bg * alpha).round().clamp(0.0, 255.0) as u8;
            px[2] = (px[2] as f32 * inv + bb * alpha).round().clamp(0.0, 255.0) as u8;
            px[3] = 255;
        }
    }
    let mut out = Vec::new();
    DynamicImage::ImageRgba8(rgba)
        .write_to(&mut Cursor::new(&mut out), ImageFormat::WebP)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

pub fn extract_palette_from_bytes(raw: &[u8], prefer_dark: Option<bool>) -> Result<ExtractedPalette, String> {
    let img = image::load_from_memory(raw).map_err(|e| e.to_string())?;
    let small = simd_resize_rgba(&img, 64, 64, FirFilter::Bilinear).to_rgba8();
    let raw_pal = extract_palette_from_rgba(small.as_raw(), 64, 64);
    Ok(build_theme_from_palette(raw_pal, prefer_dark))
}

pub fn extract_pastel_theme_from_bytes(raw: &[u8]) -> Result<PastelAccentTheme, String> {
    let img = image::load_from_memory(raw).map_err(|e| e.to_string())?;
    let small = simd_resize_rgba(&img, 36, 36, FirFilter::Bilinear).to_rgba8();
    Ok(extract_pastel_theme_from_rgba(small.as_raw(), 36, 36))
}

/// Resizes artwork to display bucket (`96`, `360`, or `544` px) encoded as WebP via SIMD `fast_image_resize`.
pub fn resize_artwork_bucket(raw: &[u8], max_px: u32) -> Result<Vec<u8>, String> {
    let img = image::load_from_memory(raw).map_err(|e| e.to_string())?;
    let target = max_px.clamp(32, 1024);
    let out_img = simd_fit_max(&img, target, FirFilter::Bilinear);
    let mut out = Vec::new();
    out_img
        .write_to(&mut Cursor::new(&mut out), ImageFormat::WebP)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

/// Deterministic procedural PNG texture tiles matching `apps/re-zero/src/lib/textureTiles.ts`!
pub fn generate_texture_tile_png(preset: TexturePreset, dark: bool) -> Option<Vec<u8>> {
    let img: RgbaImage = match preset {
        TexturePreset::None => return None,
        TexturePreset::FilmGrain => {
            let size = 256u32;
            let mut buf = RgbaImage::new(size, size);
            let mut rand = Mulberry32::new(0x1f2e_3d4c);
            for p in buf.pixels_mut() {
                let g = (rand.next_f32() + rand.next_f32() + rand.next_f32()) / 3.0;
                let v = (32.0 + g * 180.0).floor().clamp(0.0, 255.0) as u8;
                let a = (24.0 + rand.next_f32() * 54.0).floor().clamp(0.0, 255.0) as u8;
                *p = Rgba([v, v, v, a]);
            }
            buf
        }
        TexturePreset::Paper => {
            let size = 192u32;
            let mut buf = RgbaImage::new(size, size);
            let mut rand = Mulberry32::new(0x7a6b_5c4d);
            for y in 0..size {
                let row_bias = (((y as f32 / size as f32) * std::f32::consts::PI * 16.0).sin()
                    + rand.next_f32() * 0.8)
                    * 18.0;
                for x in 0..size {
                    let v = (140.0 + row_bias + (rand.next_f32() - 0.5) * 46.0).floor().clamp(0.0, 255.0) as u8;
                    let g = v.saturating_sub(if dark { 2 } else { 6 });
                    let b = v.saturating_sub(if dark { 4 } else { 14 });
                    let a = (92.0 + rand.next_f32() * 44.0).floor().clamp(0.0, 255.0) as u8;
                    buf.put_pixel(x, y, Rgba([v, g, b, a]));
                }
            }
            buf
        }
        TexturePreset::BrushedMetal => {
            let size = 128u32;
            let mut buf = RgbaImage::new(size, size);
            let mut rand = Mulberry32::new(0x3141_5926);
            for x in 0..size {
                let bright = rand.next_f32() > 0.5;
                let px = if bright {
                    if dark {
                        Rgba([255, 255, 255, ((0.05 + rand.next_f32() * 0.08) * 255.0) as u8])
                    } else {
                        Rgba([255, 255, 255, ((0.28 + rand.next_f32() * 0.25) * 255.0) as u8])
                    }
                } else if dark {
                    Rgba([0, 0, 0, ((0.08 + rand.next_f32() * 0.14) * 255.0) as u8])
                } else {
                    Rgba([15, 23, 42, ((0.03 + rand.next_f32() * 0.06) * 255.0) as u8])
                };
                for y in 0..size {
                    buf.put_pixel(x, y, px);
                }
            }
            buf
        }
        TexturePreset::FrostedGlass => {
            let size = 256u32;
            let mut buf = RgbaImage::new(size, size);
            let mut rand = Mulberry32::new(0x2718_2818);
            for p in buf.pixels_mut() {
                let v = (110.0 + rand.next_f32() * 145.0).floor().clamp(0.0, 255.0) as u8;
                let b = v.saturating_add(6);
                let a = (40.0 + rand.next_f32() * 48.0).floor().clamp(0.0, 255.0) as u8;
                *p = Rgba([v, v, b, a]);
            }
            buf
        }
        TexturePreset::NoiseGradient => {
            let size = 256u32;
            let mut buf = RgbaImage::new(size, size);
            let mut rand = Mulberry32::new(0x9e37_79b9);
            for p in buf.pixels_mut() {
                let v = (rand.next_f32() * 255.0).floor().clamp(0.0, 255.0) as u8;
                let a = (36.0 + rand.next_f32() * 52.0).floor().clamp(0.0, 255.0) as u8;
                *p = Rgba([v, v, v, a]);
            }
            buf
        }
        TexturePreset::Fabric => {
            let size = 16u32;
            let mut buf = RgbaImage::new(size, size);
            let c1 = if dark { Rgba([255, 255, 255, 28]) } else { Rgba([20, 20, 28, 26]) };
            let c2 = if dark { Rgba([255, 255, 255, 15]) } else { Rgba([20, 20, 28, 15]) };
            for i in 0..size {
                buf.put_pixel(i, i, c1);
                buf.put_pixel(i, (i + 8) % size, c1);
                buf.put_pixel(i, size - 1 - i, c2);
                buf.put_pixel(i, (size - 1 - i + 8) % size, c2);
            }
            buf
        }
        TexturePreset::Topographic => {
            let size = 256u32;
            let mut buf = RgbaImage::new(size, size);
            let stroke = if dark { Rgba([255, 255, 255, 56]) } else { Rgba([17, 17, 22, 41]) };
            for (r, base_y) in [42.0f32, 92.0, 144.0, 196.0, 240.0].iter().enumerate() {
                for x in 0..size {
                    let t = (x as f32 / size as f32) * std::f32::consts::TAU;
                    let y = (base_y + (t + r as f32 * 1.1).sin() * 14.0 + (t * 2.0 - r as f32 * 0.6).cos() * 6.0)
                        .round()
                        .clamp(0.0, (size - 1) as f32) as u32;
                    buf.put_pixel(x, y, stroke);
                }
            }
            buf
        }
    };

    let mut out = Vec::new();
    DynamicImage::ImageRgba8(img)
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .ok()?;
    Some(out)
}

pub fn baked_bg_filename(base_name: &str, blur_px: f64, dim_percent: f64, dark: bool) -> String {
    let key = format!("{}|{}|{}|{}", base_name, blur_px.round() as i32, dim_percent.round() as i32, if dark { 'd' } else { 'l' });
    let hash = hex::encode(Sha1::digest(key.as_bytes()));
    format!("bg-baked-{}.webp", &hash[..12])
}
