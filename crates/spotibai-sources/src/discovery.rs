use std::collections::HashSet;
use chrono::Utc;
use spotibai_core::{
    sanitize_artist_name, sanitize_daily_mix_subtitle, BecauseYouListened, DailyMix,
    DiscoveryHomeResponse, SearchSource, Track,
};
use spotibai_db::{DailyMixRepo, DismissedRepo, FavoritesRepo, HistoryRepo};
use crate::error::SourceResult;
use crate::youtube::YoutubeProvider;

#[derive(Clone)]
pub struct DiscoveryService {
    history_repo: HistoryRepo,
    favorites_repo: FavoritesRepo,
    dismissed_repo: DismissedRepo,
    daily_mix_repo: DailyMixRepo,
    youtube: YoutubeProvider,
}

impl DiscoveryService {
    pub fn new(
        history_repo: HistoryRepo,
        favorites_repo: FavoritesRepo,
        dismissed_repo: DismissedRepo,
        daily_mix_repo: DailyMixRepo,
        youtube: YoutubeProvider,
    ) -> Self {
        Self {
            history_repo,
            favorites_repo,
            dismissed_repo,
            daily_mix_repo,
            youtube,
        }
    }

    pub async fn get_home_discovery(&self) -> SourceResult<DiscoveryHomeResponse> {
        let daily_mix = self.get_daily_mix(false).await?;
        let recent = self.history_repo.list_recent(10, true).unwrap_or_default();
        let because_you_listened = if let Some(first) = recent.first() {
            let related = self
                .get_related_tracks(&first.track, &[], 8)
                .await
                .unwrap_or_default();
            if related.is_empty() {
                None
            } else {
                Some(BecauseYouListened {
                    seed_title: first.track.title.clone(),
                    seed_author: sanitize_artist_name(&first.track.author),
                    seed_artwork_url: first.track.artwork_url.clone(),
                    tracks: related,
                })
            }
        } else {
            None
        };

        let dismissed = self.dismissed_repo.list_set().unwrap_or_default();
        let recent_ids: HashSet<String> = self
            .history_repo
            .get_recent_identifiers(35)
            .unwrap_or_default()
            .into_iter()
            .collect();
        let rediscover: Vec<Track> = self
            .favorites_repo
            .list()
            .unwrap_or_default()
            .into_iter()
            .map(|f| f.track)
            .filter(|t| !dismissed.contains(&t.identifier) && !recent_ids.contains(&t.identifier))
            .take(10)
            .collect();

        Ok(DiscoveryHomeResponse {
            daily_mix,
            because_you_listened,
            rediscover,
        })
    }

    pub async fn get_daily_mix(&self, force_refresh: bool) -> SourceResult<DailyMix> {
        let date_key = Utc::now().format("%Y-%m-%d").to_string();
        let dismissed = self.dismissed_repo.list_set().unwrap_or_default();
        if !force_refresh {
            if let Ok(Some(mut cached)) = self.daily_mix_repo.get(&date_key) {
                cached.tracks.retain(|t| !dismissed.contains(&t.identifier));
                return Ok(cached);
            }
        }

        let favs = self.favorites_repo.list().unwrap_or_default();
        let recent = self.history_repo.list_recent(30, true).unwrap_or_default();
        let mut familiar: Vec<Track> = Vec::new();
        let mut seen = HashSet::new();
        for t in favs.into_iter().map(|f| f.track).chain(recent.into_iter().map(|h| h.track)) {
            if dismissed.contains(&t.identifier) {
                continue;
            }
            if seen.insert(t.identifier.clone()) {
                familiar.push(t);
            }
            if familiar.len() >= 10 {
                break;
            }
        }

        let mut seed_artists: Vec<String> = Vec::new();
        for t in &familiar {
            let a = sanitize_artist_name(&t.author);
            if a != "Unknown Artist" && !seed_artists.iter().any(|x| x.eq_ignore_ascii_case(&a)) {
                seed_artists.push(a);
            }
            if seed_artists.len() >= 3 {
                break;
            }
        }

        let mut fresh: Vec<Track> = Vec::new();
        for seed in &seed_artists {
            if let Ok(found) = self
                .youtube
                .search(&format!("{seed} mix"), SearchSource::Ytmusic, 8)
                .await
            {
                for t in found {
                    if dismissed.contains(&t.identifier) {
                        continue;
                    }
                    if seen.insert(t.identifier.clone()) {
                        fresh.push(t);
                    }
                }
            }
        }

        // Interleave ~40% familiar / ~60% fresh up to 25 tracks (dismissed already excluded upfront)
        let mut tracks = Vec::with_capacity(25);
        let mut fi = 0;
        let mut ri = 0;
        while tracks.len() < 25 && (fi < familiar.len() || ri < fresh.len()) {
            if fi < familiar.len() {
                tracks.push(familiar[fi].clone());
                fi += 1;
            }
            for _ in 0..2 {
                if ri < fresh.len() && tracks.len() < 25 {
                    tracks.push(fresh[ri].clone());
                    ri += 1;
                }
            }
        }

        let subtitle = if seed_artists.is_empty() {
            "Play a few songs to personalize your Daily Mix".to_string()
        } else {
            sanitize_daily_mix_subtitle("", Some(&seed_artists))
        };

        let mix = DailyMix {
            date_key,
            generated_at: Utc::now().to_rfc3339(),
            subtitle,
            seed_artists,
            tracks,
        };
        let _ = self.daily_mix_repo.save(&mix);
        Ok(mix)
    }

    pub async fn get_related_tracks(
        &self,
        track: &Track,
        exclude_ids: &[String],
        limit: usize,
    ) -> SourceResult<Vec<Track>> {
        let mut excluded: HashSet<String> = exclude_ids.iter().cloned().collect();
        excluded.insert(track.identifier.clone());
        for d in self.dismissed_repo.list_set().unwrap_or_default() {
            excluded.insert(d);
        }
        for h in self.history_repo.get_recent_identifiers(35).unwrap_or_default() {
            excluded.insert(h);
        }

        let mut candidates = if track.identifier.starts_with("yt:") || track.identifier.len() == 11 {
            self.youtube
                .fetch_related_tracks(&track.identifier, limit + 6)
                .await
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        if candidates.is_empty() {
            let query = format!("{} mix", sanitize_artist_name(&track.author));
            candidates = self
                .youtube
                .search(&query, SearchSource::Ytmusic, limit + 6)
                .await
                .unwrap_or_default();
        }

        let out: Vec<Track> = candidates
            .into_iter()
            .filter(|t| {
                !excluded.contains(&t.identifier)
                    && (t.duration_ms <= 0.0 || t.duration_ms <= 15.0 * 60.0 * 1000.0)
            })
            .take(limit.clamp(1, 15))
            .collect();
        Ok(out)
    }

    pub fn dismiss_track(&self, track_identifier: &str) -> SourceResult<()> {
        self.dismissed_repo.dismiss(track_identifier)?;
        self.daily_mix_repo.clear_for_profile()?;
        Ok(())
    }
}
