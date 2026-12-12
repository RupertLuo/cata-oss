use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use super::executor::MigrationExecutionError;
use super::types::{MigrationAction, MigrationEntityKind, MigrationPlanItem};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MigrationRunState {
    NotStarted,
    Analyzing,
    Importing,
    Verifying,
    Completed,
    CompletedWithSkips,
    FailedRecoverable,
    FailedTerminal,
}

impl MigrationRunState {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::CompletedWithSkips | Self::FailedTerminal
        )
    }

    pub(crate) fn as_sql(self) -> &'static str {
        match self {
            Self::NotStarted => "not_started",
            Self::Analyzing => "analyzing",
            Self::Importing => "importing",
            Self::Verifying => "verifying",
            Self::Completed => "completed",
            Self::CompletedWithSkips => "completed_with_skips",
            Self::FailedRecoverable => "failed_recoverable",
            Self::FailedTerminal => "failed_terminal",
        }
    }

    pub(crate) fn parse(value: &str) -> Result<Self, MigrationExecutionError> {
        match value {
            "analyzing" => Ok(Self::Analyzing),
            "importing" => Ok(Self::Importing),
            "verifying" => Ok(Self::Verifying),
            "completed" => Ok(Self::Completed),
            "completed_with_skips" => Ok(Self::CompletedWithSkips),
            "failed_recoverable" => Ok(Self::FailedRecoverable),
            "failed_terminal" => Ok(Self::FailedTerminal),
            _ => Err(MigrationExecutionError::InvalidJournal),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum MigrationItemStatus {
    Imported,
    Skipped,
    Fallback,
    Error,
    Failed,
}

impl MigrationItemStatus {
    pub(crate) fn as_sql(self) -> &'static str {
        match self {
            Self::Imported => "imported",
            Self::Skipped => "skipped",
            Self::Fallback => "fallback",
            Self::Error => "error",
            Self::Failed => "failed",
        }
    }

    fn parse(value: &str) -> Result<Self, MigrationExecutionError> {
        match value {
            "imported" => Ok(Self::Imported),
            "skipped" => Ok(Self::Skipped),
            "fallback" => Ok(Self::Fallback),
            "error" => Ok(Self::Error),
            "failed" => Ok(Self::Failed),
            _ => Err(MigrationExecutionError::InvalidJournal),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct MigrationItemReport {
    pub import_key: String,
    pub entity_kind: MigrationEntityKind,
    pub action: MigrationAction,
    pub status: MigrationItemStatus,
    pub reason_code: Option<String>,
    pub target_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct MigrationReport {
    pub state: MigrationRunState,
    pub source_root: String,
    pub items: Vec<MigrationItemReport>,
}

pub(crate) struct MigrationJournal<'a> {
    connection: &'a Connection,
}

impl<'a> MigrationJournal<'a> {
    pub(crate) fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }

    pub(crate) fn report(&self) -> Result<MigrationReport, MigrationExecutionError> {
        let run = self
            .connection
            .query_row(
                "SELECT state, source_root, report_json FROM migration_runs WHERE id = 1",
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                },
            )
            .optional()?;
        let Some((state, source_root, report_json)) = run else {
            return Ok(MigrationReport {
                state: MigrationRunState::NotStarted,
                source_root: String::new(),
                items: Vec::new(),
            });
        };
        let state = MigrationRunState::parse(&state)?;
        if state.is_terminal()
            && let Some(report_json) = report_json
        {
            return serde_json::from_str(&report_json)
                .map_err(|_| MigrationExecutionError::InvalidJournal);
        }
        Ok(MigrationReport {
            state,
            source_root,
            items: self.item_reports()?,
        })
    }

    pub(crate) fn transition(
        &self,
        state: MigrationRunState,
        source_root: &str,
        error_code: Option<&str>,
    ) -> Result<(), MigrationExecutionError> {
        let now = now();
        self.connection.execute(
            "INSERT INTO migration_runs(id, state, source_root, started_at, updated_at, completed_at, error_code, report_json)
             VALUES (1, ?1, ?2, ?3, ?3, NULL, ?4, NULL)
             ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at,
             error_code = excluded.error_code, report_json = NULL",
            params![state.as_sql(), source_root, now, error_code],
        )?;
        Ok(())
    }

    pub(crate) fn finish(&self, report: &MigrationReport) -> Result<(), MigrationExecutionError> {
        let json =
            serde_json::to_string(report).map_err(|_| MigrationExecutionError::InvalidPlan)?;
        self.connection.execute(
            "UPDATE migration_runs SET state = ?1, updated_at = ?2, completed_at = ?2, error_code = NULL, report_json = ?3 WHERE id = 1",
            params![report.state.as_sql(), now(), json],
        )?;
        Ok(())
    }

    pub(crate) fn completed_item(&self, import_key: &str) -> Result<bool, MigrationExecutionError> {
        Ok(self
            .connection
            .query_row(
                "SELECT status FROM migration_items WHERE import_key = ?1",
                [import_key],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .is_some_and(|status| status != "failed"))
    }

    pub(crate) fn record_item(
        connection: &Connection,
        item: &MigrationPlanItem,
        status: MigrationItemStatus,
        target_id: Option<&str>,
    ) -> Result<(), MigrationExecutionError> {
        connection.execute(
            "INSERT INTO migration_items(import_key, entity_kind, source_id, action, status, reason_code, target_id, attempt_count, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 1, ?8)
             ON CONFLICT(import_key) DO UPDATE SET status = excluded.status, reason_code = excluded.reason_code,
             target_id = excluded.target_id, attempt_count = migration_items.attempt_count + 1, updated_at = excluded.updated_at",
            params![
                item.import_key,
                item.entity_kind.as_storage_str(),
                item.source_id,
                item.action.as_storage_str(),
                status.as_sql(),
                item.reason_code,
                target_id,
                now(),
            ],
        )?;
        Ok(())
    }

    pub(crate) fn item_reports(&self) -> Result<Vec<MigrationItemReport>, MigrationExecutionError> {
        let mut statement = self.connection.prepare(
            "SELECT import_key, entity_kind, action, status, reason_code, target_id FROM migration_items ORDER BY import_key",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, Option<String>>(5)?,
            ))
        })?;
        rows.map(|row| {
            let (import_key, entity_kind, action, status, reason_code, target_id) = row?;
            Ok(MigrationItemReport {
                import_key,
                entity_kind: MigrationEntityKind::from_storage_str(&entity_kind)
                    .ok_or(MigrationExecutionError::InvalidJournal)?,
                action: MigrationAction::from_storage_str(&action)
                    .ok_or(MigrationExecutionError::InvalidJournal)?,
                status: MigrationItemStatus::parse(&status)?,
                reason_code,
                target_id,
            })
        })
        .collect()
    }
}

pub(crate) fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}
