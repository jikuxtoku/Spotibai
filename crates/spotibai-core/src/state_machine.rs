use crate::types::{PlaybackStatus, Track};

#[derive(Debug, Clone, PartialEq)]
pub struct PlayerMachineState {
    pub status: PlaybackStatus,
    pub session_id: u64,
    pub current_track: Option<Track>,
    pub position_ms: f64,
    pub duration_ms: f64,
    pub error_message: Option<String>,
    pub is_buffering: bool,
}

impl Default for PlayerMachineState {
    fn default() -> Self {
        Self {
            status: PlaybackStatus::Idle,
            session_id: 0,
            current_track: None,
            position_ms: 0.0,
            duration_ms: 0.0,
            error_message: None,
            is_buffering: false,
        }
    }
}

#[derive(Debug, Clone)]
pub enum PlayerMachineEvent {
    LoadTrack { track: Track, session_id: u64 },
    LoadPausedAt { track: Track, position_ms: f64, session_id: u64 },
    BufferingStart { session_id: u64 },
    Playing { session_id: u64 },
    Pause { session_id: Option<u64> },
    Resume { session_id: Option<u64> },
    Seek { position_ms: f64, session_id: Option<u64> },
    TimeUpdate { position_ms: f64, duration_ms: Option<f64>, session_id: u64 },
    Ended { session_id: u64 },
    Error { session_id: u64, message: String },
    Stop,
}

fn clamp_pos(pos: f64, dur: f64) -> f64 {
    let safe = if pos.is_finite() { pos.max(0.0).round() } else { 0.0 };
    if dur > 0.0 && dur.is_finite() { safe.min(dur.round()) } else { safe }
}

pub fn transition_player_machine(
    state: &PlayerMachineState,
    event: PlayerMachineEvent,
) -> PlayerMachineState {
    match event {
        PlayerMachineEvent::LoadTrack { track, session_id } => {
            let dur = if track.duration_ms.is_finite() && track.duration_ms > 0.0 {
                track.duration_ms.round()
            } else {
                0.0
            };
            PlayerMachineState {
                status: PlaybackStatus::Loading,
                session_id,
                current_track: Some(track),
                position_ms: 0.0,
                duration_ms: dur,
                error_message: None,
                is_buffering: true,
            }
        }
        PlayerMachineEvent::LoadPausedAt { track, position_ms, session_id } => {
            let dur = if track.duration_ms.is_finite() && track.duration_ms > 0.0 {
                track.duration_ms.round()
            } else {
                0.0
            };
            PlayerMachineState {
                status: PlaybackStatus::Paused,
                session_id,
                current_track: Some(track),
                position_ms: clamp_pos(position_ms, dur),
                duration_ms: dur,
                error_message: None,
                is_buffering: false,
            }
        }
        PlayerMachineEvent::BufferingStart { session_id } => {
            if session_id != state.session_id
                || !matches!(
                    state.status,
                    PlaybackStatus::Loading | PlaybackStatus::Playing | PlaybackStatus::Buffering
                )
            {
                return state.clone();
            }
            let mut next = state.clone();
            next.status = PlaybackStatus::Buffering;
            next.is_buffering = true;
            next
        }
        PlayerMachineEvent::Playing { session_id } => {
            if session_id != state.session_id || state.current_track.is_none() {
                return state.clone();
            }
            let mut next = state.clone();
            next.status = PlaybackStatus::Playing;
            next.is_buffering = false;
            next.error_message = None;
            next
        }
        PlayerMachineEvent::Pause { session_id } => {
            if let Some(sid) = session_id {
                if sid != state.session_id {
                    return state.clone();
                }
            }
            if !matches!(
                state.status,
                PlaybackStatus::Playing | PlaybackStatus::Buffering | PlaybackStatus::Loading
            ) {
                return state.clone();
            }
            let mut next = state.clone();
            next.status = PlaybackStatus::Paused;
            next.is_buffering = false;
            next
        }
        PlayerMachineEvent::Resume { session_id } => {
            if let Some(sid) = session_id {
                if sid != state.session_id {
                    return state.clone();
                }
            }
            if state.status != PlaybackStatus::Paused || state.current_track.is_none() {
                return state.clone();
            }
            let mut next = state.clone();
            next.status = PlaybackStatus::Playing;
            next.is_buffering = false;
            next.error_message = None;
            next
        }
        PlayerMachineEvent::Seek { position_ms, session_id } => {
            if let Some(sid) = session_id {
                if sid != state.session_id {
                    return state.clone();
                }
            }
            let mut next = state.clone();
            next.position_ms = clamp_pos(position_ms, state.duration_ms);
            next
        }
        PlayerMachineEvent::TimeUpdate { position_ms, duration_ms, session_id } => {
            if session_id != state.session_id {
                return state.clone();
            }
            let next_dur = match duration_ms {
                Some(d) if d.is_finite() && d > 0.0 => d.round(),
                _ => state.duration_ms,
            };
            let mut next_track = state.current_track.clone();
            if let Some(ref mut t) = next_track {
                if next_dur > 0.0 && (t.is_stream || !t.is_seekable || t.duration_ms <= 0.0) {
                    t.duration_ms = next_dur;
                    t.is_stream = false;
                    t.is_seekable = true;
                }
            }
            let mut next = state.clone();
            next.current_track = next_track;
            next.duration_ms = next_dur;
            next.position_ms = clamp_pos(position_ms, next_dur);
            next
        }
        PlayerMachineEvent::Ended { session_id } => {
            if session_id != state.session_id {
                return state.clone();
            }
            let mut next = state.clone();
            next.status = PlaybackStatus::Ended;
            next.is_buffering = false;
            next
        }
        PlayerMachineEvent::Error { session_id, message } => {
            if session_id != state.session_id {
                return state.clone();
            }
            let mut next = state.clone();
            next.status = PlaybackStatus::Error;
            next.is_buffering = false;
            next.error_message = Some(message);
            next
        }
        PlayerMachineEvent::Stop => PlayerMachineState {
            status: PlaybackStatus::Idle,
            session_id: state.session_id,
            current_track: None,
            position_ms: 0.0,
            duration_ms: 0.0,
            error_message: None,
            is_buffering: false,
        },
    }
}

pub fn should_accumulate_listening_time(state: &PlayerMachineState) -> bool {
    state.status == PlaybackStatus::Playing && !state.is_buffering && state.current_track.is_some()
}

pub fn derive_legacy_playback_flags(state: &PlayerMachineState) -> (bool, bool, bool) {
    let playing = matches!(
        state.status,
        PlaybackStatus::Playing
            | PlaybackStatus::Buffering
            | PlaybackStatus::Loading
            | PlaybackStatus::Paused
    );
    let paused = matches!(state.status, PlaybackStatus::Paused | PlaybackStatus::Error);
    (playing, paused, state.is_buffering)
}
