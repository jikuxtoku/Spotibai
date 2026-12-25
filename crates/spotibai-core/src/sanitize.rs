use std::collections::HashSet;
use std::sync::LazyLock;
use regex::Regex;

static CUSTOM_EMOTE_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<a?:[a-zA-Z0-9_]+:\d+>").unwrap());
static KEYCAP_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[#*0-9]\u{FE0F}?\u{20E3}").unwrap());
static WS_RUN_REGEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[ \t]{2,}").unwrap());
static ALL_WS_REGEX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").unwrap());

static ARTIST_SUFFIXES: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    vec![
        Regex::new(r"(?i)\s*[-–—]\s*topic\s*$").unwrap(),
        Regex::new(r"(?i)\s*(?:[-–—]\s*)?vevo\s*$").unwrap(),
        Regex::new(r"(?i)\s*[-–—]\s*official(?:\s+(?:music\s+)?channel)?\s*$").unwrap(),
        Regex::new(r"(?i)\s+official(?:\s+music)?\s+channel\s*$").unwrap(),
        Regex::new(r"(?i)\s*\(\s*official(?:\s+(?:music\s+)?channel)?\s*\)\s*$").unwrap(),
    ]
});

const CLUTTER_INNER: &str = concat!(
    r"official\s+(?:music\s+|lyric(?:s)?\s+|audio\s+|visualizer\s+|visualiser\s+|performance\s+|hd\s+|4k\s+|live\s+)?(?:video|audio|visualizer|visualiser|mv|m/v|stream|track)",
    r"|official\s+music\s+video|official\s+lyric(?:s)?\s+video|official\s+audio",
    r"|official\s+visualizer|official\s+visualiser|official\s+video|official\s+mv|official\s+m/v|official",
    r"|music\s+video|lyric(?:s)?\s+video|color\s+coded\s+lyrics|colour\s+coded\s+lyrics",
    r"|performance\s+video|dance\s+practice|video\s+clip|clip\s+officiel",
    r"|with\s+lyrics|w/\s*lyrics|audio\s+only|full\s+audio|high\s+quality",
    r"|lyrics|audio|visualizer|visualiser|hd|hq|4k|8k|uhd|mv|m/v",
);

static BRACKETED_CLUTTER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(
        r"(?i)\s*[(\[【]\s*(?:{CLUTTER_INNER})(?:\s*[/|,-]\s*(?:{CLUTTER_INNER}))*\s*[)\]】]"
    ))
    .unwrap()
});

static TRAILING_CLUTTER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"(?i)\s*(?:\||//|[-–—])\s*(?:{CLUTTER_INNER})\s*$")).unwrap()
});

static DAILY_MIX_TOPIC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\s*[-–—]\s*topic\b").unwrap());
static DAILY_MIX_VEVO: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)(?:\s*[-–—]\s*)?\s*vevo\b").unwrap());
static SPACE_COMMA: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+,").unwrap());

fn is_emoji_codepoint(c: char) -> bool {
    let cp = c as u32;
    matches!(
        cp,
        0x1F1E6..=0x1F1FF // Regional indicators
        | 0x1F3FB..=0x1F3FF // Skin tone modifiers
        | 0xE0020..=0xE007F // Tag sequences
        | 0xFE0E | 0xFE0F | 0x200D | 0x20E3 // Variation / ZWJ / keycap
        | 0x1F300..=0x1FAFF // Symbols & pictographs, emoticons, transport, supplemental
        | 0x2600..=0x27BF   // Misc symbols & dingbats
        | 0x2300..=0x23FF   // Misc technical emojis (watch, hourglass, etc.)
        | 0x2B00..=0x2BFF   // Misc symbols & arrows
    )
}

pub fn strip_emojis(text: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let s = CUSTOM_EMOTE_REGEX.replace_all(text, " ");
    let s = KEYCAP_REGEX.replace_all(&s, " ");
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if is_emoji_codepoint(c) {
            // Preserve spacing on pictographs, drop bare modifiers
            if !matches!(c as u32, 0xFE0E | 0xFE0F | 0x200D | 0x20E3 | 0x1F3FB..=0x1F3FF | 0xE0020..=0xE007F) {
                out.push(' ');
            }
        } else {
            out.push(c);
        }
    }
    if out.contains('\n') {
        out.lines()
            .map(|line| WS_RUN_REGEX.replace_all(line, " ").trim().to_string())
            .collect::<Vec<_>>()
            .join("\n")
            .trim()
            .to_string()
    } else {
        WS_RUN_REGEX.replace_all(&out, " ").trim().to_string()
    }
}

fn collapse_ws(s: &str) -> String {
    ALL_WS_REGEX.replace_all(s, " ").trim().to_string()
}

pub fn sanitize_artist_name(author: &str) -> String {
    let mut cleaned = collapse_ws(&strip_emojis(author));
    if cleaned.is_empty() {
        return "Unknown Artist".to_string();
    }
    loop {
        let prev = cleaned.clone();
        for pat in ARTIST_SUFFIXES.iter() {
            cleaned = pat.replace(&cleaned, "").trim().to_string();
        }
        if cleaned == prev {
            break;
        }
    }
    let final_s = collapse_ws(&cleaned);
    if final_s.is_empty() {
        "Unknown Artist".to_string()
    } else {
        final_s
    }
}

pub fn sanitize_track_title(title: &str, author: Option<&str>) -> String {
    let original = collapse_ws(&strip_emojis(title));
    if original.is_empty() {
        return String::new();
    }
    let mut cleaned = original.clone();
    loop {
        let prev = cleaned.clone();
        cleaned = BRACKETED_CLUTTER.replace_all(&cleaned, " ").to_string();
        cleaned = TRAILING_CLUTTER.replace(&cleaned, "").to_string();
        cleaned = collapse_ws(&cleaned);
        if cleaned == prev {
            break;
        }
    }
    if let Some(a) = author {
        let clean_author = sanitize_artist_name(a);
        if !clean_author.is_empty() && clean_author != "Unknown Artist" {
            let pat_str = format!(r"(?i)^{}\s*[-–—]\s+(.+)$", regex::escape(&clean_author));
            if let Ok(re) = Regex::new(&pat_str) {
                if let Some(caps) = re.captures(&cleaned) {
                    let rem = collapse_ws(&caps[1]);
                    if !rem.is_empty() {
                        cleaned = rem;
                    }
                }
            }
        }
    }
    let final_s = collapse_ws(&cleaned);
    if final_s.is_empty() { original } else { final_s }
}

pub fn sanitize_daily_mix_subtitle(subtitle: &str, seed_artists: Option<&[String]>) -> String {
    if let Some(seeds) = seed_artists {
        if !seeds.is_empty() {
            let mut seen = HashSet::new();
            let mut cleaned = Vec::new();
            for artist in seeds {
                let name = sanitize_artist_name(artist);
                if name.is_empty() || name == "Unknown Artist" {
                    continue;
                }
                if seen.insert(name.to_lowercase()) {
                    cleaned.push(name);
                }
            }
            if !cleaned.is_empty() {
                let shown: Vec<&str> = cleaned.iter().take(3).map(|s| s.as_str()).collect();
                let suffix = if cleaned.len() > 3 { " and more" } else { "" };
                return format!("Featuring {}{suffix}", shown.join(", "));
            }
        }
    }
    let s = strip_emojis(subtitle);
    let s = DAILY_MIX_TOPIC.replace_all(&s, "");
    let s = DAILY_MIX_VEVO.replace_all(&s, "");
    let s = SPACE_COMMA.replace_all(&s, ",");
    collapse_ws(&s)
}
