use std::path::PathBuf;

use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};

use crate::store::{
    ensure_meeting_exists, path_text, read_meeting, valid_digest, valid_relative_path,
    validate_timestamp,
};
use crate::{JobId, MeetingError, MeetingLifecycle, MeetingStore, TranscriptRecord};

impl MeetingStore {
    pub fn put_transcript(&mut self, record: TranscriptRecord) -> Result<(), MeetingError> {
        validate_transcript(&record)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_meeting_exists(&transaction, &record.meeting_id)?;
        insert_transcript(&transaction, &record)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn put_transcript_and_freeze_sources(
        &mut self,
        record: TranscriptRecord,
        now_ms: i64,
    ) -> Result<(), MeetingError> {
        validate_transcript(&record)?;
        validate_timestamp(now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let account_id = transaction
            .query_row(
                "SELECT account_id FROM meetings WHERE meeting_id = ?1",
                [record.meeting_id.as_str()],
                |row| row.get::<_, String>(0),
            )
            .optional()?
            .ok_or(MeetingError::NotFound)?;
        let meeting = read_meeting(&transaction, &account_id, &record.meeting_id)?;
        if meeting.lifecycle == MeetingLifecycle::Trashed
            || !meeting.sources_confirmed
            || meeting.sources_frozen
        {
            return Err(MeetingError::InvalidTransition);
        }
        insert_transcript(&transaction, &record)?;
        transaction.execute(
            "UPDATE meetings
                SET sources_frozen = 1, updated_at_ms = ?1
              WHERE meeting_id = ?2",
            params![now_ms, record.meeting_id.as_str()],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn transcript(
        &self,
        meeting_id: &crate::MeetingId,
    ) -> Result<Option<TranscriptRecord>, MeetingError> {
        let raw = self
            .connection
            .query_row(
                "SELECT meeting_id, markdown_relative_path, markdown_digest,
                        markdown_byte_size, json_relative_path, json_digest, json_byte_size,
                        job_id, turn_id, created_at_ms, modified_at_ms
                   FROM transcripts WHERE meeting_id = ?1",
                [meeting_id.as_str()],
                |row| {
                    Ok(RawTranscript {
                        meeting_id: row.get(0)?,
                        markdown_relative_path: row.get(1)?,
                        markdown_digest: row.get(2)?,
                        markdown_byte_size: row.get(3)?,
                        json_relative_path: row.get(4)?,
                        json_digest: row.get(5)?,
                        json_byte_size: row.get(6)?,
                        job_id: row.get(7)?,
                        turn_id: row.get(8)?,
                        created_at_ms: row.get(9)?,
                        modified_at_ms: row.get(10)?,
                    })
                },
            )
            .optional()?;
        raw.map(parse_transcript).transpose()
    }
}

fn insert_transcript(
    connection: &Connection,
    record: &TranscriptRecord,
) -> Result<(), MeetingError> {
    let markdown_size =
        i64::try_from(record.markdown_byte_size).map_err(|_| MeetingError::InvalidRecord)?;
    let json_size =
        i64::try_from(record.json_byte_size).map_err(|_| MeetingError::InvalidRecord)?;
    connection.execute(
        "INSERT INTO transcripts (
            meeting_id, markdown_relative_path, markdown_digest, markdown_byte_size,
            json_relative_path, json_digest, json_byte_size, job_id, turn_id,
            created_at_ms, modified_at_ms
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            record.meeting_id.as_str(),
            path_text(&record.markdown_relative_path)?,
            &record.markdown_digest,
            markdown_size,
            path_text(&record.json_relative_path)?,
            &record.json_digest,
            json_size,
            record.job_id.as_ref().map(JobId::as_str),
            record.turn_id.as_deref(),
            record.created_at_ms,
            record.modified_at_ms,
        ],
    )?;
    Ok(())
}

struct RawTranscript {
    meeting_id: String,
    markdown_relative_path: String,
    markdown_digest: String,
    markdown_byte_size: i64,
    json_relative_path: String,
    json_digest: String,
    json_byte_size: i64,
    job_id: Option<String>,
    turn_id: Option<String>,
    created_at_ms: i64,
    modified_at_ms: i64,
}

fn parse_transcript(raw: RawTranscript) -> Result<TranscriptRecord, MeetingError> {
    Ok(TranscriptRecord {
        meeting_id: crate::MeetingId::parse(&raw.meeting_id)?,
        markdown_relative_path: PathBuf::from(raw.markdown_relative_path),
        markdown_digest: raw.markdown_digest,
        markdown_byte_size: u64::try_from(raw.markdown_byte_size)
            .map_err(|_| MeetingError::InvalidRecord)?,
        json_relative_path: PathBuf::from(raw.json_relative_path),
        json_digest: raw.json_digest,
        json_byte_size: u64::try_from(raw.json_byte_size)
            .map_err(|_| MeetingError::InvalidRecord)?,
        job_id: raw.job_id.map(|value| JobId::parse(&value)).transpose()?,
        turn_id: raw.turn_id,
        created_at_ms: raw.created_at_ms,
        modified_at_ms: raw.modified_at_ms,
    })
}

fn validate_transcript(record: &TranscriptRecord) -> Result<(), MeetingError> {
    validate_timestamp(record.created_at_ms)?;
    validate_timestamp(record.modified_at_ms)?;
    if record.modified_at_ms < record.created_at_ms
        || !valid_relative_path(&record.markdown_relative_path)
        || !valid_relative_path(&record.json_relative_path)
        || !valid_digest(&record.markdown_digest)
        || !valid_digest(&record.json_digest)
        || record
            .turn_id
            .as_deref()
            .is_some_and(|value| !valid_native_id(value))
    {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(())
}

fn valid_native_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 512
        && !value.contains('\0')
        && value.chars().all(|character| !character.is_control())
}
