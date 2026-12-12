use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::path::PathBuf;

use rusqlite::{Connection, OptionalExtension, params};
use sha2::{Digest, Sha256};
use thiserror::Error;

use super::journal::{
    MigrationItemStatus, MigrationJournal, MigrationReport, MigrationRunState, now,
};
use super::rollout_import::import_native_rollout;
use super::types::{
    MigrationAction, MigrationEntityKind, MigrationPayload, MigrationPlan, MigrationPlanItem,
    PlannedProject, PlannedSession, PlannedSetting, PlannedTask,
};

pub struct MigrationExecutor<'a> {
    connection: &'a Connection,
    codex_home: PathBuf,
}

impl<'a> MigrationExecutor<'a> {
    pub fn new(connection: &'a Connection, codex_home: impl AsRef<Path>) -> Self {
        Self {
            connection,
            codex_home: codex_home.as_ref().to_path_buf(),
        }
    }

    pub fn status(&self) -> Result<MigrationReport, MigrationExecutionError> {
        MigrationJournal::new(self.connection).report()
    }

    pub fn execute(
        &self,
        plan: &MigrationPlan,
    ) -> Result<MigrationReport, MigrationExecutionError> {
        let journal = MigrationJournal::new(self.connection);
        let current = journal.report()?;
        if current.state.is_terminal() {
            return Ok(current);
        }
        journal.transition(MigrationRunState::Analyzing, &plan.source_root, None)?;
        if plan.items.iter().any(|item| {
            item.entity_kind == MigrationEntityKind::Source && item.action == MigrationAction::Error
        }) {
            for item in &plan.items {
                MigrationJournal::record_item(
                    self.connection,
                    item,
                    if item.action == MigrationAction::Error {
                        MigrationItemStatus::Error
                    } else {
                        MigrationItemStatus::Skipped
                    },
                    None,
                )?;
            }
            let report = MigrationReport {
                state: MigrationRunState::FailedTerminal,
                source_root: plan.source_root.clone(),
                items: journal.item_reports()?,
            };
            journal.finish(&report)?;
            return Ok(report);
        }
        journal.transition(MigrationRunState::Importing, &plan.source_root, None)?;
        for item in execution_order(plan) {
            if journal.completed_item(&item.import_key)? {
                continue;
            }
            if let Err(error) = self.execute_item(item) {
                MigrationJournal::record_item(
                    self.connection,
                    item,
                    MigrationItemStatus::Failed,
                    None,
                )?;
                journal.transition(
                    MigrationRunState::FailedRecoverable,
                    &plan.source_root,
                    Some(error.code()),
                )?;
                return Err(error);
            }
        }
        journal.transition(MigrationRunState::Verifying, &plan.source_root, None)?;
        let items = journal.item_reports()?;
        if items.len() != plan.items.len() {
            journal.transition(
                MigrationRunState::FailedRecoverable,
                &plan.source_root,
                Some("MIGRATION_VERIFY_FAILED"),
            )?;
            return Err(MigrationExecutionError::Verification);
        }
        let has_skips = items
            .iter()
            .any(|item| item.status != MigrationItemStatus::Imported);
        let report = MigrationReport {
            state: if has_skips {
                MigrationRunState::CompletedWithSkips
            } else {
                MigrationRunState::Completed
            },
            source_root: plan.source_root.clone(),
            items,
        };
        journal.finish(&report)?;
        Ok(report)
    }

    fn execute_item(&self, item: &MigrationPlanItem) -> Result<(), MigrationExecutionError> {
        let transaction = self.connection.unchecked_transaction()?;
        let (status, target_id) = match item.action {
            MigrationAction::Skip => (MigrationItemStatus::Skipped, None),
            MigrationAction::Error => (MigrationItemStatus::Error, None),
            MigrationAction::Migrate | MigrationAction::Fallback => {
                let target = match item
                    .payload
                    .as_ref()
                    .ok_or(MigrationExecutionError::InvalidPlan)?
                {
                    MigrationPayload::Project(project) => {
                        Some(import_project(&transaction, project)?)
                    }
                    MigrationPayload::Task(task) => Some(import_task(&transaction, task)?),
                    MigrationPayload::Session(session) => {
                        import_session(&transaction, session, &self.codex_home)?
                    }
                    MigrationPayload::Setting(setting) => {
                        import_setting(&transaction, setting)?;
                        Some(setting.key.clone())
                    }
                };
                (
                    if item.action == MigrationAction::Fallback {
                        MigrationItemStatus::Fallback
                    } else {
                        MigrationItemStatus::Imported
                    },
                    target,
                )
            }
        };
        MigrationJournal::record_item(&transaction, item, status, target_id.as_deref())?;
        transaction.commit()?;
        Ok(())
    }
}

#[derive(Debug, Error)]
pub enum MigrationExecutionError {
    #[error("migration storage failed")]
    Storage(#[from] rusqlite::Error),
    #[error("migration plan is invalid")]
    InvalidPlan,
    #[error("migration journal is invalid")]
    InvalidJournal,
    #[error("migration source path is invalid")]
    InvalidSource,
    #[error("migration dependency is missing")]
    MissingDependency,
    #[error("migration verification failed")]
    Verification,
}

impl MigrationExecutionError {
    fn code(&self) -> &'static str {
        match self {
            Self::Storage(_) => "MIGRATION_STORAGE_FAILED",
            Self::InvalidPlan => "MIGRATION_PLAN_INVALID",
            Self::InvalidJournal => "MIGRATION_JOURNAL_INVALID",
            Self::InvalidSource => "MIGRATION_SOURCE_INVALID",
            Self::MissingDependency => "MIGRATION_DEPENDENCY_MISSING",
            Self::Verification => "MIGRATION_VERIFY_FAILED",
        }
    }
}

fn execution_order(plan: &MigrationPlan) -> Vec<&MigrationPlanItem> {
    let task_parents = plan
        .items
        .iter()
        .filter_map(|item| match &item.payload {
            Some(MigrationPayload::Task(task)) => Some((
                task.source_id.as_str(),
                task.source_parent_task_id.as_deref(),
            )),
            _ => None,
        })
        .collect::<BTreeMap<_, _>>();
    let mut items = plan.items.iter().collect::<Vec<_>>();
    items.sort_by_key(|item| {
        let priority = match item.entity_kind {
            MigrationEntityKind::Project => 0,
            MigrationEntityKind::Task => 10 + task_depth(item.source_id.as_str(), &task_parents),
            MigrationEntityKind::Session => 100,
            MigrationEntityKind::Setting => 110,
            MigrationEntityKind::EvidenceFs | MigrationEntityKind::Source => 120,
        };
        (priority, item.import_key.as_str())
    });
    items
}

fn task_depth(task: &str, parents: &BTreeMap<&str, Option<&str>>) -> u8 {
    let mut current = task;
    let mut depth = 0_u8;
    let mut seen = 0;
    while let Some(Some(parent)) = parents.get(current) {
        depth = depth.saturating_add(1);
        current = parent;
        seen += 1;
        if seen > parents.len() {
            break;
        }
    }
    depth
}

fn import_project(
    connection: &Connection,
    project: &PlannedProject,
) -> Result<String, MigrationExecutionError> {
    let root = Path::new(&project.root);
    let metadata =
        fs::symlink_metadata(root).map_err(|_| MigrationExecutionError::InvalidSource)?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(MigrationExecutionError::InvalidSource);
    }
    let canonical = fs::canonicalize(root).map_err(|_| MigrationExecutionError::InvalidSource)?;
    if let Some(existing) = connection
        .query_row(
            "SELECT id FROM projects WHERE root_path = ?1",
            [canonical.to_string_lossy().as_ref()],
            |row| row.get::<_, String>(0),
        )
        .optional()?
    {
        return Ok(existing);
    }
    let id = stable_id("project", &project.source_id);
    connection.execute(
        "INSERT INTO projects(id, display_name, root_path, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
        params![id, project.name, canonical.to_string_lossy(), now()],
    )?;
    Ok(id)
}

fn import_task(
    connection: &Connection,
    task: &PlannedTask,
) -> Result<String, MigrationExecutionError> {
    let project_id = imported_target(connection, &format!("project:{}", task.source_project_id))?;
    let parent_id = task
        .source_parent_task_id
        .as_ref()
        .map(|parent| imported_target(connection, &format!("task:{parent}")))
        .transpose()?;
    let id = stable_id("task", &task.source_id);
    connection.execute(
        "INSERT OR IGNORE INTO tasks(id, project_id, parent_task_id, title, archived_at, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?5)",
        params![id, project_id, parent_id, task.title.trim(), now()],
    )?;
    Ok(id)
}

fn import_session(
    connection: &Connection,
    session: &PlannedSession,
    codex_home: &Path,
) -> Result<Option<String>, MigrationExecutionError> {
    let project_id = session
        .source_project_id
        .as_ref()
        .and_then(|id| imported_target(connection, &format!("project:{id}")).ok());
    let task_id = session
        .source_task_id
        .as_ref()
        .and_then(|id| imported_target(connection, &format!("task:{id}")).ok());
    if session.resume_compatible {
        let thread_id = session
            .thread_id
            .as_ref()
            .ok_or(MigrationExecutionError::InvalidPlan)?;
        let source = session
            .thread_path
            .as_ref()
            .ok_or(MigrationExecutionError::InvalidPlan)?;
        import_native_rollout(Path::new(source), codex_home, thread_id)?;
        connection.execute(
            "INSERT OR IGNORE INTO thread_placements(thread_id, project_id, task_id, revision, updated_at) VALUES (?1, ?2, ?3, 0, ?4)",
            params![thread_id, project_id, task_id, now()],
        )?;
        return Ok(Some(thread_id.clone()));
    }
    connection.execute(
        "INSERT OR IGNORE INTO legacy_conversation_history(
         source_session_id, title, messages_json, source_project_id, source_task_id, source_thread_id,
         source_thread_path, native_thread_id, entry_point, quickstart_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL, ?8, ?9, ?10)",
        params![
            session.source_id, session.name,
            serde_json::to_string(&session.legacy_messages).map_err(|_| MigrationExecutionError::InvalidPlan)?,
            session.source_project_id, session.source_task_id, session.thread_id, session.thread_path,
            session.entry_point, session.quickstart_id, now(),
        ],
    )?;
    if session.context_reselection_required {
        connection.execute(
            "INSERT OR IGNORE INTO migration_reminders(reminder_key, kind, source_session_id, payload_json, acknowledged_at, created_at)
             VALUES (?1, 'context_reselection', ?2, ?3, NULL, ?4)",
            params![
                format!("context-reselection:{}", session.source_id),
                session.source_id,
                serde_json::json!({"mode":"selected","references":[]}).to_string(),
                now(),
            ],
        )?;
    }
    Ok(Some(stable_id("legacy-history", &session.source_id)))
}

fn import_setting(
    connection: &Connection,
    setting: &PlannedSetting,
) -> Result<(), MigrationExecutionError> {
    connection.execute(
        "INSERT INTO migration_settings(key, value, imported_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, imported_at = excluded.imported_at",
        params![setting.key, setting.value, now()],
    )?;
    Ok(())
}

fn imported_target(
    connection: &Connection,
    import_key: &str,
) -> Result<String, MigrationExecutionError> {
    connection
        .query_row(
            "SELECT target_id FROM migration_items WHERE import_key = ?1 AND status = 'imported'",
            [import_key],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .ok_or(MigrationExecutionError::MissingDependency)
}

fn stable_id(kind: &str, source_id: &str) -> String {
    let digest = format!(
        "{:x}",
        Sha256::digest(format!("{kind}:{source_id}").as_bytes())
    );
    format!("ib-{kind}-{}", &digest[..20])
}
