use super::*;

impl LocalBackendCommandPort {
    pub(super) async fn execute_conversation_command(
        &self,
        command: ApiCommand,
    ) -> Result<ApiCommandResult, ApiCommandError> {
        match command {
            ApiCommand::TaskDataSources {
                thread_id,
                operation,
            } => self.execute_task_data_sources(&thread_id, operation),
            ApiCommand::AutoCompactSettingsRead => {
                self.require_active()?;
                let settings = self
                    .runtime
                    .read_auto_compact_settings()
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::AutoCompactSettings(
                    map_auto_compact_settings(settings),
                ))
            }
            ApiCommand::AutoCompactSettingsWrite(request) => {
                self.require_active()?;
                if request.threshold_tokens.is_some_and(|value| value <= 0) {
                    return Err(invalid_request("thresholdTokens must be greater than zero"));
                }
                let settings = AutoCompactSettingsSnapshot {
                    enabled: request.enabled,
                    threshold_tokens: request.threshold_tokens,
                    scope: match request.scope {
                        AutoCompactScopeResource::Total => AutoCompactTokenLimitScope::Total,
                        AutoCompactScopeResource::BodyAfterPrefix => {
                            AutoCompactTokenLimitScope::BodyAfterPrefix
                        }
                    },
                };
                self.runtime
                    .write_auto_compact_settings(settings.clone())
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::AutoCompactSettings(
                    map_auto_compact_settings(settings),
                ))
            }
            ApiCommand::ThreadList {
                cursor,
                limit,
                archived,
            } => {
                let (response, owned_ids) = self
                    .list_owned_thread_snapshots(cursor, limit, archived)
                    .await?;
                let data = response
                    .data
                    .into_iter()
                    .filter(|thread| owned_ids.contains(&thread.id))
                    .filter_map(|thread| self.runtime.snapshot(&thread.id))
                    .filter(|thread| {
                        !crate::is_internal_thread_source(thread.thread_source.as_deref())
                    })
                    .map(map_thread_resource)
                    .collect();
                Ok(ApiCommandResult::Threads(ThreadListResource {
                    data,
                    next_cursor: response.next_cursor,
                }))
            }
            ApiCommand::ThreadSummaryList {
                cursor,
                limit,
                archived,
            } => {
                let (response, owned_ids) = self
                    .list_owned_thread_snapshots(cursor, limit, archived)
                    .await?;
                let data = response
                    .data
                    .into_iter()
                    .filter(|thread| owned_ids.contains(&thread.id))
                    .filter(|thread| {
                        !crate::is_internal_thread_source(thread.thread_source.as_deref())
                    })
                    .map(map_thread_summary_resource)
                    .collect();
                Ok(ApiCommandResult::ThreadSummaries(
                    ThreadSummaryListResource {
                        representation: ThreadListRepresentationResource::SummaryV1,
                        data,
                        next_cursor: response.next_cursor,
                    },
                ))
            }
            ApiCommand::ThreadStart(mut request) => {
                let ppt_pro = matches!(
                    request.thread_source.as_deref(),
                    Some(
                        crate::PPT_PRO_THREAD_SOURCE
                            | crate::PPT_PRO_TEMPLATE_COMPILE_THREAD_SOURCE
                    )
                );
                if ppt_pro {
                    request.model_provider = Some(crate::PPT_PRO_MODEL_PROVIDER.to_owned());
                    let model = request
                        .model
                        .get_or_insert_with(|| crate::PPT_PRO_DEFAULT_MODEL_ID.to_owned());
                    if !crate::is_ppt_pro_model(model) {
                        return Err(crate::ppt_pro_model_invalid());
                    }
                    if request.thread_source.as_deref() == Some(crate::PPT_PRO_THREAD_SOURCE) {
                        crate::validate_ppt_pro_reasoning(
                            request
                                .reasoning_effort
                                .unwrap_or(catalyst_local_api::ReasoningEffortResource::High),
                        )?;
                    }
                    request.ephemeral = request.thread_source.as_deref()
                        == Some(crate::PPT_PRO_TEMPLATE_COMPILE_THREAD_SOURCE);
                    request.initial_placement = PlacementTargetResource::Temporary;
                }
                let owner_access = self.require_owner_access().inspect_err(|error| {
                    eprintln!("thread start blocked: {}", error.code);
                })?;
                self.require_owned_placement_target(
                    &request.initial_placement,
                    owner_access.as_ref(),
                )
                .await?;
                let model = request.model.clone().ok_or_else(|| {
                    eprintln!("thread start blocked: no model selected");
                    model_unavailable()
                })?;
                if request.model_provider.as_deref() != Some("catalyst") {
                    eprintln!(
                        "thread start blocked: provider {:?} is not catalyst",
                        request.model_provider
                    );
                    return Err(model_unavailable());
                }
                self.require_ready_model(&model)
                    .await
                    .inspect_err(|error| {
                        eprintln!("thread start blocked for model {model}: {}", error.code);
                    })?;
                if ppt_pro {
                    let skill = self
                        .resolve_ppt_pro_skill()
                        .await
                        .map_err(|_| crate::ppt_pro_skill_unavailable())?;
                    request.skills = vec![SkillReferenceResource {
                        id: skill.id,
                        version: skill.version,
                    }];
                }
                let skills = request.skills.clone();
                let initial_placement = request.initial_placement.clone();
                let workspace_root_kind = match &initial_placement {
                    PlacementTargetResource::Temporary => ThreadWorkspaceRootKind::ManagedWorkspace,
                    PlacementTargetResource::ProjectRoot { .. }
                    | PlacementTargetResource::Task { .. } => {
                        ThreadWorkspaceRootKind::ProjectWorkspace
                    }
                };
                let mut prepared_workspace: Option<PreparedConversationWorkspace> = None;
                let mut params = map_thread_start(request.clone())?;
                let cwd =
                    match &initial_placement {
                        PlacementTargetResource::Temporary => {
                            let workspace = self
                                .workspace_store
                                .as_ref()
                                .ok_or_else(conversation_workspace_unavailable)?
                                .prepare()
                                .map_err(|_| conversation_workspace_unavailable())?;
                            let cwd = workspace.cwd().to_string_lossy().into_owned();
                            prepared_workspace = Some(workspace);
                            cwd
                        }
                        PlacementTargetResource::ProjectRoot { project_id } => {
                            let projects = self
                                .runtime
                                .list_projects()
                                .await
                                .map_err(map_runtime_error)?;
                            let projects = self
                                .filter_owned_projects(projects.projects, owner_access.as_ref())?;
                            canonical_thread_project_root(authoritative_project_root(
                                &projects, project_id,
                            )?)?
                        }
                        PlacementTargetResource::Task {
                            project_id,
                            task_id,
                        } => {
                            let projects = self
                                .runtime
                                .list_projects()
                                .await
                                .map_err(map_runtime_error)?;
                            let projects = self
                                .filter_owned_projects(projects.projects, owner_access.as_ref())?;
                            let root = authoritative_project_root(&projects, project_id)?;
                            if owner_access.is_none() {
                                let tasks = self
                                    .runtime
                                    .list_tasks(project_id)
                                    .await
                                    .map_err(map_runtime_error)?;
                                if !tasks.tasks.iter().any(|task| {
                                    task.id == *task_id && task.project_id == *project_id
                                }) {
                                    return Err(task_not_found());
                                }
                            }
                            canonical_thread_project_root(root)?
                        }
                    };
                params = params.with_cwd(cwd.clone());
                let thread = self
                    .runtime
                    .start_thread_with(params)
                    .await
                    .map_err(map_runtime_error)?;
                if let Err(error) = self.bind_thread_owner(&thread.id, owner_access.as_ref()) {
                    let _ = self.runtime.delete_thread(&thread.id).await;
                    return Err(error);
                }
                if !skills.is_empty() {
                    self.runtime
                        .replace_thread_skill_defaults(
                            &thread.id,
                            skills.into_iter().map(map_skill_reference).collect(),
                        )
                        .await
                        .map_err(map_runtime_error)?;
                }
                if initial_placement != PlacementTargetResource::Temporary
                    && let Err(error) = self
                        .runtime
                        .move_placement(PlacementMoveParams {
                            thread_id: thread.id.clone(),
                            target: map_placement_target(initial_placement),
                            expected_revision: 0,
                        })
                        .await
                {
                    let _ = self.runtime.delete_thread(&thread.id).await;
                    return Err(map_runtime_error(error));
                }
                let Some(workspace_store) = self.workspace_store.as_ref() else {
                    let _ = self.runtime.delete_thread(&thread.id).await;
                    return Err(conversation_workspace_unavailable());
                };
                if let Err(error) = workspace_store.record_thread_root(
                    &thread.id,
                    Path::new(&cwd),
                    workspace_root_kind,
                ) {
                    let error = map_conversation_workspace_error(error);
                    let _ = self.runtime.delete_thread(&thread.id).await;
                    return Err(error);
                }
                if let Some(workspace) = prepared_workspace {
                    workspace.commit();
                }
                Ok(ApiCommandResult::Thread(map_thread_resource(thread)))
            }
            ApiCommand::ThreadRead { thread_id } => {
                let access = self.require_read_owned_thread(&thread_id)?;
                let thread = self
                    .runtime
                    .read_thread(&thread_id)
                    .await
                    .map_err(map_runtime_error)?;
                if let Some(access) = &access {
                    self.ensure_read_epoch(access.epoch)
                        .map_err(|_| thread_not_found())?;
                }
                Ok(ApiCommandResult::Thread(map_thread_resource(thread)))
            }
            ApiCommand::ThreadHistoryRead {
                thread_id,
                cursor,
                limit,
            } => {
                let had_cursor = cursor.is_some();
                let access = self.require_read_owned_thread(&thread_id)?;
                let page = self
                    .runtime
                    .read_thread_history(&thread_id, cursor, limit)
                    .await
                    .map_err(map_runtime_error)?;
                if let Some(access) = &access {
                    self.ensure_read_epoch(access.epoch).map_err(|_| {
                        if had_cursor {
                            map_runtime_error(RuntimeError::HistoryCursorInvalid)
                        } else {
                            thread_not_found()
                        }
                    })?;
                }
                let mut thread = page.thread;
                thread.turns = page.turns;
                Ok(ApiCommandResult::ThreadHistory(ThreadHistoryPageResource {
                    representation: ThreadHistoryRepresentationResource::HistoryV1,
                    thread: map_thread_resource(thread),
                    next_cursor: page.next_cursor,
                    active_turn_id: page.active_turn_id,
                }))
            }
            ApiCommand::ThreadResume { thread_id } => {
                let access = self.require_owned_thread(&thread_id)?;
                let thread = self
                    .runtime
                    .resume_thread(&thread_id)
                    .await
                    .map_err(map_runtime_error)?;
                if let Some(access) = &access {
                    self.ensure_active_epoch(access.epoch)
                        .map_err(|_| thread_not_found())?;
                }
                Ok(ApiCommandResult::Thread(map_thread_resource(thread)))
            }
            ApiCommand::ThreadDelete { thread_id } => {
                let _access = self.require_owned_thread(&thread_id)?;
                self.runtime
                    .delete_thread(&thread_id)
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::Empty)
            }
            ApiCommand::ThreadCompact { thread_id } => {
                let _access = self.require_owned_thread(&thread_id)?;
                self.runtime
                    .compact_thread(&thread_id)
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::ThreadCompacted { thread_id })
            }
            ApiCommand::ThreadName { thread_id, request } => {
                let _access = self.require_owned_thread(&thread_id)?;
                self.runtime
                    .set_thread_name(&thread_id, &request.name)
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::NoContent)
            }
            ApiCommand::ThreadModel { thread_id, request } => {
                let _access = self.require_owned_thread(&thread_id)?;
                if self.ppt_pro_thread(&thread_id).await?.is_some() {
                    if !crate::is_ppt_pro_model(&request.model) {
                        return Err(crate::ppt_pro_model_locked());
                    }
                    crate::validate_ppt_pro_reasoning(
                        request
                            .reasoning_effort
                            .unwrap_or(catalyst_local_api::ReasoningEffortResource::High),
                    )?;
                }
                self.require_ready_model(&request.model).await?;
                let reasoning_effort = request
                    .reasoning_effort
                    .unwrap_or(catalyst_local_api::ReasoningEffortResource::High);
                let thread = self
                    .runtime
                    .update_thread_model(
                        ThreadModelUpdateParams::new(thread_id.clone(), request.model)
                            .with_effort(reasoning_effort.as_str()),
                        "catalyst".to_string(),
                        None,
                    )
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::Thread(map_thread_resource(thread)))
            }
            ApiCommand::ThreadReasoningEffort { thread_id, request } => {
                let _access = self.require_owned_thread(&thread_id)?;
                if self.ppt_pro_thread(&thread_id).await?.is_some() {
                    crate::validate_ppt_pro_reasoning(request.reasoning_effort)?;
                }
                let thread = self
                    .runtime
                    .update_thread_reasoning_effort(ThreadReasoningEffortUpdateParams::new(
                        thread_id,
                        request.reasoning_effort.as_str(),
                    ))
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::Thread(map_thread_resource(thread)))
            }
            ApiCommand::ThreadPin { thread_id, request } => {
                let _access = self.require_owned_thread(&thread_id)?;
                let metadata = self
                    .runtime
                    .update_thread_pin(&thread_id, request.pinned)
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::ThreadMetadata(
                    ThreadDisplayMetadataResource {
                        thread_id: metadata.thread_id,
                        pinned: metadata.pinned,
                    },
                ))
            }
            ApiCommand::ThreadArchive { thread_id } => {
                let _access = self.require_owned_thread(&thread_id)?;
                self.runtime
                    .archive_thread(&thread_id)
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::NoContent)
            }
            ApiCommand::ThreadUnarchive { thread_id } => {
                let _access = self.require_owned_thread(&thread_id)?;
                let thread = self
                    .runtime
                    .unarchive_thread(&thread_id)
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::Thread(map_thread_resource(thread)))
            }
            ApiCommand::ThreadFork { thread_id, request } => {
                let access = self.require_owned_thread(&thread_id)?;
                let thread = self
                    .runtime
                    .fork_thread(&thread_id, request.last_turn_id)
                    .await
                    .map_err(map_runtime_error)?;
                if let Err(error) = self.bind_thread_owner(&thread.id, access.as_ref()) {
                    let _ = self.runtime.delete_thread(&thread.id).await;
                    return Err(error);
                }
                Ok(ApiCommandResult::Thread(map_thread_resource(thread)))
            }
            ApiCommand::ThreadRollback { thread_id, request } => {
                let _access = self.require_owned_thread(&thread_id)?;
                let thread = self
                    .runtime
                    .rollback_thread(&thread_id, request.num_turns)
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::Thread(map_thread_resource(thread)))
            }
            ApiCommand::ThreadMetadataList(request) => {
                let access = self.require_read_owner_access()?;
                let thread_ids = match &access {
                    Some(access) => access
                        .registry
                        .filter_owned_resource_ids(
                            RUNTIME_THREAD_OWNER_KIND,
                            &request.thread_ids,
                            &access.scope(),
                        )
                        .map_err(map_owner_registry_error)?,
                    None => request.thread_ids,
                };
                let data = self
                    .runtime
                    .list_thread_metadata(thread_ids)
                    .await
                    .map_err(map_runtime_error)?
                    .into_iter()
                    .map(|metadata| ThreadDisplayMetadataResource {
                        thread_id: metadata.thread_id,
                        pinned: metadata.pinned,
                    })
                    .collect();
                if let Some(access) = &access {
                    self.ensure_read_epoch(access.epoch)?;
                }
                Ok(ApiCommandResult::ThreadMetadataList(
                    ThreadMetadataListResource { data },
                ))
            }
            ApiCommand::TurnStart {
                client_request_id,
                thread_id,
                request,
            } => {
                let external_client_request_id = client_request_id;
                let owner_access = self.require_owned_thread(&thread_id)?;
                let runtime_client_request_id = owner_access
                    .as_ref()
                    .map_or(external_client_request_id.clone(), |access| {
                        scoped_mutation_id(access, &external_client_request_id)
                    });
                let (
                    prompt,
                    reasoning_effort,
                    approval_policy,
                    approvals_reviewer,
                    sandbox,
                    explicit_skills,
                    external_capabilities,
                    attachments,
                ) = request.into_parts();
                validate_turn_attachments(&attachments)?;
                let ppt_thread = self.ppt_pro_thread(&thread_id).await?;
                let (explicit_skills, external_capabilities, attachments) = match ppt_thread
                    .as_ref()
                {
                    Some(thread) => {
                        if thread.thread_source.as_deref() == Some(crate::PPT_PRO_THREAD_SOURCE)
                            && let Some(effort) = reasoning_effort
                        {
                            crate::validate_ppt_pro_reasoning(effort)?;
                        }
                        let skill = self
                            .enforce_ppt_pro_turn(thread, &explicit_skills, &external_capabilities)
                            .await?;
                        (vec![skill], Vec::new(), attachments)
                    }
                    None => (
                        explicit_skills
                            .into_iter()
                            .map(map_skill_reference)
                            .collect(),
                        external_capabilities
                            .into_iter()
                            .map(map_external_capability)
                            .collect(),
                        attachments,
                    ),
                };
                if reasoning_effort.is_some()
                    || approval_policy.is_some()
                    || approvals_reviewer.is_some()
                    || sandbox.is_some()
                {
                    self.runtime
                        .update_thread_settings(ThreadSettingsUpdateParams::new(
                            &thread_id,
                            reasoning_effort.map(|effort| effort.as_str().to_string()),
                            approval_policy.map(map_approval_policy),
                            approvals_reviewer.map(map_approvals_reviewer),
                            sandbox.map(map_sandbox_policy),
                        ))
                        .await
                        .map_err(map_runtime_error)?;
                }
                let placement = self
                    .runtime
                    .read_placement(&thread_id)
                    .await
                    .map_err(map_runtime_error)?;
                let placement_revision = i32::try_from(placement.revision)
                    .map_err(|_| invalid_request("placement revision is out of range"))?;
                let response = self
                    .runtime
                    .start_turn_with_projection_request_id(
                        CatalystTurnStartParams {
                            client_request_id: runtime_client_request_id,
                            thread_id,
                            placement_revision,
                            prompt,
                            attachments: attachments
                                .into_iter()
                                .map(map_turn_attachment_snapshot)
                                .collect(),
                            explicit_skills,
                            external_capabilities,
                        },
                        Some(&external_client_request_id),
                    )
                    .await
                    .map_err(map_runtime_error)?;
                let mut resource = map_turn_start_resource(response);
                resource.client_request_id = external_client_request_id.clone();
                resource.input.client_request_id = external_client_request_id;
                Ok(ApiCommandResult::Turn(resource))
            }
            ApiCommand::TurnSteer {
                thread_id,
                turn_id,
                request,
                ..
            } => {
                let _access = self.require_owned_thread(&thread_id)?;
                self.runtime
                    .steer_turn(&thread_id, &turn_id, &request.into_prompt())
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::Empty)
            }
            ApiCommand::TurnInterrupt { thread_id, turn_id } => {
                let _access = self.require_owned_thread(&thread_id)?;
                let marker_result = if let Some(store) = self.current_ppt_pro_store() {
                    store
                        .request_conversation_turn_cancellation(&thread_id, &turn_id)
                        .await
                        .map_err(|_| {
                            invalid_request("Could not persist linked presentation cancellation.")
                        })
                } else {
                    Ok(())
                };
                // Always attempt the user's native stop, including when the linked job store fails.
                let parent_result = self
                    .runtime
                    .interrupt_turn(&thread_id, &turn_id)
                    .await
                    .map_err(map_runtime_error);
                marker_result?;
                if let Some(store) = self.current_ppt_pro_store() {
                    let jobs = store
                        .conversation_jobs_for_turn(&thread_id, &turn_id)
                        .map_err(|_| {
                            invalid_request("Could not reconcile linked presentation jobs.")
                        })?;
                    let mut first_child_error = None;
                    for job in jobs {
                        let Some(child_id) = job.child_thread_id else {
                            continue;
                        };
                        let result: Result<(), ApiCommandError> = async {
                            self.require_owned_thread(&child_id)?;
                            let child = self
                                .runtime
                                .read_thread(&child_id)
                                .await
                                .map_err(map_runtime_error)?;
                            if child.thread_source.as_deref() != Some(crate::PPT_PRO_THREAD_SOURCE)
                            {
                                return Err(invalid_request("Invalid linked presentation task."));
                            }
                            if let Some(turn) = child
                                .turns
                                .last()
                                .filter(|turn| turn.state == TurnState::InProgress)
                            {
                                self.runtime
                                    .interrupt_turn(&child_id, &turn.id)
                                    .await
                                    .map_err(map_runtime_error)?;
                            }
                            Ok(())
                        }
                        .await;
                        if let Err(error) = result {
                            first_child_error.get_or_insert(error);
                        }
                    }
                    if let Some(error) = first_child_error {
                        return Err(error);
                    }
                }
                parent_result?;
                Ok(ApiCommandResult::Empty)
            }
            ApiCommand::InteractionList => {
                self.require_active()?;
                Ok(ApiCommandResult::Interactions(
                    self.runtime
                        .pending_interactions()
                        .into_iter()
                        .filter(|interaction| {
                            self.thread_visible_to_active_owner(&interaction.thread_id)
                        })
                        .map(map_interaction_resource)
                        .collect(),
                ))
            }
            ApiCommand::InteractionRespond {
                interaction_id,
                response,
            } => {
                self.require_active()?;
                let pending = self
                    .runtime
                    .pending_interactions()
                    .into_iter()
                    .find(|pending| pending.id.as_str() == interaction_id)
                    .ok_or_else(interaction_not_pending)?;
                let _access = self.require_owned_thread(&pending.thread_id)?;
                self.runtime
                    .respond_to_interaction(&pending.id, map_interaction_response(response)?)
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::Empty)
            }
            _ => unreachable!("non-conversation command routed to conversation command domain"),
        }
    }
}

impl LocalBackendCommandPort {
    async fn list_owned_thread_snapshots(
        &self,
        cursor: Option<String>,
        limit: Option<u32>,
        archived: Option<bool>,
    ) -> Result<(ThreadListResponse, BTreeSet<String>), ApiCommandError> {
        let access = self.require_read_owner_access()?;
        let mut params = ThreadListParams::state_db(cursor, limit.unwrap_or(100), None);
        if let Some(archived) = archived {
            params = params.with_archived(archived);
        }
        let response = self
            .runtime
            .list_threads(params)
            .await
            .map_err(map_runtime_error)?;
        let owned_ids = match &access {
            Some(access) => access
                .registry
                .filter_owned_resource_ids(
                    RUNTIME_THREAD_OWNER_KIND,
                    &response
                        .data
                        .iter()
                        .map(|thread| thread.id.clone())
                        .collect::<Vec<_>>(),
                    &access.scope(),
                )
                .map_err(map_owner_registry_error)?
                .into_iter()
                .collect::<BTreeSet<_>>(),
            None => response
                .data
                .iter()
                .map(|thread| thread.id.clone())
                .collect(),
        };
        if let Some(access) = &access {
            self.ensure_read_epoch(access.epoch)?;
        }
        Ok((response, owned_ids))
    }
}
