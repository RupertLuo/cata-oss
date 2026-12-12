use std::collections::BTreeSet;
use std::path::PathBuf;

use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};

use crate::store::{
    decode_enum, encode_enum, ensure_meeting_exists, path_text, valid_digest, valid_relative_path,
    validate_timestamp,
};
use crate::{JobId, MeetingError, MeetingId, MeetingStore, MinuteKind, VersionId};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MinuteVersion {
    pub version_id: VersionId,
    pub meeting_id: MeetingId,
    pub minute_kind: MinuteKind,
    pub relative_path: PathBuf,
    pub digest: String,
    pub byte_size: u64,
    pub parent_version_id: Option<VersionId>,
    pub job_id: JobId,
    pub turn_id: Option<String>,
    pub created_at_ms: i64,
    pub modified_at_ms: i64,
}

impl MeetingStore {
    pub fn put_minute_versions(
        &mut self,
        versions: Vec<MinuteVersion>,
    ) -> Result<(), MeetingError> {
        if versions.is_empty() || versions.len() > 3 {
            return Err(MeetingError::InvalidRecord);
        }
        let ids = versions
            .iter()
            .map(|version| version.version_id.as_str())
            .collect::<BTreeSet<_>>();
        if ids.len() != versions.len() {
            return Err(MeetingError::InvalidRecord);
        }
        for version in &versions {
            validate_version(version)?;
        }

        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        for version in &versions {
            ensure_meeting_exists(&transaction, &version.meeting_id)?;
            ensure_job_belongs_to_meeting(&transaction, &version.job_id, &version.meeting_id)?;
            if let Some(parent_id) = &version.parent_version_id {
                ensure_parent_matches(
                    &transaction,
                    parent_id,
                    &version.meeting_id,
                    version.minute_kind,
                )?;
            }
        }
        for version in versions {
            let byte_size =
                i64::try_from(version.byte_size).map_err(|_| MeetingError::InvalidRecord)?;
            transaction.execute(
                "INSERT INTO minute_versions (
                    version_id, meeting_id, minute_kind, relative_path, digest, byte_size,
                    parent_version_id, job_id, turn_id, created_at_ms, modified_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                params![
                    version.version_id.as_str(),
                    version.meeting_id.as_str(),
                    encode_enum(version.minute_kind)?,
                    path_text(&version.relative_path)?,
                    version.digest,
                    byte_size,
                    version.parent_version_id.as_ref().map(VersionId::as_str),
                    version.job_id.as_str(),
                    version.turn_id,
                    version.created_at_ms,
                    version.modified_at_ms,
                ],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn minute_versions(
        &self,
        meeting_id: &MeetingId,
    ) -> Result<Vec<MinuteVersion>, MeetingError> {
        let mut statement = self.connection.prepare(
            "SELECT version_id, meeting_id, minute_kind, relative_path, digest, byte_size,
                    parent_version_id, job_id, turn_id, created_at_ms, modified_at_ms
               FROM minute_versions WHERE meeting_id = ?1
              ORDER BY modified_at_ms DESC, version_id DESC",
        )?;
        let rows = statement.query_map([meeting_id.as_str()], |row| {
            Ok(RawVersion {
                version_id: row.get(0)?,
                meeting_id: row.get(1)?,
                minute_kind: row.get(2)?,
                relative_path: row.get(3)?,
                digest: row.get(4)?,
                byte_size: row.get(5)?,
                parent_version_id: row.get(6)?,
                job_id: row.get(7)?,
                turn_id: row.get(8)?,
                created_at_ms: row.get(9)?,
                modified_at_ms: row.get(10)?,
            })
        })?;
        rows.map(|row| parse_version(row?)).collect()
    }

    pub(crate) fn minute_version_exists(
        &self,
        version_id: &VersionId,
    ) -> Result<bool, MeetingError> {
        Ok(self.connection.query_row(
            "SELECT EXISTS(
                SELECT 1 FROM minute_versions WHERE version_id = ?1
            )",
            [version_id.as_str()],
            |row| row.get(0),
        )?)
    }
}

fn validate_version(version: &MinuteVersion) -> Result<(), MeetingError> {
    validate_timestamp(version.created_at_ms)?;
    validate_timestamp(version.modified_at_ms)?;
    if version.modified_at_ms < version.created_at_ms
        || !valid_relative_path(&version.relative_path)
        || !valid_digest(&version.digest)
        || version
            .turn_id
            .as_deref()
            .is_some_and(|value| value.is_empty() || value.len() > 512 || value.contains('\0'))
    {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(())
}

fn ensure_job_belongs_to_meeting(
    transaction: &Transaction<'_>,
    job_id: &JobId,
    meeting_id: &MeetingId,
) -> Result<(), MeetingError> {
    let belongs: bool = transaction.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM jobs WHERE job_id = ?1 AND meeting_id = ?2
        )",
        params![job_id.as_str(), meeting_id.as_str()],
        |row| row.get(0),
    )?;
    if belongs {
        Ok(())
    } else {
        Err(MeetingError::InvalidRecord)
    }
}

fn ensure_parent_matches(
    transaction: &Transaction<'_>,
    parent_id: &VersionId,
    meeting_id: &MeetingId,
    minute_kind: MinuteKind,
) -> Result<(), MeetingError> {
    let raw = transaction
        .query_row(
            "SELECT meeting_id, minute_kind FROM minute_versions WHERE version_id = ?1",
            [parent_id.as_str()],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?
        .ok_or(MeetingError::InvalidRecord)?;
    if raw.0 != meeting_id.as_str() || decode_enum::<MinuteKind>(&raw.1)? != minute_kind {
        return Err(MeetingError::InvalidRecord);
    }
    Ok(())
}

struct RawVersion {
    version_id: String,
    meeting_id: String,
    minute_kind: String,
    relative_path: String,
    digest: String,
    byte_size: i64,
    parent_version_id: Option<String>,
    job_id: String,
    turn_id: Option<String>,
    created_at_ms: i64,
    modified_at_ms: i64,
}

fn parse_version(raw: RawVersion) -> Result<MinuteVersion, MeetingError> {
    Ok(MinuteVersion {
        version_id: VersionId::parse(&raw.version_id)?,
        meeting_id: MeetingId::parse(&raw.meeting_id)?,
        minute_kind: decode_enum(&raw.minute_kind)?,
        relative_path: PathBuf::from(raw.relative_path),
        digest: raw.digest,
        byte_size: u64::try_from(raw.byte_size).map_err(|_| MeetingError::InvalidRecord)?,
        parent_version_id: raw
            .parent_version_id
            .map(|value| VersionId::parse(&value))
            .transpose()?,
        job_id: JobId::parse(&raw.job_id)?,
        turn_id: raw.turn_id,
        created_at_ms: raw.created_at_ms,
        modified_at_ms: raw.modified_at_ms,
    })
}
