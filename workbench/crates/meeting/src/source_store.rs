use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;

use rusqlite::{TransactionBehavior, params};

use crate::store::{
    decode_enum, encode_enum, ensure_meeting_exists, path_text, valid_digest, valid_relative_path,
    validate_timestamp,
};
use crate::{
    MeetingError, MeetingId, MeetingStore, SegmentId, SourceAssignment, SourceId, SourceMediaType,
    SourceRole,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SourceRecord {
    pub source_id: SourceId,
    pub meeting_id: MeetingId,
    pub segment_id: Option<SegmentId>,
    pub role: SourceRole,
    pub media_type: SourceMediaType,
    pub original_name: String,
    pub relative_path: PathBuf,
    pub digest: String,
    pub byte_size: u64,
    pub sort_order: u32,
}

impl MeetingStore {
    pub fn put_source(&mut self, source: SourceRecord) -> Result<(), MeetingError> {
        self.put_sources(vec![source])
    }

    pub fn put_sources(&mut self, sources: Vec<SourceRecord>) -> Result<(), MeetingError> {
        validate_sources(&sources)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        insert_sources(&transaction, sources)?;
        transaction.commit()?;
        Ok(())
    }

    pub fn put_user_sources(
        &mut self,
        sources: Vec<SourceRecord>,
        now_ms: i64,
    ) -> Result<(), MeetingError> {
        self.put_added_sources(sources, now_ms, true)
    }

    pub fn put_core_sources(
        &mut self,
        sources: Vec<SourceRecord>,
        now_ms: i64,
    ) -> Result<(), MeetingError> {
        self.put_added_sources(sources, now_ms, false)
    }

    pub(crate) fn put_live_sources(
        &mut self,
        sources: Vec<SourceRecord>,
        now_ms: i64,
    ) -> Result<(), MeetingError> {
        validate_timestamp(now_ms)?;
        validate_sources(&sources)?;
        let meeting_id = sources[0].meeting_id.clone();
        let segment_id = sources[0]
            .segment_id
            .clone()
            .ok_or(MeetingError::InvalidRecord)?;
        if sources.iter().any(|source| {
            source.meeting_id != meeting_id
                || source.segment_id.as_ref() != Some(&segment_id)
                || source.role != SourceRole::SegmentMaterial
                || source.media_type != SourceMediaType::Audio
        }) {
            return Err(MeetingError::InvalidRecord);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mutable: bool = transaction
            .query_row(
                "SELECT sources_frozen = 0 FROM meetings WHERE meeting_id = ?1",
                [meeting_id.as_str()],
                |row| row.get(0),
            )
            .map_err(|error| match error {
                rusqlite::Error::QueryReturnedNoRows => MeetingError::NotFound,
                other => MeetingError::Sqlite(other),
            })?;
        if !mutable {
            return Err(MeetingError::InvalidTransition);
        }
        let existing_count: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM sources WHERE meeting_id = ?1",
            [meeting_id.as_str()],
            |row| row.get(0),
        )?;
        let added_count = i64::try_from(sources.len()).map_err(|_| MeetingError::TooManySources)?;
        if existing_count + added_count > 32 {
            return Err(MeetingError::TooManySources);
        }
        let existing_materials: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM sources
              WHERE meeting_id = ?1 AND role <> 'liveDraftTranscript'",
            [meeting_id.as_str()],
            |row| row.get(0),
        )?;
        if existing_materials != 0 {
            return Err(MeetingError::InvalidTransition);
        }
        transaction.execute(
            "INSERT INTO segments (segment_id, meeting_id, sort_order)
             VALUES (?1, ?2, 0)",
            params![segment_id.as_str(), meeting_id.as_str()],
        )?;
        insert_sources(&transaction, sources)?;
        transaction.execute(
            "UPDATE meetings
                SET sources_confirmed = 1, updated_at_ms = ?1
              WHERE meeting_id = ?2",
            params![now_ms, meeting_id.as_str()],
        )?;
        transaction.commit()?;
        Ok(())
    }

    fn put_added_sources(
        &mut self,
        sources: Vec<SourceRecord>,
        now_ms: i64,
        reset_confirmation: bool,
    ) -> Result<(), MeetingError> {
        validate_timestamp(now_ms)?;
        validate_sources(&sources)?;
        let meeting_id = sources[0].meeting_id.clone();
        if sources.iter().any(|source| source.meeting_id != meeting_id) {
            return Err(MeetingError::InvalidRecord);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current_count: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM sources WHERE meeting_id = ?1",
            [meeting_id.as_str()],
            |row| row.get(0),
        )?;
        let added_count = i64::try_from(sources.len()).map_err(|_| MeetingError::TooManySources)?;
        if current_count + added_count > 32 {
            return Err(MeetingError::TooManySources);
        }
        let mutable: bool = transaction
            .query_row(
                "SELECT sources_frozen = 0 FROM meetings WHERE meeting_id = ?1",
                [meeting_id.as_str()],
                |row| row.get(0),
            )
            .map_err(|error| match error {
                rusqlite::Error::QueryReturnedNoRows => MeetingError::NotFound,
                other => MeetingError::Sqlite(other),
            })?;
        if !mutable {
            return Err(MeetingError::InvalidTransition);
        }
        insert_sources(&transaction, sources)?;
        if reset_confirmation {
            transaction.execute(
                "UPDATE meetings
                    SET sources_confirmed = 0, updated_at_ms = ?1
                  WHERE meeting_id = ?2",
                params![now_ms, meeting_id.as_str()],
            )?;
        } else {
            transaction.execute(
                "UPDATE meetings SET updated_at_ms = ?1 WHERE meeting_id = ?2",
                params![now_ms, meeting_id.as_str()],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn remove_source(
        &mut self,
        meeting_id: &MeetingId,
        source_id: &SourceId,
        now_ms: i64,
    ) -> Result<SourceRecord, MeetingError> {
        validate_timestamp(now_ms)?;
        let existing = self
            .sources(meeting_id)?
            .into_iter()
            .find(|source| &source.source_id == source_id)
            .ok_or(MeetingError::NotFound)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mutable: bool = transaction
            .query_row(
                "SELECT sources_frozen = 0 FROM meetings WHERE meeting_id = ?1",
                [meeting_id.as_str()],
                |row| row.get(0),
            )
            .map_err(|error| match error {
                rusqlite::Error::QueryReturnedNoRows => MeetingError::NotFound,
                other => MeetingError::Sqlite(other),
            })?;
        if !mutable {
            return Err(MeetingError::InvalidTransition);
        }
        let changed = transaction.execute(
            "DELETE FROM sources WHERE meeting_id = ?1 AND source_id = ?2",
            params![meeting_id.as_str(), source_id.as_str()],
        )?;
        if changed != 1 {
            return Err(MeetingError::NotFound);
        }
        transaction.execute(
            "DELETE FROM segments
              WHERE meeting_id = ?1
                AND NOT EXISTS (
                    SELECT 1 FROM sources WHERE sources.segment_id = segments.segment_id
                )",
            [meeting_id.as_str()],
        )?;
        transaction.execute(
            "UPDATE meetings
                SET sources_confirmed = 0, updated_at_ms = ?1
              WHERE meeting_id = ?2",
            params![now_ms, meeting_id.as_str()],
        )?;
        transaction.commit()?;
        Ok(existing)
    }

    pub fn sources(&self, meeting_id: &MeetingId) -> Result<Vec<SourceRecord>, MeetingError> {
        let mut statement = self.connection.prepare(
            "SELECT source_id, meeting_id, segment_id, role, media_type, original_name,
                    relative_path, digest, byte_size, sort_order
               FROM sources WHERE meeting_id = ?1
              ORDER BY sort_order, source_id",
        )?;
        let rows = statement.query_map([meeting_id.as_str()], |row| {
            Ok(RawSource {
                source_id: row.get(0)?,
                meeting_id: row.get(1)?,
                segment_id: row.get(2)?,
                role: row.get(3)?,
                media_type: row.get(4)?,
                original_name: row.get(5)?,
                relative_path: row.get(6)?,
                digest: row.get(7)?,
                byte_size: row.get(8)?,
                sort_order: row.get(9)?,
            })
        })?;
        rows.map(|row| parse_source(row?)).collect()
    }

    pub fn replace_source_assignments(
        &mut self,
        meeting_id: &MeetingId,
        assignments: Vec<SourceAssignment>,
        now_ms: i64,
    ) -> Result<(), MeetingError> {
        validate_timestamp(now_ms)?;
        validate_assignments(&assignments)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_meeting_exists(&transaction, meeting_id)?;
        let frozen: bool = transaction.query_row(
            "SELECT sources_frozen FROM meetings WHERE meeting_id = ?1",
            [meeting_id.as_str()],
            |row| row.get(0),
        )?;
        if frozen {
            return Err(MeetingError::InvalidTransition);
        }

        let existing = {
            let mut statement = transaction.prepare(
                "SELECT source_id FROM sources
                  WHERE meeting_id = ?1 AND role <> 'liveDraftTranscript'",
            )?;
            let rows = statement.query_map([meeting_id.as_str()], |row| row.get::<_, String>(0))?;
            rows.collect::<Result<BTreeSet<_>, _>>()?
        };
        let supplied = assignments
            .iter()
            .map(|assignment| assignment.source_id.as_str().to_owned())
            .collect::<BTreeSet<_>>();
        if supplied != existing || supplied.len() != assignments.len() {
            return Err(MeetingError::InvalidRecord);
        }

        transaction.execute(
            "UPDATE sources
                SET segment_id = NULL
              WHERE meeting_id = ?1 AND role <> 'liveDraftTranscript'",
            [meeting_id.as_str()],
        )?;
        transaction.execute(
            "DELETE FROM segments WHERE meeting_id = ?1",
            [meeting_id.as_str()],
        )?;

        let segments = segment_orders(&assignments)?;
        for (segment_id, sort_order) in segments {
            transaction.execute(
                "INSERT INTO segments (segment_id, meeting_id, sort_order)
                 VALUES (?1, ?2, ?3)",
                params![
                    segment_id.as_str(),
                    meeting_id.as_str(),
                    i64::from(sort_order)
                ],
            )?;
        }
        for assignment in assignments {
            let changed = transaction.execute(
                "UPDATE sources
                    SET segment_id = ?1, role = ?2, media_type = ?3, sort_order = ?4
                  WHERE source_id = ?5 AND meeting_id = ?6",
                params![
                    assignment.segment_id.as_ref().map(SegmentId::as_str),
                    encode_enum(assignment.role)?,
                    encode_enum(assignment.media_type)?,
                    i64::from(assignment.sort_order),
                    assignment.source_id.as_str(),
                    meeting_id.as_str(),
                ],
            )?;
            if changed != 1 {
                return Err(MeetingError::InvalidRecord);
            }
        }
        transaction.execute(
            "UPDATE meetings
                SET sources_confirmed = 1, updated_at_ms = ?1
              WHERE meeting_id = ?2",
            params![now_ms, meeting_id.as_str()],
        )?;
        transaction.commit()?;
        Ok(())
    }
}

fn validate_sources(sources: &[SourceRecord]) -> Result<(), MeetingError> {
    if sources.is_empty() || sources.len() > 32 {
        return Err(MeetingError::InvalidRecord);
    }
    let source_ids = sources
        .iter()
        .map(|source| source.source_id.as_str())
        .collect::<BTreeSet<_>>();
    if source_ids.len() != sources.len() {
        return Err(MeetingError::InvalidRecord);
    }
    for source in sources {
        validate_source(source)?;
    }
    Ok(())
}

fn insert_sources(
    transaction: &rusqlite::Transaction<'_>,
    sources: Vec<SourceRecord>,
) -> Result<(), MeetingError> {
    for source in sources {
        let byte_size = i64::try_from(source.byte_size).map_err(|_| MeetingError::InvalidRecord)?;
        ensure_meeting_exists(transaction, &source.meeting_id)?;
        transaction.execute(
            "INSERT INTO sources (
                source_id, meeting_id, segment_id, role, media_type, original_name,
                relative_path, digest, byte_size, sort_order
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![
                source.source_id.as_str(),
                source.meeting_id.as_str(),
                source.segment_id.as_ref().map(SegmentId::as_str),
                encode_enum(source.role)?,
                encode_enum(source.media_type)?,
                source.original_name,
                path_text(&source.relative_path)?,
                source.digest,
                byte_size,
                i64::from(source.sort_order),
            ],
        )?;
    }
    Ok(())
}

fn validate_assignments(assignments: &[SourceAssignment]) -> Result<(), MeetingError> {
    if assignments.is_empty() || assignments.len() > 32 {
        return Err(MeetingError::InvalidRecord);
    }
    for assignment in assignments {
        let valid_pair = match assignment.role {
            SourceRole::SegmentMaterial => assignment.segment_id.is_some(),
            SourceRole::Supplement => assignment.segment_id.is_none(),
            SourceRole::LiveDraftTranscript => false,
        };
        if !valid_pair {
            return Err(MeetingError::InvalidRecord);
        }
    }
    Ok(())
}

fn segment_orders(
    assignments: &[SourceAssignment],
) -> Result<BTreeMap<SegmentId, u32>, MeetingError> {
    let mut segments = BTreeMap::new();
    for assignment in assignments {
        let Some(segment_id) = &assignment.segment_id else {
            continue;
        };
        if segments
            .insert(segment_id.clone(), assignment.sort_order)
            .is_some_and(|existing| existing != assignment.sort_order)
        {
            return Err(MeetingError::InvalidRecord);
        }
    }
    let orders = segments.values().copied().collect::<BTreeSet<_>>();
    if orders.len() != segments.len()
        || orders
            .iter()
            .copied()
            .ne(0..u32::try_from(orders.len()).map_err(|_| MeetingError::InvalidRecord)?)
    {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(segments)
}

fn validate_source(source: &SourceRecord) -> Result<(), MeetingError> {
    if source.original_name.is_empty()
        || source.original_name.len() > 512
        || source.original_name.contains('\0')
        || !valid_relative_path(&source.relative_path)
        || !valid_digest(&source.digest)
        || (source.role == SourceRole::LiveDraftTranscript
            && (source.segment_id.is_some() || source.media_type != SourceMediaType::Transcript))
    {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(())
}

struct RawSource {
    source_id: String,
    meeting_id: String,
    segment_id: Option<String>,
    role: String,
    media_type: String,
    original_name: String,
    relative_path: String,
    digest: String,
    byte_size: i64,
    sort_order: i64,
}

fn parse_source(raw: RawSource) -> Result<SourceRecord, MeetingError> {
    Ok(SourceRecord {
        source_id: SourceId::parse(&raw.source_id)?,
        meeting_id: MeetingId::parse(&raw.meeting_id)?,
        segment_id: raw
            .segment_id
            .map(|value| SegmentId::parse(&value))
            .transpose()?,
        role: decode_enum(&raw.role)?,
        media_type: decode_enum(&raw.media_type)?,
        original_name: raw.original_name,
        relative_path: PathBuf::from(raw.relative_path),
        digest: raw.digest,
        byte_size: u64::try_from(raw.byte_size).map_err(|_| MeetingError::InvalidRecord)?,
        sort_order: u32::try_from(raw.sort_order).map_err(|_| MeetingError::InvalidRecord)?,
    })
}
