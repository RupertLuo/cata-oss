use std::path::PathBuf;

use clap::Parser;
use clap::Subcommand;

#[derive(Debug, Parser)]
#[command(
    name = "catalyst-app-server",
    version,
    args_conflicts_with_subcommands = true,
    subcommand_negates_reqs = true
)]
pub struct Cli {
    #[command(subcommand)]
    schema: Option<SchemaCommand>,

    #[arg(long, value_parser = absolute_path)]
    private_skills_release: Option<PathBuf>,

    #[cfg(debug_assertions)]
    #[arg(long, value_parser = absolute_path)]
    private_skills_development_envelope: Option<PathBuf>,

    #[cfg(debug_assertions)]
    #[arg(long, value_parser = absolute_path)]
    private_skills_source: Option<PathBuf>,

    #[cfg(debug_assertions)]
    #[arg(long, value_parser = absolute_path)]
    prewarm_source_cache: Option<PathBuf>,

    #[command(flatten)]
    serve: codex_app_server::AppServerServeArgs,
}

#[derive(Debug, Subcommand)]
enum SchemaCommand {
    GenerateTs {
        #[arg(long)]
        out: PathBuf,
    },
    GenerateJsonSchema {
        #[arg(long)]
        out: PathBuf,
    },
    /// Internal debugging helpers for the desktop runtime.
    Debug(DebugArgs),
}

#[derive(Debug, Parser)]
pub struct DebugArgs {
    #[command(subcommand)]
    command: DebugSubcommand,
}

#[derive(Debug, Subcommand)]
enum DebugSubcommand {
    /// Render the model-visible prompt the desktop would send, as JSON.
    #[clap(alias = "prompt")]
    PromptInput(DebugPromptInputArgs),
}

#[derive(Debug, Parser)]
pub struct DebugPromptInputArgs {
    /// Optional user prompt to append after session context.
    #[arg(value_name = "PROMPT")]
    prompt: Option<String>,

    /// Optional image(s) to attach to the user prompt.
    #[arg(long = "image", short = 'i', value_name = "FILE", value_delimiter = ',', num_args = 1..)]
    images: Vec<PathBuf>,

    /// Working root the turn should run in.
    #[arg(long = "cd", short = 'C', value_name = "DIR")]
    cwd: Option<PathBuf>,

    /// Desktop workspace database the runtime is assembled around (projects,
    /// placements, artifacts). Defaults to `$CODEX_HOME/desktop-workspace.sqlite3`.
    #[arg(long = "workspace-db", value_name = "FILE")]
    workspace_db: Option<PathBuf>,

    /// Load private Skills straight from a source tree, exactly like the dev
    /// `--private-skills-source` serve flag: no packing, signing or login. Without it the
    /// private catalog is empty and the dump shows no private Skills at all.
    #[cfg(debug_assertions)]
    #[arg(long = "private-skills-source", value_name = "DIR", value_parser = absolute_path)]
    private_skills_source: Option<PathBuf>,

    /// Print only the `input` array, omitting the `instructions` field.
    #[arg(long = "input-only", default_value_t = false)]
    input_only: bool,
}

impl DebugPromptInputArgs {
    fn into_runner_args(
        self,
        config_overrides: Vec<String>,
    ) -> crate::debug_prompt::DebugPromptInputArgs {
        crate::debug_prompt::DebugPromptInputArgs {
            prompt: self.prompt,
            images: self.images,
            config_overrides,
            cwd: self.cwd,
            workspace_db: self.workspace_db,
            #[cfg(debug_assertions)]
            private_skills_source: self.private_skills_source,
            input_only: self.input_only,
        }
    }
}

#[derive(Debug)]
pub enum Command {
    Serve {
        native: Box<codex_app_server::AppServerServeArgs>,
        private_skills_release: Option<PathBuf>,
        #[cfg(debug_assertions)]
        private_skills_development_envelope: Option<PathBuf>,
        #[cfg(debug_assertions)]
        private_skills_source: Option<PathBuf>,
        #[cfg(debug_assertions)]
        prewarm_source_cache: Option<PathBuf>,
    },
    GenerateTs {
        out: PathBuf,
    },
    GenerateJsonSchema {
        out: PathBuf,
    },
    DebugPromptInput {
        args: Box<crate::debug_prompt::DebugPromptInputArgs>,
    },
}

impl Cli {
    pub fn command(self) -> Command {
        match self.schema {
            Some(SchemaCommand::GenerateTs { out }) => Command::GenerateTs { out },
            Some(SchemaCommand::GenerateJsonSchema { out }) => Command::GenerateJsonSchema { out },
            Some(SchemaCommand::Debug(debug)) => match debug.command {
                // `-c` is a global flag owned by the serve args, so clap parks
                // subcommand-side overrides there.
                DebugSubcommand::PromptInput(args) => Command::DebugPromptInput {
                    args: Box::new(
                        args.into_runner_args(self.serve.raw_config_overrides().to_vec()),
                    ),
                },
            },
            None => Command::Serve {
                native: Box::new(self.serve),
                private_skills_release: self.private_skills_release,
                #[cfg(debug_assertions)]
                private_skills_development_envelope: self.private_skills_development_envelope,
                #[cfg(debug_assertions)]
                private_skills_source: self.private_skills_source,
                #[cfg(debug_assertions)]
                prewarm_source_cache: self.prewarm_source_cache,
            },
        }
    }
}

fn absolute_path(value: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(value);
    if path.is_absolute() {
        Ok(path)
    } else {
        Err("private Skill release path must be absolute".to_string())
    }
}

#[cfg(test)]
mod tests {
    use clap::Parser;

    use super::Cli;
    use super::Command;

    #[test]
    fn bare_listen_flags_select_native_serve() {
        let cli = Cli::try_parse_from(["catalyst-app-server", "--listen", "ws://127.0.0.1:4500"])
            .unwrap();

        assert!(matches!(cli.command(), Command::Serve { .. }));
    }

    #[test]
    fn parses_schema_generation_commands() {
        let cli = Cli::try_parse_from([
            "catalyst-app-server",
            "generate-json-schema",
            "--out",
            "/tmp/schema",
        ])
        .unwrap();

        assert!(matches!(cli.command(), Command::GenerateJsonSchema { .. }));
    }

    #[test]
    fn parses_debug_prompt_input_with_the_global_config_flag() {
        for command in ["prompt-input", "prompt"] {
            let cli = Cli::try_parse_from([
                "catalyst-app-server",
                "debug",
                command,
                "-c",
                "skills.include_instructions=false",
                "-C",
                "D:/workspace",
                "梳理这家公司",
            ])
            .unwrap();

            let Command::DebugPromptInput { args } = cli.command() else {
                panic!("expected the debug prompt dump for `{command}`");
            };
            assert_eq!(args.prompt.as_deref(), Some("梳理这家公司"));
            assert_eq!(
                args.config_overrides,
                vec!["skills.include_instructions=false".to_string()]
            );
            assert_eq!(
                args.cwd.as_deref(),
                Some(std::path::Path::new("D:/workspace"))
            );
            assert!(!args.input_only);
            assert!(args.workspace_db.is_none());
        }
    }

    #[test]
    fn parses_an_absolute_private_skill_release_for_serve() {
        let release = std::env::current_dir()
            .unwrap()
            .join("signed-skill-release");
        let cli = Cli::try_parse_from([
            std::ffi::OsString::from("catalyst-app-server"),
            std::ffi::OsString::from("--private-skills-release"),
            release.clone().into_os_string(),
        ])
        .unwrap();

        assert!(matches!(
            cli.command(),
            Command::Serve {
                private_skills_release: Some(path),
                ..
            } if path == release
        ));
    }

    #[test]
    fn rejects_a_relative_private_skill_release() {
        let error = Cli::try_parse_from([
            "catalyst-app-server",
            "--private-skills-release",
            "relative-release",
        ])
        .unwrap_err();

        assert!(error.to_string().contains("absolute"));
    }

    #[cfg(debug_assertions)]
    #[test]
    fn parses_an_absolute_development_private_skill_authorization() {
        let release = std::env::current_dir().unwrap().join("development-release");
        let authorization = std::env::current_dir()
            .unwrap()
            .join("development-authorization.json");
        let cli = Cli::try_parse_from([
            std::ffi::OsString::from("catalyst-app-server"),
            std::ffi::OsString::from("--private-skills-release"),
            release.clone().into_os_string(),
            std::ffi::OsString::from("--private-skills-development-envelope"),
            authorization.clone().into_os_string(),
        ])
        .unwrap();

        assert!(matches!(
            cli.command(),
            Command::Serve {
                private_skills_release: Some(path),
                private_skills_development_envelope: Some(envelope),
                ..
            } if path == release && envelope == authorization
        ));
    }
}
