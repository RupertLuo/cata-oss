use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::paths::{
    SCHEMA_VERSION, copy_with_digest, record_root, source_delete_root, source_relative_path,
    source_root, sync_directory, write_json_atomic,
};
use crate::source_files::{trusted_live_source_directory, trusted_source_directory};
use crate::{
    JobGoal, JobId, JobKind, JobRecord, JobStage, JobState, JobTurnPurpose, JobTurnRecord,
    LiveSessionRecord, LiveState, LiveTranscriptPage, LiveTranscriptSegment, MeetingDetail,
    MeetingError, MeetingId, MeetingKind, MeetingRecord, MeetingStore, MeetingTitle, SegmentId,
    SourceAssignment, SourceId, SourceMediaType, SourceRecord, SourceRole,
};

const MAX_IMPORT_SOURCES: usize = 32;
const AUDIO: &[&str] = &["aac", "flac", "m4a", "mp3", "ogg", "wav", "webm"];
const TEXT_TRANSCRIPT: &[&str] = &["txt", "md", "srt", "vtt"];
const WORD_TRANSCRIPT: &[&str] = &["docx"];

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ImportSource {
    pub path: PathBuf,
    pub original_name: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LiveSourceProvenance {
    CurrentSession,
    LegacyLiveCapture,
}

pub struct MeetingService {
    pub(crate) root: PathBuf,
    pub(crate) store: MeetingStore,
}

impl MeetingService {
    pub fn open(root: impl AsRef<Path>) -> Result<Self, MeetingError> {
        let root = root.as_ref();
        fs::create_dir_all(root)?;
        let metadata = fs::symlink_metadata(root)?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(MeetingError::InvalidImport(
                "meeting root must be a regular directory",
            ));
        }
        let root = fs::canonicalize(root)?;
        fs::create_dir_all(root.join("records"))?;
        fs::create_dir_all(root.join(".publish"))?;
        fs::create_dir_all(root.join(".delete").join("sources"))?;
        let store = MeetingStore::open(&root)?;
        Ok(Self { root, store })
    }

    pub fn import_sources(
        &mut self,
        account_id: &str,
        title: MeetingTitle,
        sources: Vec<ImportSource>,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        let prepared = prepare_imports(sources)?;
        let meeting =
            self.store
                .create_meeting(account_id, title, MeetingKind::Imported, now_ms)?;
        match self.copy_imports(&meeting, prepared, now_ms) {
            Ok(()) => {
                let detail = self.store.detail(account_id, &meeting.meeting_id)?;
                if let [source] = detail.sources.as_slice()
                    && matches!(
                        source.media_type,
                        SourceMediaType::Audio | SourceMediaType::Transcript
                    )
                {
                    self.store.replace_source_assignments(
                        &meeting.meeting_id,
                        vec![SourceAssignment {
                            source_id: source.source_id.clone(),
                            segment_id: Some(SegmentId::generate()?),
                            role: SourceRole::SegmentMaterial,
                            media_type: source.media_type,
                            sort_order: 0,
                        }],
                        now_ms,
                    )?;
                }
                self.store.detail(account_id, &meeting.meeting_id)
            }
            Err(error) => {
                self.rollback_import(account_id, &meeting, now_ms);
                Err(error)
            }
        }
    }

    pub fn create_live(
        &mut self,
        account_id: &str,
        title: MeetingTitle,
        kind: MeetingKind,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        if kind == MeetingKind::Imported {
            return Err(MeetingError::InvalidRecord);
        }
        let meeting = self
            .store
            .create_live_meeting(account_id, title, kind, now_ms)?;
        self.store.detail(account_id, &meeting.meeting_id)
    }

    pub fn rollback_live_start(
        &mut self,
        account_id: &str,
        meeting_id: &crate::MeetingId,
        now_ms: i64,
    ) -> Result<(), MeetingError> {
        if !self.store.sources(meeting_id)?.is_empty()
            || self.store.live_session(meeting_id)?.is_some()
        {
            return Err(MeetingError::InvalidTransition);
        }
        self.store.trash(account_id, meeting_id, now_ms)?;
        self.store.permanently_delete(account_id, meeting_id)
    }

    pub fn record_live_session(
        &mut self,
        account_id: &str,
        record: LiveSessionRecord,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.meeting(account_id, &record.meeting_id)?;
        let meeting_id = record.meeting_id.clone();
        self.store.put_live_session(record)?;
        self.store.detail(account_id, &meeting_id)
    }

    pub fn update_live_state(
        &mut self,
        account_id: &str,
        meeting_id: &crate::MeetingId,
        state: LiveState,
        interruption_reason: Option<&str>,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.meeting(account_id, meeting_id)?;
        self.store
            .update_live_state(meeting_id, state, interruption_reason, now_ms)?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn interrupt_live_capture(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        reason: &str,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.meeting(account_id, meeting_id)?;
        self.store
            .interrupt_live_capture(meeting_id, reason, now_ms)?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn resume_live_capture(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.meeting(account_id, meeting_id)?;
        self.store.resume_live_capture(meeting_id, now_ms)?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn begin_live_finalization(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.meeting(account_id, meeting_id)?;
        self.store.begin_live_finalization(meeting_id, now_ms)?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn complete_live_recording(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.meeting(account_id, meeting_id)?;
        self.store.complete_live_recording(meeting_id, now_ms)?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn live_meetings(&self) -> Result<Vec<(MeetingRecord, LiveSessionRecord)>, MeetingError> {
        self.store.live_meetings()
    }

    pub fn completed_live_sessions(&self) -> Result<Vec<LiveSessionRecord>, MeetingError> {
        self.store.completed_live_sessions()
    }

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
        self.store
            .replace_live_transcript(account_id, meeting_id, session_id, segments, now_ms)
    }

    pub fn begin_live_transcript_replace(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        session_id: &str,
    ) -> Result<bool, MeetingError> {
        self.store
            .begin_live_transcript_replace(account_id, meeting_id, session_id)
    }

    pub fn append_live_transcript_batch(
        &mut self,
        meeting_id: &MeetingId,
        session_id: &str,
        segments: Vec<LiveTranscriptSegment>,
    ) -> Result<(), MeetingError> {
        self.store
            .append_live_transcript_batch(meeting_id, session_id, segments)
    }

    pub fn complete_live_transcript_replace(
        &mut self,
        meeting_id: &MeetingId,
        session_id: &str,
        now_ms: i64,
    ) -> Result<(), MeetingError> {
        self.store
            .complete_live_transcript_replace(meeting_id, session_id, now_ms)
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
        self.store.live_transcript_page(
            service_instance_id,
            account_id,
            account_epoch,
            meeting_id,
            cursor,
            limit,
        )
    }

    pub fn update_live_draft_state(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        state: crate::DraftTranscriptState,
        error_code: Option<&str>,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.meeting(account_id, meeting_id)?;
        self.store
            .update_live_draft_state(meeting_id, state, error_code, now_ms)?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn completed_live_meetings(
        &self,
    ) -> Result<Vec<(MeetingRecord, LiveSessionRecord)>, MeetingError> {
        self.store.completed_live_meetings()
    }

    pub fn rollback_empty_live_start(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
    ) -> Result<(), MeetingError> {
        self.store
            .rollback_empty_live_start(account_id, meeting_id)?;
        let path = record_root(&self.root, meeting_id);
        if path.exists() {
            fs::remove_dir_all(path)?;
        }
        Ok(())
    }

    pub fn retry_live_save(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.meeting(account_id, meeting_id)?;
        self.store.retry_live_save(meeting_id, now_ms)?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn attach_sources(
        &mut self,
        account_id: &str,
        meeting_id: &crate::MeetingId,
        sources: Vec<ImportSource>,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        let meeting = self.store.meeting(account_id, meeting_id)?;
        if meeting.kind == MeetingKind::Imported
            || !self.store.sources(meeting_id)?.is_empty()
            || record_root(&self.root, meeting_id).exists()
        {
            return Err(MeetingError::InvalidTransition);
        }
        let prepared = prepare_imports(sources)?;
        if let Err(error) = self.copy_imports(&meeting, prepared, now_ms) {
            let _ = fs::remove_dir_all(record_root(&self.root, meeting_id));
            return Err(error);
        }
        self.store.detail(account_id, meeting_id)
    }

    pub fn add_sources(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        sources: Vec<ImportSource>,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        let meeting = self.store.meeting(account_id, meeting_id)?;
        if meeting.lifecycle == crate::MeetingLifecycle::Trashed || meeting.sources_frozen {
            return Err(MeetingError::InvalidTransition);
        }
        let prepared = prepare_imports(sources)?;
        self.copy_prepared_sources(&meeting, prepared, now_ms, true, "import")?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn attach_live_recordings(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        recordings: Vec<PathBuf>,
        segment_id: SegmentId,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        let meeting = self.store.meeting(account_id, meeting_id)?;
        let live = self
            .store
            .live_session(meeting_id)?
            .ok_or(MeetingError::InvalidTransition)?;
        if meeting.kind == MeetingKind::Imported
            || live.mode != meeting.kind
            || meeting.lifecycle == crate::MeetingLifecycle::Trashed
            || meeting.sources_frozen
        {
            return Err(MeetingError::InvalidTransition);
        }
        let prepared = prepare_imports(
            recordings
                .into_iter()
                .map(|path| ImportSource {
                    path,
                    original_name: None,
                })
                .collect(),
        )?;
        if prepared
            .iter()
            .any(|source| source.media_type != SourceMediaType::Audio)
        {
            return Err(MeetingError::UnsupportedMedia);
        }

        let meeting_root = record_root(&self.root, meeting_id);
        fs::create_dir_all(meeting_root.join("sources"))?;
        let mut created_roots = Vec::with_capacity(prepared.len());
        let result = (|| {
            let mut records = Vec::with_capacity(prepared.len());
            for (sort_order, source) in prepared.into_iter().enumerate() {
                let source_id = SourceId::generate()?;
                let source_root = source_root(&self.root, meeting_id, &source_id);
                fs::create_dir(&source_root)?;
                created_roots.push(source_root.clone());
                let relative_path = source_relative_path(meeting_id, &source_id, &source.extension);
                let destination = self.root.join(&relative_path);
                let (digest, byte_size) = copy_with_digest(&source.canonical_path, &destination)?;
                let record = SourceRecord {
                    source_id: source_id.clone(),
                    meeting_id: meeting_id.clone(),
                    segment_id: Some(segment_id.clone()),
                    role: SourceRole::SegmentMaterial,
                    media_type: SourceMediaType::Audio,
                    original_name: source.original_name,
                    relative_path: relative_path.clone(),
                    digest: digest.clone(),
                    byte_size,
                    sort_order: u32::try_from(sort_order)
                        .map_err(|_| MeetingError::TooManySources)?,
                };
                write_json_atomic(
                    &source_root.join("source-manifest.json"),
                    &SourceManifest {
                        schema_version: SCHEMA_VERSION,
                        source_id: source_id.as_str(),
                        meeting_id: meeting_id.as_str(),
                        logical_type: SourceMediaType::Audio,
                        role: SourceRole::SegmentMaterial,
                        relative_path: path_text(&relative_path)?,
                        original_name: &record.original_name,
                        byte_size,
                        sha256: &digest,
                        created_at_ms: now_ms,
                        modified_at_ms: now_ms,
                        generation_source: "liveCapture",
                        live_capture_session_id: Some(&live.session_id),
                    },
                )?;
                records.push(record);
            }
            self.store.put_live_sources(records, now_ms)
        })();
        if result.is_err() {
            for created_root in created_roots {
                let _ = fs::remove_dir_all(created_root);
            }
        }
        result?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn remove_source(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        source_id: &SourceId,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        let meeting = self.store.meeting(account_id, meeting_id)?;
        if meeting.lifecycle == crate::MeetingLifecycle::Trashed || meeting.sources_frozen {
            return Err(MeetingError::InvalidTransition);
        }
        let source = self
            .store
            .sources(meeting_id)?
            .into_iter()
            .find(|source| &source.source_id == source_id)
            .ok_or(MeetingError::NotFound)?;
        let source_directory = source_root(&self.root, meeting_id, source_id);
        if !trusted_source_directory(&source_directory, meeting_id, source_id, Some(&source)) {
            return Err(MeetingError::InvalidRecord);
        }
        let staged = source_delete_root(&self.root, meeting_id, source_id);
        if fs::symlink_metadata(&staged).is_ok() {
            return Err(MeetingError::InvalidRecord);
        }
        let staged_parent = staged.parent().ok_or(MeetingError::InvalidRecord)?;
        fs::create_dir_all(staged_parent)?;
        fs::rename(&source_directory, &staged)?;
        let staged_sync = sync_directory(
            source_directory
                .parent()
                .ok_or(MeetingError::InvalidRecord)?,
        )
        .and_then(|()| sync_directory(staged_parent));
        if let Err(error) = staged_sync {
            let _ = fs::rename(&staged, &source_directory);
            let _ = sync_directory(staged_parent);
            let _ = sync_directory(
                source_directory
                    .parent()
                    .ok_or(MeetingError::InvalidRecord)?,
            );
            return Err(error);
        }

        if let Err(error) = self.store.remove_source(meeting_id, source_id, now_ms) {
            let _ = fs::rename(&staged, &source_directory);
            let _ = sync_directory(staged_parent);
            let _ = sync_directory(
                source_directory
                    .parent()
                    .ok_or(MeetingError::InvalidRecord)?,
            );
            return Err(error);
        }
        let _ = fs::remove_dir_all(&staged);
        let _ = sync_directory(staged_parent);
        self.store.detail(account_id, meeting_id)
    }

    pub fn freeze_sources(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.freeze_sources(account_id, meeting_id, now_ms)?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn confirm_sources(
        &mut self,
        account_id: &str,
        meeting_id: &crate::MeetingId,
        assignments: Vec<SourceAssignment>,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.meeting(account_id, meeting_id)?;
        self.store
            .replace_source_assignments(meeting_id, assignments, now_ms)?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn list_meetings(
        &self,
        account_id: &str,
        trash: bool,
        query: &str,
    ) -> Result<Vec<MeetingRecord>, MeetingError> {
        self.store.list_meetings(account_id, trash, query)
    }

    pub fn rename(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        title: MeetingTitle,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.rename(account_id, meeting_id, title, now_ms)?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn bind_thread(
        &mut self,
        account_id: &str,
        meeting_id: &MeetingId,
        thread_id: &str,
        workspace_path: &str,
        now_ms: i64,
    ) -> Result<MeetingRecord, MeetingError> {
        self.store
            .bind_thread(account_id, meeting_id, thread_id, workspace_path, now_ms)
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
        self.store
            .begin_job_with_id(job_id, meeting_id, kind, stage, goal, now_ms)
    }

    pub fn job(&self, job_id: &JobId) -> Result<JobRecord, MeetingError> {
        self.store.job(job_id)
    }

    pub fn active_jobs(&self) -> Result<Vec<JobRecord>, MeetingError> {
        self.store.active_jobs()
    }

    pub fn latest_job(&self, meeting_id: &MeetingId) -> Result<Option<JobRecord>, MeetingError> {
        self.store.latest_job(meeting_id)
    }

    pub fn cleanup_jobs(&self) -> Result<Vec<JobRecord>, MeetingError> {
        self.store.cleanup_jobs()
    }

    pub fn meeting_for_job(&self, job_id: &JobId) -> Result<MeetingRecord, MeetingError> {
        self.store.meeting_for_job(job_id)
    }

    pub fn continue_job(&mut self, job_id: &JobId, now_ms: i64) -> Result<JobRecord, MeetingError> {
        self.store.continue_job(job_id, now_ms)
    }

    pub fn interrupt_job(
        &mut self,
        job_id: &JobId,
        error_code: &str,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        self.store.interrupt_job(job_id, error_code, now_ms)
    }

    pub fn stop_job(&mut self, job_id: &JobId, now_ms: i64) -> Result<JobRecord, MeetingError> {
        self.store.stop_job(job_id, now_ms)
    }

    pub fn wait_for_user(
        &mut self,
        job_id: &JobId,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        self.store.wait_for_user(job_id, now_ms)
    }

    pub fn wait_for_user_with_error(
        &mut self,
        job_id: &JobId,
        error_code: &str,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        self.store
            .wait_for_user_with_error(job_id, error_code, now_ms)
    }

    pub fn resume_waiting_job(
        &mut self,
        job_id: &JobId,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        self.store.resume_waiting_job(job_id, now_ms)
    }

    pub fn update_job_stage(
        &mut self,
        job_id: &JobId,
        stage: JobStage,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        self.store.update_job_stage(job_id, stage, now_ms)
    }

    pub fn source_path(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        source_id: &SourceId,
    ) -> Result<PathBuf, MeetingError> {
        let detail = self.store.detail(account_id, meeting_id)?;
        let source = detail
            .sources
            .iter()
            .find(|source| &source.source_id == source_id)
            .ok_or(MeetingError::NotFound)?;
        let candidate = self.root.join(&source.relative_path);
        let metadata = fs::symlink_metadata(&candidate)?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(MeetingError::InvalidRecord);
        }
        let candidate = fs::canonicalize(candidate)?;
        if !candidate.starts_with(&self.root) || candidate == self.root {
            return Err(MeetingError::InvalidRecord);
        }
        let (digest, byte_size) = crate::paths::digest_file(&candidate)?;
        if digest != source.digest || byte_size != source.byte_size {
            return Err(MeetingError::InvalidRecord);
        }
        Ok(candidate)
    }

    pub fn verify_live_recording_source(
        &self,
        account_id: &str,
        meeting_id: &MeetingId,
        source_id: &SourceId,
        session_id: &str,
    ) -> Result<LiveSourceProvenance, MeetingError> {
        let detail = self.store.detail(account_id, meeting_id)?;
        let live = detail
            .live_session
            .as_ref()
            .ok_or(MeetingError::InvalidRecord)?;
        if live.session_id != session_id || live.mode != detail.meeting.kind {
            return Err(MeetingError::InvalidRecord);
        }
        let source = detail
            .sources
            .iter()
            .find(|source| &source.source_id == source_id)
            .ok_or(MeetingError::NotFound)?;
        trusted_live_source_directory(
            &source_root(&self.root, meeting_id, source_id),
            meeting_id,
            source_id,
            source,
            session_id,
        )
        .ok_or(MeetingError::InvalidRecord)
    }

    pub fn finish_job(
        &mut self,
        job_id: &JobId,
        state: JobState,
        error_code: Option<&str>,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        self.store.finish_job(job_id, state, error_code, now_ms)
    }

    pub fn cancel_job(
        &mut self,
        job_id: &JobId,
        error_code: &str,
        now_ms: i64,
    ) -> Result<JobRecord, MeetingError> {
        self.store.cancel_job(job_id, error_code, now_ms)
    }

    pub fn abandon_job(&mut self, job_id: &JobId, now_ms: i64) -> Result<JobRecord, MeetingError> {
        self.store.abandon_job(job_id, now_ms)
    }

    pub fn record_turn(
        &mut self,
        job_id: &JobId,
        turn_id: &str,
        purpose: JobTurnPurpose,
        sort_order: u32,
    ) -> Result<JobTurnRecord, MeetingError> {
        self.store.record_turn(job_id, turn_id, purpose, sort_order)
    }

    pub fn job_turns(&self, job_id: &JobId) -> Result<Vec<JobTurnRecord>, MeetingError> {
        self.store.job_turns(job_id)
    }

    pub fn detail(
        &self,
        account_id: &str,
        meeting_id: &crate::MeetingId,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.detail(account_id, meeting_id)
    }

    pub fn trash(
        &mut self,
        account_id: &str,
        meeting_id: &crate::MeetingId,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.trash(account_id, meeting_id, now_ms)?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn restore(
        &mut self,
        account_id: &str,
        meeting_id: &crate::MeetingId,
        now_ms: i64,
    ) -> Result<MeetingDetail, MeetingError> {
        self.store.restore(account_id, meeting_id, now_ms)?;
        self.store.detail(account_id, meeting_id)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn copy_imports(
        &mut self,
        meeting: &MeetingRecord,
        sources: Vec<PreparedImport>,
        now_ms: i64,
    ) -> Result<(), MeetingError> {
        self.copy_prepared_sources(meeting, sources, now_ms, false, "import")
    }

    fn copy_prepared_sources(
        &mut self,
        meeting: &MeetingRecord,
        sources: Vec<PreparedImport>,
        now_ms: i64,
        reset_confirmation: bool,
        generation_source: &str,
    ) -> Result<(), MeetingError> {
        let meeting_root = record_root(&self.root, &meeting.meeting_id);
        fs::create_dir_all(meeting_root.join("sources"))?;
        let existing_count = self.store.sources(&meeting.meeting_id)?.len();
        if existing_count + sources.len() > MAX_IMPORT_SOURCES {
            return Err(MeetingError::TooManySources);
        }
        let mut created_roots = Vec::with_capacity(sources.len());
        let result = (|| {
            let mut records = Vec::with_capacity(sources.len());
            for (offset, source) in sources.into_iter().enumerate() {
                let source_id = SourceId::generate()?;
                let source_root = source_root(&self.root, &meeting.meeting_id, &source_id);
                fs::create_dir(&source_root)?;
                created_roots.push(source_root.clone());
                let relative_path =
                    source_relative_path(&meeting.meeting_id, &source_id, &source.extension);
                let destination = self.root.join(&relative_path);
                let (digest, byte_size) = copy_with_digest(&source.canonical_path, &destination)?;
                let record = SourceRecord {
                    source_id: source_id.clone(),
                    meeting_id: meeting.meeting_id.clone(),
                    segment_id: None,
                    role: source.role,
                    media_type: source.media_type,
                    original_name: source.original_name,
                    relative_path: relative_path.clone(),
                    digest: digest.clone(),
                    byte_size,
                    sort_order: u32::try_from(existing_count + offset)
                        .map_err(|_| MeetingError::TooManySources)?,
                };
                write_json_atomic(
                    &source_root.join("source-manifest.json"),
                    &SourceManifest {
                        schema_version: SCHEMA_VERSION,
                        source_id: source_id.as_str(),
                        meeting_id: meeting.meeting_id.as_str(),
                        logical_type: record.media_type,
                        role: record.role,
                        relative_path: path_text(&relative_path)?,
                        original_name: &record.original_name,
                        byte_size,
                        sha256: &digest,
                        created_at_ms: now_ms,
                        modified_at_ms: now_ms,
                        generation_source,
                        live_capture_session_id: None,
                    },
                )?;
                records.push(record);
            }
            if reset_confirmation {
                self.store.put_user_sources(records, now_ms)
            } else {
                self.store.put_core_sources(records, now_ms)
            }
        })();
        if result.is_err() {
            for created_root in created_roots {
                let _ = fs::remove_dir_all(created_root);
            }
        }
        result
    }

    pub fn recover_source_files(&self) -> Result<(), MeetingError> {
        let delete_root = self.root.join(".delete").join("sources");
        for meeting_entry in fs::read_dir(&delete_root)? {
            let meeting_entry = match meeting_entry {
                Ok(entry) => entry,
                Err(error) => {
                    tracing::warn!(
                        internal_error = ?error,
                        "meeting source recovery could not read a staged meeting entry",
                    );
                    continue;
                }
            };
            let meeting_metadata = match fs::symlink_metadata(meeting_entry.path()) {
                Ok(metadata) => metadata,
                Err(error) => {
                    tracing::warn!(
                        internal_error = ?error,
                        "meeting source recovery could not inspect a staged meeting entry",
                    );
                    continue;
                }
            };
            if meeting_metadata.file_type().is_symlink() || !meeting_metadata.is_dir() {
                continue;
            }
            let Some(meeting_name) = meeting_entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Ok(meeting_id) = MeetingId::parse(&meeting_name) else {
                continue;
            };
            if let Err(error) =
                self.recover_staged_sources_for_meeting(&meeting_entry.path(), &meeting_id)
            {
                tracing::warn!(
                    meeting_id = meeting_id.as_str(),
                    internal_error = ?error,
                    "meeting source recovery isolated an invalid meeting",
                );
            }
            let _ = fs::remove_dir(meeting_entry.path());
        }
        Ok(())
    }

    fn recover_staged_sources_for_meeting(
        &self,
        meeting_staging: &Path,
        meeting_id: &MeetingId,
    ) -> Result<(), MeetingError> {
        let persisted = self.store.sources(meeting_id)?;
        for source_entry in fs::read_dir(meeting_staging)? {
            let source_entry = match source_entry {
                Ok(entry) => entry,
                Err(error) => {
                    tracing::warn!(
                        meeting_id = meeting_id.as_str(),
                        internal_error = ?error,
                        "meeting source recovery could not read a staged source entry",
                    );
                    continue;
                }
            };
            let Some(source_name) = source_entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Ok(source_id) = SourceId::parse(&source_name) else {
                continue;
            };
            if let Err(error) = self.recover_staged_source(
                meeting_staging,
                meeting_id,
                &source_id,
                &source_entry.path(),
                &persisted,
            ) {
                tracing::warn!(
                    meeting_id = meeting_id.as_str(),
                    source_id = source_id.as_str(),
                    internal_error = ?error,
                    "meeting source recovery isolated an invalid source",
                );
            }
        }
        Ok(())
    }

    fn recover_staged_source(
        &self,
        meeting_staging: &Path,
        meeting_id: &MeetingId,
        source_id: &SourceId,
        staged_source: &Path,
        persisted: &[SourceRecord],
    ) -> Result<(), MeetingError> {
        let source_metadata = fs::symlink_metadata(staged_source)?;
        if source_metadata.file_type().is_symlink() || !source_metadata.is_dir() {
            return Ok(());
        }
        let record = persisted
            .iter()
            .find(|source| &source.source_id == source_id);
        if !trusted_source_directory(staged_source, meeting_id, source_id, record) {
            return Ok(());
        }
        if record.is_some() {
            let destination = source_root(&self.root, meeting_id, source_id);
            if fs::symlink_metadata(&destination).is_err() {
                let destination_parent = destination.parent().ok_or(MeetingError::InvalidRecord)?;
                fs::create_dir_all(destination_parent)?;
                fs::rename(staged_source, &destination)?;
                sync_directory(destination_parent)?;
                sync_directory(meeting_staging)?;
            }
        } else {
            fs::remove_dir_all(staged_source)?;
            sync_directory(meeting_staging)?;
        }
        Ok(())
    }

    fn rollback_import(&mut self, account_id: &str, meeting: &MeetingRecord, now_ms: i64) {
        let _ = fs::remove_dir_all(record_root(&self.root, &meeting.meeting_id));
        if self
            .store
            .trash(account_id, &meeting.meeting_id, now_ms)
            .is_ok()
        {
            let _ = self
                .store
                .permanently_delete(account_id, &meeting.meeting_id);
        }
    }
}

struct PreparedImport {
    canonical_path: PathBuf,
    original_name: String,
    extension: String,
    role: SourceRole,
    media_type: SourceMediaType,
}

fn prepare_imports(sources: Vec<ImportSource>) -> Result<Vec<PreparedImport>, MeetingError> {
    if sources.is_empty() {
        return Err(MeetingError::InvalidImport("no sources were selected"));
    }
    if sources.len() > MAX_IMPORT_SOURCES {
        return Err(MeetingError::TooManySources);
    }
    let mut canonical_paths = BTreeSet::new();
    let mut prepared = Vec::with_capacity(sources.len());
    for source in sources {
        let metadata = fs::symlink_metadata(&source.path)
            .map_err(|_| MeetingError::InvalidImport("source does not exist"))?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(MeetingError::InvalidImport(
                "source must be a regular non-symlink file",
            ));
        }
        let canonical_path = fs::canonicalize(&source.path)?;
        if !canonical_paths.insert(canonical_path.clone()) {
            return Err(MeetingError::DuplicateImport);
        }
        let original_name = match source.original_name {
            Some(value) => value,
            None => source
                .path
                .file_name()
                .and_then(|value| value.to_str())
                .ok_or(MeetingError::InvalidImport("source name is invalid"))?
                .to_owned(),
        };
        validate_original_name(&original_name)?;
        let source_extension = source
            .path
            .extension()
            .and_then(|value| value.to_str())
            .ok_or(MeetingError::UnsupportedMedia)?
            .to_ascii_lowercase();
        let extension = Path::new(&original_name)
            .extension()
            .and_then(|value| value.to_str())
            .ok_or(MeetingError::UnsupportedMedia)?
            .to_ascii_lowercase();
        if extension != source_extension {
            return Err(MeetingError::InvalidImport(
                "display name does not match source extension",
            ));
        }
        let (role, media_type) = classify_extension(&extension)?;
        prepared.push(PreparedImport {
            canonical_path,
            original_name,
            extension,
            role,
            media_type,
        });
    }
    Ok(prepared)
}

fn validate_original_name(value: &str) -> Result<(), MeetingError> {
    if value.is_empty()
        || value.len() > 512
        || value.contains('\0')
        || value.chars().any(char::is_control)
        || Path::new(value).file_name().and_then(|name| name.to_str()) != Some(value)
    {
        return Err(MeetingError::InvalidImport("source name is invalid"));
    }
    Ok(())
}

fn classify_extension(extension: &str) -> Result<(SourceRole, SourceMediaType), MeetingError> {
    if AUDIO.contains(&extension) {
        return Ok((SourceRole::SegmentMaterial, SourceMediaType::Audio));
    }
    if TEXT_TRANSCRIPT.contains(&extension) || WORD_TRANSCRIPT.contains(&extension) {
        return Ok((SourceRole::SegmentMaterial, SourceMediaType::Transcript));
    }
    Err(MeetingError::UnsupportedMedia)
}

fn path_text(path: &Path) -> Result<&str, MeetingError> {
    path.to_str()
        .ok_or(MeetingError::InvalidImport("formal path is invalid"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SourceManifest<'a> {
    schema_version: u32,
    source_id: &'a str,
    meeting_id: &'a str,
    logical_type: SourceMediaType,
    role: SourceRole,
    relative_path: &'a str,
    original_name: &'a str,
    byte_size: u64,
    sha256: &'a str,
    created_at_ms: i64,
    modified_at_ms: i64,
    generation_source: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    live_capture_session_id: Option<&'a str>,
}
