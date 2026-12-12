use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::store::{validate_account, validate_timestamp};
use crate::{DraftTranscriptState, MeetingError, MeetingId, MeetingStore};

pub const DEFAULT_LIVE_TRANSCRIPT_PAGE_SIZE: usize = 100;
pub const MAX_LIVE_TRANSCRIPT_PAGE_SIZE: usize = 200;
const LIVE_TRANSCRIPT_INSERT_BATCH_SIZE: usize = 256;
const MAX_LIVE_TRANSCRIPT_PAGE_BYTES: usize = 1024 * 1024;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LiveTranscriptSegment {
    pub sequence: u64,
    pub start_ms: u64,
    pub end_ms: u64,
    pub speaker: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LiveTranscriptPage {
    pub session_id: String,
    pub state: DraftTranscriptState,
    pub data: Vec<LiveTranscriptSegment>,
    pub next_cursor: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LiveTranscriptCursor {
    version: String,
    scope_hash: String,
    account_epoch: u64,
    meeting_id: String,
    session_id: String,
    after_sequence: u64,
}

impl MeetingStore {
    pub fn replace_live_transcript<I>(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        session_id: &str,
        segments: I,
        now_ms: i64,
    ) -> Result<(), MeetingError>
    where
        I: IntoIterator<Item = Result<LiveTranscriptSegment, MeetingError>>,
    {
        if !self.begin_live_transcript_replace(account_id, meeting_id, session_id)? {
            return Ok(());
        }
        let mut batch = Vec::with_capacity(LIVE_TRANSCRIPT_INSERT_BATCH_SIZE);
        for segment in segments {
            let segment = segment?;
            batch.push(segment);
            if batch.len() == LIVE_TRANSCRIPT_INSERT_BATCH_SIZE {
                self.append_live_transcript_batch(
                    meeting_id,
                    session_id,
                    std::mem::take(&mut batch),
                )?;
            }
        }
        if !batch.is_empty() {
            self.append_live_transcript_batch(meeting_id, session_id, batch)?;
        }
        self.complete_live_transcript_replace(meeting_id, session_id, now_ms)
    }

    pub fn begin_live_transcript_replace(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        session_id: &str,
    ) -> Result<bool, MeetingError> {
        validate_account(account_id)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (stored_session, state): (String, String) = transaction
            .query_row(
                "SELECT live_sessions.session_id, live_sessions.draft_transcript_state
                   FROM live_sessions
                   JOIN meetings ON meetings.meeting_id = live_sessions.meeting_id
                  WHERE live_sessions.meeting_id = ?1 AND meetings.account_id = ?2",
                params![meeting_id.as_str(), account_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or(MeetingError::NotFound)?;
        if stored_session != session_id {
            return Err(MeetingError::InvalidTransition);
        }
        if state == "completed" {
            return Ok(false);
        }
        transaction.execute(
            "DELETE FROM live_transcript_segments WHERE meeting_id = ?1",
            [meeting_id.as_str()],
        )?;
        transaction.execute(
            "UPDATE live_sessions
                SET draft_transcript_state = 'running', draft_transcript_error = NULL
              WHERE meeting_id = ?1",
            [meeting_id.as_str()],
        )?;
        transaction.commit()?;
        Ok(true)
    }

    pub fn append_live_transcript_batch(
        &mut self,
        meeting_id: &MeetingId,
        session_id: &str,
        segments: Vec<LiveTranscriptSegment>,
    ) -> Result<(), MeetingError> {
        if segments.is_empty() || segments.len() > LIVE_TRANSCRIPT_INSERT_BATCH_SIZE {
            return Err(MeetingError::InvalidRecord);
        }
        let expected_sequence: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM live_transcript_segments WHERE meeting_id = ?1",
            [meeting_id.as_str()],
            |row| row.get(0),
        )?;
        let mut expected_sequence =
            u64::try_from(expected_sequence).map_err(|_| MeetingError::InvalidRecord)?;
        for segment in &segments {
            validate_segment(segment, expected_sequence)?;
            expected_sequence = expected_sequence
                .checked_add(1)
                .ok_or(MeetingError::InvalidRecord)?;
        }
        insert_batch(&mut self.connection, meeting_id, session_id, segments)
    }

    pub fn complete_live_transcript_replace(
        &mut self,
        meeting_id: &MeetingId,
        session_id: &str,
        now_ms: i64,
    ) -> Result<(), MeetingError> {
        validate_timestamp(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let updated = transaction.execute(
            "UPDATE live_sessions
                SET draft_transcript_state = 'completed', draft_transcript_error = NULL
              WHERE meeting_id = ?1 AND session_id = ?2 AND draft_transcript_state = 'running'",
            params![meeting_id.as_str(), session_id],
        )?;
        if updated != 1 {
            return Err(MeetingError::InvalidTransition);
        }
        transaction.execute(
            "UPDATE meetings SET updated_at_ms = ?1 WHERE meeting_id = ?2",
            params![now_ms, meeting_id.as_str()],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn live_transcript_page(
        &self,
        service_instance_id: &str,
        account_id: &str,
        account_epoch: u64,
        meeting_id: &MeetingId,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<LiveTranscriptPage, MeetingError> {
        validate_cursor_scope(service_instance_id, account_id)?;
        if limit == 0 || limit > MAX_LIVE_TRANSCRIPT_PAGE_SIZE {
            return Err(MeetingError::InvalidRecord);
        }
        let (session_id, state_name): (String, String) = self
            .connection
            .query_row(
                "SELECT live_sessions.session_id, live_sessions.draft_transcript_state
                   FROM live_sessions
                   JOIN meetings ON meetings.meeting_id = live_sessions.meeting_id
                  WHERE live_sessions.meeting_id = ?1 AND meetings.account_id = ?2",
                params![meeting_id.as_str(), account_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?
            .ok_or(MeetingError::NotFound)?;
        let state: DraftTranscriptState = crate::store::decode_enum(&state_name)?;
        if state != DraftTranscriptState::Completed {
            if cursor.is_some() {
                return Err(MeetingError::InvalidRecord);
            }
            return Ok(LiveTranscriptPage {
                session_id,
                state,
                data: Vec::new(),
                next_cursor: None,
            });
        }
        let after_sequence = match cursor {
            Some(cursor) => {
                let decoded = decode_cursor(cursor)?;
                if decoded.version != "live-transcript.v1"
                    || decoded.scope_hash != scope_hash_cursor(service_instance_id, account_id)
                    || decoded.account_epoch != account_epoch
                    || decoded.meeting_id != meeting_id.as_str()
                    || decoded.session_id != session_id
                {
                    return Err(MeetingError::InvalidRecord);
                }
                Some(decoded.after_sequence)
            }
            None => None,
        };
        let sql_after = after_sequence
            .map(|value| i64::try_from(value).map_err(|_| MeetingError::InvalidRecord))
            .transpose()?
            .unwrap_or(-1);
        let fetch_limit = i64::try_from(limit + 1).map_err(|_| MeetingError::InvalidRecord)?;
        let mut statement = self.connection.prepare(
            "SELECT sequence, start_ms, end_ms, speaker, text
               FROM live_transcript_segments
              WHERE meeting_id = ?1 AND session_id = ?2 AND sequence > ?3
              ORDER BY sequence
              LIMIT ?4",
        )?;
        let rows = statement.query_map(
            params![meeting_id.as_str(), session_id, sql_after, fetch_limit],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, String>(4)?,
                ))
            },
        )?;
        let mut data = Vec::with_capacity(limit);
        let mut retained_bytes = 0_usize;
        let mut has_more = false;
        for row in rows {
            let (sequence, start_ms, end_ms, speaker, text) = row?;
            let segment = LiveTranscriptSegment {
                sequence: u64::try_from(sequence).map_err(|_| MeetingError::InvalidRecord)?,
                start_ms: u64::try_from(start_ms).map_err(|_| MeetingError::InvalidRecord)?,
                end_ms: u64::try_from(end_ms).map_err(|_| MeetingError::InvalidRecord)?,
                speaker,
                text,
            };
            let segment_bytes = segment
                .text
                .len()
                .saturating_add(segment.speaker.as_ref().map_or(0, String::len))
                .saturating_add(64);
            if data.len() == limit
                || (!data.is_empty()
                    && retained_bytes.saturating_add(segment_bytes)
                        > MAX_LIVE_TRANSCRIPT_PAGE_BYTES)
            {
                has_more = true;
                break;
            }
            retained_bytes = retained_bytes.saturating_add(segment_bytes);
            data.push(segment);
        }
        let next_cursor = if has_more {
            data.last()
                .map(|segment| {
                    encode_cursor(
                        service_instance_id,
                        account_id,
                        account_epoch,
                        meeting_id,
                        &session_id,
                        segment.sequence,
                    )
                })
                .transpose()?
        } else {
            None
        };
        Ok(LiveTranscriptPage {
            session_id,
            state,
            data,
            next_cursor,
        })
    }
}

fn insert_batch(
    connection: &mut Connection,
    meeting_id: &MeetingId,
    session_id: &str,
    segments: Vec<LiveTranscriptSegment>,
) -> Result<(), MeetingError> {
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut insert = transaction.prepare(
        "INSERT INTO live_transcript_segments (
            meeting_id, session_id, sequence, start_ms, end_ms, speaker, text
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
    )?;
    for segment in segments {
        insert.execute(params![
            meeting_id.as_str(),
            session_id,
            i64::try_from(segment.sequence).map_err(|_| MeetingError::InvalidRecord)?,
            i64::try_from(segment.start_ms).map_err(|_| MeetingError::InvalidRecord)?,
            i64::try_from(segment.end_ms).map_err(|_| MeetingError::InvalidRecord)?,
            segment.speaker,
            segment.text,
        ])?;
    }
    drop(insert);
    transaction.commit()?;
    Ok(())
}

fn validate_segment(
    segment: &LiveTranscriptSegment,
    expected_sequence: u64,
) -> Result<(), MeetingError> {
    if segment.sequence != expected_sequence
        || segment.end_ms < segment.start_ms
        || segment.text.trim().is_empty()
        || segment.text.len() > 1024 * 1024
        || segment.text.contains('\0')
        || segment.speaker.as_ref().is_some_and(|speaker| {
            speaker.is_empty() || speaker.len() > 128 || speaker.chars().any(char::is_control)
        })
    {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(())
}

fn encode_cursor(
    service_instance_id: &str,
    account_id: &str,
    account_epoch: u64,
    meeting_id: &MeetingId,
    session_id: &str,
    after_sequence: u64,
) -> Result<String, MeetingError> {
    let bytes = serde_json::to_vec(&LiveTranscriptCursor {
        version: "live-transcript.v1".to_owned(),
        scope_hash: scope_hash_cursor(service_instance_id, account_id),
        account_epoch,
        meeting_id: meeting_id.as_str().to_owned(),
        session_id: session_id.to_owned(),
        after_sequence,
    })?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn validate_cursor_scope(service_instance_id: &str, account_id: &str) -> Result<(), MeetingError> {
    validate_account(account_id)?;
    if service_instance_id.is_empty()
        || service_instance_id.len() > 1_024
        || service_instance_id.contains('\0')
    {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(())
}

fn scope_hash_cursor(service_instance_id: &str, account_id: &str) -> String {
    let mut digest = Sha256::new();
    let domain = b"catalyst.meeting.live-transcript.page-scope.v1";
    digest.update((domain.len() as u64).to_be_bytes());
    digest.update(domain);
    for part in [service_instance_id.as_bytes(), account_id.as_bytes()] {
        digest.update((part.len() as u64).to_be_bytes());
        digest.update(part);
    }
    digest
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn decode_cursor(value: &str) -> Result<LiveTranscriptCursor, MeetingError> {
    if value.is_empty() || value.len() > 4096 || !value.len().is_multiple_of(2) {
        return Err(MeetingError::InvalidRecord);
    }
    let bytes = value
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let pair = std::str::from_utf8(pair).map_err(|_| MeetingError::InvalidRecord)?;
            u8::from_str_radix(pair, 16).map_err(|_| MeetingError::InvalidRecord)
        })
        .collect::<Result<Vec<_>, _>>()?;
    serde_json::from_slice(&bytes).map_err(|_| MeetingError::InvalidRecord)
}
