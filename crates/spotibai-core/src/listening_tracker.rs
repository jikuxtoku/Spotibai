use chrono::Utc;
use uuid::Uuid;
use crate::state_machine::{should_accumulate_listening_time, PlayerMachineState};
use crate::types::{ListeningCommitRequest, Track};

pub const STREAM_PLAY_THRESHOLD_MS: f64 = 30_000.0;
pub const MIN_COMMIT_DELTA_MS: f64 = 500.0;
pub const MAX_SINGLE_DELTA_MS: f64 = 5.0 * 60.0 * 1000.0;

pub fn play_count_threshold_ms(duration_ms: f64) -> f64 {
    if duration_ms.is_finite() && duration_ms > 0.0 {
        (duration_ms * 0.5).round()
    } else {
        STREAM_PLAY_THRESHOLD_MS
    }
}

pub struct ListeningTracker {
    play_session_id: Option<String>,
    track: Option<Track>,
    is_accumulating: bool,
    last_tick_ms: Option<i64>,
    accumulated_ms: f64,
    committed_ms: f64,
    counted_play: bool,
    committed_counted_play: bool,
}

impl Default for ListeningTracker {
    fn default() -> Self {
        Self::new()
    }
}

impl ListeningTracker {
    pub fn new() -> Self {
        Self {
            play_session_id: None,
            track: None,
            is_accumulating: false,
            last_tick_ms: None,
            accumulated_ms: 0.0,
            committed_ms: 0.0,
            counted_play: false,
            committed_counted_play: false,
        }
    }

    fn sample_elapsed_at(&mut self, now_ms: i64) {
        if !self.is_accumulating {
            return;
        }
        let (Some(last), Some(track)) = (self.last_tick_ms, self.track.as_ref()) else {
            return;
        };
        self.last_tick_ms = Some(now_ms);
        let raw_delta = (now_ms - last) as f64;
        if raw_delta <= 0.0 {
            return;
        }
        let clamped = raw_delta.min(MAX_SINGLE_DELTA_MS);
        self.accumulated_ms += clamped;
        if !self.counted_play && self.accumulated_ms >= play_count_threshold_ms(track.duration_ms) {
            self.counted_play = true;
        }
    }

    fn build_commit(&mut self, force: bool) -> Option<ListeningCommitRequest> {
        let track = self.track.clone()?;
        let session_id = self.play_session_id.clone()?;
        let delta_ms = (self.accumulated_ms - self.committed_ms).round().max(0.0);
        let newly_counted = self.counted_play && !self.committed_counted_play;
        if !newly_counted {
            if force {
                if delta_ms <= 0.0 {
                    return None;
                }
            } else if delta_ms < MIN_COMMIT_DELTA_MS {
                return None;
            }
        }
        let total_ms = self.accumulated_ms.round().max(0.0);
        self.committed_ms = total_ms;
        if self.counted_play {
            self.committed_counted_play = true;
        }
        Some(ListeningCommitRequest {
            play_session_id: session_id,
            track,
            delta_listened_ms: delta_ms,
            total_listened_ms: total_ms,
            counted_play: self.counted_play,
        })
    }

    pub fn start_session_at(
        &mut self,
        track: Track,
        initial_state: &PlayerMachineState,
        now_ms: i64,
    ) -> Option<ListeningCommitRequest> {
        let prev = self.flush_at(true, now_ms);
        self.play_session_id = Some(format!("ps-{}-{}", now_ms, &Uuid::new_v4().simple().to_string()[..8]));
        self.track = Some(track);
        self.accumulated_ms = 0.0;
        self.committed_ms = 0.0;
        self.counted_play = false;
        self.committed_counted_play = false;
        let should_play = should_accumulate_listening_time(initial_state);
        self.is_accumulating = should_play;
        self.last_tick_ms = if should_play { Some(now_ms) } else { None };
        prev
    }

    pub fn start_session(
        &mut self,
        track: Track,
        initial_state: &PlayerMachineState,
    ) -> Option<ListeningCommitRequest> {
        self.start_session_at(track, initial_state, Utc::now().timestamp_millis())
    }

    pub fn on_state_change_at(
        &mut self,
        state: &PlayerMachineState,
        now_ms: i64,
    ) -> Option<ListeningCommitRequest> {
        let should_play = should_accumulate_listening_time(state);
        if should_play {
            if !self.is_accumulating {
                self.is_accumulating = true;
                self.last_tick_ms = Some(now_ms);
            } else {
                self.sample_elapsed_at(now_ms);
            }
            return None;
        }
        if self.is_accumulating {
            self.sample_elapsed_at(now_ms);
            self.is_accumulating = false;
            self.last_tick_ms = None;
            return self.build_commit(false);
        }
        None
    }

    pub fn on_state_change(&mut self, state: &PlayerMachineState) -> Option<ListeningCommitRequest> {
        self.on_state_change_at(state, Utc::now().timestamp_millis())
    }

    pub fn on_seek_at(&mut self, now_ms: i64) {
        if self.is_accumulating {
            self.sample_elapsed_at(now_ms);
            self.last_tick_ms = Some(now_ms);
        }
    }

    pub fn on_seek(&mut self) {
        self.on_seek_at(Utc::now().timestamp_millis());
    }

    pub fn flush_at(&mut self, force: bool, now_ms: i64) -> Option<ListeningCommitRequest> {
        if self.is_accumulating {
            self.sample_elapsed_at(now_ms);
        }
        self.build_commit(force)
    }

    pub fn flush(&mut self, force: bool) -> Option<ListeningCommitRequest> {
        self.flush_at(force, Utc::now().timestamp_millis())
    }

    pub fn accumulated_ms(&self) -> f64 {
        self.accumulated_ms
    }

    pub fn counted_play(&self) -> bool {
        self.counted_play
    }
}
