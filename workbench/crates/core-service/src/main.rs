use std::path::PathBuf;

use catalyst_release_runtime::{
    DesktopRuntimeInstallError, DesktopRuntimeInstallRequest, DesktopRuntimeLockError,
    DesktopRuntimeProgress, DevUpdateError, DevUpdateProgress, DevUpdateRequest,
    ProductionStageError, ProductionStageProgress, ProductionStageRequest, ReleaseInstallError,
    RuntimePlatform, RuntimeReleaseLock, SkillReleaseLock, validate_dev_trust_locks,
};
use clap::{Args, Parser, Subcommand, ValueEnum};

#[derive(Parser)]
#[command(name = "catalyst-core-service", version)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
#[allow(clippy::large_enum_variant)] // This one-shot CLI favors direct clap fields over indirection.
enum Command {
    InstallDesktopRuntime(InstallDesktopRuntime),
    PrepareDevRuntime(PrepareDevRuntime),
    StageProductionRuntime(StageProductionRuntime),
    Doctor {
        #[command(flatten)]
        runtime: RuntimeArgs,
        #[arg(long)]
        json: bool,
    },
    ConversationSmoke {
        #[command(flatten)]
        runtime: RuntimeArgs,
        #[arg(long)]
        expect_skill: String,
        #[arg(long)]
        json: bool,
    },
    Serve {
        #[command(flatten)]
        runtime: RuntimeArgs,
        #[arg(long)]
        settings_file: PathBuf,
        #[arg(long)]
        selected_channel_dir: PathBuf,
        #[arg(long)]
        conversation_workspace_root: PathBuf,
        #[arg(long)]
        ppt_pro_dir: PathBuf,
        #[arg(long)]
        selected_channel_server_url: String,
        #[arg(long)]
        selected_channel_rss_server_url: String,
        #[arg(long)]
        research_repository_dir: Option<PathBuf>,
        #[arg(long, value_parser = parse_absolute_path)]
        transfer_station_dir: PathBuf,
        #[arg(long = "origin", required = true)]
        origins: Vec<String>,
        #[arg(long)]
        shutdown_on_stdin_eof: bool,
        /// Renderer-facing transport: `stdio` (JSON-RPC brokered by the Electron
        /// main process, default) or `tcp` (loopback HTTP+WS, tests only).
        #[arg(long, value_enum, default_value_t = TransportArg::Stdio)]
        transport: TransportArg,
        #[arg(long, value_enum, default_value_t = ProductAccountAuthorityArg::Live)]
        product_account_authority: ProductAccountAuthorityArg,
    },
}

#[derive(Args)]
struct InstallDesktopRuntime {
    /// Native desktop platform whose fixed Runtime components are required.
    #[arg(long, value_enum)]
    platform: ProductionPlatform,
    /// Signed desktop Runtime component lock packaged with Catalyst.
    #[arg(long)]
    lock: PathBuf,
    /// Per-user content-addressed desktop Runtime cache.
    #[arg(long)]
    runtime_root: PathBuf,
    /// Print one machine-readable progress object per stdout line.
    #[arg(long)]
    json_lines: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum TransportArg {
    Tcp,
    Stdio,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum ProductAccountAuthorityArg {
    Live,
    #[cfg(feature = "mock-product-account")]
    Mock,
}

impl From<ProductAccountAuthorityArg> for catalyst_core_service::ProductAccountAuthorityMode {
    fn from(value: ProductAccountAuthorityArg) -> Self {
        match value {
            ProductAccountAuthorityArg::Live => Self::Live,
            #[cfg(feature = "mock-product-account")]
            ProductAccountAuthorityArg::Mock => Self::Mock,
        }
    }
}

fn parse_absolute_path(value: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(value);
    if path.is_absolute() {
        Ok(path)
    } else {
        Err("path must be absolute".to_owned())
    }
}

impl From<TransportArg> for catalyst_core_service::Transport {
    fn from(value: TransportArg) -> Self {
        match value {
            TransportArg::Tcp => Self::Tcp,
            TransportArg::Stdio => Self::Stdio,
        }
    }
}

#[derive(Args)]
struct StageProductionRuntime {
    /// Native platform to include in the production package.
    #[arg(long, value_enum)]
    platform: ProductionPlatform,
    /// Committed signed Runtime Release lock.
    #[arg(long)]
    runtime_lock: PathBuf,
    /// Committed signed private Skill Release lock.
    #[arg(long)]
    skill_lock: PathBuf,
    /// Content-addressed download and verification cache.
    #[arg(long)]
    runtime_cache: PathBuf,
    /// New directory that will receive the verified production Runtime.
    #[arg(long)]
    output: PathBuf,
    /// Print one machine-readable staging manifest on stdout.
    #[arg(long)]
    json: bool,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
enum ProductionPlatform {
    DarwinArm64,
    WindowsX64,
}

impl From<ProductionPlatform> for RuntimePlatform {
    fn from(platform: ProductionPlatform) -> Self {
        match platform {
            ProductionPlatform::DarwinArm64 => Self::DarwinArm64,
            ProductionPlatform::WindowsX64 => Self::WindowsX64,
        }
    }
}

#[derive(Args)]
struct PrepareDevRuntime {
    /// GitHub owner/repository containing Runtime and Skill prereleases.
    #[arg(long)]
    repository: String,
    /// GitHub-compatible API origin.
    #[arg(long, default_value = "https://api.github.com")]
    api_base: String,
    /// Committed signed Runtime Release trust lock.
    #[arg(long)]
    runtime_lock: PathBuf,
    /// Committed signed private Skill Release trust lock.
    #[arg(long)]
    skill_lock: PathBuf,
    /// Content-addressed development Runtime cache.
    #[arg(long)]
    runtime_cache: PathBuf,
    /// Exact draft release tag for explicit release testing.
    #[arg(long)]
    draft_tag: Option<String>,
    /// Print one machine-readable prepared Runtime object on stdout.
    #[arg(long)]
    json: bool,
}

#[derive(Args)]
struct RuntimeArgs {
    /// Join the desktop-owned Backend group; the desktop proves its final exit.
    #[cfg(unix)]
    #[arg(long)]
    runtime_in_host_process_group: bool,
    /// Local Agent Runtime override; must be paired with --provider-catalog and --private-skills-release.
    // Keep the released Codex CLI spelling while using the implementation-specific name internally.
    #[arg(long = "app-server")]
    codex_runtime: Option<PathBuf>,
    /// Local provider catalog override.
    #[arg(long, value_parser = parse_absolute_path)]
    provider_catalog: Option<PathBuf>,
    /// Local unpacked private Skill Release override.
    #[arg(long)]
    private_skills_release: Option<PathBuf>,
    /// Native process supervisor used to own the Agent Runtime process tree.
    #[arg(long, value_parser = parse_absolute_path)]
    process_supervisor: Option<PathBuf>,
    /// Signed Runtime Release lock used when no local override is supplied.
    #[arg(long, default_value = "runtime/runtime-release.lock.json")]
    runtime_lock: PathBuf,
    /// Signed private Skill Release lock used when no local override is supplied.
    #[arg(long, default_value = "runtime/skill-release.lock.json")]
    skill_lock: PathBuf,
    /// Content-addressed installation cache.
    #[arg(long, default_value = ".runtime/release-cache")]
    runtime_cache: PathBuf,
}

#[cfg(any(windows, test))]
const WINDOWS_PROCESS_SUPERVISOR_FILENAME: &str = "Catalyst Process Supervisor.exe";

#[cfg(any(windows, test))]
fn default_windows_process_supervisor(
    current_executable: &std::path::Path,
) -> Result<PathBuf, catalyst_core_service::RuntimeSelectionError> {
    let executable_dir = current_executable
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or(catalyst_core_service::RuntimeSelectionError::InvalidResolvedRuntime)?;
    [
        executable_dir.join(WINDOWS_PROCESS_SUPERVISOR_FILENAME),
        executable_dir
            .join("..")
            .join("..")
            .join("..")
            .join(WINDOWS_PROCESS_SUPERVISOR_FILENAME),
    ]
    .into_iter()
    .find_map(|candidate| {
        candidate
            .canonicalize()
            .ok()
            .filter(|canonical| canonical.is_file())
    })
    .ok_or(catalyst_core_service::RuntimeSelectionError::InvalidResolvedRuntime)
}

#[cfg(windows)]
fn resolve_process_supervisor_path(
    explicit: Option<PathBuf>,
) -> Result<Option<PathBuf>, catalyst_core_service::RuntimeSelectionError> {
    match explicit {
        Some(path) => Ok(Some(path)),
        None => std::env::current_exe()
            .map_err(|_| catalyst_core_service::RuntimeSelectionError::InvalidResolvedRuntime)
            .and_then(|executable| default_windows_process_supervisor(&executable))
            .map(Some),
    }
}

#[cfg(not(windows))]
fn resolve_process_supervisor_path(
    explicit: Option<PathBuf>,
) -> Result<Option<PathBuf>, catalyst_core_service::RuntimeSelectionError> {
    match explicit {
        Some(_) => Err(catalyst_core_service::RuntimeSelectionError::InvalidResolvedRuntime),
        None => Ok(None),
    }
}

impl RuntimeArgs {
    async fn resolve(
        self,
    ) -> Result<
        catalyst_codex_runtime_client::CodexRuntimeCommand,
        catalyst_core_service::RuntimeSelectionError,
    > {
        let process_supervisor = resolve_process_supervisor_path(self.process_supervisor)?;
        let command = catalyst_core_service::select_runtime(
            self.codex_runtime,
            self.provider_catalog,
            self.private_skills_release,
            self.runtime_lock,
            self.skill_lock,
            self.runtime_cache,
        )?
        .resolve()
        .await?;
        #[cfg(unix)]
        let command = if self.runtime_in_host_process_group {
            command.with_host_process_group()
        } else {
            command
        };
        let command = match (
            std::env::var_os("CATALYST_BROWSER_MCP_PATH"),
            std::env::var_os("CATALYST_NODE_PATH"),
        ) {
            (Some(script), Some(node)) => command
                .with_browser_mcp(node.into(), script.into())
                .map_err(|_| {
                    catalyst_core_service::RuntimeSelectionError::InvalidResolvedRuntime
                })?,
            (Some(_), None) => {
                return Err(catalyst_core_service::RuntimeSelectionError::InvalidResolvedRuntime);
            }
            (None, _) => command,
        };
        Ok(match process_supervisor {
            Some(executable) => command.with_process_supervisor(executable).map_err(|_| {
                catalyst_core_service::RuntimeSelectionError::InvalidResolvedRuntime
            })?,
            None => command,
        })
    }
}

/// Installs the `tracing` subscriber. Without one every `tracing` macro in the
/// workspace is a no-op, which is how the model-usage lines and the usage-drop
/// warnings came to write nothing at all.
///
/// Output goes to stderr because stdout carries the local API's stdio JSON-RPC
/// framing, and colour is off because the desktop strips control characters out
/// of the core's stderr before forwarding it.
fn install_tracing() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new(DEFAULT_LOG_FILTER));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .try_init();
}

/// Quiet by default except for this crate, which carries the per-call model usage
/// lines and the usage-drop warnings that billing is reconciled against.
const DEFAULT_LOG_FILTER: &str = "warn,catalyst_core_service=info";

#[tokio::main]
async fn main() {
    install_tracing();
    let Cli { command } = Cli::parse();
    match command {
        Command::InstallDesktopRuntime(args) => {
            if let Err(error) = run_install_desktop_runtime(args).await {
                eprintln!("{}", error.summary());
                std::process::exit(error.exit_code());
            }
        }
        Command::PrepareDevRuntime(args) => match run_prepare_dev_runtime(args).await {
            Ok(()) => {}
            Err(error) => {
                eprintln!("{}", error.summary());
                std::process::exit(error.exit_code());
            }
        },
        Command::StageProductionRuntime(args) => match run_stage_production_runtime(args).await {
            Ok(()) => {}
            Err(error) => {
                eprintln!("{}", error.summary());
                std::process::exit(error.exit_code());
            }
        },
        Command::Doctor { runtime, json } => {
            let codex_runtime = resolve_or_exit(runtime).await;
            match catalyst_core_service::run_doctor_command(codex_runtime).await {
                Ok(report) => {
                    if json {
                        println!(
                            "{}",
                            serde_json::to_string(&report).expect("doctor report serializes")
                        );
                    } else {
                        println!(
                            "Catalyst runtime is ready (protocol {}).",
                            report.protocol_version()
                        );
                    }
                }
                Err(error) => {
                    eprintln!("{error}");
                    std::process::exit(error.exit_code());
                }
            }
        }
        Command::ConversationSmoke {
            runtime,
            expect_skill,
            json,
        } => match catalyst_core_service::run_conversation_smoke_command(
            resolve_or_exit(runtime).await,
            expect_skill,
        )
        .await
        {
            Ok(report) => {
                if json {
                    println!(
                        "{}",
                        serde_json::to_string(&report).expect("smoke report serializes")
                    );
                } else {
                    println!("Catalyst private Skill conversation gate passed.");
                }
            }
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(error.exit_code());
            }
        },
        Command::Serve {
            runtime,
            settings_file,
            selected_channel_dir,
            conversation_workspace_root,
            ppt_pro_dir,
            selected_channel_server_url,
            selected_channel_rss_server_url,
            research_repository_dir,
            transfer_station_dir,
            origins,
            shutdown_on_stdin_eof,
            transport,
            product_account_authority,
        } => {
            let research_repository_dir = research_repository_dir
                .unwrap_or_else(|| selected_channel_dir.with_file_name("research-repository"));
            let options = catalyst_core_service::ServeOptions {
                codex_runtime: resolve_or_exit(runtime).await,
                settings_file,
                selected_channel_dir,
                conversation_workspace_root,
                ppt_pro_dir,
                selected_channel_server_url,
                selected_channel_rss_server_url,
                research_repository_dir,
                transfer_station_dir,
                origins,
                shutdown_on_stdin_eof,
                transport: transport.into(),
                product_account_authority: product_account_authority.into(),
            };
            if let Err(error) = catalyst_core_service::run_serve(options).await {
                report_error_chain(&error);
                std::process::exit(error.exit_code());
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum DesktopRuntimeCliError {
    Configuration,
    Download,
    Integrity,
    Io,
    InsufficientSpace,
    Cancelled,
}

impl DesktopRuntimeCliError {
    const fn exit_code(self) -> i32 {
        match self {
            Self::Configuration => 30,
            Self::Download => 32,
            Self::Integrity => 33,
            Self::Io => 34,
            Self::InsufficientSpace => 35,
            Self::Cancelled => 36,
        }
    }

    const fn category(self) -> &'static str {
        match self {
            Self::Configuration => "configuration",
            Self::Download => "download",
            Self::Integrity => "integrity",
            Self::Io => "I/O",
            Self::InsufficientSpace => "insufficient disk space",
            Self::Cancelled => "cancelled",
        }
    }

    fn summary(self) -> String {
        format!("desktop Runtime installation failed ({})", self.category())
    }
}

impl From<DesktopRuntimeLockError> for DesktopRuntimeCliError {
    fn from(error: DesktopRuntimeLockError) -> Self {
        match error {
            DesktopRuntimeLockError::Io
            | DesktopRuntimeLockError::Invalid
            | DesktopRuntimeLockError::Inactive
            | DesktopRuntimeLockError::UnsupportedPlatform => Self::Configuration,
        }
    }
}

impl From<DesktopRuntimeInstallError> for DesktopRuntimeCliError {
    fn from(error: DesktopRuntimeInstallError) -> Self {
        match error {
            DesktopRuntimeInstallError::Download => Self::Download,
            DesktopRuntimeInstallError::Integrity
            | DesktopRuntimeInstallError::ArchiveUnsafe
            | DesktopRuntimeInstallError::ManifestInvalid => Self::Integrity,
            DesktopRuntimeInstallError::Io => Self::Io,
            DesktopRuntimeInstallError::InsufficientSpace => Self::InsufficientSpace,
        }
    }
}

async fn run_install_desktop_runtime(
    args: InstallDesktopRuntime,
) -> Result<(), DesktopRuntimeCliError> {
    let selection =
        catalyst_release_runtime::load_desktop_runtime_lock(&args.lock, args.platform.into())?;
    let json_lines = args.json_lines;
    let installation = catalyst_release_runtime::install_desktop_runtime_with_progress(
        DesktopRuntimeInstallRequest {
            selection,
            runtime_root: args.runtime_root,
        },
        move |event| print_desktop_runtime_progress(event, json_lines),
    );
    tokio::pin!(installation);
    tokio::select! {
        result = &mut installation => result.map(|_| ()).map_err(DesktopRuntimeCliError::from),
        signal = tokio::signal::ctrl_c() => {
            signal.map_err(|_| DesktopRuntimeCliError::Io)?;
            Err(DesktopRuntimeCliError::Cancelled)
        }
    }
}

fn print_desktop_runtime_progress(event: DesktopRuntimeProgress, json_lines: bool) {
    if json_lines {
        println!(
            "{}",
            serde_json::to_string(&event).expect("desktop Runtime progress serializes")
        );
        return;
    }
    match event {
        DesktopRuntimeProgress::Plan { .. } => {
            eprintln!("Preparing Catalyst Runtime components...");
        }
        DesktopRuntimeProgress::ComponentStarted { component } => {
            eprintln!("Preparing {}...", component.as_str());
        }
        DesktopRuntimeProgress::DownloadProgress {
            component,
            completed_bytes,
            total_bytes,
        } => {
            eprintln!(
                "Downloading {}: {completed_bytes}/{total_bytes} bytes",
                component.as_str()
            );
        }
        DesktopRuntimeProgress::ComponentReady { component, .. } => {
            eprintln!("{} is ready.", component.as_str());
        }
        DesktopRuntimeProgress::Completed { .. } => {
            eprintln!("Catalyst Runtime is ready.");
        }
        DesktopRuntimeProgress::Failed { code } => {
            eprintln!("Catalyst Runtime preparation failed ({code}).");
        }
    }
}

fn report_error_chain(error: &dyn std::error::Error) {
    eprintln!("{error}");
    let mut source = error.source();
    while let Some(cause) = source {
        eprintln!("caused by: {cause}");
        source = cause.source();
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ProductionStageCliError {
    Configuration(&'static str),
    #[allow(
        dead_code,
        reason = "reserved stable production staging authentication exit code"
    )]
    Authentication,
    Download,
    Integrity,
    Io,
    OutputExists,
    UnsupportedPlatform,
}

impl ProductionStageCliError {
    const fn exit_code(self) -> i32 {
        match self {
            Self::Configuration(_) => 30,
            Self::Authentication => 31,
            Self::Download => 32,
            Self::Integrity => 33,
            Self::Io => 34,
            Self::OutputExists => 35,
            Self::UnsupportedPlatform => 36,
        }
    }

    const fn category(self) -> &'static str {
        match self {
            Self::Configuration(detail) => detail,
            Self::Authentication => "authentication",
            Self::Download => "download",
            Self::Integrity => "integrity",
            Self::Io => "I/O",
            Self::OutputExists => "output exists",
            Self::UnsupportedPlatform => "unsupported platform",
        }
    }

    fn summary(self) -> String {
        format!("production Runtime staging failed ({})", self.category())
    }
}

impl From<ProductionStageError> for ProductionStageCliError {
    fn from(error: ProductionStageError) -> Self {
        match error {
            ProductionStageError::InvalidInput => {
                Self::Configuration("configuration: invalid input")
            }
            ProductionStageError::UnsafeOutput => {
                Self::Configuration("configuration: unsafe output")
            }
            ProductionStageError::OutputExists => Self::OutputExists,
            ProductionStageError::Io => Self::Io,
            ProductionStageError::Release(error) => match error {
                ReleaseInstallError::LockInvalid => {
                    Self::Configuration("configuration: invalid lock")
                }
                ReleaseInstallError::UnsupportedPlatform => Self::UnsupportedPlatform,
                ReleaseInstallError::Download => Self::Download,
                ReleaseInstallError::Integrity
                | ReleaseInstallError::SignatureInvalid
                | ReleaseInstallError::ManifestInvalid
                | ReleaseInstallError::Incompatible
                | ReleaseInstallError::ArchiveUnsafe => Self::Integrity,
                ReleaseInstallError::Io => Self::Io,
            },
        }
    }
}

async fn run_stage_production_runtime(
    args: StageProductionRuntime,
) -> Result<(), ProductionStageCliError> {
    let release_token = std::env::var("CATALYST_RELEASE_TOKEN")
        .ok()
        .filter(|value| !value.trim().is_empty());
    eprintln!("Checking locked production Runtime...");
    let request = ProductionStageRequest {
        runtime_lock_path: args.runtime_lock,
        skill_lock_path: args.skill_lock,
        platform: args.platform.into(),
        cache_root: args.runtime_cache,
        output_root: args.output,
        release_token,
    };
    let staged = catalyst_release_runtime::stage_production_runtime_with_progress(
        request,
        print_production_stage_progress,
    )
    .await
    .map_err(|error| {
        if std::env::var_os("CATALYST_DEBUG_STAGE_ERROR").is_some() {
            eprintln!("production Runtime staging detail: {error:?}");
        }
        ProductionStageCliError::from(error)
    })?;
    if args.json {
        let json =
            serde_json::to_string(&staged.manifest).map_err(|_| ProductionStageCliError::Io)?;
        println!("{json}");
    } else {
        eprintln!("Production Runtime staged successfully.");
    }
    Ok(())
}

fn print_production_stage_progress(event: ProductionStageProgress) {
    match event {
        ProductionStageProgress::Downloading {
            asset,
            received,
            total,
        } => eprintln!("Downloading {asset}: {received}/{total} bytes"),
        ProductionStageProgress::Verifying => eprintln!("Verifying locked release assets..."),
        ProductionStageProgress::Copying { component } => {
            eprintln!("Copying verified {component}...");
        }
        ProductionStageProgress::Publishing => eprintln!("Publishing production Runtime..."),
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PrepareCliError {
    Configuration,
    Authentication,
    Discovery,
    CandidateIntegrity,
    UnsupportedPlatform,
    Preparation,
    Request,
}

impl PrepareCliError {
    const fn exit_code(self) -> i32 {
        match self {
            Self::Configuration => 20,
            Self::Authentication => 21,
            Self::Discovery => 22,
            Self::CandidateIntegrity => 23,
            Self::UnsupportedPlatform => 24,
            Self::Preparation => 25,
            Self::Request => 26,
        }
    }

    const fn category(self) -> &'static str {
        match self {
            Self::Configuration => "configuration",
            Self::Authentication => "authentication",
            Self::Discovery => "release discovery",
            Self::CandidateIntegrity => "candidate integrity",
            Self::UnsupportedPlatform => "unsupported platform",
            Self::Preparation => "preparation",
            Self::Request => "request",
        }
    }

    fn summary(self) -> String {
        format!(
            "development Runtime preparation failed ({})",
            self.category()
        )
    }
}

impl From<DevUpdateError> for PrepareCliError {
    fn from(error: DevUpdateError) -> Self {
        match error {
            DevUpdateError::RequestInvalid => Self::Request,
            DevUpdateError::DiscoveryFailed => Self::Discovery,
            DevUpdateError::CandidateInvalid
            | DevUpdateError::CompatiblePairMissing
            | DevUpdateError::RollbackRejected => Self::CandidateIntegrity,
            DevUpdateError::UnsupportedPlatform => Self::UnsupportedPlatform,
            DevUpdateError::ActiveCacheInvalid | DevUpdateError::PreparationFailed => {
                Self::Preparation
            }
        }
    }
}

async fn run_prepare_dev_runtime(args: PrepareDevRuntime) -> Result<(), PrepareCliError> {
    let token = std::env::var("CATALYST_RELEASE_TOKEN")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .ok_or(PrepareCliError::Authentication)?;
    let runtime_trust: RuntimeReleaseLock = read_strict_json(&args.runtime_lock)?;
    let skill_trust: SkillReleaseLock = read_strict_json(&args.skill_lock)?;
    validate_dev_trust_locks(&runtime_trust, &skill_trust)
        .map_err(|_| PrepareCliError::Configuration)?;
    let platform = current_dev_platform()?;
    let request = DevUpdateRequest {
        repository: args.repository,
        api_base: args.api_base,
        token,
        draft_tag: args.draft_tag,
        platform,
        cache_root: args.runtime_cache,
        runtime_trust,
        skill_trust,
    };
    let prepared = catalyst_release_runtime::prepare_dev_runtime(request, print_dev_progress)
        .await
        .map_err(PrepareCliError::from)?;
    if args.json {
        let json = serde_json::to_string(&prepared).map_err(|_| PrepareCliError::Preparation)?;
        println!("{json}");
    }
    Ok(())
}

fn read_strict_json<T: serde::de::DeserializeOwned>(
    path: &std::path::Path,
) -> Result<T, PrepareCliError> {
    let bytes = std::fs::read(path).map_err(|_| PrepareCliError::Configuration)?;
    serde_json::from_slice(&bytes).map_err(|_| PrepareCliError::Configuration)
}

fn current_dev_platform() -> Result<RuntimePlatform, PrepareCliError> {
    match RuntimePlatform::current() {
        Ok(RuntimePlatform::WindowsX64) => Ok(RuntimePlatform::WindowsX64),
        Ok(RuntimePlatform::DarwinArm64) => Ok(RuntimePlatform::DarwinArm64),
        Ok(RuntimePlatform::DarwinX64) | Err(_) => Err(PrepareCliError::UnsupportedPlatform),
    }
}

fn print_dev_progress(event: DevUpdateProgress) {
    match event {
        DevUpdateProgress::Checking => eprintln!("checking development releases..."),
        DevUpdateProgress::Selected { runtime, skills } => {
            eprintln!("selected Runtime {runtime} and Skills {skills}");
        }
        DevUpdateProgress::Downloading {
            asset,
            received,
            total,
        } => eprintln!("downloading {asset}: {received}/{total}"),
        DevUpdateProgress::Verifying => eprintln!("verifying downloaded Runtime..."),
        DevUpdateProgress::Activating => eprintln!("activating development Runtime..."),
    }
}

async fn resolve_or_exit(
    runtime: RuntimeArgs,
) -> catalyst_codex_runtime_client::CodexRuntimeCommand {
    match runtime.resolve().await {
        Ok(command) => command,
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(error.exit_code());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_runtime_install_error_mapping_is_exhaustive_and_stable() {
        assert_eq!(DesktopRuntimeCliError::Configuration.exit_code(), 30);
        assert_eq!(DesktopRuntimeCliError::Download.exit_code(), 32);
        assert_eq!(DesktopRuntimeCliError::Integrity.exit_code(), 33);
        assert_eq!(DesktopRuntimeCliError::Io.exit_code(), 34);
        assert_eq!(DesktopRuntimeCliError::InsufficientSpace.exit_code(), 35);
        assert_eq!(DesktopRuntimeCliError::Cancelled.exit_code(), 36);
        assert_eq!(
            DesktopRuntimeCliError::from(DesktopRuntimeInstallError::InsufficientSpace),
            DesktopRuntimeCliError::InsufficientSpace
        );
        assert_eq!(
            DesktopRuntimeCliError::InsufficientSpace.summary(),
            "desktop Runtime installation failed (insufficient disk space)"
        );
    }

    #[test]
    fn preparation_error_mapping_is_stable() {
        assert_eq!(
            PrepareCliError::from(DevUpdateError::RequestInvalid),
            PrepareCliError::Request
        );
        assert_eq!(
            PrepareCliError::from(DevUpdateError::DiscoveryFailed),
            PrepareCliError::Discovery
        );
        assert_eq!(
            PrepareCliError::from(DevUpdateError::CandidateInvalid),
            PrepareCliError::CandidateIntegrity
        );
        assert_eq!(
            PrepareCliError::from(DevUpdateError::CompatiblePairMissing),
            PrepareCliError::CandidateIntegrity
        );
        assert_eq!(
            PrepareCliError::from(DevUpdateError::RollbackRejected),
            PrepareCliError::CandidateIntegrity
        );
        assert_eq!(
            PrepareCliError::from(DevUpdateError::UnsupportedPlatform),
            PrepareCliError::UnsupportedPlatform
        );
        assert_eq!(
            PrepareCliError::from(DevUpdateError::ActiveCacheInvalid),
            PrepareCliError::Preparation
        );
        assert_eq!(
            PrepareCliError::from(DevUpdateError::PreparationFailed),
            PrepareCliError::Preparation
        );
        assert_eq!(PrepareCliError::Configuration.exit_code(), 20);
        assert_eq!(PrepareCliError::Authentication.exit_code(), 21);
        assert_eq!(PrepareCliError::Discovery.exit_code(), 22);
        assert_eq!(PrepareCliError::CandidateIntegrity.exit_code(), 23);
        assert_eq!(PrepareCliError::UnsupportedPlatform.exit_code(), 24);
        assert_eq!(PrepareCliError::Preparation.exit_code(), 25);
        assert_eq!(PrepareCliError::Request.exit_code(), 26);
    }

    #[test]
    fn transfer_station_path_must_be_absolute() {
        let absolute = std::env::temp_dir().join("transfer-station-v1");
        assert!(parse_absolute_path(absolute.to_str().unwrap()).is_ok());
        assert!(parse_absolute_path("transfer-station-v1").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn runtime_host_process_group_requires_explicit_cli_opt_in() {
        let parsed = Cli::try_parse_from([
            "catalyst-core-service",
            "doctor",
            "--runtime-in-host-process-group",
        ])
        .unwrap();
        let Command::Doctor { runtime, .. } = parsed.command else {
            panic!("doctor command parses");
        };
        assert!(runtime.runtime_in_host_process_group);
        let parsed = Cli::try_parse_from(["catalyst-core-service", "doctor"]).unwrap();
        let Command::Doctor { runtime, .. } = parsed.command else {
            panic!("doctor command parses");
        };
        assert!(!runtime.runtime_in_host_process_group);
    }

    #[cfg(not(unix))]
    #[test]
    fn non_unix_rejects_runtime_host_process_group() {
        assert!(
            Cli::try_parse_from([
                "catalyst-core-service",
                "doctor",
                "--runtime-in-host-process-group",
            ])
            .is_err()
        );
    }

    #[test]
    fn runtime_process_supervisor_cli_requires_an_absolute_path() {
        let absolute = std::env::temp_dir().join("catalyst-process-supervisor");
        let parsed = Cli::try_parse_from([
            "catalyst-core-service",
            "doctor",
            "--app-server",
            "/runtime",
            "--private-skills-release",
            "/skills",
            "--process-supervisor",
            absolute.to_str().unwrap(),
        ])
        .expect("absolute supervisor path parses");
        let Command::Doctor { runtime, .. } = parsed.command else {
            panic!("doctor command parses");
        };
        assert_eq!(
            runtime.process_supervisor.as_deref(),
            Some(absolute.as_path())
        );

        let parsed_without_override = Cli::try_parse_from([
            "catalyst-core-service",
            "doctor",
            "--app-server",
            "/runtime",
            "--private-skills-release",
            "/skills",
        ])
        .expect("supervisor override remains optional");
        let Command::Doctor { runtime, .. } = parsed_without_override.command else {
            panic!("doctor command parses");
        };
        assert_eq!(runtime.process_supervisor, None);

        let parsed_smoke = Cli::try_parse_from([
            "catalyst-core-service",
            "conversation-smoke",
            "--app-server",
            "/runtime",
            "--private-skills-release",
            "/skills",
            "--expect-skill",
            "example-skill",
        ])
        .expect("conversation smoke keeps the supervisor override optional");
        let Command::ConversationSmoke { runtime, .. } = parsed_smoke.command else {
            panic!("conversation smoke command parses");
        };
        assert_eq!(runtime.process_supervisor, None);

        assert!(
            Cli::try_parse_from([
                "catalyst-core-service",
                "doctor",
                "--app-server",
                "/runtime",
                "--private-skills-release",
                "/skills",
                "--process-supervisor",
                "relative/process-supervisor",
            ])
            .is_err()
        );
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_rejects_an_explicit_process_supervisor() {
        let explicit = std::env::temp_dir().join("catalyst-process-supervisor");
        assert!(resolve_process_supervisor_path(Some(explicit)).is_err());
        assert_eq!(resolve_process_supervisor_path(None).unwrap(), None);
    }

    #[test]
    fn windows_process_supervisor_prefers_the_core_executable_sibling() {
        let app_root = tempfile::tempdir().unwrap();
        let core_dir = app_root
            .path()
            .join("resources")
            .join("catalyst")
            .join("bin");
        std::fs::create_dir_all(&core_dir).unwrap();
        let sibling = core_dir.join(WINDOWS_PROCESS_SUPERVISOR_FILENAME);
        std::fs::write(&sibling, b"sibling supervisor").unwrap();
        std::fs::write(
            app_root.path().join(WINDOWS_PROCESS_SUPERVISOR_FILENAME),
            b"packaged supervisor",
        )
        .unwrap();

        assert_eq!(
            default_windows_process_supervisor(&core_dir.join("catalyst-core-service.exe"))
                .unwrap(),
            sibling.canonicalize().unwrap()
        );
    }

    #[test]
    fn windows_process_supervisor_accepts_the_exact_packaged_app_root_candidate() {
        let app_root = tempfile::tempdir().unwrap();
        let core_dir = app_root
            .path()
            .join("resources")
            .join("catalyst")
            .join("bin");
        std::fs::create_dir_all(&core_dir).unwrap();
        let supervisor = app_root.path().join(WINDOWS_PROCESS_SUPERVISOR_FILENAME);
        std::fs::write(&supervisor, b"supervisor").unwrap();

        assert_eq!(
            default_windows_process_supervisor(&core_dir.join("catalyst-core-service.exe"))
                .unwrap(),
            supervisor.canonicalize().unwrap()
        );
    }

    #[test]
    fn production_staging_error_mapping_is_stable_and_exhaustive() {
        use ProductionStageCliError as Cli;
        use ProductionStageError as Stage;
        use ReleaseInstallError as Release;

        assert_eq!(
            Cli::from(Stage::InvalidInput),
            Cli::Configuration("configuration: invalid input")
        );
        assert_eq!(
            Cli::from(Stage::UnsafeOutput),
            Cli::Configuration("configuration: unsafe output")
        );
        assert_eq!(Cli::from(Stage::OutputExists), Cli::OutputExists);
        assert_eq!(Cli::from(Stage::Io), Cli::Io);
        assert_eq!(
            Cli::from(Stage::Release(Release::LockInvalid)),
            Cli::Configuration("configuration: invalid lock")
        );
        assert_eq!(
            Cli::from(Stage::Release(Release::UnsupportedPlatform)),
            Cli::UnsupportedPlatform
        );
        assert_eq!(Cli::from(Stage::Release(Release::Download)), Cli::Download);
        for error in [
            Release::Integrity,
            Release::SignatureInvalid,
            Release::ManifestInvalid,
            Release::Incompatible,
            Release::ArchiveUnsafe,
        ] {
            assert_eq!(Cli::from(Stage::Release(error)), Cli::Integrity);
        }
        assert_eq!(Cli::from(Stage::Release(Release::Io)), Cli::Io);

        assert_eq!(Cli::Configuration("configuration").exit_code(), 30);
        assert_eq!(Cli::Authentication.exit_code(), 31);
        assert_eq!(Cli::Download.exit_code(), 32);
        assert_eq!(Cli::Integrity.exit_code(), 33);
        assert_eq!(Cli::Io.exit_code(), 34);
        assert_eq!(Cli::OutputExists.exit_code(), 35);
        assert_eq!(Cli::UnsupportedPlatform.exit_code(), 36);
    }

    #[test]
    fn the_default_log_filter_parses_and_admits_this_crate_at_info() {
        // A malformed filter is not an error anyone would notice: the subscriber
        // still installs and simply logs nothing, which is exactly the failure the
        // missing subscriber already caused once.
        let filter: tracing_subscriber::filter::Targets =
            DEFAULT_LOG_FILTER.parse().expect("default filter parses");
        assert!(filter.would_enable("catalyst_core_service", &tracing::Level::INFO));
        assert!(!filter.would_enable("catalyst_core_service", &tracing::Level::DEBUG));
        assert!(!filter.would_enable("some_noisy_dependency", &tracing::Level::INFO));
        assert!(filter.would_enable("some_noisy_dependency", &tracing::Level::WARN));
    }
}
