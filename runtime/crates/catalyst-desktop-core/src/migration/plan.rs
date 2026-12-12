use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

use super::source::{IbToolsSource, SourceRead, rollout_compatible};
use super::types::{
    MigrationAction, MigrationEntityKind, MigrationPayload, MigrationPlan, MigrationPlanItem,
    PlannedProject, PlannedSession, PlannedSetting, PlannedTask,
};

pub fn build_migration_plan(source: &IbToolsSource) -> MigrationPlan {
    let mut builder = PlanBuilder {
        source,
        items: Vec::new(),
        workspace_metadata: BTreeMap::new(),
        migratable_projects: BTreeSet::new(),
    };
    builder.analyze_state();
    builder.analyze_sessions();
    builder.analyze_settings();
    builder.analyze_evidence_store();
    builder
        .items
        .sort_by(|left, right| left.import_key.cmp(&right.import_key));
    MigrationPlan {
        source_root: source.root().to_string_lossy().into_owned(),
        items: builder.items,
    }
}

struct PlanBuilder<'a> {
    source: &'a IbToolsSource,
    items: Vec<MigrationPlanItem>,
    workspace_metadata: BTreeMap<String, RawWorkspaceMetadata>,
    migratable_projects: BTreeSet<String>,
}

#[derive(Clone, Default)]
struct RawWorkspaceMetadata {
    entry_point: Option<String>,
    skill_id: Option<String>,
}

impl PlanBuilder<'_> {
    fn analyze_state(&mut self) {
        let Some(state) = source_value(self.source.read_state(), &mut self.items, "state") else {
            return;
        };
        if state.schema_version.is_some_and(|version| version != 1) {
            self.error_source("state", "UNSUPPORTED_STATE_SCHEMA");
            return;
        }
        for workspace in state.workspaces {
            let id = workspace.id.trim().to_string();
            if id.is_empty() {
                self.items.push(item(
                    "project:invalid",
                    MigrationEntityKind::Project,
                    "",
                    MigrationAction::Error,
                    Some("INVALID_WORKSPACE"),
                    None,
                ));
                continue;
            }
            let metadata = RawWorkspaceMetadata {
                entry_point: workspace.metadata_json.entry_point.clone(),
                skill_id: workspace.metadata_json.skill_id.clone(),
            };
            self.workspace_metadata.insert(id.clone(), metadata);
            let hidden = workspace.hidden || workspace.metadata_json.hidden;
            if hidden || workspace.temporary || workspace.metadata_json.temporary {
                self.items.push(item(
                    format!("project:{id}"),
                    MigrationEntityKind::Project,
                    id,
                    MigrationAction::Skip,
                    Some("TRANSIENT_OR_HIDDEN_WORKSPACE"),
                    None,
                ));
                continue;
            }
            let root = Path::new(&workspace.path);
            let path_valid = root.is_absolute()
                && fs::symlink_metadata(root)
                    .is_ok_and(|metadata| metadata.is_dir() && !metadata.file_type().is_symlink());
            if !path_valid {
                self.items.push(item(
                    format!("project:{id}"),
                    MigrationEntityKind::Project,
                    id,
                    MigrationAction::Error,
                    Some("SOURCE_PATH_MISSING"),
                    None,
                ));
                continue;
            }
            self.migratable_projects.insert(id.clone());
            self.items.push(item(
                format!("project:{id}"),
                MigrationEntityKind::Project,
                id.clone(),
                MigrationAction::Migrate,
                None,
                Some(MigrationPayload::Project(PlannedProject {
                    source_id: id,
                    name: nonempty(&workspace.name, "未命名项目"),
                    root: workspace.path,
                    created_at: option_text(workspace.created_at),
                })),
            ));
        }
        for task in state.tasks {
            let id = task.id.trim().to_string();
            if task
                .evidence
                .as_ref()
                .is_some_and(|evidence| !evidence.is_null())
            {
                self.items.push(item(
                    format!(
                        "evidencefs:task:{}",
                        if id.is_empty() { "invalid" } else { &id }
                    ),
                    MigrationEntityKind::EvidenceFs,
                    id.clone(),
                    MigrationAction::Skip,
                    Some("EVIDENCE_FS_UNSUPPORTED"),
                    None,
                ));
            }
            let valid = !id.is_empty()
                && !task.title.trim().is_empty()
                && self.migratable_projects.contains(task.workspace_id.trim());
            self.items.push(item(
                format!("task:{}", if id.is_empty() { "invalid" } else { &id }),
                MigrationEntityKind::Task,
                id.clone(),
                if valid {
                    MigrationAction::Migrate
                } else {
                    MigrationAction::Error
                },
                (!valid).then_some("PARENT_PROJECT_UNAVAILABLE"),
                valid.then(|| {
                    MigrationPayload::Task(PlannedTask {
                        source_id: id,
                        source_project_id: task.workspace_id,
                        source_parent_task_id: option_text(task.parent_task_id),
                        title: task.title,
                        created_at: option_text(task.created_at),
                        updated_at: option_text(task.updated_at),
                    })
                }),
            ));
        }
        for evidence in state.files {
            let id = nonempty(&evidence.id, "unknown");
            self.items.push(item(
                format!("evidencefs:file:{id}"),
                MigrationEntityKind::EvidenceFs,
                id,
                MigrationAction::Skip,
                Some("EVIDENCE_FS_UNSUPPORTED"),
                None,
            ));
        }
    }

    fn analyze_sessions(&mut self) {
        let Some(store) = source_value(self.source.read_sessions(), &mut self.items, "sessions")
        else {
            return;
        };
        if store.schema_version != Some(3) {
            self.error_source("sessions", "UNSUPPORTED_SESSION_SCHEMA");
            return;
        }
        for session in store.sessions {
            let id = nonempty(&session.id, "invalid");
            for index in 0..session.context_policy.selected_refs.len() {
                self.items.push(item(
                    format!("evidencefs:context:{id}:{index}"),
                    MigrationEntityKind::EvidenceFs,
                    format!("{id}:{index}"),
                    MigrationAction::Skip,
                    Some("EVIDENCE_FS_UNSUPPORTED"),
                    None,
                ));
            }
            let thread_id = option_text(session.thread_id);
            let thread_path = option_text(session.thread_path);
            let compatible = match (&thread_id, &thread_path) {
                (Some(thread_id), Some(thread_path)) => {
                    rollout_compatible(Path::new(thread_path), thread_id)
                }
                _ => false,
            };
            let context_mode = session.context_policy.mode.trim().to_string();
            let context_reselection_required =
                context_mode == "selected" && !session.context_policy.selected_refs.is_empty();
            let quickstart_id = self
                .workspace_metadata
                .get(session.workspace_id.trim())
                .and_then(|metadata| {
                    (session.entry_point.as_deref() == Some("quickstart")
                        || metadata.entry_point.as_deref() == Some("quickstart"))
                    .then(|| metadata.skill_id.clone())
                    .flatten()
                });
            let action = if compatible && !context_reselection_required {
                MigrationAction::Migrate
            } else {
                MigrationAction::Fallback
            };
            let reason = match (compatible, context_reselection_required) {
                (true, false) => None,
                (true, true) => Some("EVIDENCE_CONTEXT_RESELECT_REQUIRED"),
                (false, true) => Some("THREAD_FALLBACK_AND_CONTEXT_RESELECT_REQUIRED"),
                (false, false) => Some("THREAD_ROLLOUT_FALLBACK_REQUIRED"),
            };
            self.items.push(item(
                format!("session:{id}"),
                MigrationEntityKind::Session,
                id.clone(),
                action,
                reason,
                Some(MigrationPayload::Session(PlannedSession {
                    source_id: id,
                    name: nonempty(&session.name, "旧对话"),
                    source_project_id: option_text(session.workspace_id),
                    source_task_id: option_text(session.placement_task_id),
                    thread_id,
                    thread_path,
                    resume_compatible: compatible,
                    legacy_messages: session.messages,
                    context_mode: if context_mode == "workspace_all" || context_mode == "selected" {
                        context_mode
                    } else {
                        "workspace_all".to_string()
                    },
                    context_reselection_required,
                    entry_point: option_text(session.entry_point),
                    quickstart_id,
                    created_at: option_text(session.created_at),
                    updated_at: option_text(session.updated_at),
                })),
            ));
        }
    }

    fn analyze_settings(&mut self) {
        let Some(settings) = source_value(self.source.read_settings(), &mut self.items, "settings")
        else {
            return;
        };
        let Some(settings) = settings.as_object() else {
            self.error_source("settings", "INVALID_SETTINGS_SHAPE");
            return;
        };
        for (key, value) in settings {
            if credential_key(key) {
                self.items.push(item(
                    format!("setting:{key}"),
                    MigrationEntityKind::Setting,
                    key,
                    MigrationAction::Skip,
                    Some("CREDENTIALS_MANAGED_BY_SERVER"),
                    None,
                ));
            } else if key == "theme" && value.as_str().is_some_and(valid_theme) {
                self.items.push(item(
                    "setting:theme",
                    MigrationEntityKind::Setting,
                    "theme",
                    MigrationAction::Migrate,
                    None,
                    Some(MigrationPayload::Setting(PlannedSetting {
                        key: "theme".to_string(),
                        value: value.as_str().unwrap_or_default().to_string(),
                    })),
                ));
            }
        }
    }

    fn analyze_evidence_store(&mut self) {
        if self.source.has_evidence_store() {
            self.items.push(item(
                "evidencefs:store",
                MigrationEntityKind::EvidenceFs,
                "store",
                MigrationAction::Skip,
                Some("EVIDENCE_FS_UNSUPPORTED"),
                None,
            ));
        }
    }

    fn error_source(&mut self, source_id: &'static str, reason: &'static str) {
        self.items
            .retain(|item| item.import_key != format!("source:{source_id}"));
        self.items.push(item(
            format!("source:{source_id}"),
            MigrationEntityKind::Source,
            source_id,
            MigrationAction::Error,
            Some(reason),
            None,
        ));
    }
}

fn source_value<T>(
    source: SourceRead<T>,
    items: &mut Vec<MigrationPlanItem>,
    source_id: &'static str,
) -> Option<T> {
    match source {
        SourceRead::Value(value) => Some(value),
        SourceRead::Missing => {
            items.push(item(
                format!("source:{source_id}"),
                MigrationEntityKind::Source,
                source_id,
                MigrationAction::Skip,
                Some("SOURCE_NOT_FOUND"),
                None,
            ));
            None
        }
        SourceRead::Unreadable => {
            items.push(item(
                format!("source:{source_id}"),
                MigrationEntityKind::Source,
                source_id,
                MigrationAction::Error,
                Some("SOURCE_READ_FAILED"),
                None,
            ));
            None
        }
        SourceRead::Corrupt => {
            items.push(item(
                format!("source:{source_id}"),
                MigrationEntityKind::Source,
                source_id,
                MigrationAction::Error,
                Some("CORRUPT_JSON"),
                None,
            ));
            None
        }
    }
}

fn item(
    import_key: impl Into<String>,
    entity_kind: MigrationEntityKind,
    source_id: impl Into<String>,
    action: MigrationAction,
    reason_code: Option<&str>,
    payload: Option<MigrationPayload>,
) -> MigrationPlanItem {
    MigrationPlanItem {
        import_key: import_key.into(),
        entity_kind,
        source_id: source_id.into(),
        action,
        reason_code: reason_code.map(str::to_string),
        payload,
    }
}

fn nonempty(value: &str, fallback: &str) -> String {
    let value = value.trim();
    if value.is_empty() { fallback } else { value }.to_string()
}

fn option_text(value: impl Into<Option<String>>) -> Option<String> {
    value.into().and_then(|value| {
        let value = value.trim().to_string();
        (!value.is_empty()).then_some(value)
    })
}

fn credential_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    key.ends_with("_api_key") || key.ends_with("_token") || key.contains("secret")
}

fn valid_theme(value: &str) -> bool {
    matches!(
        value,
        "professional" | "warm" | "clear" | "night" | "balancedTech" | "classic"
    )
}
