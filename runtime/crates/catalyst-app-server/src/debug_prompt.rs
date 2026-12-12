//! `catalyst-app-server debug prompt-input`: dump the model-visible prompt the
//! desktop path would send for one turn, without contacting any provider.
//!
//! The CLI (`catalyst-codex debug prompt-input`) covers the TUI runtime. This
//! one builds the same [`crate::process_overrides`] the desktop serves with, so
//! the desktop-only thread activity extension
//! are registered too.

use std::path::PathBuf;
use std::sync::Arc;

use catalyst_runtime::config_overrides::catalyst_config_overrides;
use codex_arg0::Arg0DispatchPaths;
use codex_core::config::ConfigBuilder;
use codex_core::config::ConfigOverrides;
use codex_home::CodexHomeUserInstructionsProvider;
use codex_protocol::user_input::UserInput;
use codex_utils_cli::CliConfigOverrides;

use crate::process_overrides;

/// Workspace database the desktop keeps its projects and context selections in.
pub const DESKTOP_WORKSPACE_DB_FILE: &str = "desktop-workspace.sqlite3";

#[derive(Debug, Default)]
pub struct DebugPromptInputArgs {
    pub prompt: Option<String>,
    pub images: Vec<PathBuf>,
    pub config_overrides: Vec<String>,
    pub cwd: Option<PathBuf>,
    pub workspace_db: Option<PathBuf>,
    #[cfg(debug_assertions)]
    pub private_skills_source: Option<PathBuf>,
    pub input_only: bool,
}

pub fn default_workspace_db() -> anyhow::Result<PathBuf> {
    let codex_home = std::env::var_os("CODEX_HOME")
        .ok_or_else(|| anyhow::anyhow!("CODEX_HOME is not initialized"))?;
    Ok(PathBuf::from(codex_home).join(DESKTOP_WORKSPACE_DB_FILE))
}

pub async fn run_debug_prompt_input(
    args: DebugPromptInputArgs,
    arg0_paths: Arg0DispatchPaths,
) -> anyhow::Result<()> {
    // Mirror the dev serve path: a source tree loads through the same decrypt/authorize
    // chain with a deterministic local key, so private Skills show up without packing or
    // login. Without it `build_product_runtime` leaves the private catalog empty and the
    // dump silently omits every private Skill.
    #[cfg(debug_assertions)]
    let runtime = match args.private_skills_source {
        Some(source) => {
            catalyst_runtime::bootstrap::product_runtime::build_product_runtime_with_source_private_skills(source)?
        }
        None => catalyst_runtime::bootstrap::product_runtime::build_product_runtime()?,
    };
    #[cfg(not(debug_assertions))]
    let runtime = catalyst_runtime::bootstrap::product_runtime::build_product_runtime()?;
    let workspace_db = match args.workspace_db {
        Some(workspace_db) => workspace_db,
        None => default_workspace_db()?,
    };
    let overrides = process_overrides(&runtime, &workspace_db)?;
    let thread_options = overrides.thread_manager_options().clone();

    let mut raw_overrides = catalyst_config_overrides(&runtime.compact_model);
    raw_overrides.extend(args.config_overrides);
    let cli_kv_overrides = CliConfigOverrides { raw_overrides }
        .parse_overrides()
        .map_err(anyhow::Error::msg)?;
    let config = ConfigBuilder::default()
        .cli_overrides(cli_kv_overrides)
        .harness_overrides(ConfigOverrides {
            cwd: args.cwd,
            codex_self_exe: arg0_paths.codex_self_exe,
            codex_linux_sandbox_exe: arg0_paths.codex_linux_sandbox_exe,
            main_execve_wrapper_exe: arg0_paths.main_execve_wrapper_exe,
            ephemeral: Some(true),
            ..Default::default()
        })
        .build()
        .await?;

    let mut input = args
        .images
        .into_iter()
        .map(|path| UserInput::LocalImage { path, detail: None })
        .collect::<Vec<_>>();
    if let Some(prompt) = args.prompt {
        input.push(UserInput::Text {
            text: prompt.replace("\r\n", "\n").replace('\r', "\n"),
            text_elements: Vec::new(),
        });
    }

    let user_instructions_provider = Arc::new(CodexHomeUserInstructionsProvider::new(
        config.codex_home.clone(),
    ));
    let snapshot = codex_core::build_prompt_snapshot_with_runtime_options(
        config,
        input,
        /*state_db*/ None,
        user_instructions_provider,
        thread_options,
    )
    .await?;
    let rendered = if args.input_only {
        serde_json::to_string_pretty(&snapshot.input)?
    } else {
        serde_json::to_string_pretty(&snapshot)?
    };
    println!("{rendered}");

    Ok(())
}
