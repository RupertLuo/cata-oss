use std::fs;
use std::path::{Path, PathBuf};

use catalyst_meeting::{JobRecord, SourceMediaType};

use super::generation::GenerationError;
use super::{
    MeetingJobSupervisor, RenderedTranscriptSegment, TimestampedTranscriptFragment, TranscriptPlan,
    TranscriptSourcePlan, TranscriptionOwner, render_audio_fragments, render_segments,
};

impl MeetingJobSupervisor {
    pub(super) async fn materialize_deterministic_transcript(
        &self,
        account_id: &str,
        detail: &catalyst_meeting::MeetingDetail,
        plan: &TranscriptPlan,
        job: &JobRecord,
        job_root: &Path,
    ) -> Result<PathBuf, GenerationError> {
        self.check_transcript_termination(account_id, job).await?;
        let mut rendered_segments = Vec::with_capacity(plan.segments.len());
        for segment in &plan.segments {
            self.check_transcript_termination(account_id, job).await?;
            let mut fragments = Vec::new();
            let mut supplied_transcripts = Vec::new();
            for source in &segment.sources {
                self.check_transcript_termination(account_id, job).await?;
                let path = self.inner.service.lock().await.source_path(
                    account_id,
                    &detail.meeting.meeting_id,
                    &source.source_id,
                )?;
                match source.media_type {
                    SourceMediaType::Transcript => {
                        let text = fs::read_to_string(path)?;
                        if text.trim().is_empty() {
                            return Err(GenerationError::InvalidSources);
                        }
                        supplied_transcripts.push(text);
                    }
                    SourceMediaType::Audio => {
                        fragments
                            .extend(self.transcribe_audio(path, source, account_id, job).await?);
                    }
                    SourceMediaType::Document => return Err(GenerationError::InvalidSources),
                }
                self.check_transcript_termination(account_id, job).await?;
            }
            if !fragments.is_empty() && !supplied_transcripts.is_empty() {
                return Err(GenerationError::InvalidSources);
            }
            let content = if fragments.is_empty() {
                supplied_transcripts
                    .into_iter()
                    .map(|text| text.trim().to_owned())
                    .collect::<Vec<_>>()
                    .join("\n\n")
            } else {
                render_audio_fragments(fragments).map_err(|_| GenerationError::InvalidTranscript)?
            };
            rendered_segments.push(RenderedTranscriptSegment {
                sort_order: segment.sort_order,
                markdown: content,
            });
        }
        let rendered =
            render_segments(rendered_segments).map_err(|_| GenerationError::InvalidTranscript)?;
        self.check_transcript_termination(account_id, job).await?;
        let markdown = job_root.join("output/high-quality-transcript.md");
        fs::write(&markdown, format!("# 高质量逐字稿\n\n{rendered}\n"))?;
        self.check_transcript_termination(account_id, job).await?;
        Ok(markdown)
    }

    async fn transcribe_audio(
        &self,
        path: PathBuf,
        source: &TranscriptSourcePlan,
        account_id: &str,
        job: &JobRecord,
    ) -> Result<Vec<TimestampedTranscriptFragment>, GenerationError> {
        let transcription = self
            .inner
            .transcription
            .as_ref()
            .ok_or(GenerationError::TranscriptionUnavailable)?;
        let mut termination = self.subscribe_job_termination(&job.job_id).await;
        if termination.borrow().is_some() {
            self.check_transcript_termination(account_id, job).await?;
        }
        let run_audio = transcription.run_audio(
            TranscriptionOwner::Job {
                meeting_id: job.meeting_id.clone(),
                job_id: job.job_id.clone(),
                source_id: source.source_id.clone(),
            },
            path,
        );
        tokio::pin!(run_audio);
        let resource = tokio::select! {
            biased;
            changed = termination.changed() => {
                changed.map_err(|_| GenerationError::Transcription)?;
                transcription
                    .abort_job_if_owned(&job.meeting_id, &job.job_id)
                    .await
                    .map_err(|_| GenerationError::Transcription)?;
                self.check_transcript_termination(account_id, job).await?;
                return Err(GenerationError::Handled);
            }
            resource = &mut run_audio => resource,
        };
        let resource = match resource {
            Ok(resource) => resource,
            Err(_) if self.finish_requested_termination(account_id, job).await? => {
                return Err(GenerationError::Handled);
            }
            Err(super::MeetingTranscriptionOwnerError::InvalidTranscript) => {
                return Err(GenerationError::InvalidTranscript);
            }
            Err(_) => return Err(GenerationError::Transcription),
        };
        self.check_transcript_termination(account_id, job).await?;
        let fragments = resource
            .segments
            .into_iter()
            .map(|segment| {
                let end_ms = segment.end_ms.ok_or(GenerationError::InvalidTranscript)?;
                if segment.text.trim().is_empty() || end_ms < segment.start_ms {
                    return Err(GenerationError::InvalidTranscript);
                }
                Ok(TimestampedTranscriptFragment {
                    source_id: source.source_id.clone(),
                    source_name: source.original_name.clone(),
                    start_ms: segment.start_ms,
                    end_ms,
                    speaker: segment.speaker,
                    text: segment.text,
                })
            })
            .collect::<Result<Vec<_>, _>>()?;
        if fragments.is_empty() {
            return Err(GenerationError::InvalidTranscript);
        }
        self.check_transcript_termination(account_id, job).await?;
        Ok(fragments)
    }

    pub(super) async fn prepare_reconciliation_inputs(
        &self,
        account_id: &str,
        detail: &catalyst_meeting::MeetingDetail,
        plan: &TranscriptPlan,
        job: &JobRecord,
        job_root: &Path,
    ) -> Result<(), GenerationError> {
        self.check_transcript_termination(account_id, job).await?;
        let segments_root = job_root.join("input/segments");
        fs::create_dir_all(&segments_root)?;
        let mut manifest_segments = Vec::with_capacity(plan.segments.len());
        for segment in &plan.segments {
            self.check_transcript_termination(account_id, job).await?;
            let relative_directory = format!(
                "input/segments/{:04}-{}",
                segment.sort_order,
                segment.segment_id.as_str()
            );
            let segment_directory = job_root.join(&relative_directory);
            fs::create_dir_all(&segment_directory)?;
            let mut manifest_sources = Vec::with_capacity(segment.sources.len());
            for source in &segment.sources {
                self.check_transcript_termination(account_id, job).await?;
                let path = self.inner.service.lock().await.source_path(
                    account_id,
                    &detail.meeting.meeting_id,
                    &source.source_id,
                )?;
                let (destination, media_type) = match source.media_type {
                    SourceMediaType::Audio => {
                        let destination =
                            segment_directory.join(format!("{}.md", source.source_id.as_str()));
                        let fragments =
                            self.transcribe_audio(path, source, account_id, job).await?;
                        let markdown = render_audio_fragments(fragments)
                            .map_err(|_| GenerationError::InvalidTranscript)?;
                        fs::write(&destination, markdown)?;
                        (destination, "audioTranscript")
                    }
                    SourceMediaType::Transcript => {
                        let extension = path
                            .extension()
                            .and_then(|value| value.to_str())
                            .ok_or(GenerationError::InvalidSources)?;
                        let destination = segment_directory.join(format!(
                            "{}.{}",
                            source.source_id.as_str(),
                            extension
                        ));
                        fs::copy(path, &destination)?;
                        (destination, "transcript")
                    }
                    SourceMediaType::Document => {
                        return Err(GenerationError::InvalidSources);
                    }
                };
                let relative_path = destination
                    .strip_prefix(job_root)
                    .map_err(|_| GenerationError::InvalidSources)?
                    .to_str()
                    .ok_or(GenerationError::InvalidSources)?
                    .replace('\\', "/");
                manifest_sources.push(serde_json::json!({
                    "sourceId": source.source_id.as_str(),
                    "originalName": source.original_name,
                    "mediaType": media_type,
                    "path": super::prompts::job_path(job, &relative_path),
                }));
                self.check_transcript_termination(account_id, job).await?;
            }
            manifest_segments.push(serde_json::json!({
                "segmentId": segment.segment_id.as_str(),
                "sortOrder": segment.sort_order,
                "sources": manifest_sources,
            }));
        }
        fs::write(
            job_root.join("input/segments.json"),
            serde_json::to_vec_pretty(&serde_json::json!({
                "segments": manifest_segments,
            }))?,
        )?;
        self.check_transcript_termination(account_id, job).await?;
        Ok(())
    }

    async fn check_transcript_termination(
        &self,
        account_id: &str,
        job: &JobRecord,
    ) -> Result<(), GenerationError> {
        if self.finish_requested_termination(account_id, job).await? {
            return Err(GenerationError::Handled);
        }
        Ok(())
    }
}
