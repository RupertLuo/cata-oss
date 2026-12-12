//! QuickStart orchestration around the shared Turn submission path.

use std::future::Future;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use catalyst_desktop_core::application::quickstart_contributor::{
    QuickStartContribution, QuickStartContributor, QuickStartInput,
};
use catalyst_desktop_core::application::quickstart_service::QuickStartService;
use catalyst_desktop_core::domain::quickstarts::{QuickStartHistorySummary, QuickStartRunSnapshot};

use super::ports::{QuickStartRunRepository, QuickStartStorageError};

pub(crate) struct QuickStartRunService {
    catalog: Arc<QuickStartService>,
    runs: Arc<dyn QuickStartRunRepository>,
}

pub(crate) struct RunQuickStartCommand {
    pub(crate) run_id: String,
    pub(crate) thread_id: String,
    pub(crate) quickstart_id: String,
    pub(crate) quickstart_version: String,
    pub(crate) input: QuickStartInput,
}

pub(crate) struct QuickStartSubmission {
    pub(crate) run_id: String,
    pub(crate) thread_id: String,
    pub(crate) contribution: QuickStartContribution,
}

/// The callback retains the host response as opaque data while supplying accepted native IDs.
pub(crate) struct AcceptedQuickStartTurn<T> {
    pub(crate) thread_id: String,
    pub(crate) turn_id: String,
    pub(crate) response: T,
}

#[derive(Debug)]
pub(crate) struct QuickStartRunResult<T> {
    pub(crate) quickstart_id: String,
    pub(crate) config_version: String,
    pub(crate) turn: T,
}

#[derive(Debug)]
pub(crate) enum QuickStartRunError<E> {
    Unavailable,
    InvalidInput,
    Storage,
    Submission(E),
}

pub(crate) enum QuickStartHistoryError {
    InvalidLimit,
    Storage,
}

impl QuickStartRunService {
    pub(crate) fn new(
        catalog: Arc<QuickStartService>,
        runs: Arc<dyn QuickStartRunRepository>,
    ) -> Self {
        Self { catalog, runs }
    }

    pub(crate) fn catalog(&self) -> &QuickStartService {
        &self.catalog
    }

    pub(crate) fn history(
        &self,
        limit: u32,
    ) -> Result<Vec<QuickStartHistorySummary>, QuickStartHistoryError> {
        if !(1..=100).contains(&limit) {
            return Err(QuickStartHistoryError::InvalidLimit);
        }
        self.runs
            .list_history(limit)
            .map_err(|_| QuickStartHistoryError::Storage)
    }

    /// Submission uses the caller's existing Turn entry point, never a second lifecycle.
    pub(crate) async fn run<T, E, F, Fut>(
        &self,
        command: RunQuickStartCommand,
        submit: F,
    ) -> Result<QuickStartRunResult<T>, QuickStartRunError<E>>
    where
        F: FnOnce(QuickStartSubmission) -> Fut,
        Fut: Future<Output = Result<AcceptedQuickStartTurn<T>, E>>,
    {
        let definition = self
            .catalog
            .available()
            .iter()
            .find(|definition| {
                definition.id.as_str() == command.quickstart_id
                    && definition.version == command.quickstart_version
            })
            .cloned()
            .ok_or(QuickStartRunError::Unavailable)?;
        let contribution = QuickStartContributor::new(definition.clone())
            .contribute(command.input)
            .map_err(|_| QuickStartRunError::InvalidInput)?;
        let history_title = definition.label.clone();
        let config_version = contribution.config_version.clone();
        self.runs
            .save(&QuickStartRunSnapshot::new(&command.run_id, definition))
            .map_err(|_| QuickStartRunError::Storage)?;
        // save has released storage access before a native submission can yield.
        let accepted = match submit(QuickStartSubmission {
            run_id: command.run_id.clone(),
            thread_id: command.thread_id.clone(),
            contribution,
        })
        .await
        {
            Ok(accepted) => accepted,
            Err(error) => {
                self.mark_failed(&command.run_id, &command.thread_id, &history_title);
                return Err(QuickStartRunError::Submission(error));
            }
        };
        self.runs
            .mark_accepted(
                &command.run_id,
                &accepted.thread_id,
                &accepted.turn_id,
                &history_title,
                unix_timestamp(),
            )
            .map_err(|_| QuickStartRunError::Storage)?;
        Ok(QuickStartRunResult {
            quickstart_id: command.quickstart_id,
            config_version,
            turn: accepted.response,
        })
    }

    fn mark_failed(&self, run_id: &str, thread_id: &str, title: &str) {
        if let Err(error) = self.runs.mark_failed(run_id, title, unix_timestamp()) {
            let category = match &error {
                QuickStartStorageError::Lock => "lock",
                QuickStartStorageError::Storage(_) => "storage",
            };
            tracing::warn!(
                code = "quickstart_cleanup_failed",
                stage = "mark_failed",
                category,
                run_id,
                thread_id,
                error = ?error
            );
        }
    }
}

fn unix_timestamp() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests;
