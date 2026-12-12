#![recursion_limit = "256"]

use catalyst_codex::auth_tui::DialoguerAuthPrompter;
use catalyst_codex::auth_tui::ensure_product_session;
use catalyst_codex::catalyst_home::initialize_codex_home;
use catalyst_codex::config_overrides::catalyst_config_overrides;
use clap::Parser;
use codex_arg0::Arg0DispatchPaths;
use codex_arg0::arg0_dispatch_or_else;
use codex_config::LoaderOverrides;
use codex_core::config::ConfigBuilder;
use codex_core::config::ConfigOverrides;
use codex_core::config::find_codex_home;
use codex_core::config::resolve_profile_v2_config_path;
use codex_home::CodexHomeUserInstructionsProvider;
use codex_protocol::protocol::AskForApproval;
use codex_protocol::user_input::UserInput;
use codex_tui::Cli;
use codex_tui::ExitReason;
use codex_tui::ThreadManagerRuntimeOptions;
use codex_tui::TuiRuntimeOptions;
use codex_tui::run_main_with_runtime_options;
use codex_utils_cli::CliConfigOverrides;
use codex_utils_cli::ProfileV2Name;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use supports_color::Stream;

#[derive(Parser, Debug)]
#[command(name = "catalyst-codex", version)]
struct TopCli {
    #[clap(flatten)]
    config_overrides: CliConfigOverrides,

    #[clap(flatten)]
    inner: Cli,

    #[clap(subcommand)]
    subcommand: Option<TopSubcommand>,
}

#[derive(Debug, clap::Subcommand)]
enum TopSubcommand {
    /// Internal debugging helpers for the Catalyst runtime.
    Debug(DebugCommand),
}

#[derive(Debug, Parser)]
struct DebugCommand {
    #[command(subcommand)]
    subcommand: DebugSubcommand,
}

#[derive(Debug, clap::Subcommand)]
enum DebugSubcommand {
    /// Render the model-visible prompt input list as JSON.
    #[clap(alias = "prompt")]
    PromptInput(DebugPromptInputCommand),
}

#[derive(Debug, Parser)]
struct DebugPromptInputCommand {
    /// Optional user prompt to append after session context.
    #[arg(value_name = "PROMPT")]
    prompt: Option<String>,

    /// Optional image(s) to attach to the user prompt.
    #[arg(long = "image", short = 'i', value_name = "FILE", value_delimiter = ',', num_args = 1..)]
    images: Vec<PathBuf>,

    /// Print only the `input` array, matching `codex debug prompt-input`.
    #[arg(long = "input-only", default_value_t = false)]
    input_only: bool,
}

fn loader_overrides_for_profile(
    profile_v2: Option<&ProfileV2Name>,
) -> anyhow::Result<LoaderOverrides> {
    match profile_v2 {
        Some(profile_v2) => {
            let codex_home = find_codex_home()?;
            Ok(LoaderOverrides {
                user_config_path: Some(resolve_profile_v2_config_path(&codex_home, profile_v2)),
                user_config_profile: Some(profile_v2.clone()),
                ..Default::default()
            })
        }
        None => Ok(LoaderOverrides::default()),
    }
}

/// Dump the model-visible prompt input the Catalyst CLI would send for one turn.
///
/// The dump is built with the same `ThreadManagerRuntimeOptions` the TUI uses,
/// so the Catalyst base instructions, model catalog and runtime extensions are
/// all in play. Nothing is sent to a provider.
async fn run_debug_prompt_input_command(
    cmd: DebugPromptInputCommand,
    interactive: Cli,
    arg0_paths: Arg0DispatchPaths,
    thread_options: ThreadManagerRuntimeOptions,
) -> anyhow::Result<()> {
    let loader_overrides = loader_overrides_for_profile(interactive.config_profile_v2.as_ref())?;
    let cli_kv_overrides = interactive
        .config_overrides
        .parse_overrides()
        .map_err(anyhow::Error::msg)?;
    let web_search = interactive.web_search;
    let shared = interactive.shared.into_inner();

    let approval_policy = if shared.dangerously_bypass_approvals_and_sandbox {
        Some(AskForApproval::Never)
    } else {
        interactive.approval_policy.map(Into::into)
    };
    let sandbox_mode = if shared.dangerously_bypass_approvals_and_sandbox {
        Some(codex_protocol::config_types::SandboxMode::DangerFullAccess)
    } else {
        shared.sandbox_mode.map(Into::into)
    };
    let mut cli_kv_overrides = cli_kv_overrides;
    if web_search {
        cli_kv_overrides.push((
            "web_search".to_string(),
            toml::Value::String("live".to_string()),
        ));
    }
    let overrides = ConfigOverrides {
        model: shared.model,
        approval_policy,
        sandbox_mode,
        cwd: shared.cwd,
        codex_self_exe: arg0_paths.codex_self_exe,
        codex_linux_sandbox_exe: arg0_paths.codex_linux_sandbox_exe,
        main_execve_wrapper_exe: arg0_paths.main_execve_wrapper_exe,
        ephemeral: Some(true),
        bypass_hook_trust: shared.bypass_hook_trust.then_some(true),
        additional_writable_roots: shared.add_dir,
        ..Default::default()
    };
    let config = ConfigBuilder::default()
        .cli_overrides(cli_kv_overrides)
        .harness_overrides(overrides)
        .loader_overrides(loader_overrides)
        .build()
        .await?;

    let mut input = shared
        .images
        .into_iter()
        .chain(cmd.images)
        .map(|path| UserInput::LocalImage { path, detail: None })
        .collect::<Vec<_>>();
    if let Some(prompt) = cmd.prompt.or(interactive.prompt) {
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
    // `instructions` carries the Catalyst base instructions; it is a sibling of
    // `input` in the provider request, not one of its items.
    let rendered = if cmd.input_only {
        serde_json::to_string_pretty(&snapshot.input)?
    } else {
        serde_json::to_string_pretty(&snapshot)?
    };
    println!("{rendered}");

    Ok(())
}

fn catalyst_thread_options(
    runtime: &catalyst_codex::runtime::ProductRuntime,
) -> ThreadManagerRuntimeOptions {
    let mut thread_options = ThreadManagerRuntimeOptions::default()
        .with_required_base_instructions(runtime.base_instructions.to_string())
        .with_http_transport(runtime.http_transport.clone())
        .with_skill_provider(runtime.private_skill_source.clone())
        .with_runtime_extension(runtime.private_skills_extension.clone())
        .with_runtime_extension(runtime.search_extension.clone());
    for (model, policy) in runtime.model_runtime_policies.clone() {
        thread_options = thread_options.with_model_runtime_policy(model, policy);
    }
    if let Some(catalog) = runtime.catalog.clone() {
        thread_options = thread_options.with_model_catalog(catalog);
    }
    thread_options
}

fn main() -> anyhow::Result<()> {
    initialize_codex_home()?;
    arg0_dispatch_or_else(|arg0_paths: Arg0DispatchPaths| async move {
        let top_cli = TopCli::parse();
        let mut inner = top_cli.inner;
        inner
            .config_overrides
            .raw_overrides
            .splice(0..0, top_cli.config_overrides.raw_overrides);

        let product_runtime = catalyst_codex::runtime::build_product_runtime()?;
        let thread_options = catalyst_thread_options(&product_runtime);
        let mut runtime_options = TuiRuntimeOptions::default();

        if product_runtime.catalog.is_some() {
            runtime_options = runtime_options.with_model_runtime(Arc::new(
                catalyst_codex::tui_model_runtime::CatalystTuiModelRuntime::new(
                    product_runtime.registry.clone(),
                    product_runtime.control_service.clone(),
                ),
            ));
            inner
                .config_overrides
                .raw_overrides
                .extend(catalyst_config_overrides(&product_runtime.compact_model));
        }

        // The prompt dump never reaches a provider, so it deliberately runs
        // before the product session check: inspecting the prompt should not
        // require a Catalyst login.
        if let Some(TopSubcommand::Debug(debug_command)) = top_cli.subcommand {
            let DebugSubcommand::PromptInput(cmd) = debug_command.subcommand;
            return run_debug_prompt_input_command(cmd, inner, arg0_paths, thread_options).await;
        }

        let mut auth_prompter = DialoguerAuthPrompter;
        ensure_product_session(product_runtime.auth_client.as_ref(), &mut auth_prompter).await?;
        runtime_options = runtime_options.with_thread_manager_options(thread_options);
        let exit_info = run_main_with_runtime_options(
            inner,
            arg0_paths,
            LoaderOverrides::default(),
            /*explicit_remote_endpoint*/ None,
            runtime_options,
        )
        .await?;

        let is_fatal = match &exit_info.exit_reason {
            ExitReason::Fatal(message) => {
                eprintln!("ERROR: {message}");
                true
            }
            ExitReason::UserRequested
            | ExitReason::Archived(_)
            | ExitReason::TurnInterrupted
            | ExitReason::ThreadRemoved => false,
        };
        let color_enabled = supports_color::on(Stream::Stdout).is_some();
        for line in exit_info.format_exit_messages(color_enabled) {
            println!("{line}");
        }
        if is_fatal {
            std::io::stdout().flush()?;
            std::process::exit(1);
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::DebugSubcommand;
    use super::TopCli;
    use super::TopSubcommand;
    use clap::Parser;

    #[cfg(feature = "test-support")]
    #[test]
    fn catalyst_tui_assembly_preserves_runtime_extensions_and_optional_catalog() {
        use codex_core::config::Config;
        use codex_extension_api::RuntimeExtension;
        use std::sync::Arc;

        let mut runtime = catalyst_codex::test_support::test_product_runtime();
        let options = super::catalyst_thread_options(&runtime);
        assert!(options.has_http_transport_override());
        assert!(options.has_model_catalog_override());
        assert_eq!(
            options.required_base_instructions(),
            Some(runtime.base_instructions)
        );
        assert_eq!(options.skill_provider_sources().len(), 1);
        assert!(options.title_generator().is_none());
        let expected: Vec<Arc<dyn RuntimeExtension<Config>>> =
            vec![runtime.private_skills_extension.clone()];
        assert_eq!(options.runtime_extensions().len(), expected.len());
        for (actual, expected) in options.runtime_extensions().iter().zip(&expected) {
            assert!(Arc::ptr_eq(actual, expected));
        }
        runtime.runtime.catalog = None;
        let without_catalog = super::catalyst_thread_options(&runtime);
        assert!(!without_catalog.has_model_catalog_override());
        assert!(without_catalog.has_http_transport_override());
        assert_eq!(without_catalog.runtime_extensions().len(), expected.len());
    }

    #[test]
    fn bare_invocation_still_starts_the_tui_with_a_prompt() {
        let cli = TopCli::parse_from(["catalyst-codex", "写一份行研"]);
        assert!(cli.subcommand.is_none());
        assert_eq!(cli.inner.prompt.as_deref(), Some("写一份行研"));
    }

    #[test]
    fn debug_prompt_input_parses_with_shared_options_and_alias() {
        for command in ["prompt-input", "prompt"] {
            let cli = TopCli::parse_from([
                "catalyst-codex",
                "-c",
                "model=\"qwen/qwen3.8-max\"",
                "-C",
                "D:/workspace",
                "debug",
                command,
                "梳理这家公司",
                "-i",
                "deck.png",
            ]);
            let Some(TopSubcommand::Debug(debug_command)) = cli.subcommand else {
                panic!("expected the debug subcommand for `{command}`");
            };
            let DebugSubcommand::PromptInput(prompt_input) = debug_command.subcommand;
            assert_eq!(prompt_input.prompt.as_deref(), Some("梳理这家公司"));
            assert_eq!(prompt_input.images.len(), 1);
            assert!(!prompt_input.input_only);
            assert_eq!(
                cli.config_overrides.raw_overrides,
                vec!["model=\"qwen/qwen3.8-max\"".to_string()]
            );
            assert_eq!(
                cli.inner.shared.cwd.as_deref(),
                Some(std::path::Path::new("D:/workspace"))
            );
        }
    }
}
