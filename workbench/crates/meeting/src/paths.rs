use std::fs::{self, File, OpenOptions};
use std::io::{BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};

use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::{MeetingError, MeetingId, MinuteKind, SourceId, VersionId};

pub(crate) const SCHEMA_VERSION: u32 = 1;

pub(crate) fn record_root(root: &Path, meeting_id: &MeetingId) -> PathBuf {
    root.join("records").join(meeting_id.as_str())
}

pub(crate) fn record_delete_root(root: &Path, meeting_id: &MeetingId) -> PathBuf {
    root.join(".delete")
        .join(meeting_id.as_str())
        .join("record")
}

pub(crate) fn source_root(root: &Path, meeting_id: &MeetingId, source_id: &SourceId) -> PathBuf {
    record_root(root, meeting_id)
        .join("sources")
        .join(source_id.as_str())
}

pub(crate) fn source_delete_root(
    root: &Path,
    meeting_id: &MeetingId,
    source_id: &SourceId,
) -> PathBuf {
    root.join(".delete")
        .join("sources")
        .join(meeting_id.as_str())
        .join(source_id.as_str())
}

pub(crate) fn source_relative_path(
    meeting_id: &MeetingId,
    source_id: &SourceId,
    extension: &str,
) -> PathBuf {
    Path::new("records")
        .join(meeting_id.as_str())
        .join("sources")
        .join(source_id.as_str())
        .join(format!("original.{extension}"))
}

pub(crate) fn transcript_relative_root(meeting_id: &MeetingId) -> PathBuf {
    Path::new("records")
        .join(meeting_id.as_str())
        .join("transcript")
        .join("final")
}

pub(crate) fn minute_relative_root(
    meeting_id: &MeetingId,
    kind: MinuteKind,
    version_id: &VersionId,
) -> Result<PathBuf, MeetingError> {
    let kind = match kind {
        MinuteKind::Detailed => "detailed",
        MinuteKind::Brief => "brief",
        MinuteKind::Redacted => "redacted",
    };
    Ok(Path::new("records")
        .join(meeting_id.as_str())
        .join("minutes")
        .join(kind)
        .join(version_id.as_str()))
}

pub(crate) fn publication_root(root: &Path) -> PathBuf {
    root.join(".publish")
}

pub(crate) fn copy_with_digest(
    source: &Path,
    destination: &Path,
) -> Result<(String, u64), MeetingError> {
    let source = File::open(source)?;
    if !source.metadata()?.is_file() {
        return Err(MeetingError::InvalidImport("source is not a regular file"));
    }
    let destination = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(destination)?;
    let mut reader = BufReader::new(source);
    let mut writer = BufWriter::new(destination);
    let mut hasher = Sha256::new();
    let mut byte_size = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        writer.write_all(&buffer[..read])?;
        hasher.update(&buffer[..read]);
        byte_size = byte_size
            .checked_add(read as u64)
            .ok_or(MeetingError::InvalidImport("source is too large"))?;
    }
    writer.flush()?;
    writer.get_ref().sync_all()?;
    Ok((format!("{:x}", hasher.finalize()), byte_size))
}

pub(crate) fn digest_file(source: &Path) -> Result<(String, u64), MeetingError> {
    let source = File::open(source)?;
    if !source.metadata()?.is_file() {
        return Err(MeetingError::InvalidRecord);
    }
    let mut reader = BufReader::new(source);
    let mut hasher = Sha256::new();
    let mut byte_size = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
        byte_size = byte_size
            .checked_add(read as u64)
            .ok_or(MeetingError::InvalidRecord)?;
    }
    Ok((format!("{:x}", hasher.finalize()), byte_size))
}

pub(crate) fn write_json_atomic(
    destination: &Path,
    value: &impl Serialize,
) -> Result<(), MeetingError> {
    let parent = destination
        .parent()
        .ok_or(MeetingError::InvalidImport("manifest has no parent"))?;
    let temporary = parent.join(format!(
        ".{}.tmp",
        destination
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or(MeetingError::InvalidImport("manifest name is invalid"))?
    ));
    let result = (|| {
        if destination.exists() {
            return Err(MeetingError::InvalidRecord);
        }
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)?;
        let mut writer = BufWriter::new(file);
        serde_json::to_writer_pretty(&mut writer, value)?;
        writer.write_all(b"\n")?;
        writer.flush()?;
        writer.get_ref().sync_all()?;
        fs::rename(&temporary, destination)?;
        sync_directory(parent)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

pub(crate) fn sync_directory(path: &Path) -> Result<(), MeetingError> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}
