// Boundary: Project, task, placement, and workspace file command execution.

use super::*;

impl LocalBackendCommandPort {
    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) async fn execute_workspace_command(
        &self,
        command: ApiCommand,
    ) -> Result<ApiCommandResult, ApiCommandError> {
        self.recover_legacy_workspace_ownership().await?;
        match command {
            ApiCommand::ProjectList => {
                self.require_active()?;
                let access = self.require_owner_access()?;
                let response = self
                    .runtime
                    .list_projects()
                    .await
                    .map_err(map_runtime_error)?;
                let projects = self.filter_owned_projects(response.projects, access.as_ref())?;
                Ok(ApiCommandResult::Projects(
                    projects.into_iter().map(map_project_resource).collect(),
                ))
            }
            ApiCommand::ProjectOpen {
                client_request_id,
                intent_fingerprint,
                request,
            } => {
                self.require_active()?;
                let project_id = request.id.clone();
                let (access, project_was_unowned) = self.require_creatable_workspace_resource(
                    RUNTIME_PROJECT_OWNER_KIND,
                    &project_id,
                    project_not_found,
                )?;
                let Some(access) = access else {
                    let project = self
                        .runtime
                        .open_project(ProjectOpenParams {
                            id: request.id,
                            name: request.name,
                            root: request.root,
                            client_request_id,
                        })
                        .await
                        .map_err(map_runtime_error)?;
                    return Ok(ApiCommandResult::Project(map_project_resource(project)));
                };
                let ownership =
                    workspace_mutation_ownership(RUNTIME_PROJECT_OWNER_KIND, &project_id, &access)?;
                let operation = crate::WorkspaceMutationOperation::ProjectOpen;
                let begin = access
                    .registry
                    .begin_workspace_mutation(
                        operation,
                        &ownership,
                        access.epoch,
                        &client_request_id,
                        &intent_fingerprint,
                        owner_registry_time_ms().map_err(map_owner_registry_error)?,
                    )
                    .map_err(map_owner_registry_error)?;
                let existing = match &begin {
                    crate::WorkspaceMutationBeginOutcome::FingerprintMismatch => {
                        return Err(workspace_idempotency_fingerprint_mismatch());
                    }
                    crate::WorkspaceMutationBeginOutcome::ResourceInFlight => {
                        return Err(workspace_resource_mutation_in_flight());
                    }
                    crate::WorkspaceMutationBeginOutcome::ForeignOwner => {
                        return Err(project_not_found());
                    }
                    crate::WorkspaceMutationBeginOutcome::Started(_)
                    | crate::WorkspaceMutationBeginOutcome::ReconcilePrepared(_)
                    | crate::WorkspaceMutationBeginOutcome::ReplayCommitted(_) => {
                        authoritative_project(&self.runtime, &project_id).await?
                    }
                };
                match begin {
                    crate::WorkspaceMutationBeginOutcome::Started(_) => {
                        if project_was_unowned && existing.is_some() {
                            abort_workspace_mutation_prepare(
                                &access,
                                operation,
                                &ownership,
                                &client_request_id,
                                &intent_fingerprint,
                            )?;
                            return Err(project_not_found());
                        }
                        if let Some(project) = existing
                            .filter(|project| project_matches_open_intent(project, &request))
                        {
                            commit_workspace_mutation(
                                self,
                                &access,
                                operation,
                                &ownership,
                                &client_request_id,
                                &intent_fingerprint,
                            )?;
                            return Ok(ApiCommandResult::Project(map_project_resource(project)));
                        }
                    }
                    crate::WorkspaceMutationBeginOutcome::ReconcilePrepared(_) => {
                        if let Some(project) = existing {
                            if !project_matches_open_intent(&project, &request) {
                                return Err(workspace_idempotency_state_lost());
                            }
                            commit_workspace_mutation(
                                self,
                                &access,
                                operation,
                                &ownership,
                                &client_request_id,
                                &intent_fingerprint,
                            )?;
                            return Ok(ApiCommandResult::Project(map_project_resource(project)));
                        }
                    }
                    crate::WorkspaceMutationBeginOutcome::ReplayCommitted(_) => {
                        let project = existing
                            .filter(|project| project_matches_open_intent(project, &request))
                            .ok_or_else(workspace_idempotency_state_lost)?;
                        return Ok(ApiCommandResult::Project(map_project_resource(project)));
                    }
                    crate::WorkspaceMutationBeginOutcome::FingerprintMismatch
                    | crate::WorkspaceMutationBeginOutcome::ResourceInFlight
                    | crate::WorkspaceMutationBeginOutcome::ForeignOwner => unreachable!(),
                }
                self.ensure_active_epoch(access.epoch)?;
                let project = self
                    .runtime
                    .open_project(ProjectOpenParams {
                        id: request.id.clone(),
                        name: request.name.clone(),
                        root: request.root.clone(),
                        client_request_id: client_request_id.clone(),
                    })
                    .await
                    .map_err(map_runtime_error)?;
                if !project_matches_open_intent(&project, &request) {
                    return Err(self.latch_workspace_owner_failure());
                }
                commit_workspace_mutation(
                    self,
                    &access,
                    operation,
                    &ownership,
                    &client_request_id,
                    &intent_fingerprint,
                )?;
                Ok(ApiCommandResult::Project(map_project_resource(project)))
            }
            ApiCommand::ProjectRemove {
                client_request_id,
                intent_fingerprint,
                project_id,
            } => {
                self.require_active()?;
                let access = self.require_owned_project(&project_id)?;
                let Some(access) = access else {
                    self.runtime
                        .remove_project(ProjectRemoveParams {
                            project_id,
                            client_request_id,
                        })
                        .await
                        .map_err(map_runtime_error)?;
                    return Ok(ApiCommandResult::Empty);
                };
                let ownership =
                    workspace_mutation_ownership(RUNTIME_PROJECT_OWNER_KIND, &project_id, &access)?;
                let operation = crate::WorkspaceMutationOperation::ProjectRemove;
                let begin = access
                    .registry
                    .begin_workspace_mutation(
                        operation,
                        &ownership,
                        access.epoch,
                        &client_request_id,
                        &intent_fingerprint,
                        owner_registry_time_ms().map_err(map_owner_registry_error)?,
                    )
                    .map_err(map_owner_registry_error)?;
                match begin {
                    crate::WorkspaceMutationBeginOutcome::FingerprintMismatch => {
                        return Err(workspace_idempotency_fingerprint_mismatch());
                    }
                    crate::WorkspaceMutationBeginOutcome::ResourceInFlight => {
                        return Err(workspace_resource_mutation_in_flight());
                    }
                    crate::WorkspaceMutationBeginOutcome::ForeignOwner => {
                        return Err(project_not_found());
                    }
                    crate::WorkspaceMutationBeginOutcome::ReplayCommitted(_) => {
                        return Ok(ApiCommandResult::Empty);
                    }
                    crate::WorkspaceMutationBeginOutcome::Started(_) => {
                        if authoritative_project(&self.runtime, &project_id)
                            .await?
                            .is_none()
                        {
                            abort_workspace_mutation_prepare(
                                &access,
                                operation,
                                &ownership,
                                &client_request_id,
                                &intent_fingerprint,
                            )?;
                            return Err(project_not_found());
                        }
                    }
                    crate::WorkspaceMutationBeginOutcome::ReconcilePrepared(_) => {
                        if authoritative_project(&self.runtime, &project_id)
                            .await?
                            .is_none()
                        {
                            commit_workspace_mutation(
                                self,
                                &access,
                                operation,
                                &ownership,
                                &client_request_id,
                                &intent_fingerprint,
                            )?;
                            return Ok(ApiCommandResult::Empty);
                        }
                    }
                }
                self.ensure_active_epoch(access.epoch)?;
                self.runtime
                    .remove_project(ProjectRemoveParams {
                        project_id,
                        client_request_id: client_request_id.clone(),
                    })
                    .await
                    .map_err(map_runtime_error)?;
                commit_workspace_mutation(
                    self,
                    &access,
                    operation,
                    &ownership,
                    &client_request_id,
                    &intent_fingerprint,
                )?;
                Ok(ApiCommandResult::Empty)
            }
            ApiCommand::TaskList { project_id } => {
                self.require_active()?;
                let access = self.require_owned_project(&project_id)?;
                let response = self
                    .runtime
                    .list_tasks(&project_id)
                    .await
                    .map_err(map_runtime_error)?;
                let tasks =
                    self.filter_owned_tasks(response.tasks, &project_id, access.as_ref())?;
                Ok(ApiCommandResult::Tasks(
                    tasks.into_iter().map(map_task_resource).collect(),
                ))
            }
            ApiCommand::TaskCreate {
                client_request_id,
                intent_fingerprint,
                project_id,
                request,
            } => {
                self.require_active()?;
                let project_access = self.require_owned_project(&project_id)?;
                let (task_access, task_was_unowned) = self.require_creatable_workspace_resource(
                    RUNTIME_TASK_OWNER_KIND,
                    &request.id,
                    task_not_found,
                )?;
                if let Some(parent_task_id) = request.parent_task_id.as_deref() {
                    self.require_owned_task(parent_task_id)?;
                }
                let access = task_access.as_ref().or(project_access.as_ref());
                let Some(access) = access else {
                    let task = self
                        .runtime
                        .create_task(TaskCreateParams {
                            id: request.id.clone(),
                            project_id: project_id.clone(),
                            parent_task_id: request.parent_task_id.clone(),
                            title: request.title.clone(),
                            client_request_id: client_request_id.clone(),
                        })
                        .await
                        .map_err(map_runtime_error)?;
                    return Ok(ApiCommandResult::Task(map_task_resource(task)));
                };
                let ownership =
                    workspace_mutation_ownership(RUNTIME_TASK_OWNER_KIND, &request.id, access)?;
                let operation = crate::WorkspaceMutationOperation::TaskCreate;
                let begin = access
                    .registry
                    .begin_workspace_mutation(
                        operation,
                        &ownership,
                        access.epoch,
                        &client_request_id,
                        &intent_fingerprint,
                        owner_registry_time_ms().map_err(map_owner_registry_error)?,
                    )
                    .map_err(map_owner_registry_error)?;
                let existing = match &begin {
                    crate::WorkspaceMutationBeginOutcome::FingerprintMismatch => {
                        return Err(workspace_idempotency_fingerprint_mismatch());
                    }
                    crate::WorkspaceMutationBeginOutcome::ResourceInFlight => {
                        return Err(workspace_resource_mutation_in_flight());
                    }
                    crate::WorkspaceMutationBeginOutcome::ForeignOwner => {
                        return Err(task_not_found());
                    }
                    crate::WorkspaceMutationBeginOutcome::Started(_)
                    | crate::WorkspaceMutationBeginOutcome::ReconcilePrepared(_)
                    | crate::WorkspaceMutationBeginOutcome::ReplayCommitted(_) => {
                        authoritative_task(&self.runtime, &project_id, &request.id).await?
                    }
                };
                match begin {
                    crate::WorkspaceMutationBeginOutcome::Started(_) => {
                        if !task_was_unowned {
                            abort_workspace_mutation_prepare(
                                access,
                                operation,
                                &ownership,
                                &client_request_id,
                                &intent_fingerprint,
                            )?;
                            return Err(workspace_idempotency_state_lost());
                        }
                        if existing.is_some() {
                            abort_workspace_mutation_prepare(
                                access,
                                operation,
                                &ownership,
                                &client_request_id,
                                &intent_fingerprint,
                            )?;
                            return Err(task_not_found());
                        }
                    }
                    crate::WorkspaceMutationBeginOutcome::ReconcilePrepared(_) => {
                        if let Some(task) = existing {
                            if !task_matches_create_intent(&task, &project_id, &request) {
                                return Err(workspace_idempotency_state_lost());
                            }
                            commit_workspace_mutation(
                                self,
                                access,
                                operation,
                                &ownership,
                                &client_request_id,
                                &intent_fingerprint,
                            )?;
                            return Ok(ApiCommandResult::Task(map_task_resource(task)));
                        }
                    }
                    crate::WorkspaceMutationBeginOutcome::ReplayCommitted(_) => {
                        let task = existing
                            .filter(|task| task_matches_create_intent(task, &project_id, &request))
                            .ok_or_else(workspace_idempotency_state_lost)?;
                        return Ok(ApiCommandResult::Task(map_task_resource(task)));
                    }
                    crate::WorkspaceMutationBeginOutcome::FingerprintMismatch
                    | crate::WorkspaceMutationBeginOutcome::ResourceInFlight
                    | crate::WorkspaceMutationBeginOutcome::ForeignOwner => unreachable!(),
                }
                self.ensure_active_epoch(access.epoch)?;
                let task = self
                    .runtime
                    .create_task(TaskCreateParams {
                        id: request.id.clone(),
                        project_id: project_id.clone(),
                        parent_task_id: request.parent_task_id.clone(),
                        title: request.title.clone(),
                        client_request_id: client_request_id.clone(),
                    })
                    .await
                    .map_err(map_runtime_error)?;
                if !task_matches_create_intent(&task, &project_id, &request) {
                    return Err(self.latch_workspace_owner_failure());
                }
                commit_workspace_mutation(
                    self,
                    access,
                    operation,
                    &ownership,
                    &client_request_id,
                    &intent_fingerprint,
                )?;
                Ok(ApiCommandResult::Task(map_task_resource(task)))
            }
            ApiCommand::TaskRename { task_id, request } => {
                self.require_active()?;
                let _access = self.require_owned_task(&task_id)?;
                let task = self
                    .runtime
                    .rename_task(TaskRenameParams {
                        task_id,
                        title: request.title,
                    })
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::Task(map_task_resource(task)))
            }
            ApiCommand::TaskMove { task_id, request } => {
                self.require_active()?;
                let _access = self.require_owned_task(&task_id)?;
                if let Some(parent_task_id) = request.parent_task_id.as_deref() {
                    self.require_owned_task(parent_task_id)?;
                }
                let task = self
                    .runtime
                    .move_task(TaskMoveParams {
                        task_id,
                        parent_task_id: request.parent_task_id,
                    })
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::Task(map_task_resource(task)))
            }
            ApiCommand::TaskArchive { task_id, request } => {
                self.require_active()?;
                let _access = self.require_owned_task(&task_id)?;
                self.runtime
                    .archive_task(TaskArchiveParams {
                        task_id,
                        strategy: request.strategy.map(|strategy| match strategy {
                            TaskArchiveStrategyResource::ReparentChildren => {
                                TaskArchiveStrategy::ReparentChildren
                            }
                            TaskArchiveStrategyResource::ArchiveSubtree => {
                                TaskArchiveStrategy::ArchiveSubtree
                            }
                        }),
                    })
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::Empty)
            }
            ApiCommand::PlacementRead { thread_id } => {
                let access = self.require_owned_thread(&thread_id)?;
                let placement = self
                    .runtime
                    .read_placement(&thread_id)
                    .await
                    .map_err(map_runtime_error)?;
                self.validate_owned_placement(&placement, access.as_ref())
                    .await?;
                Ok(ApiCommandResult::Placement(map_placement_resource(
                    placement,
                )))
            }
            ApiCommand::PlacementMove {
                thread_id, request, ..
            } => {
                let access = self.require_owned_thread(&thread_id)?;
                self.require_owned_placement_target(&request.target, access.as_ref())
                    .await?;
                let placement = self
                    .runtime
                    .move_placement(PlacementMoveParams {
                        thread_id,
                        target: map_placement_target(request.target),
                        expected_revision: request.expected_revision,
                    })
                    .await
                    .map_err(map_runtime_error)?;
                Ok(ApiCommandResult::Placement(map_placement_resource(
                    placement,
                )))
            }
            ApiCommand::ProjectFileList {
                project_id,
                directory,
                offset,
                limit,
            }
            | ApiCommand::FileRootList {
                target: FileRootTargetResource::Project { project_id },
                directory,
                offset,
                limit,
            } => {
                let access = self.require_owned_project(&project_id)?;
                let epoch = access
                    .as_ref()
                    .map_or_else(|| self.require_active_epoch(), |access| Ok(access.epoch))?;
                validate_id(&project_id)?;
                if limit == 0 || limit > 200 || !valid_relative_path(&directory, true) {
                    return Err(invalid_request("invalid file list request"));
                }
                let response = self
                    .runtime
                    .list_files(FileListParams {
                        project_id: project_id.clone(),
                        relative_directory: directory.clone(),
                        offset,
                        limit,
                    })
                    .await
                    .map_err(map_runtime_error)?;
                self.ensure_active_epoch(epoch)?;
                let root_key = format!("project:{project_id}");
                Ok(ApiCommandResult::FilePage(FilePageResource {
                    root_key: root_key.clone(),
                    directory,
                    entries: response
                        .entries
                        .into_iter()
                        .map(|entry| FileEntryResource {
                            root_key: root_key.clone(),
                            relative_path: entry.relative_path,
                            name: entry.name,
                            kind: match entry.kind {
                                FileEntryKindSnapshot::File => FileEntryKindResource::File,
                                FileEntryKindSnapshot::Directory => {
                                    FileEntryKindResource::Directory
                                }
                            },
                            size: entry.size,
                            modified_at: entry
                                .modified_at
                                .map(|seconds| seconds.saturating_mul(1_000)),
                        })
                        .collect(),
                    new_entries: response.new_entries,
                    next_offset: response.next_offset,
                    revision: response.revision,
                }))
            }
            ApiCommand::FileRootList {
                target: FileRootTargetResource::ThreadWorkspace { thread_id },
                directory,
                offset,
                limit,
            } => {
                let access = self.require_owned_thread(&thread_id)?;
                let epoch = access
                    .as_ref()
                    .map_or_else(|| self.require_active_epoch(), |access| Ok(access.epoch))?;
                validate_id(&thread_id)?;
                if limit == 0 || limit > 200 || !valid_relative_path(&directory, true) {
                    return Err(invalid_request("invalid file list request"));
                }
                let root = self.resolve_thread_workspace_root(&thread_id).await?;
                self.ensure_active_epoch(epoch)?;
                let root_key = format!("thread:{thread_id}");
                let page = self
                    .workspace_files
                    .list_managed(&root_key, &root, &directory, offset, limit)
                    .map_err(map_workspace_file_error)?;
                Ok(ApiCommandResult::FilePage(FilePageResource {
                    root_key: root_key.clone(),
                    directory,
                    entries: page
                        .entries
                        .into_iter()
                        .map(|entry| FileEntryResource {
                            root_key: root_key.clone(),
                            relative_path: entry.relative_path,
                            name: entry.name,
                            kind: match entry.kind {
                                ManagedFileEntryKind::File => FileEntryKindResource::File,
                                ManagedFileEntryKind::Directory => FileEntryKindResource::Directory,
                            },
                            size: entry.size,
                            modified_at: entry.modified_at,
                        })
                        .collect(),
                    new_entries: page.new_entries,
                    next_offset: page.next_offset,
                    revision: page.revision,
                }))
            }
            ApiCommand::ProjectFileInvalidations { project_id }
            | ApiCommand::FileRootInvalidations {
                target: FileRootTargetResource::Project { project_id },
            } => {
                let access = self.require_owned_project(&project_id)?;
                let epoch = access
                    .as_ref()
                    .map_or_else(|| self.require_active_epoch(), |access| Ok(access.epoch))?;
                validate_id(&project_id)?;
                let response = self
                    .runtime
                    .read_file_invalidations(&project_id)
                    .await
                    .map_err(map_runtime_error)?;
                self.ensure_active_epoch(epoch)?;
                Ok(ApiCommandResult::FileInvalidations(
                    FileInvalidationResource {
                        root_key: format!("project:{project_id}"),
                        revision: response.revision,
                        changed_paths: response.changed_paths,
                        full_rescan: response.full_rescan,
                    },
                ))
            }
            ApiCommand::FileRootInvalidations {
                target: FileRootTargetResource::ThreadWorkspace { thread_id },
            } => {
                let access = self.require_owned_thread(&thread_id)?;
                let epoch = access
                    .as_ref()
                    .map_or_else(|| self.require_active_epoch(), |access| Ok(access.epoch))?;
                validate_id(&thread_id)?;
                let root = self.resolve_thread_workspace_root(&thread_id).await?;
                self.ensure_active_epoch(epoch)?;
                let root_key = format!("thread:{thread_id}");
                let invalidations = self
                    .workspace_files
                    .read_managed_invalidations(&root_key, &root)
                    .map_err(map_workspace_file_error)?;
                Ok(ApiCommandResult::FileInvalidations(
                    FileInvalidationResource {
                        root_key,
                        revision: invalidations.revision,
                        changed_paths: invalidations.changed_paths,
                        full_rescan: invalidations.full_rescan,
                    },
                ))
            }
            ApiCommand::ProjectFileSearch {
                project_id,
                query,
                limit,
            }
            | ApiCommand::FileRootSearch {
                target: FileRootTargetResource::Project { project_id },
                query,
                limit,
            } => {
                let access = self.require_owned_project(&project_id)?;
                let epoch = access
                    .as_ref()
                    .map_or_else(|| self.require_active_epoch(), |access| Ok(access.epoch))?;
                validate_id(&project_id)?;
                if query.trim().is_empty() || query.len() > 256 || limit == 0 || limit > 200 {
                    return Err(invalid_request("invalid file search request"));
                }
                let projects = self
                    .runtime
                    .list_projects()
                    .await
                    .map_err(map_runtime_error)?;
                self.ensure_active_epoch(epoch)?;
                let projects = self.filter_owned_projects(projects.projects, access.as_ref())?;
                let root = authoritative_project_root(&projects, &project_id)?;
                let response = self
                    .runtime
                    .fuzzy_file_search(query.clone(), vec![root.clone()])
                    .await
                    .map_err(map_runtime_error)?;
                self.ensure_active_epoch(epoch)?;
                let mut matches = Vec::with_capacity(response.files.len().min(limit));
                for result in response.files.into_iter().take(limit) {
                    if result.root != root {
                        return Err(invalid_search_result());
                    }
                    let relative_path = project_relative_search_path(&root, &result.path)
                        .ok_or_else(invalid_search_result)?;
                    if result.file_name != relative_path.rsplit('/').next().unwrap_or_default()
                        || result.indices.as_ref().is_some_and(|indices| {
                            indices.len() > 256
                                || indices
                                    .iter()
                                    .any(|index| *index >= relative_path.chars().count())
                        })
                    {
                        return Err(invalid_search_result());
                    }
                    let indices = file_name_indices(&relative_path, result.indices);
                    matches.push(FileSearchMatchResource {
                        root_key: format!("project:{project_id}"),
                        relative_path,
                        name: result.file_name,
                        kind: match result.match_type {
                            FuzzyFileSearchMatchType::File => FileEntryKindResource::File,
                            FuzzyFileSearchMatchType::Directory => FileEntryKindResource::Directory,
                        },
                        score: result.score,
                        indices,
                    });
                }
                Ok(ApiCommandResult::FileSearch(FileSearchResource {
                    query,
                    matches,
                }))
            }
            ApiCommand::FileRootSearch {
                target: FileRootTargetResource::ThreadWorkspace { thread_id },
                query,
                limit,
            } => {
                let access = self.require_owned_thread(&thread_id)?;
                let epoch = access
                    .as_ref()
                    .map_or_else(|| self.require_active_epoch(), |access| Ok(access.epoch))?;
                validate_id(&thread_id)?;
                if query.trim().is_empty() || query.len() > 256 || limit == 0 || limit > 200 {
                    return Err(invalid_request("invalid file search request"));
                }
                let root = self.resolve_thread_workspace_root(&thread_id).await?;
                self.ensure_active_epoch(epoch)?;
                let root = root.to_string_lossy().into_owned();
                let response = self
                    .runtime
                    .fuzzy_file_search(query.clone(), vec![root.clone()])
                    .await
                    .map_err(map_runtime_error)?;
                self.ensure_active_epoch(epoch)?;
                let root_key = format!("thread:{thread_id}");
                let mut matches = Vec::with_capacity(response.files.len().min(limit));
                for result in response.files.into_iter().take(limit) {
                    if project_root_identity(&result.root) != project_root_identity(&root) {
                        return Err(invalid_search_result());
                    }
                    let relative_path = project_relative_search_path(&root, &result.path)
                        .ok_or_else(invalid_search_result)?;
                    if result.file_name != relative_path.rsplit('/').next().unwrap_or_default()
                        || result.indices.as_ref().is_some_and(|indices| {
                            indices.len() > 256
                                || indices
                                    .iter()
                                    .any(|index| *index >= relative_path.chars().count())
                        })
                    {
                        return Err(invalid_search_result());
                    }
                    matches.push(FileSearchMatchResource {
                        root_key: root_key.clone(),
                        relative_path: relative_path.clone(),
                        name: result.file_name,
                        kind: match result.match_type {
                            FuzzyFileSearchMatchType::File => FileEntryKindResource::File,
                            FuzzyFileSearchMatchType::Directory => FileEntryKindResource::Directory,
                        },
                        score: result.score,
                        indices: file_name_indices(&relative_path, result.indices),
                    });
                }
                Ok(ApiCommandResult::FileSearch(FileSearchResource {
                    query,
                    matches,
                }))
            }
            ApiCommand::ResolveFileRootHost { target } => {
                let epoch = self.require_active_epoch()?;
                let root_key = target.root_key();
                let canonical_root = match target {
                    FileRootTargetResource::ThreadWorkspace { thread_id } => {
                        let _access = self.require_owned_thread(&thread_id)?;
                        validate_id(&thread_id)?;
                        self.resolve_thread_workspace_root(&thread_id)
                            .await?
                            .to_string_lossy()
                            .into_owned()
                    }
                    FileRootTargetResource::Project { project_id } => {
                        let access = self.require_owned_project(&project_id)?;
                        validate_id(&project_id)?;
                        let projects = self
                            .runtime
                            .list_projects()
                            .await
                            .map_err(map_runtime_error)?;
                        let projects =
                            self.filter_owned_projects(projects.projects, access.as_ref())?;
                        canonical_thread_project_root(authoritative_project_root(
                            &projects,
                            &project_id,
                        )?)?
                    }
                };
                self.ensure_active_epoch(epoch)?;
                Ok(ApiCommandResult::FileRootHost(FileRootHostResource {
                    root_key,
                    canonical_root,
                }))
            }
            _ => unreachable!("non-workspace command routed to workspace command domain"),
        }
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    async fn resolve_thread_workspace_root(
        &self,
        thread_id: &str,
    ) -> Result<PathBuf, ApiCommandError> {
        let workspace_store = self
            .workspace_store
            .as_ref()
            .ok_or_else(conversation_workspace_unavailable)?;
        if let Some(root) = workspace_store
            .resolve_thread_root(thread_id)
            .map_err(map_conversation_workspace_error)?
        {
            return Ok(root.canonical_root);
        }

        let _migration = self.thread_workspace_migration_gate.lock().await;
        if let Some(root) = workspace_store
            .resolve_thread_root(thread_id)
            .map_err(map_conversation_workspace_error)?
        {
            return Ok(root.canonical_root);
        }

        let cwd = match self
            .runtime
            .snapshot(thread_id)
            .map(|thread| thread.cwd)
            .filter(|cwd| !cwd.is_empty())
        {
            Some(cwd) => cwd,
            None => self
                .runtime
                .read_thread_cwd(thread_id)
                .await
                .map_err(map_runtime_error)?,
        };
        let cwd_path = Path::new(&cwd);
        let (canonical_root, kind) =
            match canonical_managed_thread_root(workspace_store.root(), cwd_path) {
                Ok(root) => (root, ThreadWorkspaceRootKind::ManagedWorkspace),
                Err(WorkspaceFileError::OutsideManagedRoot) => {
                    let access = self.require_owner_access()?;
                    let projects = self
                        .runtime
                        .list_projects()
                        .await
                        .map_err(map_runtime_error)?;
                    let projects =
                        self.filter_owned_projects(projects.projects, access.as_ref())?;
                    let root = authorize_project_thread_root(&projects, cwd_path)?;
                    (root, ThreadWorkspaceRootKind::ProjectWorkspace)
                }
                Err(error) => return Err(map_workspace_file_error(error)),
            };
        workspace_store
            .record_thread_root(thread_id, &canonical_root, kind)
            .map_err(map_conversation_workspace_error)?;
        workspace_store
            .resolve_thread_root(thread_id)
            .map_err(map_conversation_workspace_error)?
            .map(|root| root.canonical_root)
            .ok_or_else(conversation_workspace_unavailable)
    }
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
fn workspace_mutation_ownership(
    resource_kind: &str,
    resource_id: &str,
    access: &ActiveOwnerAccess,
) -> Result<ResourceOwnership, ApiCommandError> {
    ResourceOwnership::new(
        resource_kind,
        resource_id,
        access.scope(),
        OWNER_REGISTRY_OWNERSHIP_VERSION,
        owner_registry_time_ms().map_err(map_owner_registry_error)?,
    )
    .map_err(map_owner_registry_error)
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
async fn authoritative_project(
    runtime: &CodexConversationRuntime,
    project_id: &str,
) -> Result<Option<ProjectSnapshot>, ApiCommandError> {
    let projects = runtime.list_projects().await.map_err(map_runtime_error)?;
    let mut matching = projects
        .projects
        .into_iter()
        .filter(|project| project.id == project_id);
    let project = matching.next();
    if matching.next().is_some() {
        return Err(runtime_response_invalid());
    }
    Ok(project)
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
async fn authoritative_task(
    runtime: &CodexConversationRuntime,
    project_id: &str,
    task_id: &str,
) -> Result<Option<TaskSnapshot>, ApiCommandError> {
    let tasks = runtime
        .list_tasks(project_id)
        .await
        .map_err(map_runtime_error)?;
    if tasks.tasks.iter().any(|task| task.project_id != project_id) {
        return Err(runtime_response_invalid());
    }
    let mut matching = tasks.tasks.into_iter().filter(|task| task.id == task_id);
    let task = matching.next();
    if matching.next().is_some() {
        return Err(runtime_response_invalid());
    }
    Ok(task)
}

fn project_matches_open_intent(
    project: &ProjectSnapshot,
    request: &catalyst_local_api::ProjectOpenRequest,
) -> bool {
    project.id == request.id && project.name == request.name && project.root == request.root
}

fn task_matches_create_intent(
    task: &TaskSnapshot,
    project_id: &str,
    request: &catalyst_local_api::TaskCreateRequest,
) -> bool {
    task.id == request.id
        && task.project_id == project_id
        && task.parent_task_id == request.parent_task_id
        && task.title == request.title
        && task.archived_at.is_none()
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
fn abort_workspace_mutation_prepare(
    access: &ActiveOwnerAccess,
    operation: crate::WorkspaceMutationOperation,
    ownership: &ResourceOwnership,
    request_id: &str,
    intent_fingerprint: &str,
) -> Result<(), ApiCommandError> {
    match access
        .registry
        .abort_workspace_mutation_prepare(operation, ownership, request_id, intent_fingerprint)
        .map_err(map_owner_registry_error)?
    {
        crate::WorkspaceMutationAbortOutcome::Aborted => Ok(()),
        crate::WorkspaceMutationAbortOutcome::AlreadyCommitted => {
            Err(workspace_idempotency_state_lost())
        }
    }
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
fn commit_workspace_mutation(
    port: &LocalBackendCommandPort,
    access: &ActiveOwnerAccess,
    operation: crate::WorkspaceMutationOperation,
    ownership: &ResourceOwnership,
    request_id: &str,
    intent_fingerprint: &str,
) -> Result<(), ApiCommandError> {
    access
        .registry
        .commit_workspace_mutation(
            operation,
            ownership,
            request_id,
            intent_fingerprint,
            owner_registry_time_ms().map_err(|_| port.latch_workspace_owner_failure())?,
        )
        .map(|_| ())
        .map_err(|_| port.latch_workspace_owner_failure())
}

fn workspace_idempotency_fingerprint_mismatch() -> ApiCommandError {
    ApiCommandError::stable(
        409,
        "idempotency_fingerprint_mismatch",
        "This request ID was already used for a different workspace mutation.",
        Some("Generate a new request ID for the changed mutation."),
    )
}

fn workspace_resource_mutation_in_flight() -> ApiCommandError {
    with_retryability(
        ApiCommandError::stable(
            409,
            "resource_mutation_in_flight",
            "Another mutation for this workspace resource is still being recovered.",
            Some("Wait for the original mutation to finish recovery."),
        ),
        true,
    )
}

fn workspace_idempotency_state_lost() -> ApiCommandError {
    ApiCommandError::stable(
        500,
        "idempotency_state_lost",
        "Workspace mutation idempotency state no longer matches authoritative Runtime state.",
        Some("Refresh authoritative workspace state without repeating the mutation."),
    )
}
