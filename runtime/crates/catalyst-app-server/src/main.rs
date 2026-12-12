#![recursion_limit = "256"]

use catalyst_app_server::ExportKind;
use catalyst_app_server::cli::Cli;
use catalyst_app_server::cli::Command;
use catalyst_app_server::debug_prompt::run_debug_prompt_input;
use catalyst_app_server::export_all;
use catalyst_app_server::process_overrides;
use catalyst_runtime::catalyst_home::initialize_codex_home;
use catalyst_runtime::config_overrides::catalyst_config_overrides;
use clap::Parser;
use codex_app_server::run_app_server_serve;
use codex_app_server::take_remote_control_disabled_env;
use codex_arg0::Arg0DispatchPaths;
use codex_arg0::arg0_dispatch_or_else;
use codex_exec_server::CODEX_FS_HELPER_ARG1;

fn run_as_fs_helper_if_asked() {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == CODEX_FS_HELPER_ARG1)
    {
        codex_exec_server::run_fs_helper_main();
    }
}

fn main() -> anyhow::Result<()> {
    run_as_fs_helper_if_asked();
    initialize_codex_home()?;
    let command = Cli::parse().command();

    match command {
        Command::Serve {
            native,
            private_skills_release: _,
            #[cfg(debug_assertions)]
            private_skills_development_envelope: _,
            #[cfg(debug_assertions)]
            private_skills_source,
            #[cfg(debug_assertions)]
            prewarm_source_cache,
        } => {
            #[cfg(debug_assertions)]
            if prewarm_source_cache.is_some() {
                eprintln!("Plaintext open-source skills need no prewarm packing.");
                return Ok(());
            }
            let mut serve = *native;
            let remote_control_disabled = take_remote_control_disabled_env();
            arg0_dispatch_or_else(move |arg0_paths: Arg0DispatchPaths| async move {
                #[cfg(debug_assertions)]
                let skills_dir = private_skills_source.or_else(|| {
                    std::env::var_os("CATALYST_BUILTIN_SKILLS_DIR")
                        .or_else(|| std::env::var_os("CATALYST_PRIVATE_SKILLS_SOURCE"))
                        .map(std::path::PathBuf::from)
                });
                #[cfg(not(debug_assertions))]
                let skills_dir = std::env::var_os("CATALYST_BUILTIN_SKILLS_DIR")
                    .or_else(|| std::env::var_os("CATALYST_PRIVATE_SKILLS_SOURCE"))
                    .map(std::path::PathBuf::from);

                install_public_skills_from_runtime();

                let runtime =
                    catalyst_runtime::bootstrap::product_runtime::build_product_runtime_with_plaintext_skills(
                        skills_dir,
                    )?;
                serve.prepend_config_overrides(catalyst_config_overrides(&runtime.compact_model));
                let codex_home = std::env::var_os("CODEX_HOME")
                    .ok_or_else(|| anyhow::anyhow!("CODEX_HOME is not initialized"))?;
                let workspace_path =
                    std::path::PathBuf::from(codex_home).join("desktop-workspace.sqlite3");
                let overrides = process_overrides(&runtime, workspace_path)?;
                run_app_server_serve(serve, arg0_paths, remote_control_disabled, overrides).await
            })
        }
        Command::GenerateTs { out } => export_all(&out, ExportKind::TypeScript),
        Command::GenerateJsonSchema { out } => export_all(&out, ExportKind::JsonSchema),
        Command::DebugPromptInput { args } => {
            arg0_dispatch_or_else(move |arg0_paths: Arg0DispatchPaths| async move {
                run_debug_prompt_input(*args, arg0_paths).await
            })
        }
    }
}

fn install_public_skills_from_runtime() {
    let Some(codex_home) = std::env::var_os("CODEX_HOME") else {
        return;
    };
    let Some(source) = std::env::current_exe()
        .ok()
        .as_deref()
        .and_then(catalyst_runtime::public_skills::public_skills_source)
    else {
        return;
    };
    if let Err(error) = catalyst_runtime::public_skills::install_public_skills(
        std::path::Path::new(&codex_home),
        &source,
        env!("CARGO_PKG_VERSION"),
    ) {
        eprintln!("Public Skill installation failed: {error}");
    }
}
