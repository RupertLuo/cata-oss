use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::paths::{
    SCHEMA_VERSION, copy_with_digest, digest_file, minute_relative_root, publication_root,
    sync_directory, transcript_relative_root, write_json_atomic,
};
use crate::source_files::source_manifest_matches_record;
use crate::{
    JobId, JobKind, JobStage, JobState, MeetingError, MeetingId, MeetingService, MinuteKind,
    MinuteVersion, SourceId, SourceMediaType, TranscriptRecord, VersionId,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CandidateMinute {
    pub minute_kind: MinuteKind,
    pub path: PathBuf,
    pub turn_id: String,
    pub parent_version_id: Option<VersionId>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CandidateTranscript {
    pub markdown_path: PathBuf,
    pub json_path: PathBuf,
    pub turn_id: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum MeetingFileId {
    Recording(SourceId),
    Transcript,
    Minute(VersionId),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TrustedMeetingFile {
    pub path: PathBuf,
    pub mime_type: &'static str,
    pub byte_size: u64,
    pub sha256: String,
}

impl MeetingService {
    pub fn publish_transcript(
        &mut self,
        job_id: &JobId,
        candidate: CandidateTranscript,
        now_ms: i64,
    ) -> Result<TranscriptRecord, MeetingError> {
        crate::store::validate_timestamp(now_ms)?;
        let job = self.store.job(job_id)?;
        if job.state != JobState::Running || job.stage != JobStage::HighQualityTranscript {
            return Err(MeetingError::InvalidTransition);
        }
        let meeting = self.store.meeting_for_job(job_id)?;
        if self.store.transcript(&meeting.meeting_id)?.is_some() {
            return Err(MeetingError::InvalidTransition);
        }
        let thread_id = meeting
            .thread_id
            .as_deref()
            .ok_or(MeetingError::CandidateMismatch)?;
        if candidate.turn_id.as_ref().is_some_and(|turn_id| {
            !self
                .store
                .job_turns(job_id)
                .is_ok_and(|turns| turns.iter().any(|turn| &turn.turn_id == turn_id))
        }) {
            return Err(MeetingError::CandidateMismatch);
        }
        let workspace_root = meeting
            .workspace_path
            .as_deref()
            .ok_or(MeetingError::CandidateMismatch)?
            .join(job.goal.workspace_relative_path());
        let workspace_root =
            fs::canonicalize(workspace_root).map_err(|_| MeetingError::UntrustedCandidate)?;
        let markdown_source = trusted_candidate(&workspace_root, &candidate.markdown_path)?;
        let json_source = trusted_candidate(&workspace_root, &candidate.json_path)?;
        validate_transcript_candidates(&markdown_source, &json_source)?;

        let staging_job = publication_root(&self.root).join(job_id.as_str());
        if staging_job.exists() {
            return Err(MeetingError::InvalidRecord);
        }
        fs::create_dir(&staging_job)?;
        let staging_transcript = staging_job.join("transcript");
        fs::create_dir(&staging_transcript)?;
        let prepare_result = (|| {
            let markdown_destination = staging_transcript.join("transcript.md");
            let json_destination = staging_transcript.join("transcript.json");
            let (markdown_digest, markdown_byte_size) =
                copy_with_digest(&markdown_source, &markdown_destination)?;
            let (json_digest, json_byte_size) = copy_with_digest(&json_source, &json_destination)?;
            let relative_root = transcript_relative_root(&meeting.meeting_id);
            let markdown_relative_path = relative_root.join("transcript.md");
            let json_relative_path = relative_root.join("transcript.json");
            let markdown_manifest_path = path_text(&markdown_relative_path)?;
            let json_manifest_path = path_text(&json_relative_path)?;
            write_json_atomic(
                &staging_transcript.join("transcript-manifest.json"),
                &TranscriptManifest {
                    schema_version: SCHEMA_VERSION,
                    meeting_id: meeting.meeting_id.as_str(),
                    logical_type: "transcript",
                    markdown: TranscriptFileManifest {
                        relative_path: &markdown_manifest_path,
                        byte_size: markdown_byte_size,
                        sha256: &markdown_digest,
                    },
                    json: TranscriptFileManifest {
                        relative_path: &json_manifest_path,
                        byte_size: json_byte_size,
                        sha256: &json_digest,
                    },
                    created_at_ms: now_ms,
                    modified_at_ms: now_ms,
                    generation_source: job.kind,
                    job_id: job_id.as_str(),
                    thread_id,
                    turn_id: candidate.turn_id.as_deref(),
                },
            )?;
            sync_directory(&staging_transcript)?;
            Ok(TranscriptRecord {
                meeting_id: meeting.meeting_id.clone(),
                markdown_relative_path,
                markdown_digest,
                markdown_byte_size,
                json_relative_path,
                json_digest,
                json_byte_size,
                job_id: Some(job_id.clone()),
                turn_id: candidate.turn_id,
                created_at_ms: now_ms,
                modified_at_ms: now_ms,
            })
        })();
        let record = match prepare_result {
            Ok(value) => value,
            Err(error) => {
                let _ = fs::remove_dir_all(&staging_job);
                return Err(error);
            }
        };
        let final_root = self
            .root
            .join(transcript_relative_root(&meeting.meeting_id));
        let parent = final_root.parent().ok_or(MeetingError::InvalidRecord)?;
        fs::create_dir_all(parent)?;
        if final_root.exists() {
            let _ = fs::remove_dir_all(&staging_job);
            return Err(MeetingError::InvalidTransition);
        }
        fs::rename(&staging_transcript, &final_root)?;
        sync_directory(parent)?;
        let _ = fs::remove_dir_all(&staging_job);
        if let Err(error) = self
            .store
            .put_transcript_and_freeze_sources(record.clone(), now_ms)
        {
            let _ = fs::remove_dir_all(final_root);
            return Err(error);
        }
        Ok(record)
    }

    pub fn publish_minutes(
        &mut self,
        job_id: &JobId,
        candidates: Vec<CandidateMinute>,
        now_ms: i64,
    ) -> Result<Vec<MinuteVersion>, MeetingError> {
        crate::store::validate_timestamp(now_ms)?;
        let job = self.store.job(job_id)?;
        if job.state != JobState::Running || job.stage != JobStage::Minutes {
            return Err(MeetingError::InvalidTransition);
        }
        validate_candidate_set(job.kind, job.goal.outputs(), &candidates)?;
        let meeting = self.store.meeting_for_job(job_id)?;
        let thread_id = meeting
            .thread_id
            .as_deref()
            .ok_or(MeetingError::CandidateMismatch)?;
        let workspace_root = meeting
            .workspace_path
            .as_deref()
            .ok_or(MeetingError::CandidateMismatch)?
            .join(job.goal.workspace_relative_path());
        let workspace_root =
            fs::canonicalize(workspace_root).map_err(|_| MeetingError::UntrustedCandidate)?;
        let turns = self.store.job_turns(job_id)?;

        let staging_job = publication_root(&self.root).join(job_id.as_str());
        if staging_job.exists() {
            return Err(MeetingError::InvalidRecord);
        }
        fs::create_dir(&staging_job)?;

        let mut versions = Vec::with_capacity(candidates.len());
        let mut staged = Vec::with_capacity(candidates.len());
        let prepare_result = (|| {
            for candidate in candidates {
                if !turns.iter().any(|turn| turn.turn_id == candidate.turn_id) {
                    return Err(MeetingError::CandidateMismatch);
                }
                let source = trusted_candidate(&workspace_root, &candidate.path)?;
                validate_docx(&source)?;
                let version_id = VersionId::generate()?;
                let staging_version = staging_job.join(version_id.as_str());
                fs::create_dir(&staging_version)?;
                let staged_docx = staging_version.join("minutes.docx");
                let (digest, byte_size) = copy_with_digest(&source, &staged_docx)?;
                let relative_root =
                    minute_relative_root(&meeting.meeting_id, candidate.minute_kind, &version_id)?;
                let relative_path = relative_root.join("minutes.docx");
                let manifest_relative_path = path_text(&relative_path)?;
                write_json_atomic(
                    &staging_version.join("version-manifest.json"),
                    &VersionManifest {
                        schema_version: SCHEMA_VERSION,
                        version_id: version_id.as_str(),
                        meeting_id: meeting.meeting_id.as_str(),
                        minute_kind: candidate.minute_kind,
                        relative_path: &manifest_relative_path,
                        byte_size,
                        sha256: &digest,
                        created_at_ms: now_ms,
                        modified_at_ms: now_ms,
                        generation_source: job.kind,
                        job_id: job_id.as_str(),
                        thread_id,
                        turn_id: &candidate.turn_id,
                        parent_version_id: candidate
                            .parent_version_id
                            .as_ref()
                            .map(VersionId::as_str),
                    },
                )?;
                sync_directory(&staging_version)?;
                versions.push(MinuteVersion {
                    version_id: version_id.clone(),
                    meeting_id: meeting.meeting_id.clone(),
                    minute_kind: candidate.minute_kind,
                    relative_path,
                    digest,
                    byte_size,
                    parent_version_id: candidate.parent_version_id,
                    job_id: job_id.clone(),
                    turn_id: Some(candidate.turn_id),
                    created_at_ms: now_ms,
                    modified_at_ms: now_ms,
                });
                staged.push((staging_version, relative_root));
            }
            Ok(())
        })();
        if let Err(error) = prepare_result {
            let _ = fs::remove_dir_all(&staging_job);
            return Err(error);
        }

        let mut final_directories = Vec::with_capacity(staged.len());
        let publish_result = (|| {
            for (staging, relative_root) in &staged {
                let destination = self.root.join(relative_root);
                let parent = destination.parent().ok_or(MeetingError::InvalidRecord)?;
                fs::create_dir_all(parent)?;
                fs::rename(staging, &destination)?;
                sync_directory(parent)?;
                final_directories.push(destination);
            }
            self.store.put_minute_versions(versions.clone())?;
            Ok(())
        })();
        let _ = fs::remove_dir_all(&staging_job);
        if let Err(error) = publish_result {
            for directory in final_directories {
                let _ = fs::remove_dir_all(directory);
            }
            return Err(error);
        }
        Ok(versions)
    }

    pub fn versions(&self, meeting_id: &MeetingId) -> Result<Vec<MinuteVersion>, MeetingError> {
        self.store.minute_versions(meeting_id)
    }

    pub fn export_target(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        file_id: MeetingFileId,
    ) -> Result<TrustedMeetingFile, MeetingError> {
        let detail = self.store.detail(account_id, meeting_id)?;
        let (relative_path, expected_digest, expected_size, mime_type) = match file_id {
            MeetingFileId::Recording(source_id) => {
                let source = detail
                    .sources
                    .into_iter()
                    .find(|source| {
                        source.source_id == source_id && source.media_type == SourceMediaType::Audio
                    })
                    .ok_or(MeetingError::NotFound)?;
                let directory = self
                    .root
                    .join(&source.relative_path)
                    .parent()
                    .ok_or(MeetingError::InvalidRecord)?
                    .to_path_buf();
                if !source_manifest_matches_record(
                    &directory,
                    meeting_id,
                    &source.source_id,
                    &source,
                ) {
                    return Err(MeetingError::InvalidRecord);
                }
                (
                    source.relative_path,
                    source.digest,
                    source.byte_size,
                    audio_mime_for_name(&source.original_name),
                )
            }
            MeetingFileId::Transcript => {
                let transcript = detail.transcript.ok_or(MeetingError::NotFound)?;
                (
                    transcript.markdown_relative_path,
                    transcript.markdown_digest,
                    transcript.markdown_byte_size,
                    "text/markdown",
                )
            }
            MeetingFileId::Minute(version_id) => {
                let version = detail
                    .minute_versions
                    .into_iter()
                    .find(|version| version.version_id == version_id)
                    .ok_or(MeetingError::NotFound)?;
                (
                    version.relative_path,
                    version.digest,
                    version.byte_size,
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                )
            }
        };
        let candidate = self.root.join(relative_path);
        let metadata = fs::symlink_metadata(&candidate)?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(MeetingError::InvalidRecord);
        }
        let path = fs::canonicalize(candidate)?;
        if !path.starts_with(&self.root) {
            return Err(MeetingError::InvalidRecord);
        }
        let (digest, byte_size) = digest_file(&path)?;
        if digest != expected_digest || byte_size != expected_size {
            return Err(MeetingError::InvalidRecord);
        }
        Ok(TrustedMeetingFile {
            path,
            mime_type,
            byte_size,
            sha256: digest,
        })
    }

    pub fn recover_publications(&mut self) -> Result<Vec<(MeetingId, MeetingError)>, MeetingError> {
        let mut issues = self.recover_staging()?;
        let records = self.root.join("records");
        for meeting_entry in read_directories(&records)? {
            let meeting_file_name = meeting_entry.file_name();
            let Some(meeting_name) = meeting_file_name.to_str() else {
                continue;
            };
            let Ok(meeting_id) = MeetingId::parse(meeting_name) else {
                continue;
            };
            if let Err(error) =
                self.recover_meeting_publications(&meeting_entry.path(), &meeting_id)
            {
                issues.push((meeting_id, error));
            }
        }
        Ok(issues)
    }

    fn recover_meeting_publications(
        &mut self,
        meeting_root: &Path,
        meeting_id: &MeetingId,
    ) -> Result<(), MeetingError> {
        let transcript = meeting_root.join("transcript").join("final");
        if self.store.transcript(meeting_id)?.is_none()
            && owned_transcript_orphan(&transcript, meeting_id, &self.store)?
        {
            fs::remove_dir_all(&transcript)?;
        }
        let minutes = meeting_root.join("minutes");
        let mut persisted_by_job = BTreeMap::<JobId, usize>::new();
        for version in self.store.minute_versions(meeting_id)? {
            *persisted_by_job.entry(version.job_id).or_default() += 1;
        }
        let mut minute_batches = BTreeMap::<JobId, Vec<OwnedMinuteDirectory>>::new();
        for (directory_name, minute_kind) in [
            ("detailed", MinuteKind::Detailed),
            ("brief", MinuteKind::Brief),
            ("redacted", MinuteKind::Redacted),
        ] {
            for version_entry in read_directories(&minutes.join(directory_name))? {
                let version_file_name = version_entry.file_name();
                let Some(version_name) = version_file_name.to_str() else {
                    continue;
                };
                let Ok(version_id) = VersionId::parse(version_name) else {
                    continue;
                };
                if let Some(job_id) = owned_minute_directory(
                    &version_entry.path(),
                    meeting_id,
                    minute_kind,
                    &version_id,
                    &self.store,
                )? {
                    minute_batches
                        .entry(job_id)
                        .or_default()
                        .push(OwnedMinuteDirectory {
                            path: version_entry.path(),
                            version_id,
                            minute_kind,
                        });
                }
            }
        }
        for (job_id, batch) in minute_batches {
            let job = self.store.job(&job_id)?;
            let expected = job.goal.outputs().iter().copied().collect::<HashSet<_>>();
            let actual = batch
                .iter()
                .map(|candidate| candidate.minute_kind)
                .collect::<HashSet<_>>();
            if batch.len() != expected.len() || actual != expected {
                if persisted_by_job.get(&job_id).copied().unwrap_or_default() > 0 {
                    return Err(MeetingError::InvalidRecord);
                }
                continue;
            }
            let registered = batch
                .iter()
                .map(|candidate| self.store.minute_version_exists(&candidate.version_id))
                .collect::<Result<Vec<_>, _>>()?;
            let persisted_count = persisted_by_job.get(&job_id).copied().unwrap_or_default();
            if persisted_count == batch.len() && registered.iter().all(|exists| *exists) {
                continue;
            }
            if persisted_count != 0 || registered.iter().any(|exists| *exists) {
                return Err(MeetingError::InvalidRecord);
            }
            for candidate in batch {
                fs::remove_dir_all(candidate.path)?;
            }
        }
        Ok(())
    }

    fn recover_staging(&self) -> Result<Vec<(MeetingId, MeetingError)>, MeetingError> {
        let mut issues = Vec::new();
        let staging = publication_root(&self.root);
        for job_entry in read_directories(&staging)? {
            let job_file_name = job_entry.file_name();
            let Some(job_name) = job_file_name.to_str() else {
                continue;
            };
            let Ok(job_id) = JobId::parse(job_name) else {
                continue;
            };
            if let Ok(job) = self.store.job(&job_id)
                && let Err(error) = fs::remove_dir_all(job_entry.path())
            {
                issues.push((job.meeting_id, error.into()));
            }
        }
        Ok(issues)
    }
}

fn audio_mime_for_name(name: &str) -> &'static str {
    match Path::new(name)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .as_deref()
    {
        Some("wav") => "audio/wav",
        Some("m4a") => "audio/mp4",
        Some("mp3") => "audio/mpeg",
        Some("flac") => "audio/flac",
        Some("ogg") => "audio/ogg",
        Some("webm") => "audio/webm",
        Some("aac") => "audio/aac",
        _ => "application/octet-stream",
    }
}

fn validate_candidate_set(
    job_kind: JobKind,
    expected: &[MinuteKind],
    candidates: &[CandidateMinute],
) -> Result<(), MeetingError> {
    if candidates.is_empty() || candidates.len() > 3 {
        return Err(MeetingError::CandidateMismatch);
    }
    let expected = expected.iter().copied().collect::<HashSet<_>>();
    let actual = candidates
        .iter()
        .map(|candidate| candidate.minute_kind)
        .collect::<HashSet<_>>();
    if actual.len() != candidates.len() || actual != expected {
        return Err(MeetingError::CandidateMismatch);
    }
    let valid_parents = match job_kind {
        JobKind::InitialMinutes => candidates
            .iter()
            .all(|candidate| candidate.parent_version_id.is_none()),
        JobKind::AiEdit => {
            candidates.len() == 1 && candidates[0].parent_version_id.as_ref().is_some()
        }
    };
    valid_parents
        .then_some(())
        .ok_or(MeetingError::CandidateMismatch)
}

fn trusted_candidate(workspace_root: &Path, candidate: &Path) -> Result<PathBuf, MeetingError> {
    let metadata = fs::symlink_metadata(candidate).map_err(|_| MeetingError::UntrustedCandidate)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(MeetingError::UntrustedCandidate);
    }
    let candidate = fs::canonicalize(candidate).map_err(|_| MeetingError::UntrustedCandidate)?;
    if !candidate.starts_with(workspace_root) || candidate == workspace_root {
        return Err(MeetingError::UntrustedCandidate);
    }
    Ok(candidate)
}

fn validate_docx(path: &Path) -> Result<(), MeetingError> {
    let file = File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| MeetingError::InvalidDocx)?;
    archive
        .by_name("[Content_Types].xml")
        .map_err(|_| MeetingError::InvalidDocx)?;
    archive
        .by_name("word/document.xml")
        .map_err(|_| MeetingError::InvalidDocx)?;
    Ok(())
}

fn validate_transcript_candidates(markdown: &Path, json: &Path) -> Result<(), MeetingError> {
    let markdown = fs::read_to_string(markdown).map_err(|_| MeetingError::InvalidTranscript)?;
    if markdown.trim().is_empty() {
        return Err(MeetingError::InvalidTranscript);
    }
    let json = File::open(json)?;
    serde_json::from_reader::<_, serde_json::Value>(json)
        .map_err(|_| MeetingError::InvalidTranscript)?;
    Ok(())
}

fn owned_minute_directory(
    directory: &Path,
    meeting_id: &MeetingId,
    minute_kind: MinuteKind,
    version_id: &VersionId,
    store: &crate::MeetingStore,
) -> Result<Option<JobId>, MeetingError> {
    let manifest_path = directory.join("version-manifest.json");
    let metadata = match fs::symlink_metadata(&manifest_path) {
        Ok(value) if value.is_file() && !value.file_type().is_symlink() => value,
        _ => return Ok(None),
    };
    if metadata.len() > 64 * 1024 {
        return Ok(None);
    }
    let manifest: RecoveryManifest = match serde_json::from_slice(&fs::read(manifest_path)?) {
        Ok(value) => value,
        Err(_) => return Ok(None),
    };
    if manifest.schema_version != SCHEMA_VERSION
        || manifest.meeting_id != meeting_id.as_str()
        || manifest.version_id != version_id.as_str()
        || manifest.minute_kind != minute_kind
        || manifest.created_at_ms < 0
        || manifest.modified_at_ms < manifest.created_at_ms
    {
        return Ok(None);
    }
    let Ok(job_id) = JobId::parse(&manifest.job_id) else {
        return Ok(None);
    };
    let Ok(job) = store.job(&job_id) else {
        return Ok(None);
    };
    if job.meeting_id != *meeting_id
        || job.kind != manifest.generation_source
        || job.stage != JobStage::Minutes
    {
        return Ok(None);
    }
    let Ok(meeting) = store.meeting_for_job(&job_id) else {
        return Ok(None);
    };
    if meeting.thread_id.as_deref() != Some(manifest.thread_id.as_str())
        || !store
            .job_turns(&job_id)?
            .iter()
            .any(|turn| turn.turn_id == manifest.turn_id)
    {
        return Ok(None);
    }
    let expected_relative =
        minute_relative_root(meeting_id, minute_kind, version_id)?.join("minutes.docx");
    if !manifest_path_matches(&manifest.relative_path, &expected_relative)? {
        return Ok(None);
    }
    let parent_version_id = match manifest.parent_version_id.as_deref() {
        Some(value) => match VersionId::parse(value) {
            Ok(value) => Some(value),
            Err(_) => return Ok(None),
        },
        None => None,
    };
    let valid_parent = match job.kind {
        JobKind::InitialMinutes => {
            manifest.parent_version_id.is_none() && job.goal.source_version_id().is_none()
        }
        JobKind::AiEdit => {
            parent_version_id.as_ref() == job.goal.source_version_id()
                && manifest.parent_version_id.is_some()
        }
    };
    if !valid_parent {
        return Ok(None);
    }
    let document = directory.join("minutes.docx");
    let metadata = match fs::symlink_metadata(&document) {
        Ok(value) if value.is_file() && !value.file_type().is_symlink() => value,
        _ => return Ok(None),
    };
    if metadata.len() != manifest.byte_size || validate_docx(&document).is_err() {
        return Ok(None);
    }
    let (digest, byte_size) = digest_file(&document)?;
    Ok((byte_size == manifest.byte_size && digest == manifest.sha256).then_some(job_id))
}

struct OwnedMinuteDirectory {
    path: PathBuf,
    version_id: VersionId,
    minute_kind: MinuteKind,
}

fn owned_transcript_orphan(
    directory: &Path,
    meeting_id: &MeetingId,
    store: &crate::MeetingStore,
) -> Result<bool, MeetingError> {
    match fs::symlink_metadata(directory) {
        Ok(value) if value.is_dir() && !value.file_type().is_symlink() => {}
        _ => return Ok(false),
    }
    let manifest_path = directory.join("transcript-manifest.json");
    let metadata = match fs::symlink_metadata(&manifest_path) {
        Ok(value) if value.is_file() && !value.file_type().is_symlink() => value,
        _ => return Ok(false),
    };
    if metadata.len() > 64 * 1024 {
        return Ok(false);
    }
    let manifest: TranscriptRecoveryManifest =
        match serde_json::from_slice(&fs::read(manifest_path)?) {
            Ok(value) => value,
            Err(_) => return Ok(false),
        };
    if manifest.schema_version != SCHEMA_VERSION
        || manifest.meeting_id != meeting_id.as_str()
        || manifest.logical_type != "transcript"
        || manifest.created_at_ms < 0
        || manifest.modified_at_ms < manifest.created_at_ms
    {
        return Ok(false);
    }
    let Ok(job_id) = JobId::parse(&manifest.job_id) else {
        return Ok(false);
    };
    let Ok(job) = store.job(&job_id) else {
        return Ok(false);
    };
    if job.meeting_id != *meeting_id || job.kind != manifest.generation_source {
        return Ok(false);
    }
    let Ok(meeting) = store.meeting_for_job(&job_id) else {
        return Ok(false);
    };
    if meeting.thread_id.as_deref() != Some(manifest.thread_id.as_str()) {
        return Ok(false);
    }
    if let Some(turn_id) = manifest.turn_id.as_deref()
        && !store
            .job_turns(&job_id)?
            .iter()
            .any(|turn| turn.turn_id == turn_id)
    {
        return Ok(false);
    }
    let expected_root = transcript_relative_root(meeting_id);
    if !manifest_path_matches(
        &manifest.markdown.relative_path,
        &expected_root.join("transcript.md"),
    )? || !manifest_path_matches(
        &manifest.json.relative_path,
        &expected_root.join("transcript.json"),
    )? {
        return Ok(false);
    }
    let markdown = directory.join("transcript.md");
    let json = directory.join("transcript.json");
    if !owned_transcript_file(&markdown, &manifest.markdown)?
        || !owned_transcript_file(&json, &manifest.json)?
        || validate_transcript_candidates(&markdown, &json).is_err()
    {
        return Ok(false);
    }
    Ok(true)
}

fn owned_transcript_file(
    path: &Path,
    manifest: &TranscriptFileRecoveryManifest,
) -> Result<bool, MeetingError> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(value) if value.is_file() && !value.file_type().is_symlink() => value,
        _ => return Ok(false),
    };
    if metadata.len() != manifest.byte_size {
        return Ok(false);
    }
    let (digest, byte_size) = digest_file(path)?;
    Ok(byte_size == manifest.byte_size && digest == manifest.sha256)
}

fn read_directories(path: &Path) -> Result<Vec<fs::DirEntry>, MeetingError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_dir() && !metadata.file_type().is_symlink() => {}
        Ok(_) => return Err(MeetingError::InvalidRecord),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    }
    let mut entries = Vec::new();
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let metadata = entry.file_type()?;
        if metadata.is_dir() && !metadata.is_symlink() {
            entries.push(entry);
        }
    }
    Ok(entries)
}

fn path_text(path: &Path) -> Result<String, MeetingError> {
    Ok(path
        .to_str()
        .ok_or(MeetingError::InvalidRecord)?
        .replace('\\', "/"))
}

fn manifest_path_matches(actual: &str, expected: &Path) -> Result<bool, MeetingError> {
    let canonical = path_text(expected)?;
    Ok(actual == canonical || actual == canonical.replace('/', "\\"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VersionManifest<'a> {
    schema_version: u32,
    version_id: &'a str,
    meeting_id: &'a str,
    minute_kind: MinuteKind,
    relative_path: &'a str,
    byte_size: u64,
    sha256: &'a str,
    created_at_ms: i64,
    modified_at_ms: i64,
    generation_source: JobKind,
    job_id: &'a str,
    thread_id: &'a str,
    turn_id: &'a str,
    parent_version_id: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptManifest<'a> {
    schema_version: u32,
    meeting_id: &'a str,
    logical_type: &'a str,
    markdown: TranscriptFileManifest<'a>,
    json: TranscriptFileManifest<'a>,
    created_at_ms: i64,
    modified_at_ms: i64,
    generation_source: JobKind,
    job_id: &'a str,
    thread_id: &'a str,
    turn_id: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TranscriptFileManifest<'a> {
    relative_path: &'a str,
    byte_size: u64,
    sha256: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RecoveryManifest {
    schema_version: u32,
    version_id: String,
    meeting_id: String,
    minute_kind: MinuteKind,
    relative_path: String,
    byte_size: u64,
    sha256: String,
    created_at_ms: i64,
    modified_at_ms: i64,
    generation_source: JobKind,
    job_id: String,
    thread_id: String,
    turn_id: String,
    parent_version_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TranscriptRecoveryManifest {
    schema_version: u32,
    meeting_id: String,
    logical_type: String,
    markdown: TranscriptFileRecoveryManifest,
    json: TranscriptFileRecoveryManifest,
    created_at_ms: i64,
    modified_at_ms: i64,
    generation_source: JobKind,
    job_id: String,
    thread_id: String,
    turn_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TranscriptFileRecoveryManifest {
    relative_path: String,
    byte_size: u64,
    sha256: String,
}
