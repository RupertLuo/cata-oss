use std::fs;
use std::path::{Path, PathBuf};

use catalyst_meeting::{
    CandidateMinute, CandidateTranscript, JobKind, JobRecord, JobStage, JobState, JobTurnPurpose,
    MeetingError, MinuteKind, SourceRole,
};
use catalyst_protocol::SkillReferenceSnapshot;

use super::conversation::{DOCUMENTS_SKILL_ID, MEETING_MINUTE_SKILL_ID, MeetingConversationError};
use super::job_execution::JobCommitKind;
use super::{
    MeetingJobSupervisor, MeetingTurnObservation, MeetingTurnRequest,
    TranscriptPreparationStrategy, discover_minute_outputs, prepare_high_quality_transcript,
    validate_docx_candidate,
};

impl MeetingJobSupervisor {
    pub(super) async fn execute_initial(&self, account_id: String, job: JobRecord) {
        if let Err(error) = self.run_initial(&account_id, &job).await
            && error != GenerationError::Handled
        {
            self.fail_started_job(&job.job_id, error).await;
            self.publish(&job.meeting_id);
        }
        self.settle_job_execution(&job.job_id).await;
    }

    pub(super) async fn execute_continue(
        &self,
        account_id: String,
        job: JobRecord,
        user_content: String,
    ) {
        let last_turn = self
            .inner
            .service
            .lock()
            .await
            .job_turns(&job.job_id)
            .ok()
            .and_then(|turns| turns.last().cloned());
        let last_purpose = last_turn.map(|turn| turn.purpose);
        let scoped_prompt = last_purpose
            .map(|purpose| super::prompts::continue_prompt(&job, purpose, &user_content));
        let result = match (job.kind, last_purpose, scoped_prompt.as_deref()) {
            (JobKind::InitialMinutes, Some(JobTurnPurpose::TranscriptReconciliation), Some(_))
                if job.stage == JobStage::Minutes =>
            {
                self.run_initial(&account_id, &job).await
            }
            (JobKind::AiEdit, Some(JobTurnPurpose::AiEdit), Some(prompt)) => {
                self.run_continued_ai_edit(&account_id, &job, prompt).await
            }
            (_, Some(JobTurnPurpose::TranscriptReconciliation), Some(prompt)) => {
                self.run_continued_reconciliation(&account_id, &job, prompt)
                    .await
            }
            (_, Some(JobTurnPurpose::Minutes), Some(prompt)) => {
                self.run_continued_minutes(&account_id, &job, prompt).await
            }
            (JobKind::InitialMinutes, None, None)
                if job.stage == JobStage::HighQualityTranscript =>
            {
                self.run_initial(&account_id, &job).await
            }
            _ => Err(GenerationError::InvalidSources),
        };
        if let Err(error) = result
            && error != GenerationError::Handled
        {
            self.fail_started_job(&job.job_id, error).await;
            self.publish(&job.meeting_id);
        }
        self.settle_job_execution(&job.job_id).await;
    }

    async fn finalize_recovered_high_quality(
        &self,
        account_id: &str,
        job: &JobRecord,
    ) -> Result<(), GenerationError> {
        if self.finish_requested_termination(account_id, job).await? {
            return Err(GenerationError::Handled);
        }
        let (_, workspace) = self
            .ensure_thread(account_id, &job.meeting_id, &job.goal)
            .await
            .map_err(|_| GenerationError::Conversation)?;
        let job_root = workspace.join(job.goal.workspace_relative_path());
        let markdown = job_root.join("output/high-quality-transcript.md");
        let detail = self
            .inner
            .service
            .lock()
            .await
            .detail(account_id, &job.meeting_id)?;
        if detail.transcript.is_none() {
            require_nonempty_file(&markdown)?;
            let turn = self
                .inner
                .service
                .lock()
                .await
                .job_turns(&job.job_id)?
                .last()
                .cloned()
                .ok_or(GenerationError::InvalidTranscript)?;
            let json = write_transcript_json(&job_root, &markdown)?;
            if self.finish_requested_termination(account_id, job).await? {
                return Err(GenerationError::Handled);
            }
            self.commit_transcript_stage(
                account_id,
                job,
                Some(CandidateTranscript {
                    markdown_path: markdown,
                    json_path: json,
                    turn_id: Some(turn.turn_id),
                }),
            )
            .await?;
        } else {
            self.commit_transcript_stage(account_id, job, None).await?;
        }
        let updated = self.inner.service.lock().await.job(&job.job_id)?;
        self.run_initial_minutes(account_id, &updated, &job_root)
            .await
    }

    pub(super) async fn execute_ai_edit(
        &self,
        account_id: String,
        job: JobRecord,
        minute_kind: MinuteKind,
    ) {
        if let Err(error) = self.run_ai_edit(&account_id, &job, minute_kind).await
            && error != GenerationError::Handled
        {
            self.fail_started_job(&job.job_id, error).await;
            self.publish(&job.meeting_id);
        }
        self.settle_job_execution(&job.job_id).await;
    }

    pub(super) async fn execute_recovered_completed(&self, account_id: String, job: JobRecord) {
        self.execute_recovered_completed_inner(account_id, job.clone())
            .await;
        self.settle_job_execution(&job.job_id).await;
    }

    async fn execute_recovered_completed_inner(&self, account_id: String, job: JobRecord) {
        if job.stage == JobStage::Minutes
            && self
                .finish_recovered_publication_if_complete(&account_id, &job)
                .await
        {
            return;
        }
        let job = if job.state == JobState::WaitingForUser {
            match self
                .inner
                .service
                .lock()
                .await
                .resume_waiting_job(&job.job_id, super::jobs::now_ms())
            {
                Ok(job) => job,
                Err(_) => return,
            }
        } else {
            job
        };
        match job.kind {
            JobKind::InitialMinutes if job.stage == JobStage::HighQualityTranscript => {
                let result = self
                    .finalize_recovered_high_quality(&account_id, &job)
                    .await;
                if let Err(error) = result
                    && error != GenerationError::Handled
                {
                    self.fail_started_job(&job.job_id, error).await;
                    self.publish(&job.meeting_id);
                }
            }
            JobKind::InitialMinutes => {
                let result = self.publish_recovered_minutes(&account_id, &job).await;
                if let Err(error) = result
                    && error != GenerationError::Handled
                {
                    self.fail_started_job(&job.job_id, error).await;
                    self.publish(&job.meeting_id);
                }
            }
            JobKind::AiEdit => {
                let minute_kind = job.goal.outputs()[0];
                match self
                    .publish_existing_ai_edit(&account_id, &job, minute_kind)
                    .await
                {
                    Ok(()) | Err(GenerationError::Handled) => {}
                    Err(error) => {
                        self.fail_started_job(&job.job_id, error).await;
                        self.publish(&job.meeting_id);
                    }
                }
            }
        }
    }

    async fn run_initial(&self, account_id: &str, job: &JobRecord) -> Result<(), GenerationError> {
        if self.finish_requested_termination(account_id, job).await? {
            return Err(GenerationError::Handled);
        }
        let (_, workspace) = self
            .ensure_thread(account_id, &job.meeting_id, &job.goal)
            .await
            .map_err(|_| GenerationError::Conversation)?;
        if self.finish_requested_termination(account_id, job).await? {
            return Err(GenerationError::Handled);
        }
        let job_root = workspace.join(job.goal.workspace_relative_path());
        fs::create_dir_all(job_root.join("input"))?;
        fs::create_dir_all(job_root.join("output"))?;
        if self.finish_requested_termination(account_id, job).await? {
            return Err(GenerationError::Handled);
        }
        if job.stage == JobStage::Minutes {
            return self.run_initial_minutes(account_id, job, &job_root).await;
        }
        let detail = self
            .inner
            .service
            .lock()
            .await
            .detail(account_id, &job.meeting_id)?;
        match prepare_high_quality_transcript(&detail)
            .map_err(|_| GenerationError::InvalidSources)?
        {
            TranscriptPreparationStrategy::ExistingFormalTranscript => {
                self.commit_transcript_stage(account_id, job, None).await?;
            }
            TranscriptPreparationStrategy::Build(plan) if plan.requires_reconciliation => {
                self.prepare_reconciliation_inputs(account_id, &detail, &plan, job, &job_root)
                    .await?;
                let skills = if plan.contains_docx_transcript {
                    vec![
                        self.inner
                            .conversation
                            .resolve_skill(DOCUMENTS_SKILL_ID.to_owned())
                            .await
                            .map_err(|_| GenerationError::SkillUnavailable)?,
                    ]
                } else {
                    Vec::new()
                };
                let prompt =
                    super::prompts::reconciliation_prompt(job, plan.contains_docx_transcript);
                let turn_id = self
                    .run_turn(
                        account_id,
                        job,
                        JobTurnPurpose::TranscriptReconciliation,
                        prompt,
                        skills,
                    )
                    .await?;
                let markdown = job_root.join("output/high-quality-transcript.md");
                require_nonempty_file(&markdown)?;
                let json = write_transcript_json(&job_root, &markdown)?;
                self.commit_transcript_stage(
                    account_id,
                    job,
                    Some(CandidateTranscript {
                        markdown_path: markdown,
                        json_path: json,
                        turn_id: Some(turn_id),
                    }),
                )
                .await?;
            }
            TranscriptPreparationStrategy::Build(plan) => {
                let markdown = self
                    .materialize_deterministic_transcript(
                        account_id, &detail, &plan, job, &job_root,
                    )
                    .await?;
                let json = write_transcript_json(&job_root, &markdown)?;
                self.commit_transcript_stage(
                    account_id,
                    job,
                    Some(CandidateTranscript {
                        markdown_path: markdown,
                        json_path: json,
                        turn_id: None,
                    }),
                )
                .await?;
            }
        }
        if self.finish_requested_termination(account_id, job).await? {
            return Err(GenerationError::Handled);
        }
        let updated = self.inner.service.lock().await.job(&job.job_id)?;
        self.run_initial_minutes(account_id, &updated, &job_root)
            .await
    }

    async fn run_initial_minutes(
        &self,
        account_id: &str,
        job: &JobRecord,
        job_root: &Path,
    ) -> Result<(), GenerationError> {
        let input_directory = self
            .prepare_minutes_inputs(account_id, job, job_root)
            .await?;
        let skill = self
            .inner
            .conversation
            .resolve_skill(MEETING_MINUTE_SKILL_ID.to_owned())
            .await
            .map_err(|_| GenerationError::SkillUnavailable)?;
        let prompt = super::prompts::minutes_prompt(job);
        let (turn_id, outputs) = self
            .run_minutes_with_output_repair(account_id, job, &input_directory, prompt, skill)
            .await?;
        let candidates = outputs
            .into_iter()
            .map(|(minute_kind, path)| CandidateMinute {
                minute_kind,
                path,
                turn_id: turn_id.clone(),
                parent_version_id: None,
            })
            .collect();
        self.commit_minutes(account_id, job, candidates).await
    }

    async fn run_continued_reconciliation(
        &self,
        account_id: &str,
        job: &JobRecord,
        prompt: &str,
    ) -> Result<(), GenerationError> {
        let (_, workspace) = self
            .ensure_thread(account_id, &job.meeting_id, &job.goal)
            .await
            .map_err(|_| GenerationError::Conversation)?;
        let job_root = workspace.join(job.goal.workspace_relative_path());
        let detail = self
            .inner
            .service
            .lock()
            .await
            .detail(account_id, &job.meeting_id)?;
        let skills = match prepare_high_quality_transcript(&detail)
            .map_err(|_| GenerationError::InvalidSources)?
        {
            TranscriptPreparationStrategy::Build(plan) if plan.requires_reconciliation => {
                if plan.contains_docx_transcript {
                    vec![
                        self.inner
                            .conversation
                            .resolve_skill(DOCUMENTS_SKILL_ID.to_owned())
                            .await
                            .map_err(|_| GenerationError::SkillUnavailable)?,
                    ]
                } else {
                    Vec::new()
                }
            }
            _ => return Err(GenerationError::InvalidSources),
        };
        let turn_id = self
            .run_turn(
                account_id,
                job,
                JobTurnPurpose::TranscriptReconciliation,
                prompt.to_owned(),
                skills,
            )
            .await?;
        let markdown = job_root.join("output/high-quality-transcript.md");
        require_nonempty_file(&markdown)?;
        let json = write_transcript_json(&job_root, &markdown)?;
        self.commit_transcript_stage(
            account_id,
            job,
            Some(CandidateTranscript {
                markdown_path: markdown,
                json_path: json,
                turn_id: Some(turn_id),
            }),
        )
        .await?;
        if self.finish_requested_termination(account_id, job).await? {
            return Err(GenerationError::Handled);
        }
        let updated = self.inner.service.lock().await.job(&job.job_id)?;
        self.run_initial_minutes(account_id, &updated, &job_root)
            .await
    }

    async fn run_continued_minutes(
        &self,
        account_id: &str,
        job: &JobRecord,
        prompt: &str,
    ) -> Result<(), GenerationError> {
        let (_, workspace) = self
            .ensure_thread(account_id, &job.meeting_id, &job.goal)
            .await
            .map_err(|_| GenerationError::Conversation)?;
        let input = workspace
            .join(job.goal.workspace_relative_path())
            .join("input");
        let skill = self
            .inner
            .conversation
            .resolve_skill(MEETING_MINUTE_SKILL_ID.to_owned())
            .await
            .map_err(|_| GenerationError::SkillUnavailable)?;
        let (turn_id, outputs) = self
            .run_minutes_with_output_repair(account_id, job, &input, prompt.to_owned(), skill)
            .await?;
        self.publish_initial_candidates(account_id, job, outputs, &turn_id)
            .await
    }

    async fn run_minutes_with_output_repair(
        &self,
        account_id: &str,
        job: &JobRecord,
        input: &Path,
        prompt: String,
        skill: SkillReferenceSnapshot,
    ) -> Result<(String, Vec<(MinuteKind, PathBuf)>), GenerationError> {
        let first_turn_id = self
            .run_turn(
                account_id,
                job,
                JobTurnPurpose::Minutes,
                prompt,
                vec![skill.clone()],
            )
            .await?;
        if let Ok(outputs) = discover_minute_outputs(input, job.goal.outputs()) {
            return Ok((first_turn_id, outputs));
        }

        let findings = super::output::minute_output_findings(input, job.goal.outputs())
            .unwrap_or_else(|error| vec![format!("交付目录检查未完成：{error}")]);
        let repair_turn_id = self
            .run_turn(
                account_id,
                job,
                JobTurnPurpose::Minutes,
                super::prompts::minutes_output_repair_prompt(job, &findings),
                vec![skill],
            )
            .await?;
        let outputs = discover_minute_outputs(input, job.goal.outputs())
            .map_err(|_| GenerationError::InvalidOutputs)?;
        Ok((repair_turn_id, outputs))
    }

    async fn publish_recovered_minutes(
        &self,
        account_id: &str,
        job: &JobRecord,
    ) -> Result<(), GenerationError> {
        let (_, workspace) = self
            .ensure_thread(account_id, &job.meeting_id, &job.goal)
            .await
            .map_err(|_| GenerationError::Conversation)?;
        let input = workspace
            .join(job.goal.workspace_relative_path())
            .join("input");
        let turn = self
            .inner
            .service
            .lock()
            .await
            .job_turns(&job.job_id)?
            .last()
            .cloned()
            .ok_or(GenerationError::InvalidOutputs)?;
        let outputs = discover_minute_outputs(&input, job.goal.outputs())
            .map_err(|_| GenerationError::InvalidOutputs)?;
        self.publish_initial_candidates(account_id, job, outputs, &turn.turn_id)
            .await
    }

    async fn publish_initial_candidates(
        &self,
        account_id: &str,
        job: &JobRecord,
        outputs: Vec<(MinuteKind, PathBuf)>,
        turn_id: &str,
    ) -> Result<(), GenerationError> {
        let candidates = outputs
            .into_iter()
            .map(|(minute_kind, path)| CandidateMinute {
                minute_kind,
                path,
                turn_id: turn_id.to_owned(),
                parent_version_id: None,
            })
            .collect();
        self.commit_minutes(account_id, job, candidates).await
    }

    async fn run_ai_edit(
        &self,
        account_id: &str,
        job: &JobRecord,
        minute_kind: MinuteKind,
    ) -> Result<(), GenerationError> {
        let (_, workspace) = self
            .ensure_thread(account_id, &job.meeting_id, &job.goal)
            .await
            .map_err(|_| GenerationError::Conversation)?;
        let job_root = workspace.join(job.goal.workspace_relative_path());
        let input = job_root.join("input");
        let output = job_root.join("output");
        fs::create_dir_all(&input)?;
        fs::create_dir_all(&output)?;
        let source_version_id = job
            .goal
            .source_version_id()
            .ok_or(GenerationError::InvalidOutputs)?
            .clone();
        let source = self.inner.service.lock().await.export_target(
            account_id,
            &job.meeting_id,
            catalyst_meeting::MeetingFileId::Minute(source_version_id.clone()),
        )?;
        let base = input.join("base.docx");
        let result = output.join("result.docx");
        fs::copy(&source.path, &base)?;
        fs::copy(&source.path, &result)?;
        let skill = self
            .inner
            .conversation
            .resolve_skill(DOCUMENTS_SKILL_ID.to_owned())
            .await
            .map_err(|_| GenerationError::SkillUnavailable)?;
        let prompt = super::prompts::ai_edit_prompt(job);
        let turn_id = self
            .run_turn(account_id, job, JobTurnPurpose::AiEdit, prompt, vec![skill])
            .await?;
        let _ = turn_id;
        self.publish_existing_ai_edit(account_id, job, minute_kind)
            .await
    }

    async fn run_continued_ai_edit(
        &self,
        account_id: &str,
        job: &JobRecord,
        prompt: &str,
    ) -> Result<(), GenerationError> {
        let skill = self
            .inner
            .conversation
            .resolve_skill(DOCUMENTS_SKILL_ID.to_owned())
            .await
            .map_err(|_| GenerationError::SkillUnavailable)?;
        self.run_turn(
            account_id,
            job,
            JobTurnPurpose::AiEdit,
            prompt.to_owned(),
            vec![skill],
        )
        .await?;
        self.publish_existing_ai_edit(account_id, job, job.goal.outputs()[0])
            .await
    }

    async fn publish_existing_ai_edit(
        &self,
        account_id: &str,
        job: &JobRecord,
        minute_kind: MinuteKind,
    ) -> Result<(), GenerationError> {
        let (_, workspace) = self
            .ensure_thread(account_id, &job.meeting_id, &job.goal)
            .await
            .map_err(|_| GenerationError::Conversation)?;
        let result = workspace
            .join(job.goal.workspace_relative_path())
            .join("output/result.docx");
        validate_docx_candidate(&result).map_err(|_| GenerationError::InvalidOutputs)?;
        let source_version_id = job
            .goal
            .source_version_id()
            .ok_or(GenerationError::InvalidOutputs)?
            .clone();
        let turn_id = self
            .inner
            .service
            .lock()
            .await
            .job_turns(&job.job_id)?
            .last()
            .cloned()
            .ok_or(GenerationError::InvalidOutputs)?
            .turn_id;
        self.commit_minutes(
            account_id,
            job,
            vec![CandidateMinute {
                minute_kind,
                path: result,
                turn_id,
                parent_version_id: Some(source_version_id),
            }],
        )
        .await
    }

    async fn commit_transcript_stage(
        &self,
        account_id: &str,
        job: &JobRecord,
        candidate: Option<CandidateTranscript>,
    ) -> Result<(), GenerationError> {
        let control = self.execution_control(&job.job_id).await;
        let stage_commit = match control.begin_commit(JobCommitKind::Stage).await {
            Ok(commit) => commit,
            Err(_) => {
                self.finish_requested_termination(account_id, job).await?;
                return Err(GenerationError::Handled);
            }
        };
        {
            let mut service = self.inner.service.lock().await;
            if let Some(candidate) = candidate {
                service.publish_transcript(&job.job_id, candidate, super::jobs::now_ms())?;
            }
            service.update_job_stage(&job.job_id, JobStage::Minutes, super::jobs::now_ms())?;
        }
        drop(stage_commit);
        self.publish(&job.meeting_id);
        Ok(())
    }

    async fn commit_minutes(
        &self,
        account_id: &str,
        job: &JobRecord,
        candidates: Vec<CandidateMinute>,
    ) -> Result<(), GenerationError> {
        let control = self.execution_control(&job.job_id).await;
        let final_commit = match control.begin_commit(JobCommitKind::Final).await {
            Ok(commit) => commit,
            Err(_) => {
                self.finish_requested_termination(account_id, job).await?;
                return Err(GenerationError::Handled);
            }
        };
        let completed = {
            let mut service = self.inner.service.lock().await;
            service.publish_minutes(&job.job_id, candidates, super::jobs::now_ms())?;
            service.finish_job(
                &job.job_id,
                JobState::Completed,
                None,
                super::jobs::now_ms(),
            )?;
            service.job(&job.job_id)?
        };
        drop(final_commit);
        self.cleanup_job_workspace(account_id, &completed)
            .await
            .map_err(|_| GenerationError::Filesystem)?;
        self.publish(&job.meeting_id);
        Ok(())
    }

    async fn prepare_minutes_inputs(
        &self,
        account_id: &str,
        job: &JobRecord,
        job_root: &Path,
    ) -> Result<PathBuf, GenerationError> {
        let input = job_root.join("input");
        let transcript = self.inner.service.lock().await.export_target(
            account_id,
            &job.meeting_id,
            catalyst_meeting::MeetingFileId::Transcript,
        )?;
        fs::copy(transcript.path, input.join("meeting-transcript.txt"))?;
        let detail = self
            .inner
            .service
            .lock()
            .await
            .detail(account_id, &job.meeting_id)?;
        let references = input.join("references");
        fs::create_dir_all(&references)?;
        for source in detail
            .sources
            .iter()
            .filter(|source| source.role == SourceRole::Supplement)
        {
            let path = self.inner.service.lock().await.source_path(
                account_id,
                &job.meeting_id,
                &source.source_id,
            )?;
            let extension = path
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or("bin")
                .to_owned();
            fs::copy(
                path,
                references.join(format!("{}.{}", source.source_id.as_str(), extension)),
            )?;
        }
        Ok(input)
    }

    async fn run_turn(
        &self,
        account_id: &str,
        job: &JobRecord,
        purpose: JobTurnPurpose,
        prompt: String,
        explicit_skills: Vec<SkillReferenceSnapshot>,
    ) -> Result<String, GenerationError> {
        if self.finish_requested_termination(account_id, job).await? {
            return Err(GenerationError::Handled);
        }
        let meeting = self
            .inner
            .service
            .lock()
            .await
            .meeting_for_job(&job.job_id)?;
        let thread_id = meeting.thread_id.ok_or(GenerationError::Conversation)?;
        let sort_order = u32::try_from(
            self.inner
                .service
                .lock()
                .await
                .job_turns(&job.job_id)?
                .len(),
        )
        .map_err(|_| GenerationError::InvalidSources)?;
        let turn_id = self
            .inner
            .conversation
            .start_turn(
                thread_id.clone(),
                MeetingTurnRequest {
                    client_request_id: format!("meeting-{}-{}", job.job_id.as_str(), sort_order),
                    prompt,
                    model_id: job.goal.model_id().to_owned(),
                    reasoning_effort: job.goal.reasoning_effort().to_owned(),
                    explicit_skills,
                    attachments: Vec::new(),
                },
            )
            .await
            .map_err(|error| match error {
                MeetingConversationError::PointsExhausted => GenerationError::PointsExhausted,
                MeetingConversationError::QuotaUnavailable => GenerationError::QuotaUnavailable,
                _ => GenerationError::Conversation,
            })?;
        self.set_controlled_turn(&job.job_id, Some(turn_id.clone()))
            .await;
        if self
            .execution_control(&job.job_id)
            .await
            .termination()
            .await
            .is_some()
        {
            let _ = self
                .inner
                .conversation
                .interrupt_turn(thread_id.clone(), turn_id.clone())
                .await;
        }
        self.inner
            .service
            .lock()
            .await
            .record_turn(&job.job_id, &turn_id, purpose, sort_order)?;
        self.publish(&job.meeting_id);
        loop {
            let Some(observation) = self
                .wait_for_turn_observation(&job.job_id, &thread_id, &turn_id)
                .await
            else {
                return Err(GenerationError::Handled);
            };
            match observation {
                MeetingTurnObservation::Completed => {
                    self.set_controlled_turn(&job.job_id, None).await;
                    if self.finish_requested_termination(account_id, job).await? {
                        return Err(GenerationError::Handled);
                    }
                    return Ok(turn_id);
                }
                MeetingTurnObservation::WaitingForUser => {
                    self.inner
                        .service
                        .lock()
                        .await
                        .wait_for_user(&job.job_id, super::jobs::now_ms())?;
                    self.publish(&job.meeting_id);
                    let mut termination = self.subscribe_job_termination(&job.job_id).await;
                    if termination.borrow().is_some() {
                        let _ = self
                            .inner
                            .conversation
                            .interrupt_turn(thread_id.clone(), turn_id.clone())
                            .await;
                        self.set_controlled_turn(&job.job_id, None).await;
                        if self.finish_requested_termination(account_id, job).await? {
                            return Err(GenerationError::Handled);
                        }
                    }
                    tokio::select! {
                        biased;
                        changed = termination.changed() => {
                            changed.map_err(|_| GenerationError::Conversation)?;
                            let _ = self
                                .inner
                                .conversation
                                .interrupt_turn(thread_id.clone(), turn_id.clone())
                                .await;
                            self.set_controlled_turn(&job.job_id, None).await;
                            if self.finish_requested_termination(account_id, job).await? {
                                return Err(GenerationError::Handled);
                            }
                        }
                        result = self.inner.conversation
                            .wait_for_interaction_resolution(thread_id.clone(), turn_id.clone()) => {
                            result.map_err(|_| GenerationError::Conversation)?;
                        }
                    }
                    if self.finish_requested_termination(account_id, job).await? {
                        return Err(GenerationError::Handled);
                    }
                    self.inner
                        .service
                        .lock()
                        .await
                        .resume_waiting_job(&job.job_id, super::jobs::now_ms())?;
                    self.publish(&job.meeting_id);
                }
                MeetingTurnObservation::Interrupted => {
                    self.set_controlled_turn(&job.job_id, None).await;
                    if !self.finish_requested_termination(account_id, job).await? {
                        self.inner.service.lock().await.interrupt_job(
                            &job.job_id,
                            "runtime_interrupted",
                            super::jobs::now_ms(),
                        )?;
                    }
                    self.publish(&job.meeting_id);
                    return Err(GenerationError::Handled);
                }
                MeetingTurnObservation::Failed => {
                    self.set_controlled_turn(&job.job_id, None).await;
                    return Err(GenerationError::TurnFailed);
                }
            }
        }
    }
}

fn write_transcript_json(job_root: &Path, markdown: &Path) -> Result<PathBuf, GenerationError> {
    let text = fs::read_to_string(markdown)?;
    let path = job_root.join("output/high-quality-transcript.json");
    fs::write(
        &path,
        serde_json::to_vec_pretty(&serde_json::json!({
            "complete": true,
            "segments": [{"text": text}],
        }))?,
    )?;
    Ok(path)
}

fn require_nonempty_file(path: &Path) -> Result<(), GenerationError> {
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink()
        || !metadata.is_file()
        || fs::read_to_string(path)?.trim().is_empty()
    {
        return Err(GenerationError::InvalidTranscript);
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum GenerationError {
    Handled,
    Conversation,
    PointsExhausted,
    QuotaUnavailable,
    SkillUnavailable,
    InvalidSources,
    InvalidTranscript,
    InvalidOutputs,
    TranscriptionUnavailable,
    Transcription,
    TurnFailed,
    Domain,
    Filesystem,
}

impl GenerationError {
    pub(super) fn code(self) -> &'static str {
        match self {
            Self::Handled => "meeting_job_handled",
            Self::Conversation => "meeting_conversation_failed",
            Self::PointsExhausted => "points_exhausted",
            Self::QuotaUnavailable => "quota_unavailable",
            Self::SkillUnavailable => "meeting_skill_unavailable",
            Self::InvalidSources => "meeting_sources_invalid",
            Self::InvalidTranscript => "meeting_transcript_invalid",
            Self::InvalidOutputs => "meeting_outputs_invalid",
            Self::TranscriptionUnavailable => "meeting_transcription_unavailable",
            Self::Transcription => "meeting_transcription_failed",
            Self::TurnFailed => "meeting_turn_failed",
            Self::Domain => "meeting_storage_failed",
            Self::Filesystem => "meeting_filesystem_failed",
        }
    }
}

impl From<MeetingError> for GenerationError {
    fn from(_: MeetingError) -> Self {
        Self::Domain
    }
}

impl From<std::io::Error> for GenerationError {
    fn from(_: std::io::Error) -> Self {
        Self::Filesystem
    }
}

impl From<serde_json::Error> for GenerationError {
    fn from(_: serde_json::Error) -> Self {
        Self::Filesystem
    }
}
