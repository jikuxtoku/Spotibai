use std::collections::HashSet;
use chrono::Utc;
use spotibai_core::{
    get_equivalent_track_ids, is_legacy_bare_youtube_id, sanitize_artist_name,
    sanitize_daily_mix_subtitle, sanitize_track_title, BecauseYouListened, DailyMix,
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
        let cap = limit.clamp(1, 15);
        let insert_equiv = |set: &mut HashSet<String>, id: &str| {
            for eq in get_equivalent_track_ids(id) {
                set.insert(eq);
            }
            set.insert(id.to_string());
        };

        let mut hard_excluded = HashSet::new();
        insert_equiv(&mut hard_excluded, &track.identifier);
        for d in self.dismissed_repo.list_set().unwrap_or_default() {
            insert_equiv(&mut hard_excluded, &d);
        }

        let mut queue_excluded = hard_excluded.clone();
        for id in exclude_ids {
            insert_equiv(&mut queue_excluded, id);
        }

        let mut strict_excluded = queue_excluded.clone();
        for h in self.history_repo.get_recent_identifiers(35).unwrap_or_default() {
            insert_equiv(&mut strict_excluded, &h);
        }

        let filter_candidates = |items: &[Track], excluded: &HashSet<String>| -> Vec<Track> {
            let mut seen = HashSet::new();
            items
                .iter()
                .filter(|t| {
                    let is_excluded = get_equivalent_track_ids(&t.identifier)
                        .iter()
                        .any(|eq| excluded.contains(eq))
                        || excluded.contains(&t.identifier);
                    !is_excluded
                        && (t.duration_ms <= 0.0 || t.duration_ms <= 15.0 * 60.0 * 1000.0)
                        && seen.insert(t.identifier.clone())
                })
                .take(cap)
                .cloned()
                .collect()
        };

        let mut candidates = if track.identifier.starts_with("yt:")
            || is_legacy_bare_youtube_id(&track.identifier)
        {
            self.youtube
                .fetch_related_tracks(&track.identifier, cap + 10)
                .await
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let mut out = filter_candidates(&candidates, &strict_excluded);
        if out.is_empty() {
            let clean_author = sanitize_artist_name(&track.author);
            let clean_title = sanitize_track_title(&track.title, Some(&track.author));
            let query = if clean_author != "Unknown Artist" && !clean_author.is_empty() {
                if !clean_title.is_empty() {
                    format!("{clean_author} {clean_title}")
                } else {
                    format!("{clean_author} mix")
                }
            } else {
                clean_title.clone()
            };
            if !query.trim().is_empty() {
                let fallback = self
                    .youtube
                    .search(&query, SearchSource::Ytmusic, cap + 10)
                    .await
                    .unwrap_or_default();
                let mut seen_cand: HashSet<String> =
                    candidates.iter().map(|t| t.identifier.clone()).collect();
                for t in fallback {
                    if seen_cand.insert(t.identifier.clone()) {
                        candidates.push(t);
                    }
                }
            }
            out = filter_candidates(&candidates, &strict_excluded);
        }

        // Progressive relaxation so autoplay stays continuous even when recent history overlaps
        if out.is_empty() {
            out = filter_candidates(&candidates, &queue_excluded);
        }
        if out.is_empty() {
            out = filter_candidates(&candidates, &hard_excluded);
        }
        Ok(out)
    }

    pub fn dismiss_track(&self, track_identifier: &str) -> SourceResult<()> {
        self.dismissed_repo.dismiss(track_identifier)?;
        self.daily_mix_repo.clear_for_profile()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use spotibai_db::Database;

    async fn spawn_mock_yt_next_server(related_id: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else { break };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let _ = sock.read(&mut buf).await;
                    let body = serde_json::json!({
                        "contents": {
                            "twoColumnWatchNextResults": {
                                "secondaryResults": {
                                    "secondaryResults": {
                                        "results": [{
                                            "compactVideoRenderer": {
                                                "videoId": related_id,
                                                "title": { "simpleText": "Next Autoplay Song" },
                                                "shortBylineText": { "runs": [{ "text": "Related Artist" }] },
                                                "lengthText": { "simpleText": "3:15" }
                                            }
                                        }]
                                    }
                                }
                            }
                        }
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        format!("http://127.0.0.1:{}", addr.port())
    }

    #[tokio::test]
    async fn get_related_tracks_relaxes_recent_history_before_returning_empty() {
        let tmp = tempfile::tempdir().unwrap();
        let db_path = tmp.path().join("spotibai.db");
        let (db, _) = Database::open(&db_path, "C:/Music").unwrap();
        let history_repo = HistoryRepo::new(db.clone());
        let favorites_repo = FavoritesRepo::new(db.clone());
        let dismissed_repo = DismissedRepo::new(db.clone());
        let daily_mix_repo = DailyMixRepo::new(db.clone());

        let api_base = spawn_mock_yt_next_server("REL12345678").await;
        let youtube = YoutubeProvider::new(reqwest::Client::new(), tmp.path().to_path_buf())
            .with_api_base(api_base);
        let svc = DiscoveryService::new(
            history_repo.clone(),
            favorites_repo,
            dismissed_repo.clone(),
            daily_mix_repo,
            youtube,
        );

        let seed = Track {
            queue_item_id: None,
            encoded: String::new(),
            identifier: "yt:SEED1234567".into(),
            title: "Seed Song".into(),
            author: "Seed Artist".into(),
            duration_ms: 180_000.0,
            is_stream: false,
            is_seekable: true,
            uri: Some("https://www.youtube.com/watch?v=SEED1234567".into()),
            artwork_url: None,
            source: SearchSource::Ytmusic,
            isrc: None,
            album: None,
            artist_browse_id: None,
            local_path: None,
            requester: None,
            loudness_db: None,
            replay_gain_db: None,
        };
        let related_played = Track {
            identifier: "yt:REL12345678".into(),
            title: "Next Autoplay Song".into(),
            author: "Related Artist".into(),
            uri: Some("https://www.youtube.com/watch?v=REL12345678".into()),
            ..seed.clone()
        };
        history_repo.record_play(None, &related_played, "re-zero-local").unwrap();

        let res = svc.get_related_tracks(&seed, &[], 6).await.unwrap();
        assert_eq!(res.len(), 1, "must relax recent history instead of returning empty");
        assert_eq!(res[0].identifier, "yt:REL12345678");

        // Dismissed tracks must still remain strictly excluded even after relaxation
        dismissed_repo.dismiss("yt:REL12345678").unwrap();
        let res_dismissed = svc.get_related_tracks(&seed, &[], 6).await.unwrap();
        assert!(res_dismissed.is_empty());
    }
}
