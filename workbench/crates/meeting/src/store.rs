use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::{
    JobGoal, JobId, JobKind, JobStage, JobState, JobTurnPurpose, MeetingId, MeetingKind,
    MeetingLifecycle, MeetingModelError, MeetingTitle, VersionId,
};

pub(crate) const MAX_PUBLIC_TIMESTAMP_MS: i64 = 8_640_000_000_000_000;

#[derive(Debug, Error)]
pub enum MeetingError {
    #[error("pre-migration backup failed")]
    Migration(#[from] migration_support::MigrationError),
    #[error("meeting not found")]
    NotFound,
    #[error("meeting already has an active job")]
    ActiveJob,
    #[error("meeting has active work")]
    ActiveWork,
    #[error("another live meeting is unresolved")]
    ActiveLiveSession,
    #[error("meeting thread is already bound")]
    ThreadAlreadyBound,
    #[error("job cannot be continued")]
    JobNotContinuable,
    #[error("invalid meeting state transition")]
    InvalidTransition,
    #[error("invalid persisted meeting record")]
    InvalidRecord,
    #[error("invalid import source: {0}")]
    InvalidImport(&'static str),
    #[error("duplicate import source")]
    DuplicateImport,
    #[error("too many import sources")]
    TooManySources,
    #[error("unsupported meeting media")]
    UnsupportedMedia,
    #[error("candidate output is outside the job workspace")]
    UntrustedCandidate,
    #[error("candidate Word document is invalid")]
    InvalidDocx,
    #[error("candidate transcript is invalid")]
    InvalidTranscript,
    #[error("candidate output does not match the persisted job goal")]
    CandidateMismatch,
    #[error("meeting schema is newer than supported: {0}")]
    SchemaTooNew(i64),
    #[error(transparent)]
    Filesystem(#[from] std::io::Error),
    #[error(transparent)]
    Model(#[from] MeetingModelError),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error(transparent)]
    Sqlite(#[from] rusqlite::Error),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MeetingRecord {
    pub meeting_id: MeetingId,
    pub account_id: String,
    pub title: MeetingTitle,
    pub kind: MeetingKind,
    pub lifecycle: MeetingLifecycle,
    pub sources_confirmed: bool,
    pub sources_frozen: bool,
    pub thread_id: Option<String>,
    pub workspace_path: Option<PathBuf>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub trashed_at_ms: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StoredFailureSnapshot {
    pub version: u8,
    pub code: String,
    pub occurred_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobRecord {
    pub job_id: JobId,
    pub meeting_id: MeetingId,
    pub kind: JobKind,
    pub stage: JobStage,
    pub state: JobState,
    pub goal: JobGoal,
    pub error_code: Option<String>,
    pub failure: Option<StoredFailureSnapshot>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct JobTurnRecord {
    pub job_id: JobId,
    pub turn_id: String,
    pub purpose: JobTurnPurpose,
    pub sort_order: u32,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TranscriptRecord {
    pub meeting_id: MeetingId,
    pub markdown_relative_path: PathBuf,
    pub markdown_digest: String,
    pub markdown_byte_size: u64,
    pub json_relative_path: PathBuf,
    pub json_digest: String,
    pub json_byte_size: u64,
    pub job_id: Option<JobId>,
    pub turn_id: Option<String>,
    pub created_at_ms: i64,
    pub modified_at_ms: i64,
}

pub struct MeetingStore {
    pub(crate) connection: Connection,
    root: PathBuf,
}

impl MeetingStore {
    pub fn open(root: impl AsRef<Path>) -> Result<Self, MeetingError> {
        let root = root.as_ref().to_path_buf();
        fs::create_dir_all(&root)?;
        let db_path = root.join("meeting-v1.sqlite3");

        // Detection is non-mutating; the desktop host owns user-confirmed recovery.
        if db_path.exists() {
            // Unknown extensions in a future schema are incompatibility, not corruption.
            if let Ok(version) = migration_support::envelope::read_schema_version_for_open(&db_path)
            {
                if version > crate::schema::SCHEMA_VERSION {
                    return Err(MeetingError::SchemaTooNew(version));
                }
            }
            if !matches!(
                migration_support::envelope::check_integrity(&root, &db_path),
                migration_support::envelope::IntegrityCheckResult::Ok
            ) {
                return Err(migration_support::MigrationError::IntegrityCheckFailed.into());
            }
        }

        let connection = Connection::open(&db_path)?;
        connection.busy_timeout(Duration::from_secs(5))?;
        connection.pragma_update(None, "foreign_keys", "ON")?;

        // A verified backup is required before changing an existing schema.
        let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version < crate::schema::SCHEMA_VERSION
            && (version > 0 || migration_support::envelope::has_user_schema(&connection)?)
        {
            migration_support::envelope::require_backup(&root, &db_path)?;
        }

        let mut store = Self {
            connection,
            root: root.clone(),
        };
        store.migrate()?;
        store
            .connection
            .pragma_update(None, "journal_mode", "WAL")?;

        // Post-migration manifest update (advisory).
        migration_support::envelope::try_update_manifest(
            &root,
            "meeting",
            crate::schema::SCHEMA_VERSION,
            migration_support::manifest::DatabaseState::Ready,
        );

        Ok(store)
    }

    fn migrate(&mut self) -> Result<(), MeetingError> {
        let version: i64 = self
            .connection
            .pragma_query_value(None, "user_version", |row| row.get(0))?;
        if migration_support::envelope::check_version_compatibility(
            crate::schema::SCHEMA_VERSION,
            version,
            &[],
        ) == migration_support::envelope::VersionCompatibility::TooNew
        {
            return Err(MeetingError::SchemaTooNew(version));
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        crate::schema::migrate(&transaction)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn schema_version(&self) -> Result<i64, MeetingError> {
        Ok(self
            .connection
            .pragma_query_value(None, "user_version", |row| row.get(0))?)
    }

    pub fn foreign_keys_enabled(&self) -> Result<bool, MeetingError> {
        Ok(self
            .connection
            .pragma_query_value(None, "foreign_keys", |row| row.get(0))?)
    }

    pub fn create_meeting(
        &mut self,
        account_id: &str,
        title: MeetingTitle,
        kind: MeetingKind,
        now_ms: i64,
    ) -> Result<MeetingRecord, MeetingError> {
        validate_account(account_id)?;
        validate_timestamp(now_ms)?;
        let meeting_id = MeetingId::generate()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "INSERT INTO meetings (
                meeting_id, account_id, title, kind, lifecycle, sources_confirmed,
                created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, 'active', 0, ?5, ?5)",
            params![
                meeting_id.as_str(),
                account_id,
                title.as_str(),
                encode_enum(kind)?,
                now_ms,
            ],
        )?;
        let record = read_meeting(&transaction, account_id, &meeting_id)?;
        transaction.commit()?;
        Ok(record)
    }

    pub fn create_live_meeting(
        &mut self,
        account_id: &str,
        title: MeetingTitle,
        kind: MeetingKind,
        now_ms: i64,
    ) -> Result<MeetingRecord, MeetingError> {
        if kind == MeetingKind::Imported {
            return Err(MeetingError::InvalidRecord);
        }
        validate_account(account_id)?;
        validate_timestamp(now_ms)?;
        let meeting_id = MeetingId::generate()?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let unresolved: bool = transaction.query_row(
            "SELECT EXISTS(
                SELECT 1
                  FROM meetings
                  LEFT JOIN live_sessions
                    ON live_sessions.meeting_id = meetings.meeting_id
                 WHERE meetings.kind IN ('offlineLive', 'onlineLive')
                   AND meetings.lifecycle IN ('active', 'interrupted')
                   AND (
                        live_sessions.state IS NULL
                        OR live_sessions.state IN ('starting', 'recording', 'paused')
                        OR (
                            live_sessions.state = 'finalizing'
                            AND COALESCE(live_sessions.interruption_reason, '') = ''
                        )
                        OR (
                            live_sessions.state = 'interrupted'
                            AND COALESCE(live_sessions.interruption_reason, '')
                                <> 'live_recording_unavailable'
                        )
                   )
            )",
            [],
            |row| row.get(0),
        )?;
        if unresolved {
            return Err(MeetingError::ActiveLiveSession);
        }
        transaction.execute(
            "INSERT INTO meetings (
                meeting_id, account_id, title, kind, lifecycle, sources_confirmed,
                created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, 'active', 0, ?5, ?5)",
            params![
                meeting_id.as_str(),
                account_id,
                title.as_str(),
                encode_enum(kind)?,
                now_ms,
            ],
        )?;
        let record = read_meeting(&transaction, account_id, &meeting_id)?;
        transaction.commit()?;
        Ok(record)
    }

    pub fn meeting(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
    ) -> Result<MeetingRecord, MeetingError> {
        validate_account(account_id)?;
        read_meeting(&self.connection, account_id, meeting_id)
    }

    pub fn rename(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        title: MeetingTitle,
        now_ms: i64,
    ) -> Result<MeetingRecord, MeetingError> {
        validate_timestamp(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_meeting(&transaction, account_id, meeting_id)?;
        if current.lifecycle == MeetingLifecycle::Trashed {
            return Err(MeetingError::InvalidTransition);
        }
        transaction.execute(
            "UPDATE meetings SET title = ?1, updated_at_ms = ?2
              WHERE meeting_id = ?3 AND account_id = ?4",
            params![title.as_str(), now_ms, meeting_id.as_str(), account_id],
        )?;
        let record = read_meeting(&transaction, account_id, meeting_id)?;
        transaction.commit()?;
        Ok(record)
    }

    pub fn list_meetings(
        &self,
        account_id: &str,
        trash: bool,
        query: &str,
    ) -> Result<Vec<MeetingRecord>, MeetingError> {
        validate_account(account_id)?;
        if query.len() > 256 || query.contains('\0') {
            return Err(MeetingError::InvalidRecord);
        }
        let comparison = if trash { "=" } else { "<>" };
        let sql = format!(
            "SELECT meeting_id, account_id, title, kind, lifecycle, sources_confirmed,
                    sources_frozen, thread_id, workspace_path, created_at_ms,
                    updated_at_ms, ended_at_ms, trashed_at_ms
               FROM meetings
              WHERE account_id = ?1 AND lifecycle {comparison} ?2
              ORDER BY created_at_ms DESC, meeting_id DESC
              LIMIT 200"
        );
        let mut statement = self.connection.prepare(&sql)?;
        let rows = statement.query_map(params![account_id, "trashed"], raw_meeting)?;
        let query = query.to_lowercase();
        rows.map(|row| parse_meeting(row?))
            .filter(|record| {
                record.as_ref().map_or(true, |value| {
                    value.title.as_str().to_lowercase().contains(&query)
                })
            })
            .collect()
    }

    pub fn bind_thread(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        thread_id: &str,
        workspace_path: &str,
        now_ms: i64,
    ) -> Result<MeetingRecord, MeetingError> {
        validate_native_id(thread_id)?;
        validate_absolute_path(workspace_path)?;
        validate_timestamp(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_meeting(&transaction, account_id, meeting_id)?;
        if current.thread_id.is_some() {
            return Err(MeetingError::ThreadAlreadyBound);
        }
        transaction.execute(
            "UPDATE meetings
                SET thread_id = ?1, workspace_path = ?2, updated_at_ms = ?3
              WHERE meeting_id = ?4 AND account_id = ?5",
            params![
                thread_id,
                workspace_path,
                now_ms,
                meeting_id.as_str(),
                account_id
            ],
        )?;
        let record = read_meeting(&transaction, account_id, meeting_id)?;
        transaction.commit()?;
        Ok(record)
    }

    pub fn freeze_sources(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        now_ms: i64,
    ) -> Result<MeetingRecord, MeetingError> {
        validate_timestamp(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_meeting(&transaction, account_id, meeting_id)?;
        if current.lifecycle == MeetingLifecycle::Trashed
            || !current.sources_confirmed
            || current.sources_frozen
        {
            return Err(MeetingError::InvalidTransition);
        }
        transaction.execute(
            "UPDATE meetings
                SET sources_frozen = 1, updated_at_ms = ?1
              WHERE meeting_id = ?2 AND account_id = ?3",
            params![now_ms, meeting_id.as_str(), account_id],
        )?;
        let record = read_meeting(&transaction, account_id, meeting_id)?;
        transaction.commit()?;
        Ok(record)
    }

    pub fn begin_job(
        &mut self,
        meeting_id: &MeetingId,
        kind: JobKind,
        stage: JobStage,
        goal: JobGoal,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        let job_id = JobId::generate()?;
        self.begin_job_with_id(job_id, meeting_id, kind, stage, goal, now_ms)
    }

    pub fn begin_job_with_id(
        &mut self,
        job_id: JobId,
        meeting_id: &MeetingId,
        kind: JobKind,
        stage: JobStage,
        goal: JobGoal,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        validate_timestamp(now_ms)?;
        let goal_json = serde_json::to_string(&goal)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_meeting_accepts_jobs(&transaction, meeting_id)?;
        if active_job_exists(&transaction, meeting_id)? {
            return Err(MeetingError::ActiveJob);
        }
        transaction.execute(
            "INSERT INTO jobs (
                job_id, meeting_id, kind, stage, state, goal_json, model_id,
                reasoning_effort, workspace_relative_path, source_version_id,
                created_at_ms, updated_at_ms
             ) VALUES (?1, ?2, ?3, ?4, 'running', ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
            params![
                job_id.as_str(),
                meeting_id.as_str(),
                encode_enum(kind)?,
                encode_enum(stage)?,
                goal_json,
                goal.model_id(),
                goal.reasoning_effort(),
                goal.workspace_relative_path(),
                goal.source_version_id().map(VersionId::as_str),
                now_ms,
            ],
        )?;
        let record = read_job(&transaction, &job_id)?;
        transaction.commit()?;
        Ok(record)
    }

    pub fn wait_for_user(
        &mut self,
        job_id: &JobId,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        self.transition_job(job_id, &["running"], JobState::WaitingForUser, None, now_ms)
    }

    pub fn wait_for_user_with_error(
        &mut self,
        job_id: &JobId,
        error_code: &str,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        validate_error_code(error_code)?;
        self.transition_job(
            job_id,
            &["running"],
            JobState::WaitingForUser,
            Some(error_code),
            now_ms,
        )
    }

    pub fn resume_waiting_job(
        &mut self,
        job_id: &JobId,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        self.transition_job(job_id, &["waitingForUser"], JobState::Running, None, now_ms)
    }

    pub fn update_job_stage(
        &mut self,
        job_id: &JobId,
        stage: JobStage,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        validate_timestamp(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_job(&transaction, job_id)?;
        if current.state != JobState::Running
            || current.stage == stage
            || !matches!(
                (current.stage, stage),
                (JobStage::HighQualityTranscript, JobStage::Minutes)
            )
        {
            return Err(MeetingError::InvalidTransition);
        }
        transaction.execute(
            "UPDATE jobs SET stage = ?1, updated_at_ms = ?2 WHERE job_id = ?3",
            params![encode_enum(stage)?, now_ms, job_id.as_str()],
        )?;
        let updated = read_job(&transaction, job_id)?;
        transaction.commit()?;
        Ok(updated)
    }

    pub fn active_job(&self, meeting_id: &MeetingId) -> Result<Option<JobRecord>, MeetingError> {
        let job_id = self
            .connection
            .query_row(
                "SELECT job_id FROM jobs
                  WHERE meeting_id = ?1
                    AND state IN ('running', 'waitingForUser', 'interrupted')",
                [meeting_id.as_str()],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        job_id
            .map(|value| JobId::parse(&value).map_err(MeetingError::from))
            .transpose()?
            .map(|value| read_job(&self.connection, &value))
            .transpose()
    }

    pub fn latest_job(&self, meeting_id: &MeetingId) -> Result<Option<JobRecord>, MeetingError> {
        let job_id = self
            .connection
            .query_row(
                "SELECT job_id FROM jobs
                  WHERE meeting_id = ?1
                  ORDER BY created_at_ms DESC, job_id DESC
                  LIMIT 1",
                [meeting_id.as_str()],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        job_id
            .map(|value| JobId::parse(&value).map_err(MeetingError::from))
            .transpose()?
            .map(|value| read_job(&self.connection, &value))
            .transpose()
    }

    pub fn active_jobs(&self) -> Result<Vec<JobRecord>, MeetingError> {
        let mut statement = self.connection.prepare(
            "SELECT job_id FROM jobs
              WHERE state IN ('running', 'waitingForUser', 'interrupted')
              ORDER BY created_at_ms, job_id",
        )?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        rows.map(|row| {
            let job_id = JobId::parse(&row?)?;
            read_job(&self.connection, &job_id)
        })
        .collect()
    }

    pub fn cleanup_jobs(&self) -> Result<Vec<JobRecord>, MeetingError> {
        let mut statement = self.connection.prepare(
            "SELECT job_id FROM jobs
              WHERE state IN ('completed', 'failed')
              ORDER BY updated_at_ms, job_id",
        )?;
        let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
        rows.map(|row| {
            let job_id = JobId::parse(&row?)?;
            read_job(&self.connection, &job_id)
        })
        .collect()
    }

    pub fn job(&self, job_id: &JobId) -> Result<JobRecord, MeetingError> {
        read_job(&self.connection, job_id)
    }

    pub(crate) fn meeting_for_job(&self, job_id: &JobId) -> Result<MeetingRecord, MeetingError> {
        let account_id = self
            .connection
            .query_row(
                "SELECT meetings.account_id
                   FROM meetings
                   JOIN jobs ON jobs.meeting_id = meetings.meeting_id
                  WHERE jobs.job_id = ?1",
                [job_id.as_str()],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .ok_or(MeetingError::NotFound)?;
        let job = read_job(&self.connection, job_id)?;
        read_meeting(&self.connection, &account_id, &job.meeting_id)
    }

    pub fn interrupt_job(
        &mut self,
        job_id: &JobId,
        error_code: &str,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        validate_error_code(error_code)?;
        self.transition_job(
            job_id,
            &["running", "waitingForUser"],
            JobState::Interrupted,
            Some(error_code),
            now_ms,
        )
    }

    pub fn stop_job(&mut self, job_id: &JobId, now_ms: i64) -> Result<JobRecord, MeetingError> {
        self.transition_job(
            job_id,
            &["running", "waitingForUser", "interrupted", "failed"],
            JobState::Interrupted,
            Some("user_stopped"),
            now_ms,
        )
    }

    pub fn continue_job(&mut self, job_id: &JobId, now_ms: i64) -> Result<JobRecord, MeetingError> {
        match self.transition_job(job_id, &["interrupted"], JobState::Running, None, now_ms) {
            Err(MeetingError::InvalidTransition) => Err(MeetingError::JobNotContinuable),
            result => result,
        }
    }

    pub fn finish_job(
        &mut self,
        job_id: &JobId,
        state: JobState,
        error_code: Option<&str>,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        if !matches!(state, JobState::Completed | JobState::Failed) {
            return Err(MeetingError::InvalidTransition);
        }
        if let Some(error_code) = error_code {
            validate_error_code(error_code)?;
        }
        self.transition_job(
            job_id,
            &["running", "waitingForUser"],
            state,
            error_code,
            now_ms,
        )
    }

    pub fn cancel_job(
        &mut self,
        job_id: &JobId,
        error_code: &str,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        validate_error_code(error_code)?;
        self.transition_job(
            job_id,
            &["running", "waitingForUser", "interrupted"],
            JobState::Failed,
            Some(error_code),
            now_ms,
        )
    }

    pub fn abandon_job(&mut self, job_id: &JobId, now_ms: i64) -> Result<JobRecord, MeetingError> {
        validate_timestamp(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_job(&transaction, job_id)?;
        abandon_job_in_transaction(&transaction, &current, now_ms)?;
        let record = read_job(&transaction, job_id)?;
        transaction.commit()?;
        Ok(record)
    }

    pub fn record_turn(
        &mut self,
        job_id: &JobId,
        turn_id: &str,
        purpose: JobTurnPurpose,
        sort_order: u32,
    ) -> Result<JobTurnRecord, MeetingError> {
        validate_native_id(turn_id)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        read_job(&transaction, job_id)?;
        transaction.execute(
            "INSERT INTO job_turns (job_id, turn_id, purpose, sort_order)
             VALUES (?1, ?2, ?3, ?4)",
            params![
                job_id.as_str(),
                turn_id,
                encode_enum(purpose)?,
                i64::from(sort_order)
            ],
        )?;
        transaction.commit()?;
        Ok(JobTurnRecord {
            job_id: job_id.clone(),
            turn_id: turn_id.to_owned(),
            purpose,
            sort_order,
        })
    }

    pub fn job_turns(&self, job_id: &JobId) -> Result<Vec<JobTurnRecord>, MeetingError> {
        let mut statement = self.connection.prepare(
            "SELECT job_id, turn_id, purpose, sort_order
               FROM job_turns WHERE job_id = ?1
              ORDER BY sort_order, turn_id",
        )?;
        let rows = statement.query_map([job_id.as_str()], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })?;
        rows.map(|row| {
            let raw = row?;
            Ok(JobTurnRecord {
                job_id: JobId::parse(&raw.0)?,
                turn_id: raw.1,
                purpose: decode_enum(&raw.2)?,
                sort_order: u32::try_from(raw.3).map_err(|_| MeetingError::InvalidRecord)?,
            })
        })
        .collect()
    }

    fn transition_job(
        &mut self,
        job_id: &JobId,
        allowed: &[&str],
        state: JobState,
        error_code: Option<&str>,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        validate_timestamp(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_job(&transaction, job_id)?;
        let current_state = encode_enum(current.state)?;
        if !allowed.contains(&current_state.as_str()) {
            return Err(MeetingError::InvalidTransition);
        }
        let failure_json = error_code
            .map(|code| {
                serde_json::to_string(&StoredFailureSnapshot {
                    version: 1,
                    code: code.to_owned(),
                    occurred_at_ms: now_ms,
                })
            })
            .transpose()?;
        transaction.execute(
            "UPDATE jobs SET state = ?1, error_code = ?2, failure_json = ?3, updated_at_ms = ?4
              WHERE job_id = ?5",
            params![
                encode_enum(state)?,
                error_code,
                failure_json,
                now_ms,
                job_id.as_str()
            ],
        )?;
        let record = read_job(&transaction, job_id)?;
        transaction.commit()?;
        Ok(record)
    }

    pub fn trash(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        now_ms: i64,
    ) -> Result<MeetingRecord, MeetingError> {
        validate_timestamp(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_meeting(&transaction, account_id, meeting_id)?;
        if current.lifecycle == MeetingLifecycle::Trashed {
            return Err(MeetingError::InvalidTransition);
        }
        let active_job = active_job_for_meeting(&transaction, meeting_id)?;
        if active_job.is_some() {
            return Err(MeetingError::ActiveJob);
        }
        if active_live_exists(&transaction, meeting_id)? {
            return Err(MeetingError::ActiveWork);
        }
        transaction.execute(
            "UPDATE meetings
                SET pre_trash_lifecycle = lifecycle, lifecycle = 'trashed',
                    trashed_at_ms = ?1, updated_at_ms = ?1
              WHERE meeting_id = ?2 AND account_id = ?3",
            params![now_ms, meeting_id.as_str(), account_id],
        )?;
        let record = read_meeting(&transaction, account_id, meeting_id)?;
        transaction.commit()?;
        Ok(record)
    }

    pub fn restore(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        now_ms: i64,
    ) -> Result<MeetingRecord, MeetingError> {
        validate_timestamp(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_meeting(&transaction, account_id, meeting_id)?;
        if current.lifecycle != MeetingLifecycle::Trashed {
            return Err(MeetingError::InvalidTransition);
        }
        transaction.execute(
            "UPDATE meetings
                SET lifecycle = pre_trash_lifecycle, pre_trash_lifecycle = NULL,
                    trashed_at_ms = NULL, updated_at_ms = ?1
              WHERE meeting_id = ?2 AND account_id = ?3
                AND pre_trash_lifecycle IS NOT NULL",
            params![now_ms, meeting_id.as_str(), account_id],
        )?;
        let record = read_meeting(&transaction, account_id, meeting_id)?;
        transaction.commit()?;
        Ok(record)
    }

    pub fn permanently_delete(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
    ) -> Result<(), MeetingError> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_meeting(&transaction, account_id, meeting_id)?;
        if current.lifecycle != MeetingLifecycle::Trashed {
            return Err(MeetingError::InvalidTransition);
        }
        if active_job_exists(&transaction, meeting_id)? {
            return Err(MeetingError::ActiveJob);
        }
        transaction.execute(
            "DELETE FROM meetings WHERE meeting_id = ?1 AND account_id = ?2",
            params![meeting_id.as_str(), account_id],
        )?;
        transaction.commit()?;
        Ok(())
    }
}

struct RawMeeting {
    meeting_id: String,
    account_id: String,
    title: String,
    kind: String,
    lifecycle: String,
    sources_confirmed: bool,
    sources_frozen: bool,
    thread_id: Option<String>,
    workspace_path: Option<String>,
    created_at_ms: i64,
    updated_at_ms: i64,
    ended_at_ms: Option<i64>,
    trashed_at_ms: Option<i64>,
}

fn raw_meeting(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawMeeting> {
    Ok(RawMeeting {
        meeting_id: row.get(0)?,
        account_id: row.get(1)?,
        title: row.get(2)?,
        kind: row.get(3)?,
        lifecycle: row.get(4)?,
        sources_confirmed: row.get(5)?,
        sources_frozen: row.get(6)?,
        thread_id: row.get(7)?,
        workspace_path: row.get(8)?,
        created_at_ms: row.get(9)?,
        updated_at_ms: row.get(10)?,
        ended_at_ms: row.get(11)?,
        trashed_at_ms: row.get(12)?,
    })
}

pub(crate) fn read_meeting(
    connection: &Connection,
    account_id: &str,
    meeting_id: &MeetingId,
) -> Result<MeetingRecord, MeetingError> {
    let raw = connection
        .query_row(
            "SELECT meeting_id, account_id, title, kind, lifecycle, sources_confirmed,
                    sources_frozen, thread_id, workspace_path, created_at_ms,
                    updated_at_ms, ended_at_ms, trashed_at_ms
               FROM meetings WHERE meeting_id = ?1 AND account_id = ?2",
            params![meeting_id.as_str(), account_id],
            raw_meeting,
        )
        .optional()?
        .ok_or(MeetingError::NotFound)?;
    parse_meeting(raw)
}

fn parse_meeting(raw: RawMeeting) -> Result<MeetingRecord, MeetingError> {
    Ok(MeetingRecord {
        meeting_id: MeetingId::parse(&raw.meeting_id)?,
        account_id: raw.account_id,
        title: MeetingTitle::new(raw.title)?,
        kind: decode_enum(&raw.kind)?,
        lifecycle: decode_enum(&raw.lifecycle)?,
        sources_confirmed: raw.sources_confirmed,
        sources_frozen: raw.sources_frozen,
        thread_id: raw.thread_id,
        workspace_path: raw.workspace_path.map(PathBuf::from),
        created_at_ms: raw.created_at_ms,
        updated_at_ms: raw.updated_at_ms,
        ended_at_ms: raw.ended_at_ms,
        trashed_at_ms: raw.trashed_at_ms,
    })
}

fn read_job(connection: &Connection, job_id: &JobId) -> Result<JobRecord, MeetingError> {
    let raw = connection
        .query_row(
            "SELECT job_id, meeting_id, kind, stage, state, goal_json, error_code,
                    created_at_ms, updated_at_ms, failure_json
               FROM jobs WHERE job_id = ?1",
            [job_id.as_str()],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, i64>(7)?,
                    row.get::<_, i64>(8)?,
                    row.get::<_, Option<String>>(9)?,
                ))
            },
        )
        .optional()?
        .ok_or(MeetingError::NotFound)?;
    let failure = raw.9.as_deref().map(decode_failure_snapshot).transpose()?;
    if failure.as_ref().map(|snapshot| snapshot.code.as_str()) != raw.6.as_deref() {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(JobRecord {
        job_id: JobId::parse(&raw.0)?,
        meeting_id: MeetingId::parse(&raw.1)?,
        kind: decode_enum(&raw.2)?,
        stage: decode_enum(&raw.3)?,
        state: decode_enum(&raw.4)?,
        goal: serde_json::from_str(&raw.5)?,
        error_code: raw.6,
        failure,
        created_at_ms: raw.7,
        updated_at_ms: raw.8,
    })
}

fn decode_failure_snapshot(value: &str) -> Result<StoredFailureSnapshot, MeetingError> {
    if value.len() > 512 {
        return Err(MeetingError::InvalidRecord);
    }
    let snapshot: StoredFailureSnapshot = serde_json::from_str(value)?;
    if snapshot.version != 1 {
        return Err(MeetingError::InvalidRecord);
    }
    validate_error_code(&snapshot.code)?;
    validate_timestamp(snapshot.occurred_at_ms)?;
    Ok(snapshot)
}

pub(crate) fn ensure_meeting_exists(
    connection: &Connection,
    meeting_id: &MeetingId,
) -> Result<(), MeetingError> {
    let exists: bool = connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM meetings WHERE meeting_id = ?1)",
        [meeting_id.as_str()],
        |row| row.get(0),
    )?;
    if exists {
        Ok(())
    } else {
        Err(MeetingError::NotFound)
    }
}

fn ensure_meeting_accepts_jobs(
    connection: &Connection,
    meeting_id: &MeetingId,
) -> Result<(), MeetingError> {
    let lifecycle = connection
        .query_row(
            "SELECT lifecycle FROM meetings WHERE meeting_id = ?1",
            [meeting_id.as_str()],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .ok_or(MeetingError::NotFound)?;
    if decode_enum::<MeetingLifecycle>(&lifecycle)? == MeetingLifecycle::Trashed {
        return Err(MeetingError::InvalidTransition);
    }
    Ok(())
}

fn active_job_exists(
    connection: &Connection,
    meeting_id: &MeetingId,
) -> Result<bool, MeetingError> {
    Ok(connection.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM jobs
             WHERE meeting_id = ?1
               AND state IN ('running', 'waitingForUser', 'interrupted')
        )",
        [meeting_id.as_str()],
        |row| row.get(0),
    )?)
}

fn active_job_for_meeting(
    connection: &Connection,
    meeting_id: &MeetingId,
) -> Result<Option<JobRecord>, MeetingError> {
    let job_id = connection
        .query_row(
            "SELECT job_id FROM jobs
              WHERE meeting_id = ?1
                AND state IN ('running', 'waitingForUser', 'interrupted')
              ORDER BY created_at_ms DESC, job_id DESC
              LIMIT 1",
            [meeting_id.as_str()],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    job_id
        .map(|value| JobId::parse(&value).map_err(MeetingError::from))
        .transpose()?
        .map(|job_id| read_job(connection, &job_id))
        .transpose()
}

fn abandon_job_in_transaction(
    transaction: &rusqlite::Transaction<'_>,
    current: &JobRecord,
    now_ms: i64,
) -> Result<(), MeetingError> {
    if !matches!(
        current.state,
        JobState::Running | JobState::WaitingForUser | JobState::Interrupted
    ) {
        return Err(MeetingError::InvalidTransition);
    }
    let failure_json = serde_json::to_string(&StoredFailureSnapshot {
        version: 1,
        code: "user_abandoned".to_owned(),
        occurred_at_ms: now_ms,
    })?;
    transaction.execute(
        "UPDATE jobs
            SET state = 'failed', error_code = 'user_abandoned', failure_json = ?1,
                updated_at_ms = ?2
          WHERE job_id = ?3",
        params![failure_json, now_ms, current.job_id.as_str()],
    )?;
    let has_formal_outputs: bool = transaction.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM transcripts WHERE meeting_id = ?1
            UNION ALL
            SELECT 1 FROM minute_versions WHERE meeting_id = ?1
         )",
        [current.meeting_id.as_str()],
        |row| row.get(0),
    )?;
    if !has_formal_outputs {
        transaction.execute(
            "UPDATE meetings
                SET sources_frozen = 0, updated_at_ms = ?1
              WHERE meeting_id = ?2",
            params![now_ms, current.meeting_id.as_str()],
        )?;
    }
    Ok(())
}

fn active_live_exists(
    connection: &Connection,
    meeting_id: &MeetingId,
) -> Result<bool, MeetingError> {
    Ok(connection.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM live_sessions
             WHERE meeting_id = ?1
               AND state IN ('starting', 'recording', 'paused', 'finalizing')
        )",
        [meeting_id.as_str()],
        |row| row.get(0),
    )?)
}

pub(crate) fn encode_enum(value: impl Serialize) -> Result<String, MeetingError> {
    match serde_json::to_value(value)? {
        serde_json::Value::String(value) => Ok(value),
        _ => Err(MeetingError::InvalidRecord),
    }
}

pub(crate) fn decode_enum<T: DeserializeOwned>(value: &str) -> Result<T, MeetingError> {
    Ok(serde_json::from_value(serde_json::Value::String(
        value.to_owned(),
    ))?)
}

pub(crate) fn validate_account(value: &str) -> Result<(), MeetingError> {
    if value.is_empty() || value.len() > 256 || value.contains('\0') {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(())
}

fn validate_native_id(value: &str) -> Result<(), MeetingError> {
    if value.is_empty()
        || value.len() > 512
        || value.contains('\0')
        || value.chars().any(char::is_control)
    {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(())
}

pub(crate) fn validate_error_code(value: &str) -> Result<(), MeetingError> {
    if value.is_empty()
        || value.len() > 128
        || !value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
    {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(())
}

fn validate_absolute_path(value: &str) -> Result<(), MeetingError> {
    if value.is_empty() || value.contains('\0') || !Path::new(value).is_absolute() {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(())
}

pub(crate) fn validate_timestamp(value: i64) -> Result<(), MeetingError> {
    if !(0..=MAX_PUBLIC_TIMESTAMP_MS).contains(&value) {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(())
}

pub(crate) fn valid_relative_path(path: &Path) -> bool {
    !path.as_os_str().is_empty()
        && !path.is_absolute()
        && path
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_)))
}

pub(crate) fn path_text(path: &Path) -> Result<&str, MeetingError> {
    path.to_str().ok_or(MeetingError::InvalidRecord)
}

pub(crate) fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[cfg(test)]
mod failure_snapshot_bound_tests {
    use super::*;

    #[test]
    fn stored_failure_snapshot_uses_the_public_timestamp_bound() {
        assert!(validate_timestamp(MAX_PUBLIC_TIMESTAMP_MS).is_ok());
        assert!(validate_timestamp(MAX_PUBLIC_TIMESTAMP_MS + 1).is_err());
        let invalid = format!(
            r#"{{"version":1,"code":"failed","occurredAtMs":{}}}"#,
            MAX_PUBLIC_TIMESTAMP_MS + 1
        );
        assert!(decode_failure_snapshot(&invalid).is_err());
    }
}
