use chrono::Utc;
use spotibai_core::{
    parse_canonical_track_id, sanitize_artist_name, ArtistProfile, ArtistSortKey, ArtistTrackItem,
};
use spotibai_db::{ArtistCacheRepo, HistoryRepo};
use crate::error::SourceResult;
use crate::local_music::LocalMusicService;
use crate::youtube::YoutubeProvider;

const ARTIST_CACHE_TTL_MS: i64 = 6 * 60 * 60 * 1000;
const RANKING_FORMULA: &str = "0.70 * log10(views+1)/maxLogViews + 0.30 * userPlays/maxUserPlays";

#[derive(Clone)]
pub struct ArtistProfileService {
    artist_cache_repo: ArtistCacheRepo,
    history_repo: HistoryRepo,
    local_music: LocalMusicService,
    youtube: YoutubeProvider,
}

impl ArtistProfileService {
    pub fn new(
        artist_cache_repo: ArtistCacheRepo,
        history_repo: HistoryRepo,
        local_music: LocalMusicService,
        youtube: YoutubeProvider,
    ) -> Self {
        Self {
            artist_cache_repo,
            history_repo,
            local_music,
            youtube,
        }
    }

    pub async fn get_profile(
        &self,
        artist_name: &str,
        force_refresh: bool,
        browse_id: Option<&str>,
    ) -> SourceResult<ArtistProfile> {
        let sanitized = sanitize_artist_name(artist_name);
        let key = sanitized.to_lowercase();
        let play_counts = self.history_repo.get_user_play_counts_by_track().unwrap_or_default();

        if !force_refresh {
            if let Ok(Some(mut cached)) = self.artist_cache_repo.get(&key) {
                rehydrate_user_plays(&mut cached, &play_counts);
                return Ok(cached);
            }
        }

        let raw = self.youtube.fetch_artist_data(&sanitized, 25).await?;
        let mut tracks: Vec<ArtistTrackItem> = raw.tracks;

        // Merge matching local tracks
        let local_matches = self.local_music.search_as_tracks(&sanitized, 15);
        for lt in local_matches {
            if !tracks.iter().any(|t| t.track.identifier == lt.identifier) {
                tracks.push(ArtistTrackItem {
                    track: lt,
                    view_count: None,
                    user_plays: 0,
                    published_label: None,
                    published_days_ago: None,
                    popularity_score: 0.0,
                });
            }
        }

        let mut profile = ArtistProfile {
            artist_name: artist_name.to_string(),
            sanitized_name: sanitized,
            browse_id: browse_id.map(str::to_string).or(raw.browse_id),
            image_url: raw.image_url,
            banner_url: raw.banner_url,
            subscriber_text: raw.subscriber_text,
            total_user_plays: 0,
            available_sorts: vec![ArtistSortKey::Popularity, ArtistSortKey::UserPlays],
            ranking_formula: RANKING_FORMULA.to_string(),
            tracks,
            releases: raw.releases,
            cached_at: Utc::now().to_rfc3339(),
        };
        rehydrate_user_plays(&mut profile, &play_counts);
        let _ = self.artist_cache_repo.set(&key, &profile, ARTIST_CACHE_TTL_MS);
        Ok(profile)
    }
}

fn rehydrate_user_plays(
    profile: &mut ArtistProfile,
    play_counts: &std::collections::HashMap<String, u64>,
) {
    let mut total_plays = 0u64;
    let mut max_plays = 0u64;
    let mut max_log_views = 0.0f64;
    let mut has_views = false;
    let mut has_dates = false;

    for item in &mut profile.tracks {
        let norm = parse_canonical_track_id(&item.track.identifier).canonical_id;
        let plays = play_counts.get(&norm).copied().unwrap_or(0);
        item.user_plays = plays;
        total_plays += plays;
        max_plays = max_plays.max(plays);
        if let Some(v) = item.view_count {
            has_views = true;
            max_log_views = max_log_views.max((v + 1.0).log10());
        }
        if item.published_days_ago.is_some() {
            has_dates = true;
        }
    }

    let n = profile.tracks.len().max(1) as f64;
    for (idx, item) in profile.tracks.iter_mut().enumerate() {
        let norm_plays = if max_plays > 0 { item.user_plays as f64 / max_plays as f64 } else { 0.0 };
        item.popularity_score = if has_views && max_log_views > 0.0 {
            let norm_views = item
                .view_count
                .map(|v| (v + 1.0).log10() / max_log_views)
                .unwrap_or(0.0);
            0.70 * norm_views + 0.30 * norm_plays
        } else {
            let rel = 1.0 - (idx as f64 / n);
            0.60 * norm_plays + 0.40 * rel
        };
    }

    let mut sorts = vec![ArtistSortKey::Popularity];
    if has_views {
        sorts.push(ArtistSortKey::Views);
    }
    sorts.push(ArtistSortKey::UserPlays);
    if has_dates {
        sorts.push(ArtistSortKey::ReleaseDate);
    }
    profile.available_sorts = sorts;
    profile.total_user_plays = total_plays;
}
