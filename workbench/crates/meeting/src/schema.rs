use rusqlite::{Transaction, params};

use crate::{MeetingError, StoredFailureSnapshot};

pub(crate) const SCHEMA_VERSION: i64 = 5;

pub(crate) fn migrate(transaction: &Transaction<'_>) -> Result<(), MeetingError> {
    let version: i64 = transaction.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > SCHEMA_VERSION {
        return Err(MeetingError::SchemaTooNew(version));
    }
    if version == 0 {
        transaction.execute_batch(
            "CREATE TABLE meetings (
                meeting_id TEXT PRIMARY KEY NOT NULL,
                account_id TEXT NOT NULL,
                title TEXT NOT NULL,
                kind TEXT NOT NULL CHECK (kind IN ('imported', 'offlineLive', 'onlineLive')),
                lifecycle TEXT NOT NULL
                    CHECK (lifecycle IN ('active', 'interrupted', 'ended', 'trashed')),
                pre_trash_lifecycle TEXT
                    CHECK (pre_trash_lifecycle IN ('active', 'interrupted', 'ended')),
                sources_confirmed INTEGER NOT NULL CHECK (sources_confirmed IN (0, 1)),
                sources_frozen INTEGER NOT NULL DEFAULT 0
                    CHECK (sources_frozen IN (0, 1)),
                thread_id TEXT UNIQUE,
                workspace_path TEXT,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL,
                ended_at_ms INTEGER,
                trashed_at_ms INTEGER,
                CHECK ((thread_id IS NULL) = (workspace_path IS NULL))
            ) STRICT;
            CREATE INDEX meetings_account_updated
                ON meetings(account_id, lifecycle, updated_at_ms DESC);

            CREATE TABLE live_sessions (
                meeting_id TEXT PRIMARY KEY NOT NULL REFERENCES meetings(meeting_id)
                    ON DELETE CASCADE,
                session_id TEXT NOT NULL UNIQUE,
                mode TEXT NOT NULL CHECK (mode IN ('offlineLive', 'onlineLive')),
                state TEXT NOT NULL
                    CHECK (state IN (
                        'starting', 'recording', 'paused', 'finalizing',
                        'interrupted', 'completed'
                    )),
                started_at_ms INTEGER NOT NULL,
                ended_at_ms INTEGER,
                interruption_reason TEXT,
                draft_transcript_state TEXT NOT NULL DEFAULT 'pending'
                    CHECK (draft_transcript_state IN (
                        'pending', 'running', 'completed', 'failed'
                    )),
                draft_transcript_error TEXT
            ) STRICT;

            CREATE TABLE live_transcript_segments (
                meeting_id TEXT NOT NULL REFERENCES meetings(meeting_id) ON DELETE CASCADE,
                session_id TEXT NOT NULL,
                sequence INTEGER NOT NULL CHECK (sequence >= 0),
                start_ms INTEGER NOT NULL CHECK (start_ms >= 0),
                end_ms INTEGER NOT NULL CHECK (end_ms >= start_ms),
                speaker TEXT,
                text TEXT NOT NULL,
                PRIMARY KEY(meeting_id, sequence)
            ) STRICT;
            CREATE INDEX live_transcript_segments_session
                ON live_transcript_segments(session_id, sequence);

            CREATE TABLE segments (
                segment_id TEXT PRIMARY KEY NOT NULL,
                meeting_id TEXT NOT NULL REFERENCES meetings(meeting_id) ON DELETE CASCADE,
                sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
                UNIQUE(meeting_id, sort_order)
            ) STRICT;

            CREATE TABLE sources (
                source_id TEXT PRIMARY KEY NOT NULL,
                meeting_id TEXT NOT NULL REFERENCES meetings(meeting_id) ON DELETE CASCADE,
                segment_id TEXT REFERENCES segments(segment_id) ON DELETE SET NULL,
                role TEXT NOT NULL
                    CHECK (role IN (
                        'segmentMaterial', 'supplement', 'liveDraftTranscript'
                    )),
                media_type TEXT NOT NULL CHECK (media_type IN ('audio', 'transcript', 'document')),
                original_name TEXT NOT NULL,
                relative_path TEXT NOT NULL,
                digest TEXT NOT NULL,
                byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
                sort_order INTEGER NOT NULL CHECK (sort_order >= 0)
            ) STRICT;
            CREATE INDEX sources_meeting_order
                ON sources(meeting_id, sort_order, source_id);

            CREATE TABLE jobs (
                job_id TEXT PRIMARY KEY NOT NULL,
                meeting_id TEXT NOT NULL REFERENCES meetings(meeting_id) ON DELETE CASCADE,
                kind TEXT NOT NULL CHECK (kind IN ('initialMinutes', 'aiEdit')),
                stage TEXT NOT NULL CHECK (stage IN ('highQualityTranscript', 'minutes')),
                state TEXT NOT NULL
                    CHECK (state IN (
                        'running', 'waitingForUser', 'interrupted', 'failed', 'completed'
                    )),
                goal_json TEXT NOT NULL,
                model_id TEXT NOT NULL,
                reasoning_effort TEXT NOT NULL,
                workspace_relative_path TEXT NOT NULL,
                source_version_id TEXT,
                error_code TEXT,
                failure_json TEXT,
                created_at_ms INTEGER NOT NULL,
                updated_at_ms INTEGER NOT NULL
            ) STRICT;
            CREATE UNIQUE INDEX jobs_one_active_per_meeting
                ON jobs(meeting_id)
                WHERE state IN ('running', 'waitingForUser', 'interrupted');
            CREATE INDEX jobs_meeting_created
                ON jobs(meeting_id, created_at_ms DESC);

            CREATE TABLE job_turns (
                job_id TEXT NOT NULL REFERENCES jobs(job_id) ON DELETE CASCADE,
                turn_id TEXT NOT NULL,
                purpose TEXT NOT NULL,
                sort_order INTEGER NOT NULL CHECK (sort_order >= 0),
                PRIMARY KEY(job_id, turn_id),
                UNIQUE(job_id, sort_order)
            ) STRICT;

            CREATE TABLE transcripts (
                meeting_id TEXT PRIMARY KEY NOT NULL REFERENCES meetings(meeting_id)
                    ON DELETE CASCADE,
                markdown_relative_path TEXT NOT NULL,
                markdown_digest TEXT NOT NULL,
                markdown_byte_size INTEGER NOT NULL CHECK (markdown_byte_size >= 0),
                json_relative_path TEXT NOT NULL,
                json_digest TEXT NOT NULL,
                json_byte_size INTEGER NOT NULL CHECK (json_byte_size >= 0),
                job_id TEXT REFERENCES jobs(job_id),
                turn_id TEXT,
                created_at_ms INTEGER NOT NULL,
                modified_at_ms INTEGER NOT NULL
            ) STRICT;

            CREATE TABLE minute_versions (
                version_id TEXT PRIMARY KEY NOT NULL,
                meeting_id TEXT NOT NULL REFERENCES meetings(meeting_id) ON DELETE CASCADE,
                minute_kind TEXT NOT NULL CHECK (minute_kind IN ('detailed', 'brief', 'redacted')),
                relative_path TEXT NOT NULL,
                digest TEXT NOT NULL,
                byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
                parent_version_id TEXT REFERENCES minute_versions(version_id),
                job_id TEXT NOT NULL REFERENCES jobs(job_id),
                turn_id TEXT,
                created_at_ms INTEGER NOT NULL,
                modified_at_ms INTEGER NOT NULL
            ) STRICT;
            CREATE INDEX minute_versions_meeting_kind_modified
                ON minute_versions(
                    meeting_id, minute_kind, modified_at_ms DESC, version_id DESC
                );

            PRAGMA user_version = 5;",
        )?;
    }
    if version == 1 {
        transaction.execute_batch(
            "PRAGMA defer_foreign_keys = ON;
             ALTER TABLE meetings
                ADD COLUMN sources_frozen INTEGER NOT NULL DEFAULT 0
                CHECK (sources_frozen IN (0, 1));

             CREATE TABLE sources_v2 (
                source_id TEXT PRIMARY KEY NOT NULL,
                meeting_id TEXT NOT NULL REFERENCES meetings(meeting_id) ON DELETE CASCADE,
                segment_id TEXT REFERENCES segments(segment_id) ON DELETE SET NULL,
                role TEXT NOT NULL
                    CHECK (role IN (
                        'segmentMaterial', 'supplement', 'liveDraftTranscript'
                    )),
                media_type TEXT NOT NULL
                    CHECK (media_type IN ('audio', 'transcript', 'document')),
                original_name TEXT NOT NULL,
                relative_path TEXT NOT NULL,
                digest TEXT NOT NULL,
                byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
                sort_order INTEGER NOT NULL CHECK (sort_order >= 0)
             ) STRICT;
             INSERT INTO sources_v2 SELECT * FROM sources;
             DROP TABLE sources;
             ALTER TABLE sources_v2 RENAME TO sources;
             CREATE INDEX sources_meeting_order
                ON sources(meeting_id, sort_order, source_id);
             ALTER TABLE live_sessions
                ADD COLUMN draft_transcript_state TEXT NOT NULL DEFAULT 'pending'
                CHECK (draft_transcript_state IN (
                    'pending', 'running', 'completed', 'failed'
                ));
             ALTER TABLE live_sessions ADD COLUMN draft_transcript_error TEXT;
             PRAGMA user_version = 3;",
        )?;
        let mut check = transaction.prepare("PRAGMA foreign_key_check")?;
        if check.exists([])? {
            return Err(MeetingError::InvalidRecord);
        }
    }
    if version == 2 {
        transaction.execute_batch(
            "ALTER TABLE live_sessions
                ADD COLUMN draft_transcript_state TEXT NOT NULL DEFAULT 'pending'
                CHECK (draft_transcript_state IN (
                    'pending', 'running', 'completed', 'failed'
                ));
             ALTER TABLE live_sessions ADD COLUMN draft_transcript_error TEXT;
             PRAGMA user_version = 3;",
        )?;
    }
    if (1..=3).contains(&version) {
        let jobs_exist: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='jobs')",
            [],
            |row| row.get(0),
        )?;
        if jobs_exist {
            transaction.execute_batch("ALTER TABLE jobs ADD COLUMN failure_json TEXT;")?;
            let legacy = {
                let mut statement = transaction.prepare(
                    "SELECT job_id,error_code,updated_at_ms FROM jobs WHERE error_code IS NOT NULL",
                )?;
                statement
                    .query_map([], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, i64>(2)?,
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()?
            };
            for (job_id, code, occurred_at_ms) in legacy {
                crate::store::validate_error_code(&code)?;
                crate::store::validate_timestamp(occurred_at_ms)?;
                let failure_json = serde_json::to_string(&StoredFailureSnapshot {
                    version: 1,
                    code,
                    occurred_at_ms,
                })?;
                transaction.execute(
                    "UPDATE jobs SET failure_json=?1 WHERE job_id=?2",
                    params![failure_json, job_id],
                )?;
            }
        }
        transaction.pragma_update(None, "user_version", 4)?;
    }
    if version <= 4 {
        transaction.execute_batch(
            "CREATE TABLE IF NOT EXISTS live_transcript_segments (
                meeting_id TEXT NOT NULL REFERENCES meetings(meeting_id) ON DELETE CASCADE,
                session_id TEXT NOT NULL,
                sequence INTEGER NOT NULL CHECK (sequence >= 0),
                start_ms INTEGER NOT NULL CHECK (start_ms >= 0),
                end_ms INTEGER NOT NULL CHECK (end_ms >= start_ms),
                speaker TEXT,
                text TEXT NOT NULL,
                PRIMARY KEY(meeting_id, sequence)
             ) STRICT;
             CREATE INDEX IF NOT EXISTS live_transcript_segments_session
                ON live_transcript_segments(session_id, sequence);
             PRAGMA user_version = 5;",
        )?;
    }
    Ok(())
}
