use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;

use crate::paths::{SCHEMA_VERSION, digest_file, source_relative_path};
use crate::{LiveSourceProvenance, MeetingId, SourceId, SourceMediaType, SourceRecord, SourceRole};

const MAX_SOURCE_MANIFEST_BYTES: u64 = 64 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveredSourceManifest {
    schema_version: u32,
    source_id: SourceId,
    meeting_id: MeetingId,
    logical_type: SourceMediaType,
    role: SourceRole,
    relative_path: PathBuf,
    original_name: String,
    byte_size: u64,
    sha256: String,
    generation_source: String,
    #[serde(default)]
    live_capture_session_id: Option<String>,
}

pub(crate) fn trusted_source_directory(
    directory: &Path,
    meeting_id: &MeetingId,
    source_id: &SourceId,
    record: Option<&SourceRecord>,
) -> bool {
    let Some((manifest, original)) =
        matching_source_manifest(directory, meeting_id, source_id, record)
    else {
        return false;
    };
    let Ok((digest, byte_size)) = digest_file(&original) else {
        return false;
    };
    digest == manifest.sha256 && byte_size == manifest.byte_size
}

pub(crate) fn source_manifest_matches_record(
    directory: &Path,
    meeting_id: &MeetingId,
    source_id: &SourceId,
    record: &SourceRecord,
) -> bool {
    matching_source_manifest(directory, meeting_id, source_id, Some(record)).is_some()
}

pub(crate) fn trusted_live_source_directory(
    directory: &Path,
    meeting_id: &MeetingId,
    source_id: &SourceId,
    record: &SourceRecord,
    session_id: &str,
) -> Option<LiveSourceProvenance> {
    let (manifest, original) =
        matching_source_manifest(directory, meeting_id, source_id, Some(record))?;
    let (digest, byte_size) = digest_file(&original).ok()?;
    if digest != manifest.sha256
        || byte_size != manifest.byte_size
        || manifest.generation_source != "liveCapture"
    {
        return None;
    }
    match manifest.live_capture_session_id.as_deref() {
        Some(value) if value == session_id => Some(LiveSourceProvenance::CurrentSession),
        None => Some(LiveSourceProvenance::LegacyLiveCapture),
        _ => None,
    }
}

fn matching_source_manifest(
    directory: &Path,
    meeting_id: &MeetingId,
    source_id: &SourceId,
    record: Option<&SourceRecord>,
) -> Option<(RecoveredSourceManifest, PathBuf)> {
    let Ok(directory_metadata) = fs::symlink_metadata(directory) else {
        return None;
    };
    if directory_metadata.file_type().is_symlink() || !directory_metadata.is_dir() {
        return None;
    }
    let manifest_path = directory.join("source-manifest.json");
    let Ok(manifest_metadata) = fs::symlink_metadata(&manifest_path) else {
        return None;
    };
    if manifest_metadata.file_type().is_symlink()
        || !manifest_metadata.is_file()
        || manifest_metadata.len() > MAX_SOURCE_MANIFEST_BYTES
    {
        return None;
    }
    let Ok(manifest_bytes) = fs::read(&manifest_path) else {
        return None;
    };
    let Ok(manifest) = serde_json::from_slice::<RecoveredSourceManifest>(&manifest_bytes) else {
        return None;
    };
    let extension = Path::new(&manifest.original_name)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)?;
    let expected_relative = source_relative_path(meeting_id, source_id, &extension);
    if manifest.schema_version != SCHEMA_VERSION
        || &manifest.source_id != source_id
        || &manifest.meeting_id != meeting_id
        || manifest.relative_path != expected_relative
    {
        return None;
    }
    let original = directory.join(format!("original.{extension}"));
    let Ok(original_metadata) = fs::symlink_metadata(&original) else {
        return None;
    };
    if original_metadata.file_type().is_symlink() || !original_metadata.is_file() {
        return None;
    }
    if let Some(record) = record
        && (record.source_id != manifest.source_id
            || record.meeting_id != manifest.meeting_id
            || record.media_type != manifest.logical_type
            || record.role != manifest.role
            || record.relative_path != manifest.relative_path
            || record.original_name != manifest.original_name
            || record.byte_size != manifest.byte_size
            || record.digest != manifest.sha256)
    {
        return None;
    }
    Some((manifest, original))
}
