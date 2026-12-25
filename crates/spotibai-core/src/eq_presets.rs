use serde::{Deserialize, Serialize};
use crate::types::{EQ_BAND_COUNT, EqualizerBand};

pub const EQ_BAND_FREQUENCIES_HZ: [f32; EQ_BAND_COUNT] = [
    25.0, 40.0, 63.0, 100.0, 160.0, 250.0, 400.0, 630.0, 1000.0, 1600.0, 2500.0, 4000.0, 6300.0,
    10000.0, 16000.0,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EqPresetCategory {
    Reference,
    Tone,
    Genre,
}

#[derive(Debug, Clone, Copy)]
pub struct BuiltinEqPresetMeta {
    pub id: &'static str,
    pub label: &'static str,
    pub category: EqPresetCategory,
    pub db_values: [f32; EQ_BAND_COUNT],
}

pub fn db_to_normalized_gain(db: f32) -> f32 {
    if !db.is_finite() {
        return 0.0;
    }
    let clamped = db.clamp(-6.0, 12.0);
    let raw = if clamped >= 0.0 { clamped / 12.0 } else { clamped / 24.0 };
    (raw * 1000.0).round() / 1000.0
}

pub fn band_gain_to_db(gain: f32) -> f32 {
    if !gain.is_finite() || gain == 0.0 {
        return 0.0;
    }
    if gain >= 0.0 { gain * 12.0 } else { gain * 24.0 }
}

pub const BUILTIN_EQ_PRESETS: [BuiltinEqPresetMeta; 16] = [
    // Reference & Target
    BuiltinEqPresetMeta {
        id: "flat",
        label: "Flat / Reference",
        category: EqPresetCategory::Reference,
        db_values: [0.0; 15],
    },
    BuiltinEqPresetMeta {
        id: "harman-target",
        label: "Harman Target",
        category: EqPresetCategory::Reference,
        db_values: [3.5, 4.5, 4.0, 2.5, 0.5, 0.0, 0.0, 0.0, 0.5, 1.5, 2.5, 2.5, 1.5, 0.5, -1.0],
    },
    BuiltinEqPresetMeta {
        id: "studio-monitor",
        label: "Studio Monitor",
        category: EqPresetCategory::Reference,
        db_values: [-1.0, 0.0, 0.5, 0.5, 0.0, 0.0, 0.0, 0.0, 0.0, 0.5, 1.2, 1.2, 1.0, 0.5, 0.0],
    },
    BuiltinEqPresetMeta {
        id: "warm-analog",
        label: "Warm / Analog",
        category: EqPresetCategory::Reference,
        db_values: [1.0, 1.5, 2.0, 2.2, 2.0, 1.5, 0.5, 0.0, 0.0, -0.5, -1.0, -1.2, -1.5, -2.2, -3.0],
    },
    // Tone Shaping
    BuiltinEqPresetMeta {
        id: "v-shape",
        label: "V-Shape",
        category: EqPresetCategory::Tone,
        db_values: [3.5, 4.5, 4.5, 3.0, 1.0, -0.5, -1.5, -2.0, -2.0, -1.0, 0.5, 2.0, 3.5, 4.0, 3.5],
    },
    BuiltinEqPresetMeta {
        id: "vocal-clarity",
        label: "Vocal Clarity",
        category: EqPresetCategory::Tone,
        db_values: [-2.5, -2.0, -1.0, -0.5, -0.5, -1.0, 0.5, 1.5, 2.5, 3.2, 3.2, 2.5, -0.5, -0.5, 0.0],
    },
    BuiltinEqPresetMeta {
        id: "bass-boost",
        label: "Bass Boost (Clean)",
        category: EqPresetCategory::Tone,
        db_values: [5.0, 5.5, 5.0, 3.5, 1.0, -1.0, -1.2, -0.5, 0.0, 0.0, 0.5, 0.8, 0.8, 0.5, 0.0],
    },
    BuiltinEqPresetMeta {
        id: "treble-detail",
        label: "Treble Detail",
        category: EqPresetCategory::Tone,
        db_values: [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.5, 1.2, 2.2, 3.2, 3.8, 4.0],
    },
    BuiltinEqPresetMeta {
        id: "late-night",
        label: "Late Night",
        category: EqPresetCategory::Tone,
        db_values: [3.5, 4.2, 4.0, 2.8, 1.2, 0.0, -0.5, -1.0, -1.2, -0.8, 0.0, 1.0, 2.0, 2.5, 2.2],
    },
    // Genre Tuning
    BuiltinEqPresetMeta {
        id: "acoustic",
        label: "Acoustic",
        category: EqPresetCategory::Genre,
        db_values: [0.0, 0.5, 1.2, 1.8, 1.8, 1.2, 0.5, 0.0, 0.5, 1.0, 1.8, 2.2, 2.2, 1.8, 1.0],
    },
    BuiltinEqPresetMeta {
        id: "classical",
        label: "Classical",
        category: EqPresetCategory::Genre,
        db_values: [1.5, 1.8, 1.5, 1.0, 0.5, 0.0, 0.0, 0.0, 0.0, 0.5, 1.0, 1.2, 1.8, 2.2, 2.0],
    },
    BuiltinEqPresetMeta {
        id: "jazz",
        label: "Jazz",
        category: EqPresetCategory::Genre,
        db_values: [1.0, 2.0, 2.5, 2.5, 1.8, 0.8, 0.0, 0.5, 1.2, 1.5, 1.5, 1.0, 1.8, 1.8, 1.0],
    },
    BuiltinEqPresetMeta {
        id: "electronic",
        label: "Electronic",
        category: EqPresetCategory::Genre,
        db_values: [4.8, 5.2, 4.5, 3.0, 0.5, -1.0, -0.8, 0.0, 0.8, 1.5, 2.0, 2.8, 3.2, 3.2, 2.8],
    },
    BuiltinEqPresetMeta {
        id: "rock",
        label: "Rock",
        category: EqPresetCategory::Genre,
        db_values: [2.0, 2.8, 3.2, 2.8, 1.5, -0.5, -1.5, -0.8, 0.5, 1.5, 2.8, 2.8, 2.0, 1.5, 1.0],
    },
    BuiltinEqPresetMeta {
        id: "hip-hop",
        label: "Hip-Hop",
        category: EqPresetCategory::Genre,
        db_values: [5.5, 5.5, 4.8, 3.0, 0.5, -1.2, -1.0, 0.0, 0.8, 2.0, 2.2, 2.0, 1.5, 2.5, 2.5],
    },
    BuiltinEqPresetMeta {
        id: "podcast",
        label: "Podcast / Spoken Word",
        category: EqPresetCategory::Genre,
        db_values: [-6.0, -5.5, -4.5, -2.5, -2.0, -1.8, 0.0, 1.5, 2.5, 3.5, 3.5, 3.0, 0.5, -1.0, -2.0],
    },
];

pub const BUILTIN_EQ_PRESET_NAMES: [&str; 16] = [
    "flat", "harman-target", "studio-monitor", "warm-analog",
    "v-shape", "vocal-clarity", "bass-boost", "treble-detail", "late-night",
    "acoustic", "classical", "jazz", "electronic", "rock", "hip-hop", "podcast",
];

pub fn resolve_eq_preset_alias(name: &str) -> String {
    let lower = name.trim().to_ascii_lowercase();
    match lower.as_str() {
        "bass" => "bass-boost".to_string(),
        "treble" => "treble-detail".to_string(),
        "vocal" => "vocal-clarity".to_string(),
        _ => lower,
    }
}

pub fn builtin_preset_by_name(name: &str) -> Option<&'static BuiltinEqPresetMeta> {
    let resolved = resolve_eq_preset_alias(name);
    BUILTIN_EQ_PRESETS.iter().find(|p| p.id == resolved)
}

pub fn preset_normalized_array(meta: &BuiltinEqPresetMeta) -> [f32; EQ_BAND_COUNT] {
    let mut out = [0.0f32; EQ_BAND_COUNT];
    for (i, &db) in meta.db_values.iter().enumerate() {
        out[i] = db_to_normalized_gain(db);
    }
    out
}

pub fn preset_bands_vec(meta: &BuiltinEqPresetMeta) -> Vec<EqualizerBand> {
    meta.db_values
        .iter()
        .enumerate()
        .map(|(i, &db)| EqualizerBand {
            band: i as u8,
            gain: db_to_normalized_gain(db),
        })
        .collect()
}

pub fn create_flat_eq_bands() -> Vec<EqualizerBand> {
    (0..EQ_BAND_COUNT as u8)
        .map(|band| EqualizerBand { band, gain: 0.0 })
        .collect()
}

pub fn bands_vec_to_array(bands: &[EqualizerBand]) -> [f32; EQ_BAND_COUNT] {
    let mut out = [0.0f32; EQ_BAND_COUNT];
    for b in bands {
        let idx = b.band as usize;
        if idx < EQ_BAND_COUNT && b.gain.is_finite() {
            out[idx] = b.gain.clamp(-0.25, 1.0);
        }
    }
    out
}

pub fn array_to_bands_vec(arr: &[f32; EQ_BAND_COUNT]) -> Vec<EqualizerBand> {
    arr.iter()
        .enumerate()
        .map(|(i, &g)| EqualizerBand {
            band: i as u8,
            gain: g.clamp(-0.25, 1.0),
        })
        .collect()
}
