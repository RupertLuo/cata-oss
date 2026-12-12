use rusqlite::{OptionalExtension, TransactionBehavior, params};

use crate::store::{encode_enum, ensure_meeting_exists, validate_timestamp};
use crate::{
    DraftTranscriptState, LiveState, MeetingError, MeetingId, MeetingKind, MeetingLifecycle,
    MeetingRecord, MeetingStore,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LiveSessionRecord {
    pub meeting_id: MeetingId,
    pub session_id: String,
    pub mode: MeetingKind,
    pub state: LiveState,
    pub started_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub interruption_reason: Option<String>,
    pub draft_transcript_state: DraftTranscriptState,
    pub draft_transcript_error: Option<String>,
}

pub fn is_live_finalization_failure(code: Option<&str>) -> bool {
    code.is_some_and(|code| !code.trim().is_empty())
}

impl MeetingStore {
    pub fn put_live_session(&mut self, record: LiveSessionRecord) -> Result<(), MeetingError> {
        if record.mode == MeetingKind::Imported {
            return Err(MeetingError::InvalidRecord);
        }
        valid_native_id(&record.session_id)?;
        validate_timestamp(record.started_at_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_meeting_exists(&transaction, &record.meeting_id)?;
        transaction.execute(
            "INSERT INTO live_sessions (
                meeting_id, session_id, mode, state, started_at_ms, ended_at_ms,
                interruption_reason, draft_transcript_state, draft_transcript_error
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            params![
                record.meeting_id.as_str(),
                record.session_id,
                encode_enum(record.mode)?,
                encode_enum(record.state)?,
                record.started_at_ms,
                record.ended_at_ms,
                record.interruption_reason,
                encode_enum(record.draft_transcript_state)?,
                record.draft_transcript_error,
            ],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn live_session(
        &self,
        meeting_id: &MeetingId,
    ) -> Result<Option<LiveSessionRecord>, MeetingError> {
        read_live_session(&self.connection, meeting_id)
    }

    pub fn completed_live_sessions(&self) -> Result<Vec<LiveSessionRecord>, MeetingError> {
        let meeting_ids = {
            let mut statement = self.connection.prepare(
                "SELECT meeting_id
                   FROM live_sessions
                  WHERE state = 'completed'
                  ORDER BY started_at_ms, meeting_id",
            )?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        meeting_ids
            .into_iter()
            .map(|meeting_id| {
                let meeting_id = MeetingId::parse(&meeting_id)?;
                self.live_session(&meeting_id)?
                    .ok_or(MeetingError::InvalidRecord)
            })
            .collect()
    }

    pub fn completed_live_meetings(
        &self,
    ) -> Result<Vec<(MeetingRecord, LiveSessionRecord)>, MeetingError> {
        let identities = {
            let mut statement = self.connection.prepare(
                "SELECT meetings.account_id, meetings.meeting_id
                   FROM meetings
                   JOIN live_sessions
                     ON live_sessions.meeting_id = meetings.meeting_id
                  WHERE live_sessions.state = 'completed'
                  ORDER BY live_sessions.started_at_ms, meetings.meeting_id",
            )?;
            let rows = statement.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        identities
            .into_iter()
            .map(|(account_id, meeting_id)| {
                let meeting_id = MeetingId::parse(&meeting_id)?;
                let meeting = self.meeting(&account_id, &meeting_id)?;
                let live = self
                    .live_session(&meeting_id)?
                    .ok_or(MeetingError::InvalidRecord)?;
                Ok((meeting, live))
            })
            .collect()
    }

    pub fn live_meetings(&self) -> Result<Vec<(MeetingRecord, LiveSessionRecord)>, MeetingError> {
        let identities = {
            let mut statement = self.connection.prepare(
                "SELECT meetings.account_id, meetings.meeting_id
                   FROM meetings
                   JOIN live_sessions
                     ON live_sessions.meeting_id = meetings.meeting_id
                  WHERE meetings.lifecycle IN ('active', 'interrupted')
                    AND live_sessions.state <> 'completed'
                  ORDER BY meetings.created_at_ms, meetings.meeting_id",
            )?;
            let rows = statement.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        identities
            .into_iter()
            .map(|(account_id, meeting_id)| {
                let meeting_id = MeetingId::parse(&meeting_id)?;
                let meeting = self.meeting(&account_id, &meeting_id)?;
                let live = self
                    .live_session(&meeting_id)?
                    .ok_or(MeetingError::InvalidRecord)?;
                Ok((meeting, live))
            })
            .collect()
    }

    pub fn live_draft_meetings(
        &self,
    ) -> Result<Vec<(MeetingRecord, LiveSessionRecord)>, MeetingError> {
        let identities = {
            let mut statement = self.connection.prepare(
                "SELECT meetings.account_id, meetings.meeting_id
                   FROM meetings
                   JOIN live_sessions
                     ON live_sessions.meeting_id = meetings.meeting_id
                  WHERE meetings.lifecycle = 'ended'
                    AND live_sessions.state = 'completed'
                    AND live_sessions.draft_transcript_state IN ('pending', 'running')
                  ORDER BY meetings.created_at_ms, meetings.meeting_id",
            )?;
            let rows = statement.query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            rows.collect::<Result<Vec<_>, _>>()?
        };
        identities
            .into_iter()
            .map(|(account_id, meeting_id)| {
                let meeting_id = MeetingId::parse(&meeting_id)?;
                let meeting = self.meeting(&account_id, &meeting_id)?;
                let live = self
                    .live_session(&meeting_id)?
                    .ok_or(MeetingError::InvalidRecord)?;
                Ok((meeting, live))
            })
            .collect()
    }

    pub fn rollback_empty_live_start(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
    ) -> Result<(), MeetingError> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let meeting = crate::store::read_meeting(&transaction, account_id, meeting_id)?;
        let live = read_live_session(&transaction, meeting_id)?.ok_or(MeetingError::NotFound)?;
        let source_count: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM sources WHERE meeting_id = ?1",
            [meeting_id.as_str()],
            |row| row.get(0),
        )?;
        if meeting.lifecycle != MeetingLifecycle::Active
            || live.state != LiveState::Starting
            || source_count != 0
        {
            return Err(MeetingError::InvalidTransition);
        }
        transaction.execute(
            "DELETE FROM meetings WHERE meeting_id = ?1 AND account_id = ?2",
            params![meeting_id.as_str(), account_id],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn update_live_state(
        &mut self,
        meeting_id: &MeetingId,
        state: LiveState,
        interruption_reason: Option<&str>,
        now_ms: i64,
    ) -> Result<LiveSessionRecord, MeetingError> {
        validate_timestamp(now_ms)?;
        if interruption_reason.is_some_and(|value| !valid_error_code(value)) {
            return Err(MeetingError::InvalidRecord);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_live_session(&transaction, meeting_id)?.ok_or(MeetingError::NotFound)?;
        if !valid_live_transition(current.state, state) {
            return Err(MeetingError::InvalidTransition);
        }
        let terminal = state == LiveState::Completed;
        transaction.execute(
            "UPDATE live_sessions
                SET state = ?1, ended_at_ms = ?2, interruption_reason = ?3
              WHERE meeting_id = ?4",
            params![
                encode_enum(state)?,
                terminal.then_some(now_ms),
                interruption_reason,
                meeting_id.as_str(),
            ],
        )?;
        let (lifecycle, ended_at_ms) = match state {
            LiveState::Completed => (Some(MeetingLifecycle::Ended), Some(now_ms)),
            LiveState::Interrupted => (Some(MeetingLifecycle::Interrupted), None),
            _ => (None, None),
        };
        if let Some(lifecycle) = lifecycle {
            transaction.execute(
                "UPDATE meetings
                    SET lifecycle = ?1, ended_at_ms = ?2, updated_at_ms = ?3
                  WHERE meeting_id = ?4",
                params![
                    encode_enum(lifecycle)?,
                    ended_at_ms,
                    now_ms,
                    meeting_id.as_str()
                ],
            )?;
        } else {
            transaction.execute(
                "UPDATE meetings
                    SET lifecycle = 'active', ended_at_ms = NULL, updated_at_ms = ?1
                  WHERE meeting_id = ?2",
                params![now_ms, meeting_id.as_str()],
            )?;
        }
        let updated = read_live_session(&transaction, meeting_id)?.ok_or(MeetingError::NotFound)?;
        transaction.commit()?;
        Ok(updated)
    }

    pub fn interrupt_live_capture(
        &mut self,
        meeting_id: &MeetingId,
        reason: &str,
        now_ms: i64,
    ) -> Result<LiveSessionRecord, MeetingError> {
        let current = self
            .live_session(meeting_id)?
            .ok_or(MeetingError::NotFound)?;
        if !matches!(
            current.state,
            LiveState::Starting | LiveState::Recording | LiveState::Paused
        ) {
            return Err(MeetingError::InvalidTransition);
        }
        self.update_live_state(meeting_id, LiveState::Interrupted, Some(reason), now_ms)
    }

    pub fn resume_live_capture(
        &mut self,
        meeting_id: &MeetingId,
        now_ms: i64,
    ) -> Result<LiveSessionRecord, MeetingError> {
        let current = self
            .live_session(meeting_id)?
            .ok_or(MeetingError::NotFound)?;
        if current.state != LiveState::Interrupted {
            return Err(MeetingError::InvalidTransition);
        }
        self.update_live_state(meeting_id, LiveState::Recording, None, now_ms)
    }

    pub fn begin_live_finalization(
        &mut self,
        meeting_id: &MeetingId,
        now_ms: i64,
    ) -> Result<LiveSessionRecord, MeetingError> {
        let current = self
            .live_session(meeting_id)?
            .ok_or(MeetingError::NotFound)?;
        if !matches!(
            current.state,
            LiveState::Starting
                | LiveState::Recording
                | LiveState::Paused
                | LiveState::Interrupted
                | LiveState::Finalizing
        ) {
            return Err(MeetingError::InvalidTransition);
        }
        self.update_live_state(meeting_id, LiveState::Finalizing, None, now_ms)
    }

    pub fn complete_live_recording(
        &mut self,
        meeting_id: &MeetingId,
        now_ms: i64,
    ) -> Result<LiveSessionRecord, MeetingError> {
        let current = self
            .live_session(meeting_id)?
            .ok_or(MeetingError::NotFound)?;
        if current.state != LiveState::Finalizing {
            return Err(MeetingError::InvalidTransition);
        }
        self.update_live_state(meeting_id, LiveState::Completed, None, now_ms)
    }

    pub fn update_live_draft_state(
        &mut self,
        meeting_id: &MeetingId,
        state: DraftTranscriptState,
        error_code: Option<&str>,
        now_ms: i64,
    ) -> Result<LiveSessionRecord, MeetingError> {
        validate_timestamp(now_ms)?;
        let valid_error = match (state, error_code) {
            (DraftTranscriptState::Failed, Some(code)) => valid_error_code(code),
            (DraftTranscriptState::Failed, None) => false,
            (_, None) => true,
            (_, Some(_)) => false,
        };
        if !valid_error {
            return Err(MeetingError::InvalidRecord);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_live_session(&transaction, meeting_id)?.ok_or(MeetingError::NotFound)?;
        if !valid_draft_transition(current.draft_transcript_state, state)
            || (state == DraftTranscriptState::Completed
                && !matches!(current.state, LiveState::Finalizing | LiveState::Completed))
        {
            return Err(MeetingError::InvalidTransition);
        }
        transaction.execute(
            "UPDATE live_sessions
                SET draft_transcript_state = ?1, draft_transcript_error = ?2
              WHERE meeting_id = ?3",
            params![encode_enum(state)?, error_code, meeting_id.as_str()],
        )?;
        transaction.execute(
            "UPDATE meetings SET updated_at_ms = ?1 WHERE meeting_id = ?2",
            params![now_ms, meeting_id.as_str()],
        )?;
        let updated = read_live_session(&transaction, meeting_id)?.ok_or(MeetingError::NotFound)?;
        transaction.commit()?;
        Ok(updated)
    }

    pub fn retry_live_save(
        &mut self,
        meeting_id: &MeetingId,
        now_ms: i64,
    ) -> Result<LiveSessionRecord, MeetingError> {
        validate_timestamp(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = read_live_session(&transaction, meeting_id)?.ok_or(MeetingError::NotFound)?;
        if current.state != LiveState::Finalizing
            || !is_live_finalization_failure(current.interruption_reason.as_deref())
        {
            return Err(MeetingError::InvalidTransition);
        }
        transaction.execute(
            "UPDATE live_sessions
                SET ended_at_ms = NULL, interruption_reason = NULL
              WHERE meeting_id = ?1",
            [meeting_id.as_str()],
        )?;
        transaction.execute(
            "UPDATE meetings
                SET lifecycle = 'active', ended_at_ms = NULL, updated_at_ms = ?1
              WHERE meeting_id = ?2",
            params![now_ms, meeting_id.as_str()],
        )?;
        let updated = read_live_session(&transaction, meeting_id)?.ok_or(MeetingError::NotFound)?;
        transaction.commit()?;
        Ok(updated)
    }
}

type RawLiveSession = (
    String,
    String,
    String,
    String,
    i64,
    Option<i64>,
    Option<String>,
    String,
    Option<String>,
);

fn read_live_session(
    connection: &rusqlite::Connection,
    meeting_id: &MeetingId,
) -> Result<Option<LiveSessionRecord>, MeetingError> {
    let raw: Option<RawLiveSession> = connection
        .query_row(
            "SELECT meeting_id, session_id, mode, state, started_at_ms,
                    ended_at_ms, interruption_reason, draft_transcript_state,
                    draft_transcript_error
               FROM live_sessions WHERE meeting_id = ?1",
            [meeting_id.as_str()],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, Option<i64>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, Option<String>>(8)?,
                ))
            },
        )
        .optional()?;
    raw.map(|raw| {
        Ok(LiveSessionRecord {
            meeting_id: MeetingId::parse(&raw.0)?,
            session_id: raw.1,
            mode: crate::store::decode_enum(&raw.2)?,
            state: crate::store::decode_enum(&raw.3)?,
            started_at_ms: raw.4,
            ended_at_ms: raw.5,
            interruption_reason: raw.6,
            draft_transcript_state: crate::store::decode_enum(&raw.7)?,
            draft_transcript_error: raw.8,
        })
    })
    .transpose()
}

fn valid_native_id(value: &str) -> Result<(), MeetingError> {
    if value.is_empty()
        || value.len() > 512
        || value.contains('\0')
        || value.chars().any(char::is_control)
    {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(())
}

fn valid_error_code(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
}

fn valid_live_transition(current: LiveState, next: LiveState) -> bool {
    current == next
        || matches!(
            (current, next),
            (
                LiveState::Starting,
                LiveState::Recording
                    | LiveState::Paused
                    | LiveState::Finalizing
                    | LiveState::Interrupted
            ) | (
                LiveState::Recording,
                LiveState::Paused | LiveState::Finalizing | LiveState::Interrupted
            ) | (
                LiveState::Paused,
                LiveState::Recording | LiveState::Finalizing | LiveState::Interrupted
            ) | (
                LiveState::Finalizing,
                LiveState::Completed | LiveState::Interrupted
            ) | (
                LiveState::Interrupted,
                LiveState::Recording | LiveState::Finalizing
            )
        )
}

fn valid_draft_transition(current: DraftTranscriptState, next: DraftTranscriptState) -> bool {
    current == next
        || matches!(
            (current, next),
            (
                DraftTranscriptState::Pending,
                DraftTranscriptState::Running | DraftTranscriptState::Failed
            ) | (
                DraftTranscriptState::Running,
                DraftTranscriptState::Completed | DraftTranscriptState::Failed
            ) | (DraftTranscriptState::Failed, DraftTranscriptState::Running)
        )
}
