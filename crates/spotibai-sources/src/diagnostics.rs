use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Instant;
use chrono::Utc;
use parking_lot::Mutex;
use tokio::sync::broadcast;
use spotibai_core::{AudioEngineStatus, CacheStats, DiagnosticsSnapshot, LogEntry, LogLevel};

const MAX_LOGS: usize = 300;

#[derive(Clone)]
pub struct DiagnosticsService {
    started_at: Instant,
    next_id: Arc<AtomicU64>,
    subscriber_count: Arc<AtomicUsize>,
    logs: Arc<Mutex<VecDeque<LogEntry>>>,
    tx: broadcast::Sender<LogEntry>,
}

impl Default for DiagnosticsService {
    fn default() -> Self {
        Self::new()
    }
}

impl DiagnosticsService {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(64);
        Self {
            started_at: Instant::now(),
            next_id: Arc::new(AtomicU64::new(1)),
            subscriber_count: Arc::new(AtomicUsize::new(0)),
            logs: Arc::new(Mutex::new(VecDeque::with_capacity(MAX_LOGS))),
            tx,
        }
    }

    pub fn set_subscriber_count(&self, count: usize) {
        self.subscriber_count.store(count, Ordering::Relaxed);
    }

    pub fn has_subscribers(&self) -> bool {
        self.subscriber_count.load(Ordering::Relaxed) > 0
    }

    pub fn subscribe(&self) -> broadcast::Receiver<LogEntry> {
        self.tx.subscribe()
    }

    pub fn record(&self, level: LogLevel, scope: &str, message: impl Into<String>) -> LogEntry {
        let entry = LogEntry {
            id: self.next_id.fetch_add(1, Ordering::Relaxed),
            timestamp: Utc::now().to_rfc3339(),
            level,
            scope: scope.to_string(),
            message: message.into(),
        };
        {
            let mut g = self.logs.lock();
            if g.len() >= MAX_LOGS {
                g.pop_front();
            }
            g.push_back(entry.clone());
        }
        if self.has_subscribers() {
            let _ = self.tx.send(entry.clone());
        }
        entry
    }

    pub fn recent_lines(&self, max: usize) -> Vec<String> {
        let g = self.logs.lock();
        g.iter()
            .rev()
            .take(max)
            .rev()
            .map(|e| format!("[{}] [{:?}] [{}] {}", e.timestamp, e.level, e.scope, e.message))
            .collect()
    }

    pub fn snapshot(
        &self,
        audio_engine: AudioEngineStatus,
        track_title: Option<String>,
        stream_codec: Option<String>,
        stream_bitrate_kbps: Option<f64>,
        state_version: u64,
        memory_mb: f64,
        cache_stats: CacheStats,
    ) -> DiagnosticsSnapshot {
        let recent_logs = self.logs.lock().iter().cloned().collect();
        DiagnosticsSnapshot {
            uptime_sec: (self.started_at.elapsed().as_secs_f64() * 10.0).round() / 10.0,
            audio_engine,
            track_title,
            stream_codec,
            stream_bitrate_kbps,
            state_version,
            memory_mb: (memory_mb * 10.0).round() / 10.0,
            cache_stats,
            recent_logs,
        }
    }
}
