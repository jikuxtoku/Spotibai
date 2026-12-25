use crate::types::ExtractedPalette;

pub type Rgb = [u8; 3];

#[inline]
pub fn rgb_to_hex([r, g, b]: Rgb) -> String {
    format!("#{r:02x}{g:02x}{b:02x}")
}

pub fn rgb_to_hsl([r, g, b]: Rgb) -> [f64; 3] {
    let rn = r as f64 / 255.0;
    let gn = g as f64 / 255.0;
    let bn = b as f64 / 255.0;
    let max = rn.max(gn).max(bn);
    let min = rn.min(gn).min(bn);
    let l = (max + min) * 0.5;
    if (max - min).abs() < f64::EPSILON {
        return [0.0, 0.0, l];
    }
    let d = max - min;
    let s = if l > 0.5 { d / (2.0 - max - min) } else { d / (max + min) };
    let h = if (max - rn).abs() < f64::EPSILON {
        (gn - bn) / d + if gn < bn { 6.0 } else { 0.0 }
    } else if (max - gn).abs() < f64::EPSILON {
        (bn - rn) / d + 2.0
    } else {
        (rn - gn) / d + 4.0
    };
    [(h / 6.0) * 360.0, s, l]
}

pub fn hsl_to_rgb([h, s, l]: [f64; 3]) -> Rgb {
    let hn = (((h % 360.0) + 360.0) % 360.0) / 360.0;
    let sn = s.clamp(0.0, 1.0);
    let ln = l.clamp(0.0, 1.0);
    if sn == 0.0 {
        let v = (ln * 255.0).round().clamp(0.0, 255.0) as u8;
        return [v, v, v];
    }
    let hue2rgb = |p: f64, q: f64, mut t: f64| -> f64 {
        if t < 0.0 { t += 1.0; }
        if t > 1.0 { t -= 1.0; }
        if t < 1.0 / 6.0 { return p + (q - p) * 6.0 * t; }
        if t < 0.5 { return q; }
        if t < 2.0 / 3.0 { return p + (q - p) * (2.0 / 3.0 - t) * 6.0; }
        p
    };
    let q = if ln < 0.5 { ln * (1.0 + sn) } else { ln + sn - ln * sn };
    let p = 2.0 * ln - q;
    [
        (hue2rgb(p, q, hn + 1.0 / 3.0) * 255.0).round().clamp(0.0, 255.0) as u8,
        (hue2rgb(p, q, hn) * 255.0).round().clamp(0.0, 255.0) as u8,
        (hue2rgb(p, q, hn - 1.0 / 3.0) * 255.0).round().clamp(0.0, 255.0) as u8,
    ]
}

pub fn relative_luminance([r, g, b]: Rgb) -> f64 {
    let to_lin = |c: u8| {
        let s = c as f64 / 255.0;
        if s <= 0.03928 { s / 12.92 } else { ((s + 0.055) / 1.055).powf(2.4) }
    };
    0.2126 * to_lin(r) + 0.7152 * to_lin(g) + 0.0722 * to_lin(b)
}

pub fn compute_contrast_ratio(a: Rgb, b: Rgb) -> f64 {
    let l1 = relative_luminance(a);
    let l2 = relative_luminance(b);
    let lighter = l1.max(l2);
    let darker = l1.min(l2);
    (((lighter + 0.05) / (darker + 0.05)) * 100.0).round() / 100.0
}

pub fn enforce_wcag_contrast(fg: Rgb, bg: Rgb, min_ratio: f64) -> (Rgb, f64) {
    let init_ratio = compute_contrast_ratio(fg, bg);
    if init_ratio >= min_ratio {
        return (fg, init_ratio);
    }
    let white_ratio = compute_contrast_ratio([255, 255, 255], bg);
    let black_ratio = compute_contrast_ratio([0, 0, 0], bg);
    let go_lighter = white_ratio >= black_ratio;
    let [h, s, start_l] = rgb_to_hsl(fg);

    let mut best_rgb = fg;
    let mut best_ratio = init_ratio;

    for step in 1..=24 {
        let t = step as f64 / 24.0;
        let next_l = if go_lighter { start_l + (1.0 - start_l) * t } else { start_l * (1.0 - t) };
        let cand = hsl_to_rgb([h, s * (1.0 - t * 0.5), next_l]);
        let ratio = compute_contrast_ratio(cand, bg);
        if ratio > best_ratio {
            best_rgb = cand;
            best_ratio = ratio;
        }
        if ratio >= min_ratio {
            return (cand, ratio);
        }
    }

    let fallback = if go_lighter { [255, 255, 255] } else { [0, 0, 0] };
    let fb_ratio = compute_contrast_ratio(fallback, bg);
    if fb_ratio >= best_ratio { (fallback, fb_ratio) } else { (best_rgb, best_ratio) }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RawExtractedPalette {
    pub dominant: Rgb,
    pub vibrant: Rgb,
    pub average_luminance: f64,
}

pub fn extract_palette_from_rgba(rgba: &[u8], width: usize, height: usize) -> RawExtractedPalette {
    let total = (rgba.len() / 4).min(width.saturating_mul(height));
    if total == 0 {
        return RawExtractedPalette {
            dominant: [24, 24, 28],
            vibrant: [56, 189, 248],
            average_luminance: 0.1,
        };
    }

    let stride = (total / 1024).max(1);
    let mut samples: Vec<Rgb> = Vec::with_capacity((total / stride) + 1);
    let mut lum_sum = 0.0f64;

    let mut i = 0;
    while i < total {
        let off = i * 4;
        if rgba[off + 3] >= 128 {
            let px = [rgba[off], rgba[off + 1], rgba[off + 2]];
            samples.push(px);
            lum_sum += relative_luminance(px);
        }
        i += stride;
    }

    if samples.is_empty() {
        return RawExtractedPalette {
            dominant: [24, 24, 28],
            vibrant: [56, 189, 248],
            average_luminance: 0.1,
        };
    }

    let k = samples.len().min(5);
    let mut centroids: Vec<Rgb> = (0..k)
        .map(|c| samples[(c * samples.len()) / k])
        .collect();
    let mut counts = vec![0i32; k];
    let mut sum_r = vec![0.0f64; k];
    let mut sum_g = vec![0.0f64; k];
    let mut sum_b = vec![0.0f64; k];

    for _ in 0..8 {
        counts.fill(0);
        sum_r.fill(0.0);
        sum_g.fill(0.0);
        sum_b.fill(0.0);

        for &[r, g, b] in &samples {
            let mut best_idx = 0usize;
            let mut best_dist = f64::INFINITY;
            for (c, &[cr, cg, cb]) in centroids.iter().enumerate() {
                let dr = r as f64 - cr as f64;
                let dg = g as f64 - cg as f64;
                let db = b as f64 - cb as f64;
                let d = dr * dr + dg * dg + db * db;
                if d < best_dist {
                    best_dist = d;
                    best_idx = c;
                }
            }
            sum_r[best_idx] += r as f64;
            sum_g[best_idx] += g as f64;
            sum_b[best_idx] += b as f64;
            counts[best_idx] += 1;
        }

        for c in 0..k {
            if counts[c] > 0 {
                let n = counts[c] as f64;
                centroids[c] = [
                    (sum_r[c] / n).round() as u8,
                    (sum_g[c] / n).round() as u8,
                    (sum_b[c] / n).round() as u8,
                ];
            }
        }
    }

    let mut dominant_idx = 0usize;
    let mut vibrant_idx = 0usize;
    let mut best_vib_score = -1.0f64;
    let n_samples = samples.len() as f64;

    for c in 0..k {
        if counts[c] > counts[dominant_idx] {
            dominant_idx = c;
        }
        let [_, sat, light] = rgb_to_hsl(centroids[c]);
        let lightness_balance = 1.0 - (light - 0.52).abs() * 1.4;
        let pop_weight = (counts[c] as f64 / n_samples).sqrt();
        let score = sat * lightness_balance.max(0.15) * (0.4 + 0.6 * pop_weight);
        if score > best_vib_score {
            best_vib_score = score;
            vibrant_idx = c;
        }
    }

    RawExtractedPalette {
        dominant: centroids[dominant_idx],
        vibrant: centroids[vibrant_idx],
        average_luminance: lum_sum / n_samples,
    }
}

pub fn build_theme_from_palette(
    extracted: RawExtractedPalette,
    prefer_dark: Option<bool>,
) -> ExtractedPalette {
    let is_dark = prefer_dark.unwrap_or(extracted.average_luminance < 0.45);
    let [dom_h, dom_s, _] = rgb_to_hsl(extracted.dominant);
    let [vib_h, vib_s, _] = rgb_to_hsl(extracted.vibrant);

    let surface_rgb = hsl_to_rgb([
        dom_h,
        (dom_s * 0.45).min(0.24),
        if is_dark { 0.11 } else { 0.96 },
    ]);
    let raw_text = if is_dark { [245, 245, 247] } else { [17, 17, 20] };
    let (primary_text, primary_ratio) = enforce_wcag_contrast(raw_text, surface_rgb, 7.0);

    let raw_muted = hsl_to_rgb([
        dom_h,
        (dom_s * 0.3).min(0.12),
        if is_dark { 0.68 } else { 0.38 },
    ]);
    let (muted_text, _) = enforce_wcag_contrast(raw_muted, surface_rgb, 4.5);

    let raw_accent = hsl_to_rgb([
        vib_h,
        vib_s.clamp(0.45, 0.85),
        if is_dark { 0.64 } else { 0.42 },
    ]);
    let (safe_accent, _) = enforce_wcag_contrast(raw_accent, surface_rgb, 4.5);

    let accent_strong = hsl_to_rgb([
        vib_h,
        (vib_s + 0.08).clamp(0.55, 0.92),
        if is_dark { 0.54 } else { 0.34 },
    ]);

    ExtractedPalette {
        accent: rgb_to_hex(safe_accent),
        accent_strong: rgb_to_hex(accent_strong),
        surface_tint: rgb_to_hex(surface_rgb),
        text_primary: rgb_to_hex(primary_text),
        text_muted: rgb_to_hex(muted_text),
        contrast_ratio: primary_ratio,
        is_dark,
    }
}
