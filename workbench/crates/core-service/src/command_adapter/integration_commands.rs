use super::*;

fn local_skill_id(path: &str) -> String {
    format!("local-skill-{:x}", Sha256::digest(path.as_bytes()))
}

fn visible_local_skill(skill: &catalyst_codex_runtime_client::LocalSkillSnapshot) -> bool {
    std::path::Path::new(&skill.path).is_absolute()
        && matches!(skill.scope.as_str(), "user" | "repo" | "system" | "admin")
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
fn reject_managed_browser_mcp(name: &str) -> Result<(), ApiCommandError> {
    if name == MANAGED_BROWSER_MCP_NAME {
        Err(invalid_request(
            "Managed MCP configuration cannot be changed",
        ))
    } else {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_browser_mcp_cannot_be_mutated_through_the_product_api() {
        assert!(reject_managed_browser_mcp(MANAGED_BROWSER_MCP_NAME).is_err());
        assert!(reject_managed_browser_mcp("cata_browser_user").is_ok());
    }
}

impl LocalBackendCommandPort {
    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    pub(super) async fn execute_integration_command(
        &self,
        command: ApiCommand,
    ) -> Result<ApiCommandResult, ApiCommandError> {
        match command {
            ApiCommand::IntegrationCatalog => {
                let epoch = self.require_active_epoch()?;
                let catalog = self.load_integration_catalog().await?;
                self.ensure_active_epoch(epoch)?;
                Ok(ApiCommandResult::IntegrationCatalog(catalog))
            }
            ApiCommand::IntegrationMcp => {
                let epoch = self.require_active_epoch()?;
                let inventory = self.load_mcp_inventory().await?;
                self.ensure_active_epoch(epoch)?;
                Ok(ApiCommandResult::IntegrationMcp(inventory))
            }
            ApiCommand::McpServerUpsert { name, request } => {
                let epoch = self.require_active_epoch()?;
                let request = self.compile_mcp_server_request(name, request).await?;
                self.ensure_active_epoch(epoch)?;
                self.runtime
                    .write_mcp_server_config_value(request)
                    .await
                    .map_err(map_runtime_error)?;
                if self.runtime.reload_mcp_servers().await.is_err() {
                    return Ok(ApiCommandResult::MutationAppliedRefreshRequired);
                }
                match self.load_mcp_inventory().await {
                    Ok(inventory) if self.ensure_active_epoch(epoch).is_ok() => {
                        Ok(ApiCommandResult::IntegrationMcp(inventory))
                    }
                    Err(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                    Ok(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                }
            }
            ApiCommand::McpServerRemove { name } => {
                reject_managed_browser_mcp(&name)?;
                let epoch = self.require_active_epoch()?;
                let name = McpServerName::parse(name)
                    .map_err(|_| invalid_request("MCP server name is invalid"))?;
                self.ensure_active_epoch(epoch)?;
                self.runtime
                    .remove_mcp_server_value(&name)
                    .await
                    .map_err(map_runtime_error)?;
                if self.runtime.reload_mcp_servers().await.is_err() {
                    return Ok(ApiCommandResult::MutationAppliedRefreshRequired);
                }
                match self.load_mcp_inventory().await {
                    Ok(inventory) if self.ensure_active_epoch(epoch).is_ok() => {
                        Ok(ApiCommandResult::IntegrationMcp(inventory))
                    }
                    Err(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                    Ok(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                }
            }
            ApiCommand::McpOauthStart { name } => {
                reject_managed_browser_mcp(&name)?;
                let epoch = self.require_active_epoch()?;
                self.ensure_active_epoch(epoch)?;
                let result = self
                    .runtime
                    .start_mcp_oauth(&name)
                    .await
                    .map_err(map_runtime_error)?;
                if self.ensure_active_epoch(epoch).is_err() {
                    Ok(ApiCommandResult::MutationAppliedRefreshRequired)
                } else {
                    Ok(ApiCommandResult::McpOauthStart(McpOauthStartResource {
                        authorization_url: result.authorization_url,
                    }))
                }
            }
            ApiCommand::McpReload => {
                let epoch = self.require_active_epoch()?;
                self.ensure_active_epoch(epoch)?;
                self.runtime
                    .reload_mcp_servers()
                    .await
                    .map_err(map_runtime_error)?;
                match self.load_mcp_inventory().await {
                    Ok(inventory) if self.ensure_active_epoch(epoch).is_ok() => {
                        Ok(ApiCommandResult::IntegrationMcp(inventory))
                    }
                    Err(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                    Ok(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                }
            }
            ApiCommand::PluginInstall { plugin_id } => {
                let epoch = self.require_active_epoch()?;
                self.require_plugin_policy(&plugin_id).await?;
                self.ensure_active_epoch(epoch)?;
                self.runtime
                    .install_plugin(&plugin_id)
                    .await
                    .map_err(map_runtime_error)?;
                match self
                    .load_integration_catalog_with_plugin_refresh(true)
                    .await
                {
                    Ok(catalog) if self.ensure_active_epoch(epoch).is_ok() => {
                        Ok(ApiCommandResult::IntegrationCatalog(catalog))
                    }
                    Err(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                    Ok(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                }
            }
            ApiCommand::PluginUninstall { plugin_id } => {
                let epoch = self.require_active_epoch()?;
                self.require_plugin_policy(&plugin_id).await?;
                self.ensure_active_epoch(epoch)?;
                self.runtime
                    .uninstall_plugin(&plugin_id)
                    .await
                    .map_err(map_runtime_error)?;
                match self
                    .load_integration_catalog_with_plugin_refresh(true)
                    .await
                {
                    Ok(catalog) if self.ensure_active_epoch(epoch).is_ok() => {
                        Ok(ApiCommandResult::IntegrationCatalog(catalog))
                    }
                    Err(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                    Ok(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                }
            }
            ApiCommand::SkillEnabled { name, request } => {
                let epoch = self.require_active_epoch()?;
                // Resolve an opaque local ID against the current Runtime inventory. A renderer
                // never gets to choose a config-write path or bypass private package policy.
                let local_path = if name.starts_with("local-skill-") {
                    Some(
                        self.runtime
                            .list_local_skills()
                            .await
                            .map_err(map_runtime_error)?
                            .into_iter()
                            .find(|skill| {
                                visible_local_skill(skill) && local_skill_id(&skill.path) == name
                            })
                            .ok_or_else(skill_policy_denied)?
                            .path,
                    )
                } else {
                    self.require_private_skill_policy(&name).await?;
                    None
                };
                self.ensure_active_epoch(epoch)?;
                let effective = match local_path {
                    Some(path) => {
                        self.runtime
                            .set_local_skill_enabled(&path, request.enabled)
                            .await
                    }
                    None => self.runtime.set_skill_enabled(&name, request.enabled).await,
                }
                .map_err(map_runtime_error)?;
                if effective != request.enabled {
                    return Ok(ApiCommandResult::MutationAppliedStateConflict);
                }
                match self.load_integration_catalog().await {
                    Ok(catalog) if self.ensure_active_epoch(epoch).is_ok() => {
                        Ok(ApiCommandResult::IntegrationCatalog(catalog))
                    }
                    Err(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                    Ok(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                }
            }
            ApiCommand::ThreadSkillDefaultsRead { thread_id } => {
                let access = self.require_owned_thread(&thread_id)?;
                let epoch = access
                    .as_ref()
                    .map_or_else(|| self.require_active_epoch(), |access| Ok(access.epoch))?;
                let snapshot = self
                    .runtime
                    .read_thread_skill_defaults(&thread_id)
                    .await
                    .map_err(map_runtime_error)?;
                self.ensure_active_epoch(epoch)?;
                Ok(ApiCommandResult::ThreadSkillDefaults(
                    map_thread_skill_defaults(snapshot),
                ))
            }
            ApiCommand::ThreadSkillDefaultsUpdate { thread_id, request } => {
                let access = self.require_owned_thread(&thread_id)?;
                let epoch = access
                    .as_ref()
                    .map_or_else(|| self.require_active_epoch(), |access| Ok(access.epoch))?;
                if self.ppt_pro_thread(&thread_id).await?.is_some() {
                    return Err(crate::ppt_pro_skill_locked());
                }
                self.ensure_active_epoch(epoch)?;
                self.runtime
                    .update_thread_skill_defaults(ThreadSkillDefaultsUpdateParams {
                        thread_id: thread_id.clone(),
                        expected_revision: request.expected_revision,
                        skills: request
                            .skills
                            .into_iter()
                            .map(map_skill_reference)
                            .collect(),
                    })
                    .await
                    .map_err(map_runtime_error)?;
                match self.runtime.read_thread_skill_defaults(&thread_id).await {
                    Ok(snapshot) if self.ensure_active_epoch(epoch).is_ok() => Ok(
                        ApiCommandResult::ThreadSkillDefaults(map_thread_skill_defaults(snapshot)),
                    ),
                    Err(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                    Ok(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                }
            }
            ApiCommand::ThreadPluginGrantsRead { thread_id } => {
                let access = self.require_owned_thread(&thread_id)?;
                let epoch = access
                    .as_ref()
                    .map_or_else(|| self.require_active_epoch(), |access| Ok(access.epoch))?;
                let snapshot = self
                    .runtime
                    .read_thread_plugin_grants(&thread_id)
                    .await
                    .map_err(map_runtime_error)?;
                self.ensure_active_epoch(epoch)?;
                Ok(ApiCommandResult::ThreadPluginGrants(
                    map_thread_plugin_grants(snapshot),
                ))
            }
            ApiCommand::ThreadPluginGrantsUpdate { thread_id, request } => {
                let access = self.require_owned_thread(&thread_id)?;
                let epoch = access
                    .as_ref()
                    .map_or_else(|| self.require_active_epoch(), |access| Ok(access.epoch))?;
                self.ensure_active_epoch(epoch)?;
                self.runtime
                    .update_thread_plugin_grants(ThreadPluginGrantsUpdateParams {
                        thread_id: thread_id.clone(),
                        expected_revision: request.expected_revision,
                        grants: request.grants.into_iter().map(map_plugin_grant).collect(),
                    })
                    .await
                    .map_err(map_runtime_error)?;
                match self.runtime.read_thread_plugin_grants(&thread_id).await {
                    Ok(snapshot) if self.ensure_active_epoch(epoch).is_ok() => Ok(
                        ApiCommandResult::ThreadPluginGrants(map_thread_plugin_grants(snapshot)),
                    ),
                    Err(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                    Ok(_) => Ok(ApiCommandResult::MutationAppliedRefreshRequired),
                }
            }
            _ => unreachable!("non-integration command routed to integration command executor"),
        }
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    async fn load_integration_catalog(
        &self,
    ) -> Result<IntegrationCatalogResource, ApiCommandError> {
        self.load_integration_catalog_with_plugin_refresh(false)
            .await
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    async fn load_integration_catalog_with_plugin_refresh(
        &self,
        refresh_plugins: bool,
    ) -> Result<IntegrationCatalogResource, ApiCommandError> {
        let capabilities = self
            .runtime
            .capability_catalog()
            .await
            .map_err(map_runtime_error)?;
        let plugins = if refresh_plugins {
            self.runtime.refresh_plugin_catalog().await
        } else {
            self.runtime.plugin_catalog().await
        }
        .map_err(map_runtime_error)?;
        let skill_enablement = self
            .runtime
            .read_skill_enablement_by_name()
            .await
            .map_err(map_runtime_error)?;
        let mut skills: Vec<_> = capabilities
            .packages
            .into_iter()
            .filter(|package| {
                package.kind == CapabilityPackageKind::Skill
                    && package.delivery == CapabilityDelivery::PrivateEncrypted
                    && package.exposure == CapabilityExposure::User
            })
            .map(|package| {
                let enabled = skill_enablement.get(&package.id).copied().unwrap_or(true);
                IntegrationSkillResource {
                    id: package.id,
                    version: package.version,
                    display_name: package.metadata.display_name,
                    description: package.metadata.description,
                    short_description: package.metadata.short_description,
                    explicit_only: package.invocation_policy
                        == CapabilityInvocationPolicy::ExplicitOnly,
                    enabled,
                    source: "Catalyst".into(),
                    protected: true,
                }
            })
            .collect();
        let local_catalog = self
            .runtime
            .read_local_skill_catalog()
            .await
            .map_err(map_runtime_error)?;
        for skill in local_catalog.skills {
            if !visible_local_skill(&skill) {
                continue;
            }
            skills.push(IntegrationSkillResource {
                id: local_skill_id(&skill.path),
                version: "local".into(),
                display_name: skill
                    .interface
                    .as_ref()
                    .and_then(|value| value.display_name.clone())
                    .unwrap_or(skill.name),
                description: skill.description,
                short_description: skill
                    .interface
                    .and_then(|value| value.short_description)
                    .or(skill.short_description),
                // Native filesystem Skills are discovered by Runtime and are not private,
                // revisioned per-thread defaults.
                explicit_only: true,
                enabled: skill.enabled,
                source: "local".into(),
                protected: false,
            });
        }
        Ok(IntegrationCatalogResource {
            skills,
            local_skills_incomplete: local_catalog.incomplete,
            plugins: plugins
                .plugins
                .into_iter()
                .map(|plugin| IntegrationPluginResource {
                    id: plugin.id,
                    version: plugin.version,
                    available_version: plugin.available_version,
                    update_available: plugin.update_available,
                    display_name: plugin.display_name,
                    description: plugin.description,
                    trust: match plugin.trust {
                        PluginTrust::BuiltIn => PluginTrustResource::BuiltIn,
                        PluginTrust::Reviewed => PluginTrustResource::Reviewed,
                        PluginTrust::ThirdParty => PluginTrustResource::ThirdParty,
                    },
                    installed: plugin.installed,
                    enabled: plugin.enabled,
                    permissions: plugin.permissions,
                    capability_roots: plugin
                        .capability_roots
                        .into_iter()
                        .map(|root| PluginCapabilityRootResource {
                            id: root.id,
                            display_name: root.display_name,
                        })
                        .collect(),
                })
                .collect(),
        })
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    async fn require_plugin_policy(&self, plugin_id: &str) -> Result<(), ApiCommandError> {
        let catalog = self
            .runtime
            .plugin_catalog()
            .await
            .map_err(map_runtime_error)?;
        if catalog.plugins.iter().any(|plugin| plugin.id == plugin_id) {
            Ok(())
        } else {
            Err(plugin_policy_denied())
        }
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    async fn require_private_skill_policy(&self, name: &str) -> Result<(), ApiCommandError> {
        let catalog = self
            .runtime
            .capability_catalog()
            .await
            .map_err(map_runtime_error)?;
        if catalog.packages.iter().any(|package| {
            package.id == name
                && package.kind == CapabilityPackageKind::Skill
                && package.delivery == CapabilityDelivery::PrivateEncrypted
                && package.exposure == CapabilityExposure::User
        }) {
            Ok(())
        } else {
            Err(skill_policy_denied())
        }
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    async fn compile_mcp_server_request(
        &self,
        name: String,
        request: McpServerUpsertRequest,
    ) -> Result<McpServerConfigRequest, ApiCommandError> {
        reject_managed_browser_mcp(&name)?;
        let enabled = request.enabled;
        let required = request.required;
        let compiled = match request.transport {
            McpServerTransportRequest::StdioRecipe {
                recipe_id,
                recipe_version,
                project,
            } => {
                let recipe = McpStdioRecipe::parse(&recipe_id, &recipe_version)
                    .map_err(|_| invalid_request("MCP stdio recipe is not available"))?;
                let resolved_project_path = match (recipe.requires_project(), project) {
                    (true, Some(reference)) => Some(
                        self.resolve_mcp_project_reference(
                            reference.project_id,
                            reference.relative_path,
                        )
                        .await?,
                    ),
                    (false, None) => None,
                    _ => return Err(invalid_request("MCP project reference is invalid")),
                };
                McpServerConfigRequest::stdio_recipe(name, recipe, resolved_project_path)
                    .map_err(|_| invalid_request("MCP configuration is invalid"))?
            }
            McpServerTransportRequest::Http {
                url,
                bearer_token_env_var,
                env_http_headers,
            } => McpServerConfigRequest::http(
                name,
                url,
                bearer_token_env_var,
                env_http_headers
                    .into_iter()
                    .map(|header| McpHeaderEnvironmentVariable {
                        header: header.header,
                        environment_variable: header.environment_variable,
                    })
                    .collect(),
            )
            .map_err(|_| invalid_request("MCP configuration is invalid"))?,
        };
        Ok(compiled.with_state(enabled, required))
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    async fn resolve_mcp_project_reference(
        &self,
        project_id: String,
        relative_path: String,
    ) -> Result<String, ApiCommandError> {
        if relative_path != "." && !valid_relative_path(&relative_path, false) {
            return Err(invalid_request("MCP project reference is invalid"));
        }
        let access = self
            .require_owned_project(&project_id)
            .map_err(|_| invalid_request("MCP project reference is invalid"))?;
        let projects = self
            .runtime
            .list_projects()
            .await
            .map_err(map_runtime_error)?;
        let projects = self.filter_owned_projects(projects.projects, access.as_ref())?;
        let project = projects
            .into_iter()
            .find(|project| project.id == project_id)
            .ok_or_else(|| invalid_request("MCP project reference is invalid"))?;
        let root = PathBuf::from(project.root);
        tokio::task::spawn_blocking(move || canonical_mcp_project_directory(root, relative_path))
            .await
            .map_err(|_| invalid_request("MCP project reference is invalid"))?
            .map_err(|_| invalid_request("MCP project reference is invalid"))
    }

    #[allow(
        clippy::result_large_err,
        reason = "the Local API contract mandates an owned ApiCommandError"
    )]
    async fn load_mcp_inventory(&self) -> Result<IntegrationMcpResource, ApiCommandError> {
        let configs = self
            .runtime
            .read_mcp_server_configs()
            .await
            .map_err(map_runtime_error)?;
        let statuses = self
            .runtime
            .list_mcp_server_status()
            .await
            .map_err(map_runtime_error)?;
        let has_managed_stdio = configs.iter().any(|config| {
            matches!(
                &config.transport,
                McpServerTransportSnapshot::Stdio { managed_recipe: Some(candidate), .. }
                    if candidate.recipe.requires_project()
            )
        });
        let projects = if has_managed_stdio {
            let access = self.require_owner_access()?;
            let projects = self
                .runtime
                .list_projects()
                .await
                .map_err(map_runtime_error)?
                .projects;
            self.filter_owned_projects(projects, access.as_ref())?
        } else {
            Vec::new()
        };
        let mut servers = BTreeMap::<String, McpServerResource>::new();
        for config in configs {
            let name = config.name.clone();
            servers.insert(
                name.clone(),
                McpServerResource {
                    name,
                    enabled: Some(config.enabled),
                    required: Some(config.required),
                    transport: Some(match config.transport {
                        McpServerTransportSnapshot::Stdio {
                            command_label,
                            argument_count,
                            environment_variables,
                            managed_recipe,
                        } => McpServerTransportResource::Stdio {
                            command_label,
                            argument_count,
                            environment_variables,
                            management: match managed_recipe {
                                Some(candidate) => match reverse_match_mcp_project_reference(
                                    candidate.recipe,
                                    candidate.resolved_project_path,
                                    projects.clone(),
                                )
                                .await
                                {
                                    Some(project) => McpStdioManagementResource::Recipe {
                                        recipe_id: candidate.recipe.id().into(),
                                        recipe_version: candidate.recipe.version().into(),
                                        project,
                                    },
                                    None => McpStdioManagementResource::Unmanaged,
                                },
                                None => McpStdioManagementResource::Unmanaged,
                            },
                        },
                        McpServerTransportSnapshot::Http {
                            endpoint_label,
                            bearer_token_environment_variable,
                            header_environment_variables,
                        } => McpServerTransportResource::Http {
                            endpoint_label,
                            bearer_token_environment_variable,
                            header_environment_variables,
                        },
                    }),
                    server_name: None,
                    server_version: None,
                    auth_status: None,
                    tool_names: Vec::new(),
                    resource_count: 0,
                    resource_template_count: 0,
                },
            );
        }
        for status in statuses {
            let resource =
                servers
                    .entry(status.name.clone())
                    .or_insert_with(|| McpServerResource {
                        name: status.name.clone(),
                        enabled: None,
                        required: None,
                        transport: None,
                        server_name: None,
                        server_version: None,
                        auth_status: None,
                        tool_names: Vec::new(),
                        resource_count: 0,
                        resource_template_count: 0,
                    });
            resource.server_name = status.server_name;
            resource.server_version = status.server_version;
            resource.auth_status = Some(match status.auth_status {
                McpAuthStatus::Unsupported => McpAuthStatusResource::Unsupported,
                McpAuthStatus::NotLoggedIn => McpAuthStatusResource::NotLoggedIn,
                McpAuthStatus::BearerToken => McpAuthStatusResource::BearerToken,
                McpAuthStatus::OAuth => McpAuthStatusResource::OAuth,
            });
            resource.tool_names = status.tool_names;
            resource.resource_count = status.resource_count;
            resource.resource_template_count = status.resource_template_count;
        }
        Ok(IntegrationMcpResource {
            servers: servers.into_values().collect(),
            stdio_recipes: mcp_stdio_recipe_resources(),
        })
    }
}
