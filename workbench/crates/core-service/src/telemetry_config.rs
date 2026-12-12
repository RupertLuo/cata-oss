#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct TelemetryPolicy {
    pub local_enabled: bool,
    pub server_enabled: bool,
    pub session_bound: bool,
    pub sample_rate_percent: u8,
    pub interval_seconds: u64,
}
impl Default for TelemetryPolicy {
    fn default() -> Self {
        Self {
            local_enabled: true,
            server_enabled: true,
            session_bound: false,
            sample_rate_percent: 100,
            interval_seconds: 600,
        }
    }
}
impl TelemetryPolicy {
    /// Whether local capture (the SQLite outbox) may run. This only needs the
    /// local toggle and a non-zero sample rate; it stays on while the server is
    /// not yet available so events accumulate in the outbox.
    pub fn local_capture_enabled(self) -> bool {
        self.local_enabled && self.sample_rate_percent > 0
    }
    /// Whether the uploader may run: local capture on, the 465 server side
    /// available, and a bound session. That server side is now deployed, so
    /// callers pass `server_enabled = true` and the uploader runs once a
    /// session binding exists (unless `CATALYST_TELEMETRY` disables capture).
    pub fn enabled(self) -> bool {
        self.local_enabled
            && self.server_enabled
            && self.session_bound
            && self.sample_rate_percent > 0
    }
    pub fn from_environment(server_enabled: bool, session_bound: bool) -> Self {
        let disabled = std::env::var("CATALYST_TELEMETRY")
            .ok()
            .is_some_and(|v| v == "0" || v.eq_ignore_ascii_case("false"));
        Self {
            local_enabled: !disabled,
            server_enabled,
            session_bound,
            ..Self::default()
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn requires_all_authorities() {
        let mut p = TelemetryPolicy {
            session_bound: true,
            ..Default::default()
        };
        assert!(p.enabled());
        p.server_enabled = false;
        assert!(!p.enabled());
    }
    #[test]
    fn disabled_policy_never_enables() {
        let p = TelemetryPolicy {
            local_enabled: false,
            server_enabled: true,
            session_bound: true,
            ..Default::default()
        };
        assert!(!p.enabled());
    }
    #[test]
    fn local_capture_stays_on_without_server_or_session() {
        let p = TelemetryPolicy::from_environment(false, false);
        assert!(p.local_capture_enabled());
        assert!(!p.enabled());
    }
    #[test]
    fn disabled_local_toggle_takes_local_capture_offline() {
        let p = TelemetryPolicy {
            local_enabled: false,
            server_enabled: true,
            session_bound: true,
            ..Default::default()
        };
        assert!(!p.local_capture_enabled());
        assert!(!p.enabled());
    }
    #[test]
    fn zero_sample_rate_disables_local_capture() {
        let p = TelemetryPolicy {
            sample_rate_percent: 0,
            ..Default::default()
        };
        assert!(!p.local_capture_enabled());
    }
}
