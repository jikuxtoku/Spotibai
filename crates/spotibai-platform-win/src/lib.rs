pub mod discord_rpc;
pub mod hotkeys;
pub mod paths;
pub mod power;
pub mod process_metrics;
pub mod smtc;
pub mod webview2_suspend;
pub mod window_win32;

pub use discord_rpc::{DiscordPlaybackSnapshot, DiscordRpcConfig, DiscordRpcController};
pub use hotkeys::{HotkeyManager, HotkeyRegisterResult};
pub use paths::AppPaths;
pub use power::{evaluate_efficiency, query_system_power};
pub use process_metrics::{
    collect_process_tree_metrics, current_process_metrics, set_current_thread_below_normal,
    trim_current_working_set, trim_process_tree_working_set, trim_single_process_working_set,
    ProcessMetrics, ProcessRoleMetrics, ProcessTreeMetrics,
};
pub use smtc::SmtcController;
pub use window_win32::{
    apply_native_theme_and_material, apply_rounded_corners, clamp_rect_to_work_area,
    is_window_foreground, is_window_fully_occluded, is_window_maximized, monitor_work_area,
};
