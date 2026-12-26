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

/// 1:1 Rust port of `apps/re-zero/src/lib/colorExtractor.ts` `PastelAccentTheme`
/// so native extraction eliminates multi-MB base64 IPC & offscreen `<canvas>` decoding.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PastelAccentTheme {
    pub light_wash: String,
    pub light_edge: String,
    pub light_glow: String,
    pub dark_wash: String,
    pub dark_edge: String,
    pub dark_glow: String,
    pub light_orbs: [String; 3],
    pub dark_orbs: [String; 3],
    pub hue: i32,
}

impl Default for PastelAccentTheme {
    fn default() -> Self {
        Self {
            light_wash: "linear-gradient(90deg, rgba(247, 221, 210, 0.72) 0%, rgba(244, 206, 191, 0.94) 100%)".into(),
            light_edge: "rgba(227, 168, 145, 0.95)".into(),
            light_glow: "radial-gradient(circle at 28% 35%, rgba(247, 221, 210, 0.72), transparent 68%)".into(),
            dark_wash: "linear-gradient(90deg, rgba(196, 126, 102, 0.24) 0%, rgba(214, 142, 116, 0.38) 100%)".into(),
            dark_edge: "rgba(229, 164, 140, 0.62)".into(),
            dark_glow: "radial-gradient(circle at 28% 35%, rgba(206, 132, 108, 0.28), transparent 68%)".into(),
            light_orbs: [
                "hsla(18, 68%, 82%, 0.58)".into(),
                "hsla(215, 58%, 84%, 0.48)".into(),
                "hsla(332, 52%, 85%, 0.44)".into(),
            ],
            dark_orbs: [
                "hsla(18, 56%, 44%, 0.34)".into(),
                "hsla(222, 54%, 42%, 0.30)".into(),
                "hsla(318, 46%, 40%, 0.26)".into(),
            ],
            hue: 18,
        }
    }
}

fn rgb_to_hsl_int(rgb: Rgb) -> (i32, i32, i32) {
    let [h, s, l] = rgb_to_hsl(rgb);
    (
        ((h.round() as i32) + 360) % 360,
        (s * 100.0).round() as i32,
        (l * 100.0).round() as i32,
    )
}

pub fn sample_top_three_rgb(rgba: &[u8], width: usize, height: usize) -> Vec<Rgb> {
    let total = (rgba.len() / 4).min(width.saturating_mul(height));
    if total == 0 {
        return Vec::new();
    }
    let mut buckets = [(0usize, 0.0f64, 0.0f64, 0.0f64, 0.0f64); 18];
    for (idx, b) in buckets.iter_mut().enumerate() {
        b.0 = idx;
    }
    let mut fb_w = 0.0f64;
    let mut fb_r = 0.0f64;
    let mut fb_g = 0.0f64;
    let mut fb_b = 0.0f64;

    for i in 0..total {
        let base = i * 4;
        let r = rgba[base];
        let g = rgba[base + 1];
        let b = rgba[base + 2];
        let a = rgba[base + 3];
        if a < 180 {
            continue;
        }
        let (h, s, l) = rgb_to_hsl_int([r, g, b]);
        fb_w += 1.0;
        fb_r += r as f64;
        fb_g += g as f64;
        fb_b += b as f64;
        if l < 14 || l > 90 || s < 14 {
            continue;
        }
        let lum_w = 1.0 - ((l - 52).abs() as f64 / 52.0);
        let sat_w = (s as f64 / 100.0) * 1.4;
        let w = (lum_w * sat_w).max(0.05);
        let bi = ((h as usize) / 20) % 18;
        buckets[bi].1 += w;
        buckets[bi].2 += r as f64 * w;
        buckets[bi].3 += g as f64 * w;
        buckets[bi].4 += b as f64 * w;
    }

    let mut sorted: Vec<_> = buckets.into_iter().filter(|b| b.1 > 0.2).collect();
    sorted.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));

    let mut chosen: Vec<(usize, f64, f64, f64, f64)> = Vec::with_capacity(3);
    for cand in sorted {
        if chosen.len() >= 3 {
            break;
        }
        let too_close = chosen.iter().any(|c| {
            let d = c.0.abs_diff(cand.0);
            d.min(18 - d) < 2
        });
        if !too_close {
            chosen.push(cand);
        }
    }

    if !chosen.is_empty() {
        return chosen
            .into_iter()
            .map(|b| [
                (b.2 / b.1).round().clamp(0.0, 255.0) as u8,
                (b.3 / b.1).round().clamp(0.0, 255.0) as u8,
                (b.4 / b.1).round().clamp(0.0, 255.0) as u8,
            ])
            .collect();
    }
    if fb_w > 0.0 {
        return vec![[
            (fb_r / fb_w).round().clamp(0.0, 255.0) as u8,
            (fb_g / fb_w).round().clamp(0.0, 255.0) as u8,
            (fb_b / fb_w).round().clamp(0.0, 255.0) as u8,
        ]];
    }
    Vec::new()
}

pub fn build_pastel_theme_from_palette(colors: &[Rgb]) -> PastelAccentTheme {
    let primary = colors.first().copied().unwrap_or([220, 170, 150]);
    let (hue1, raw_sat1, _) = rgb_to_hsl_int(primary);
    if raw_sat1 < 8 {
        return PastelAccentTheme {
            light_wash: "linear-gradient(90deg, rgba(232, 230, 227, 0.72) 0%, rgba(221, 218, 214, 0.94) 100%)".into(),
            light_edge: "rgba(180, 176, 170, 0.95)".into(),
            light_glow: "radial-gradient(circle at 28% 35%, rgba(225, 222, 218, 0.75), transparent 68%)".into(),
            dark_wash: "linear-gradient(90deg, rgba(160, 160, 168, 0.20) 0%, rgba(185, 185, 194, 0.34) 100%)".into(),
            dark_edge: "rgba(210, 210, 218, 0.52)".into(),
            dark_glow: "radial-gradient(circle at 28% 35%, rgba(165, 165, 175, 0.22), transparent 68%)".into(),
            light_orbs: [
                "hsla(30, 18%, 84%, 0.55)".into(),
                "hsla(220, 16%, 84%, 0.45)".into(),
                "hsla(15, 14%, 86%, 0.40)".into(),
            ],
            dark_orbs: [
                "hsla(240, 12%, 44%, 0.28)".into(),
                "hsla(215, 14%, 38%, 0.24)".into(),
                "hsla(280, 10%, 40%, 0.22)".into(),
            ],
            hue: 28,
        };
    }

    let (hue2, raw_sat2) = colors
        .get(1)
        .map(|&c| {
            let (h, s, _) = rgb_to_hsl_int(c);
            (h, s)
        })
        .unwrap_or(((hue1 + 48) % 360, (raw_sat1 - 8).max(32)));
    let (hue3, raw_sat3) = colors
        .get(2)
        .map(|&c| {
            let (h, s, _) = rgb_to_hsl_int(c);
            (h, s)
        })
        .unwrap_or(((hue1 + 205) % 360, (raw_sat1 - 12).max(28)));

    let ls1 = raw_sat1.clamp(42, 68);
    let ds1 = raw_sat1.clamp(36, 62);
    let ls2 = raw_sat2.clamp(36, 64);
    let ds2 = raw_sat2.clamp(32, 58);
    let ls3 = raw_sat3.clamp(34, 60);
    let ds3 = raw_sat3.clamp(30, 54);

    PastelAccentTheme {
        light_wash: format!("linear-gradient(90deg, hsla({hue1}, {ls1}%, 90%, 0.74) 0%, hsla({hue1}, {}%, 84%, 0.94) 100%)", (ls1 + 6).min(74)),
        light_edge: format!("hsla({hue1}, {}%, 68%, 0.95)", (ls1 + 10).min(76)),
        light_glow: format!("radial-gradient(circle at 28% 35%, hsla({hue1}, {ls1}%, 86%, 0.74), transparent 68%)"),
        dark_wash: format!("linear-gradient(90deg, hsla({hue1}, {ds1}%, 42%, 0.24) 0%, hsla({hue1}, {ds1}%, 50%, 0.40) 100%)"),
        dark_edge: format!("hsla({hue1}, {}%, 64%, 0.62)", (ds1 + 12).min(72)),
        dark_glow: format!("radial-gradient(circle at 28% 35%, hsla({hue1}, {ds1}%, 40%, 0.30), transparent 68%)"),
        light_orbs: [
            format!("hsla({hue1}, {ls1}%, 80%, 0.60)"),
            format!("hsla({hue2}, {ls2}%, 82%, 0.50)"),
            format!("hsla({hue3}, {ls3}%, 84%, 0.44)"),
        ],
        dark_orbs: [
            format!("hsla({hue1}, {ds1}%, 44%, 0.36)"),
            format!("hsla({hue2}, {ds2}%, 40%, 0.30)"),
            format!("hsla({hue3}, {ds3}%, 38%, 0.26)"),
        ],
        hue: hue1,
    }
}

pub fn extract_pastel_theme_from_rgba(rgba: &[u8], width: usize, height: usize) -> PastelAccentTheme {
    let top = sample_top_three_rgb(rgba, width, height);
    if top.is_empty() {
        PastelAccentTheme::default()
    } else {
        build_pastel_theme_from_palette(&top)
    }
}

#[cfg(test)]
mod pastel_tests {
    use super::*;

    #[test]
    fn extracts_pastel_theme_matching_js_shape() {
        let mut rgba = Vec::with_capacity(16 * 4);
        for _ in 0..8 {
            rgba.extend_from_slice(&[50, 140, 230, 255]);
        }
        for _ in 0..8 {
            rgba.extend_from_slice(&[230, 90, 120, 255]);
        }
        let t = extract_pastel_theme_from_rgba(&rgba, 4, 4);
        assert!(t.light_wash.starts_with("linear-gradient"));
        assert!(t.light_orbs[0].starts_with("hsla("));
        assert!(t.dark_orbs[0].starts_with("hsla("));
    }
}
