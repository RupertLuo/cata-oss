use std::sync::Arc;

use catalyst_desktop_core::migration::{LegacyHistoryRecord, MigrationPlan, MigrationReport};

use super::ports::{MigrationError, MigrationSession, MigrationSessionFactory};

pub(crate) struct MigrationService {
    sessions: Arc<dyn MigrationSessionFactory>,
}

impl MigrationService {
    pub(crate) fn new(sessions: Arc<dyn MigrationSessionFactory>) -> Self {
        Self { sessions }
    }

    pub(crate) fn open(&self) -> Result<MigrationRequest<'_>, MigrationError> {
        Ok(MigrationRequest {
            session: self.sessions.open()?,
        })
    }
}

pub(crate) struct MigrationRequest<'a> {
    session: Box<dyn MigrationSession + 'a>,
}

pub(crate) struct MigrationStatus {
    pub report: MigrationReport,
    pub source_available: bool,
}

impl MigrationRequest<'_> {
    pub(crate) fn status(&self) -> Result<MigrationStatus, MigrationError> {
        // A journal failure takes precedence over inspecting the legacy source.
        let report = self.session.status()?;
        Ok(MigrationStatus {
            report,
            source_available: self.session.source_available(),
        })
    }

    pub(crate) fn analyze(&self) -> Result<Option<MigrationPlan>, MigrationError> {
        if !self.session.source_available() {
            return Ok(None);
        }
        self.session.plan().map(Some)
    }

    pub(crate) fn execute(&self) -> Result<MigrationReport, MigrationError> {
        if !self.session.source_available() {
            return Err(MigrationError::SourceUnavailable);
        }
        let plan = self.session.plan()?;
        // The established executor owns terminal journals and item-level resume/idempotency.
        self.session.execute(&plan)
    }

    pub(crate) fn histories(&self) -> Result<Vec<LegacyHistoryRecord>, MigrationError> {
        self.session.histories()
    }

    pub(crate) fn continue_history(
        &self,
        source_session_id: &str,
        native_thread_id: &str,
    ) -> Result<(), MigrationError> {
        // The existing history owner validates identity and binds placement/reminders atomically.
        self.session
            .bind_continuation(source_session_id, native_thread_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_desktop_core::migration::{
        MigrationAction, MigrationEntityKind, MigrationPlanItem, MigrationRunState,
    };
    use std::sync::Mutex;

    struct Session {
        events: Arc<Mutex<Vec<String>>>,
        available: bool,
        status_error: bool,
    }

    impl Session {
        fn record(&self, event: &str) {
            self.events.lock().unwrap().push(event.to_owned());
        }
    }

    fn report() -> MigrationReport {
        MigrationReport {
            state: MigrationRunState::CompletedWithSkips,
            source_root: "source".into(),
            items: Vec::new(),
        }
    }

    fn plan() -> MigrationPlan {
        MigrationPlan {
            source_root: "source".into(),
            items: vec![MigrationPlanItem {
                import_key: "session:legacy".into(),
                entity_kind: MigrationEntityKind::Session,
                source_id: "legacy".into(),
                action: MigrationAction::Skip,
                reason_code: Some("reason".into()),
                payload: None,
            }],
        }
    }

    impl MigrationSession for Session {
        fn status(&self) -> Result<MigrationReport, MigrationError> {
            self.record("status");
            if self.status_error {
                Err(MigrationError::Unavailable)
            } else {
                Ok(report())
            }
        }
        fn source_available(&self) -> bool {
            self.record("source");
            self.available
        }
        fn plan(&self) -> Result<MigrationPlan, MigrationError> {
            self.record("plan");
            Ok(plan())
        }
        fn execute(&self, actual: &MigrationPlan) -> Result<MigrationReport, MigrationError> {
            self.record("execute");
            assert_eq!(actual, &plan());
            Ok(report())
        }
        fn histories(&self) -> Result<Vec<LegacyHistoryRecord>, MigrationError> {
            self.record("histories");
            Ok(Vec::new())
        }
        fn bind_continuation(&self, source: &str, native: &str) -> Result<(), MigrationError> {
            self.record(&format!("continue:{source}:{native}"));
            Err(MigrationError::Unavailable)
        }
    }

    fn request(
        available: bool,
        status_error: bool,
    ) -> (MigrationRequest<'static>, Arc<Mutex<Vec<String>>>) {
        let events = Arc::new(Mutex::new(Vec::new()));
        let request = MigrationRequest {
            session: Box::new(Session {
                events: Arc::clone(&events),
                available,
                status_error,
            }),
        };
        (request, events)
    }

    #[test]
    fn absent_source_returns_empty_analysis_and_rejects_execute_without_reading_journal() {
        let (request, events) = request(false, false);
        assert_eq!(request.analyze().unwrap(), None);
        assert_eq!(request.execute(), Err(MigrationError::SourceUnavailable));
        assert_eq!(*events.lock().unwrap(), ["source", "source"]);
    }

    #[test]
    fn status_failure_precedes_source_inspection_and_success_preserves_terminal_report() {
        let (failed, events) = request(true, true);
        assert!(matches!(failed.status(), Err(MigrationError::Unavailable)));
        assert_eq!(*events.lock().unwrap(), ["status"]);

        let (ready, events) = request(false, false);
        let status = ready.status().unwrap();
        assert_eq!(status.report, report());
        assert!(!status.source_available);
        assert_eq!(*events.lock().unwrap(), ["status", "source"]);
    }

    #[test]
    fn execution_uses_exact_plan_and_history_continuation_preserves_identity_and_error() {
        let (request, events) = request(true, false);
        assert_eq!(request.analyze().unwrap(), Some(plan()));
        assert_eq!(request.execute().unwrap(), report());
        assert!(request.histories().unwrap().is_empty());
        assert_eq!(
            request.continue_history(" legacy ", " native "),
            Err(MigrationError::Unavailable),
        );
        assert_eq!(
            *events.lock().unwrap(),
            [
                "source",
                "plan",
                "source",
                "plan",
                "execute",
                "histories",
                "continue: legacy : native "
            ],
        );
    }
}
