use std::collections::HashSet;
use std::sync::LazyLock;
use regex::Regex;
use crate::types::SearchSource;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CanonicalTrackPrefix {
    Yt,
    Sc,
    Sp,
    Local,
}

impl CanonicalTrackPrefix {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Yt => "yt",
            Self::Sc => "sc",
            Self::Sp => "sp",
            Self::Local => "local",
        }
    }

    pub fn to_source(&self) -> SearchSource {
        match self {
            Self::Yt => SearchSource::Youtube,
            Self::Sc => SearchSource::Soundcloud,
            Self::Sp => SearchSource::Spotify,
            Self::Local => SearchSource::Local,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCanonicalTrackId {
    pub prefix: Option<CanonicalTrackPrefix>,
    pub source: Option<SearchSource>,
    pub raw_id: String,
    pub canonical_id: String,
    pub is_legacy_youtube_id: bool,
}

static LEGACY_YT_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{11}$").unwrap());
static CANONICAL_PREFIX_REGEX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(yt|sc|sp|local):(.+)$").unwrap());

pub fn is_legacy_bare_youtube_id(id: &str) -> bool {
    LEGACY_YT_REGEX.is_match(id.trim())
}

pub fn source_to_canonical_prefix(source: &str) -> Option<CanonicalTrackPrefix> {
    match source {
        "yt" | "youtube" | "ytmusic" => Some(CanonicalTrackPrefix::Yt),
        "sc" | "soundcloud" => Some(CanonicalTrackPrefix::Sc),
        "sp" | "spotify" => Some(CanonicalTrackPrefix::Sp),
        "local" => Some(CanonicalTrackPrefix::Local),
        _ => None,
    }
}

pub fn to_canonical_track_id(source: SearchSource, raw_id: &str) -> String {
    let trimmed = raw_id.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Some(caps) = CANONICAL_PREFIX_REGEX.captures(trimmed) {
        return format!("{}:{}", &caps[1], caps[2].trim());
    }
    if let Some(prefix) = source_to_canonical_prefix(source.as_str()) {
        return format!("{}:{}", prefix.as_str(), trimmed);
    }
    trimmed.to_string()
}

pub fn parse_canonical_track_id(id: &str) -> ParsedCanonicalTrackId {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return ParsedCanonicalTrackId {
            prefix: None,
            source: None,
            raw_id: String::new(),
            canonical_id: String::new(),
            is_legacy_youtube_id: false,
        };
    }

    if let Some(caps) = CANONICAL_PREFIX_REGEX.captures(trimmed) {
        let prefix = match &caps[1] {
            "yt" => CanonicalTrackPrefix::Yt,
            "sc" => CanonicalTrackPrefix::Sc,
            "sp" => CanonicalTrackPrefix::Sp,
            _ => CanonicalTrackPrefix::Local,
        };
        let raw_id = caps[2].trim().to_string();
        return ParsedCanonicalTrackId {
            prefix: Some(prefix),
            source: Some(prefix.to_source()),
            canonical_id: format!("{}:{}", prefix.as_str(), raw_id),
            raw_id,
            is_legacy_youtube_id: false,
        };
    }

    if LEGACY_YT_REGEX.is_match(trimmed) {
        return ParsedCanonicalTrackId {
            prefix: Some(CanonicalTrackPrefix::Yt),
            source: Some(SearchSource::Youtube),
            raw_id: trimmed.to_string(),
            canonical_id: format!("yt:{trimmed}"),
            is_legacy_youtube_id: true,
        };
    }

    ParsedCanonicalTrackId {
        prefix: None,
        source: None,
        raw_id: trimmed.to_string(),
        canonical_id: trimmed.to_string(),
        is_legacy_youtube_id: false,
    }
}

pub fn strip_canonical_prefix(id: &str) -> String {
    parse_canonical_track_id(id).raw_id
}

pub fn is_same_track_id(a: &str, b: &str) -> bool {
    let trim_a = a.trim();
    let trim_b = b.trim();
    if trim_a.is_empty() || trim_b.is_empty() {
        return false;
    }
    if trim_a == trim_b {
        return true;
    }
    let pa = parse_canonical_track_id(trim_a);
    let pb = parse_canonical_track_id(trim_b);
    if pa.canonical_id == pb.canonical_id {
        return true;
    }
    if (pa.prefix == Some(CanonicalTrackPrefix::Local) && pb.prefix.is_none())
        || (pb.prefix == Some(CanonicalTrackPrefix::Local) && pa.prefix.is_none())
    {
        return pa.raw_id.eq_ignore_ascii_case(&pb.raw_id);
    }
    false
}

pub fn get_equivalent_track_ids(id: &str) -> Vec<String> {
    let trimmed = id.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let parsed = parse_canonical_track_id(trimmed);
    let mut out = Vec::with_capacity(3);
    let mut seen = HashSet::with_capacity(3);
    for cand in [trimmed.to_string(), parsed.canonical_id.clone()] {
        if seen.insert(cand.clone()) {
            out.push(cand);
        }
    }
    if parsed.prefix == Some(CanonicalTrackPrefix::Yt) && LEGACY_YT_REGEX.is_match(&parsed.raw_id) {
        if seen.insert(parsed.raw_id.clone()) {
            out.push(parsed.raw_id);
        }
    } else if parsed.prefix == Some(CanonicalTrackPrefix::Local) && !parsed.raw_id.is_empty() {
        if seen.insert(parsed.raw_id.clone()) {
            out.push(parsed.raw_id);
        }
    }
    out
}
