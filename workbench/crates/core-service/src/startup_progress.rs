use std::io::Write;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use serde::Serialize;

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum StartupStage {
    PreparingData,
    AgentRuntimeStarting,
    AgentRuntimeHandshake,
    #[cfg(target_os = "windows")]
    SecuritySetup,
    AccountSession,
    Settings,
    MeetingRecovery,
    Ready,
}

pub(crate) struct StartupProgress {
    enabled: bool,
    started: Instant,
    sequence: AtomicU64,
}

impl StartupProgress {
    pub(crate) fn new(enabled: bool) -> Self {
        Self {
            enabled,
            started: Instant::now(),
            sequence: AtomicU64::new(0),
        }
    }

    pub(crate) fn emit(&self, stage: StartupStage) {
        if !self.enabled {
            return;
        }
        let frame = startup_frame(
            stage,
            self.sequence.fetch_add(1, Ordering::Relaxed) + 1,
            self.started
                .elapsed()
                .as_millis()
                .try_into()
                .unwrap_or(u64::MAX),
        );
        let mut stdout = std::io::stdout().lock();
        let _ = writeln!(stdout, "{frame}");
        let _ = stdout.flush();
    }
}

fn startup_frame(stage: StartupStage, sequence: u64, elapsed_ms: u64) -> String {
    serde_json::json!({
        "t": "startup",
        "stage": stage,
        "sequence": sequence,
        "elapsedMs": elapsed_ms,
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::{StartupStage, startup_frame};

    #[test]
    fn startup_frame_uses_the_broker_protocol_shape() {
        let frame = startup_frame(StartupStage::AgentRuntimeHandshake, 3, 428);
        let value: serde_json::Value = serde_json::from_str(&frame).unwrap();

        assert_eq!(value["t"], "startup");
        assert_eq!(value["stage"], "agentRuntimeHandshake");
        assert_eq!(value["sequence"], 3);
        assert_eq!(value["elapsedMs"], 428);
    }
}
