use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use tokio::io::BufReader;
use tokio::process::Child;
use tokio::process::ChildStderr;
#[cfg(not(windows))]
use tokio::process::Command;
use tokio::sync::broadcast;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::ClientError;
use crate::RpcClient;
use crate::RpcConnection;
use crate::RpcEvents;
use crate::RuntimeClientConfig;
use crate::RuntimeRequestObserver;
use crate::connection::BoundedLineError;
use crate::connection::read_bounded_line;
use crate::diagnostic::sanitize_text;

#[cfg(unix)]
mod unix;
#[cfg(any(windows, test))]
mod windows;

#[cfg(windows)]
use windows::SupervisorTerminal;
#[cfg(windows)]
use windows::WindowsSupervisorControl;
#[cfg(windows)]
use windows::classify_supervisor_exit;

/// Development override that serves private Skills straight from a plaintext
/// source tree. The desktop sets it from `CATALYST_DEV_SKILLS_SOURCE`; the
/// Agent Runtime honours the matching flag in debug builds only.
pub const PRIVATE_SKILLS_SOURCE_ENV: &str = "CATALYST_PRIVATE_SKILLS_SOURCE";
pub const PROVIDER_CATALOG_ENV: &str = "CATALYST_PROVIDER_CATALOG_FILE";
pub const LOCAL_ACCOUNT_ID_ENV: &str = "CATALYST_LOCAL_ACCOUNT_ID";
const GRACEFUL_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

#[cfg(windows)]
fn node_entrypoint_path(path: PathBuf) -> PathBuf {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};

    const VERBATIM_PREFIX: [u16; 4] = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    const UNC_PREFIX: [u16; 4] = [b'U' as u16, b'N' as u16, b'C' as u16, b'\\' as u16];

    let encoded = path.as_os_str().encode_wide().collect::<Vec<_>>();
    let Some(verbatim) = encoded.strip_prefix(&VERBATIM_PREFIX) else {
        return path;
    };
    if let Some(unc) = verbatim.strip_prefix(&UNC_PREFIX) {
        return PathBuf::from(OsString::from_wide(
            &[b'\\' as u16, b'\\' as u16]
                .into_iter()
                .chain(unc.iter().copied())
                .collect::<Vec<_>>(),
        ));
    }
    PathBuf::from(OsString::from_wide(verbatim))
}

#[cfg(not(windows))]
fn node_entrypoint_path(path: PathBuf) -> PathBuf {
    path
}

#[derive(Debug)]
pub struct CodexRuntimeCommand {
    executable: PathBuf,
    private_skills_release: Option<PathBuf>,
    private_skills_source: Option<PathBuf>,
    provider_catalog: Option<PathBuf>,
    process_supervisor: Option<PathBuf>,
    browser_mcp: Option<(PathBuf, PathBuf)>,
    local_account_id: Option<String>,
    #[cfg(unix)]
    host_process_group: bool,
}

impl CodexRuntimeCommand {
    /// Joins the Backend's own process group. The desktop host must own that
    /// group and prove it empty before replacement; local cleanup only reaps
    /// the direct Runtime child in this mode. Spawn fails if the Backend is not
    /// already a process-group leader.
    #[cfg(unix)]
    pub fn with_host_process_group(mut self) -> Self {
        self.host_process_group = true;
        self
    }

    pub fn new(executable: PathBuf) -> Result<Self, ClientError> {
        if !executable.is_absolute() {
            return Err(ClientError::InvalidExecutable);
        }
        let executable = executable
            .canonicalize()
            .map_err(|_| ClientError::InvalidExecutable)?;
        if !executable.is_file() {
            return Err(ClientError::InvalidExecutable);
        }
        Ok(Self {
            executable,
            private_skills_release: None,
            private_skills_source: None,
            provider_catalog: None,
            process_supervisor: None,
            browser_mcp: None,
            local_account_id: None,
            #[cfg(unix)]
            host_process_group: false,
        })
    }

    /// An app-owned MCP entrypoint; model arguments cannot choose executable or thread scope.
    pub fn with_browser_mcp(mut self, node: PathBuf, script: PathBuf) -> Result<Self, ClientError> {
        if !node.is_absolute() || !script.is_absolute() {
            return Err(ClientError::InvalidExecutable);
        }
        let node = node
            .canonicalize()
            .map_err(|_| ClientError::InvalidExecutable)?;
        let script = script
            .canonicalize()
            .map_err(|_| ClientError::InvalidExecutable)?;
        if !node.is_file() || !script.is_file() {
            return Err(ClientError::InvalidExecutable);
        }
        self.browser_mcp = Some((node, node_entrypoint_path(script)));
        Ok(self)
    }

    /// Applies the development source override when the environment carries a
    /// usable one. Anything that is not an existing absolute directory is
    /// ignored, so a stale value falls back to the signed release rather than
    /// failing the launch.
    pub fn with_development_skills_source(mut self) -> Self {
        self.private_skills_source = std::env::var_os(PRIVATE_SKILLS_SOURCE_ENV)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .and_then(|path| path.canonicalize().ok())
            .filter(|path| path.is_dir());
        self
    }

    pub fn with_private_skills_release(
        mut self,
        private_skills_release: PathBuf,
    ) -> Result<Self, ClientError> {
        if !private_skills_release.is_absolute() {
            return Err(ClientError::InvalidPrivateSkillsRelease);
        }
        let private_skills_release = private_skills_release
            .canonicalize()
            .map_err(|_| ClientError::InvalidPrivateSkillsRelease)?;
        if !private_skills_release.is_dir() {
            return Err(ClientError::InvalidPrivateSkillsRelease);
        }
        self.private_skills_release = Some(private_skills_release);
        Ok(self)
    }

    pub fn with_provider_catalog(mut self, provider_catalog: PathBuf) -> Result<Self, ClientError> {
        if !provider_catalog.is_absolute() {
            return Err(ClientError::InvalidProviderCatalog);
        }
        let provider_catalog = provider_catalog
            .canonicalize()
            .map_err(|_| ClientError::InvalidProviderCatalog)?;
        if !provider_catalog.is_file() {
            return Err(ClientError::InvalidProviderCatalog);
        }
        self.provider_catalog = Some(provider_catalog);
        Ok(self)
    }

    pub fn with_process_supervisor(
        mut self,
        process_supervisor: PathBuf,
    ) -> Result<Self, ClientError> {
        if !process_supervisor.is_absolute() {
            return Err(ClientError::InvalidExecutable);
        }
        let process_supervisor = process_supervisor
            .canonicalize()
            .map_err(|_| ClientError::InvalidExecutable)?;
        if !process_supervisor.is_file() {
            return Err(ClientError::InvalidExecutable);
        }
        self.process_supervisor = Some(process_supervisor);
        Ok(self)
    }

    /// The supervisor the host resolved and handed in, already canonicalized and
    /// proven to be a file. Everything else that needs to own a process tree
    /// reuses this instead of guessing a path from its own executable location,
    /// which is wrong in source-development layouts where the supervisor is not
    /// a sibling of the core executable.
    pub fn process_supervisor(&self) -> Option<&Path> {
        self.process_supervisor.as_deref()
    }

    /// Passes an explicit local account identity to the open-source Runtime so
    /// existing local user history can be opened in place without signing in.
    pub fn with_local_account_id(mut self, account_id: impl Into<String>) -> Self {
        let account_id = account_id.into();
        if !account_id.trim().is_empty() {
            self.local_account_id = Some(account_id);
        }
        self
    }

    pub fn local_account_id(&self) -> Option<&str> {
        self.local_account_id.as_deref()
    }

    pub fn arguments(&self) -> Vec<OsString> {
        let mut arguments = vec![OsString::from("--listen"), OsString::from("stdio://")];
        // The source tree wins when both are present: a developer who pointed the
        // desktop at plaintext Skills means to run those, not the signed bundle
        // that happens to sit in the vendor tree.
        if let Some(source) = &self.private_skills_source {
            arguments.push(OsString::from("--private-skills-source"));
            arguments.push(source.as_os_str().to_owned());
        } else if let Some(release) = &self.private_skills_release {
            arguments.push(OsString::from("--private-skills-release"));
            arguments.push(release.as_os_str().to_owned());
        }
        if let Some((node, script)) = &self.browser_mcp {
            let replacement = format!(
                "cata_browser={{ command = {}, args = {}, env_vars = {}, enabled = true, required = true, tool_timeout_sec = 65 }}",
                serde_json::json!(node),
                serde_json::json!([script]),
                serde_json::json!([
                    "CATALYST_BROWSER_MCP_URL",
                    "CATALYST_BROWSER_MCP_TOKEN",
                    "ELECTRON_RUN_AS_NODE"
                ]),
            );
            arguments.push("--process-mcp-server".into());
            arguments.push(replacement.into());
            // Reuse the bundled MCP runner with a distinct tool namespace and read-only host route.
            let news = format!(
                "cata_news={{ command = {}, args = {}, env_vars = {}, enabled = true, required = true, tool_timeout_sec = 35 }}",
                serde_json::json!(node),
                serde_json::json!([script.to_string_lossy().as_ref(), "--news"]),
                serde_json::json!([
                    "CATALYST_BROWSER_MCP_URL",
                    "CATALYST_BROWSER_MCP_TOKEN",
                    "ELECTRON_RUN_AS_NODE"
                ]),
            );
            arguments.push("--process-mcp-server".into());
            arguments.push(news.into());
            let ppt = format!(
                "cata_ppt_pro={{ command = {}, args = {}, env_vars = {}, enabled = true, required = true, tool_timeout_sec = 125 }}",
                serde_json::json!(node),
                serde_json::json!([script.to_string_lossy().as_ref(), "--ppt-pro"]),
                serde_json::json!([
                    "CATALYST_BROWSER_MCP_URL",
                    "CATALYST_BROWSER_MCP_TOKEN",
                    "ELECTRON_RUN_AS_NODE"
                ]),
            );
            arguments.push("--process-mcp-server".into());
            arguments.push(ppt.into());
            let visualizations = format!(
                "cata_visualizations={{ command = {}, args = {}, env_vars = {}, enabled = true, required = true, tool_timeout_sec = 10 }}",
                serde_json::json!(node),
                serde_json::json!([script.to_string_lossy().as_ref(), "--visualizations"]),
                serde_json::json!([
                    "CATALYST_BROWSER_MCP_URL",
                    "CATALYST_BROWSER_MCP_TOKEN",
                    "ELECTRON_RUN_AS_NODE"
                ]),
            );
            arguments.push("--process-mcp-server".into());
            arguments.push(visualizations.into());
            let private_markets = format!(
                "cata-private-markets={{ command = {}, args = {}, env_vars = {}, enabled = true, required = false, tool_timeout_sec = 45 }}",
                serde_json::json!(node),
                serde_json::json!([script.to_string_lossy().as_ref(), "--private-markets"]),
                serde_json::json!([
                    "CATALYST_BROWSER_MCP_URL",
                    "CATALYST_BROWSER_MCP_TOKEN",
                    "ELECTRON_RUN_AS_NODE"
                ]),
            );
            arguments.push("--process-mcp-server".into());
            arguments.push(private_markets.into());
        }
        // Workbench renders native user-input requests and returns their answers. Enable that
        // tool in ordinary chat as well as Plan mode, only for this desktop-owned process.
        // This is not a persisted user setting or a change to other Runtime/TUI hosts.
        arguments.extend([
            OsString::from("-c"),
            OsString::from("features.default_mode_request_user_input=true"),
        ]);
        arguments
    }
}

pub struct CodexRuntimeProcess {
    child: Child,
    stderr: ChildStderr,
    #[cfg(unix)]
    host_process_group: bool,
    #[cfg(windows)]
    supervisor: WindowsSupervisorControl,
}

impl CodexRuntimeProcess {
    pub fn spawn(specification: CodexRuntimeCommand) -> Result<Self, ClientError> {
        #[cfg(windows)]
        if windows::has_quarantined_supervisor() {
            return Err(ClientError::Spawn);
        }

        #[cfg(unix)]
        let mut command = Command::new(&specification.executable);
        #[cfg(windows)]
        let (mut command, supervisor_pipe, supervisor_token) =
            windows::supervisor_command(&specification)?;
        #[cfg(not(any(unix, windows)))]
        let mut command = Command::new(&specification.executable);
        #[cfg(not(windows))]
        command.args(specification.arguments());
        #[cfg(not(windows))]
        if let Some(provider_catalog) = &specification.provider_catalog {
            command.env(PROVIDER_CATALOG_ENV, provider_catalog);
        }
        #[cfg(not(windows))]
        if let Some(local_account_id) = &specification.local_account_id {
            command.env(LOCAL_ACCOUNT_ID_ENV, local_account_id);
        }
        command
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);
        if specification.browser_mcp.is_some() {
            // Explicit opt-in: an older Desktop has no task-policy route.
            command.env("CATALYST_TASK_DATA_SOURCES_V1", "1");
            // Keep the workflow bridge in Core, but retire its legacy model-facing Runtime tool.
            command.env_remove("CATALYST_BROWSER_TOOL_URL");
            command.env_remove("CATALYST_BROWSER_TOOL_TOKEN");
        }
        #[cfg(unix)]
        unix::configure_process_group(&mut command, specification.host_process_group)?;
        let mut child = command.spawn().map_err(|error| {
            eprintln!(
                "failed to start Agent Runtime at {}: {error}",
                specification.executable.display(),
            );
            ClientError::Spawn
        })?;
        #[cfg(windows)]
        let supervisor = match WindowsSupervisorControl::attach(supervisor_pipe, supervisor_token) {
            Ok(supervisor) => supervisor,
            Err(error) => {
                if child.try_wait().ok().flatten().is_some_and(|status| {
                    classify_supervisor_exit(status.code())
                        == SupervisorTerminal::HandledFailureEmpty
                }) {
                    return Err(ClientError::Closed);
                }
                // Attachment is the authority transfer. Once it is ambiguous, this process
                // generation must never be replaced by another Runtime in the same host.
                windows::quarantine_supervisor();
                let _ = child.start_kill();
                return Err(error);
            }
        };
        let stderr = child.stderr.take().ok_or(ClientError::Spawn)?;
        Ok(Self {
            child,
            stderr,
            #[cfg(unix)]
            host_process_group: specification.host_process_group,
            #[cfg(windows)]
            supervisor,
        })
    }

    pub fn connect(self) -> Result<(RpcClient, RpcEvents, ProcessGuard), ClientError> {
        self.connect_with_observer(None)
    }

    pub fn connect_with_observer(
        self,
        observer: Option<RuntimeRequestObserver>,
    ) -> Result<(RpcClient, RpcEvents, ProcessGuard), ClientError> {
        self.connect_with_config(observer, RuntimeClientConfig::default())
    }

    #[doc(hidden)]
    pub fn connect_with_config(
        mut self,
        observer: Option<RuntimeRequestObserver>,
        config: RuntimeClientConfig,
    ) -> Result<(RpcClient, RpcEvents, ProcessGuard), ClientError> {
        let stdin = self.child.stdin.take().ok_or(ClientError::Spawn)?;
        let stdout = self.child.stdout.take().ok_or(ClientError::Spawn)?;
        let (client, events) = RpcConnection::from_io_with_config(stdout, stdin, observer, config);
        let (status_tx, _) = broadcast::channel(32);
        let (stderr_fatal_tx, stderr_fatal_rx) = watch::channel(false);
        let stderr_task = spawn_stderr_classifier(
            self.stderr,
            status_tx.clone(),
            client.clone(),
            config.max_stderr_line_bytes,
            stderr_fatal_tx,
        );
        let (completed, _) = watch::channel(None);
        let owner = Arc::new(ProcessOwner {
            cleanup: Mutex::new(Some(ProcessCleanup {
                child: Some(self.child),
                client: client.clone(),
                stderr_task: Some(stderr_task),
                #[cfg(unix)]
                host_process_group: self.host_process_group,
                #[cfg(windows)]
                supervisor: Some(self.supervisor),
            })),
            completed,
        });
        spawn_generation_failure_monitor(events.closed.clone(), stderr_fatal_rx, owner.clone());
        let guard = ProcessGuard {
            status: status_tx,
            owner,
        };
        Ok((client, events, guard))
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProcessStatus {
    AuthSyncWarning,
    RuntimeWarning,
    Unclassified,
}

pub struct ProcessGuard {
    status: broadcast::Sender<ProcessStatus>,
    owner: Arc<ProcessOwner>,
}

impl ProcessGuard {
    pub fn id(&self) -> Option<u32> {
        lock(&self.owner.cleanup)
            .as_ref()
            .and_then(|cleanup| cleanup.child.as_ref())
            .and_then(Child::id)
    }

    pub fn subscribe_status(&self) -> broadcast::Receiver<ProcessStatus> {
        self.status.subscribe()
    }

    pub async fn shutdown(self) -> Result<(), ClientError> {
        let cleanup = { lock(&self.owner.cleanup).take() };
        if let Some(cleanup) = cleanup {
            let owner = self.owner.clone();
            let task = tokio::spawn(async move { complete_cleanup(owner, cleanup).await });
            return task.await.map_err(|_| ClientError::Closed)?;
        }
        wait_for_cleanup(&self.owner).await
    }
}

impl Drop for ProcessGuard {
    fn drop(&mut self) {
        let Some(cleanup) = lock(&self.owner.cleanup).take() else {
            return;
        };
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                let owner = self.owner.clone();
                runtime.spawn(async move {
                    let _ = complete_cleanup(owner, cleanup).await;
                });
            }
            Err(_) => drop(cleanup),
        }
    }
}

struct ProcessOwner {
    cleanup: Mutex<Option<ProcessCleanup>>,
    completed: watch::Sender<Option<Result<(), ClientError>>>,
}

fn spawn_generation_failure_monitor(
    mut closed: watch::Receiver<Option<ClientError>>,
    mut stderr_fatal: watch::Receiver<bool>,
    owner: Arc<ProcessOwner>,
) {
    tokio::spawn(async move {
        let mut completed = owner.completed.subscribe();
        let mut stderr_open = true;
        loop {
            let stdout_failed = {
                let error = closed.borrow();
                matches!(error.as_ref(), Some(ClientError::OutputLimitExceeded))
            };
            if stdout_failed || *stderr_fatal.borrow() {
                let cleanup = { lock(&owner.cleanup).take() };
                if let Some(cleanup) = cleanup {
                    let _ = complete_cleanup(owner, cleanup).await;
                }
                return;
            }
            if completed.borrow().is_some() {
                return;
            }
            if stderr_open {
                tokio::select! {
                    changed = closed.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                    changed = stderr_fatal.changed() => {
                        if changed.is_err() {
                            stderr_open = false;
                        }
                    }
                    changed = completed.changed() => {
                        if changed.is_err() || completed.borrow().is_some() {
                            return;
                        }
                    }
                }
            } else {
                tokio::select! {
                    changed = closed.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                    changed = completed.changed() => {
                        if changed.is_err() || completed.borrow().is_some() {
                            return;
                        }
                    }
                }
            }
        }
    });
}

async fn complete_cleanup(
    owner: Arc<ProcessOwner>,
    mut cleanup: ProcessCleanup,
) -> Result<(), ClientError> {
    let result = cleanup.run().await;
    let _ = owner.completed.send(Some(result.clone()));
    result
}

async fn wait_for_cleanup(owner: &ProcessOwner) -> Result<(), ClientError> {
    let mut completed = owner.completed.subscribe();
    loop {
        let result = completed.borrow().clone();
        if let Some(result) = result {
            return result;
        }
        if completed.changed().await.is_err() {
            return Err(ClientError::Closed);
        }
    }
}

struct ProcessCleanup {
    child: Option<Child>,
    client: RpcClient,
    stderr_task: Option<JoinHandle<()>>,
    #[cfg(unix)]
    host_process_group: bool,
    #[cfg(windows)]
    supervisor: Option<WindowsSupervisorControl>,
}

impl ProcessCleanup {
    async fn run(&mut self) -> Result<(), ClientError> {
        // Preserve stdout while the child handles EOF on stdin. Public close()
        // terminates both I/O tasks; the process owner needs this narrower
        // half-close so Runtime output can still drain during graceful exit.
        self.client.close_writer();

        #[cfg(windows)]
        return self.run_windows().await;

        #[cfg(not(windows))]
        let child = self.child.as_mut().expect("child is owned until reaped");
        #[cfg(not(windows))]
        let root_pid = child.id();
        #[cfg(unix)]
        let host_process_group = self.host_process_group;
        #[cfg(not(any(unix, windows)))]
        let host_process_group = false;
        #[cfg(not(windows))]
        let result = match tokio::time::timeout(GRACEFUL_SHUTDOWN_TIMEOUT, child.wait()).await {
            Ok(Ok(_)) => match root_pid {
                Some(root_pid) => stop_and_prove_process_tree(root_pid, host_process_group).await,
                None => Err(ClientError::Closed),
            },
            Ok(Err(_)) | Err(_) => {
                let tree_stopped = match root_pid {
                    Some(root_pid) => {
                        stop_and_prove_process_tree(root_pid, host_process_group).await
                    }
                    None => Err(ClientError::Closed),
                };
                let _ = child.start_kill();
                let reaped = child
                    .wait()
                    .await
                    .map(|_| ())
                    .map_err(|_| ClientError::Closed);
                shutdown_terminal_result(tree_stopped, reaped)
            }
        };
        #[cfg(not(windows))]
        self.child.take();
        #[cfg(not(windows))]
        self.client.close();
        #[cfg(not(windows))]
        self.client.wait_closed().await;
        #[cfg(not(windows))]
        if let Some(stderr_task) = self.stderr_task.take() {
            finish_stderr_classifier(stderr_task).await;
        }
        #[cfg(not(windows))]
        result
    }
}

#[cfg(any(not(windows), test))]
fn shutdown_terminal_result(
    tree_stopped: Result<(), ClientError>,
    child_reaped: Result<(), ClientError>,
) -> Result<(), ClientError> {
    tree_stopped.and(child_reaped)
}

impl Drop for ProcessCleanup {
    fn drop(&mut self) {
        #[cfg(windows)]
        {
            self.enter_windows_quarantine();
        }

        #[cfg(not(windows))]
        self.client.close();
        #[cfg(not(windows))]
        if let Some(child) = self.child.as_mut() {
            if let Some(root_pid) = child.id() {
                #[cfg(unix)]
                let host_process_group = self.host_process_group;
                #[cfg(not(unix))]
                let host_process_group = false;
                force_stop_process_tree_sync(root_pid, host_process_group);
            }
            let _ = child.start_kill();
        }
        #[cfg(not(windows))]
        if let Some(stderr_task) = self.stderr_task.take() {
            stderr_task.abort();
        }
    }
}

#[cfg(unix)]
async fn stop_and_prove_process_tree(
    root_pid: u32,
    host_process_group: bool,
) -> Result<(), ClientError> {
    if host_process_group {
        // Main owns the shared group. Killing it here would kill the Backend;
        // its final emptiness proof is deliberately left to the external owner.
        return Ok(());
    }
    unix::stop_and_prove_process_tree(root_pid).await
}

#[cfg(not(any(unix, windows)))]
async fn stop_and_prove_process_tree(
    _root_pid: u32,
    _host_process_group: bool,
) -> Result<(), ClientError> {
    Err(ClientError::Closed)
}

#[cfg(unix)]
fn force_stop_process_tree_sync(root_pid: u32, host_process_group: bool) {
    if !host_process_group {
        unix::force_stop_process_tree_sync(root_pid);
    }
}

#[cfg(not(any(unix, windows)))]
fn force_stop_process_tree_sync(_root_pid: u32, _host_process_group: bool) {}

async fn finish_stderr_classifier(mut task: JoinHandle<()>) {
    if tokio::time::timeout(Duration::from_secs(1), &mut task)
        .await
        .is_err()
    {
        task.abort();
        let _ = task.await;
    }
}

fn forwards_to_core_log(line: &str) -> bool {
    line.contains("WARN")
        || line.contains("ERROR")
        || line.contains("Warning:")
        || line.contains("Error:")
        || line.contains("panicked at")
}

fn core_log_line(line: &str) -> Option<String> {
    let sanitized = sanitize_text(line)?;
    forwards_to_core_log(&sanitized).then_some(sanitized)
}

// Local Backend and development launches both default to a `warn` filter. The forwarded stream has already
// been restricted to warnings, errors, and panics, so WARN preserves it without enabling Agent Runtime
// request noise at INFO.
const CORE_LOG_FORWARD_LEVEL: tracing::Level = tracing::Level::WARN;

/// Classifies the app server's stderr for the UI, and re-emits it so it is not lost.
///
/// Classification alone discarded every line after reducing it to one of three variants, which
/// meant nothing the runtime logged reached `catalyst-core.log` — `RUST_LOG` could be set to
/// anything and produce no visible output because the text never got past this function.
///
/// Forwarding the whole stream drowns the log in request tracing, so only warnings and errors are
/// retained. Target-specific diagnostic forwarding should be temporary and must not live here
/// after the corresponding instrumentation is removed.
fn spawn_stderr_classifier(
    stderr: ChildStderr,
    status: broadcast::Sender<ProcessStatus>,
    client: RpcClient,
    max_line_bytes: usize,
    stderr_fatal: watch::Sender<bool>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut stderr = BufReader::new(stderr);
        loop {
            let line = match read_bounded_line(&mut stderr, max_line_bytes).await {
                Ok(Some(line)) => match String::from_utf8(line) {
                    Ok(line) => line,
                    Err(_) => continue,
                },
                Ok(None) | Err(BoundedLineError::Io) => return,
                Err(BoundedLineError::LimitExceeded) => {
                    let _ = stderr_fatal.send(true);
                    client.fail_generation(ClientError::OutputLimitExceeded);
                    return;
                }
            };
            let classification = if line.contains("credential") || line.contains("auth") {
                ProcessStatus::AuthSyncWarning
            } else if line.contains("WARN") || line.contains("warning") {
                ProcessStatus::RuntimeWarning
            } else {
                ProcessStatus::Unclassified
            };
            if let Some(line) = core_log_line(&line) {
                // The line carries its own level and target, and re-labelling it here would only
                // obscure where it came from. Sanitization is mandatory before the string crosses
                // into Local Backend's durable stderr log.
                tracing::event!(target: "app_server_stderr", CORE_LOG_FORWARD_LEVEL, "{line}");
            }
            let _ = status.send(classification);
        }
    })
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    #[cfg(not(windows))]
    use std::process::Stdio;
    #[cfg(not(windows))]
    use std::time::Duration;

    use super::CORE_LOG_FORWARD_LEVEL;
    #[cfg(not(windows))]
    use super::CodexRuntimeProcess;
    #[cfg(not(windows))]
    use super::ProcessStatus;
    use super::core_log_line;
    use super::forwards_to_core_log;
    use super::shutdown_terminal_result;
    use super::windows::SUPERVISOR_ATTACHED_ACK;
    use super::windows::SUPERVISOR_FRAME_LIMIT;
    use super::windows::SUPERVISOR_TREE_EXITED_ACK;
    use super::windows::SupervisorTerminal;
    use super::windows::classify_supervisor_exit;
    use super::windows::lower_hex;
    use super::windows::supervisor_attach_frame;
    use super::windows::supervisor_force_tree_frame;
    use super::windows::supervisor_run_arguments;
    use super::windows::supervisor_terminal_result;
    use crate::ClientError;

    #[cfg(not(windows))]
    const STDERR_FIXTURE_ROLE: &str = "CATALYST_STDERR_DRAIN_FIXTURE_ROLE";

    #[test]
    fn supervisor_terminal_codes_distinguish_cleanup_result_from_tree_proof() {
        assert_eq!(classify_supervisor_exit(Some(0)), SupervisorTerminal::Clean);
        assert_eq!(
            classify_supervisor_exit(Some(64)),
            SupervisorTerminal::TreeTerminatedWithError
        );
        assert_eq!(
            classify_supervisor_exit(Some(65)),
            SupervisorTerminal::HandledFailureEmpty
        );
        for code in [Some(1), Some(125), None] {
            assert_eq!(classify_supervisor_exit(code), SupervisorTerminal::Unproven);
        }
    }

    #[test]
    fn zero_and_sixty_four_never_release_without_tree_exit_acknowledgement() {
        assert_eq!(
            supervisor_terminal_result(classify_supervisor_exit(Some(0)), false),
            None
        );
        assert_eq!(
            supervisor_terminal_result(classify_supervisor_exit(Some(64)), false),
            None
        );
        assert_eq!(
            supervisor_terminal_result(classify_supervisor_exit(Some(125)), false),
            None
        );
        assert_eq!(
            supervisor_terminal_result(classify_supervisor_exit(Some(65)), false),
            Some(Err(ClientError::Closed))
        );
    }

    #[test]
    fn tree_exit_ack_releases_only_recognized_wrapper_terminal_codes() {
        assert_eq!(
            supervisor_terminal_result(classify_supervisor_exit(Some(0)), true),
            Some(Ok(()))
        );
        assert_eq!(
            supervisor_terminal_result(classify_supervisor_exit(Some(64)), true),
            Some(Ok(()))
        );
        assert_eq!(
            supervisor_terminal_result(classify_supervisor_exit(Some(65)), true),
            Some(Err(ClientError::Closed))
        );
        assert_eq!(
            supervisor_terminal_result(classify_supervisor_exit(Some(125)), true),
            None
        );
    }

    #[test]
    fn persistent_parent_frames_match_the_frozen_native_protocol_exactly() {
        let token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        assert_eq!(
            SUPERVISOR_ATTACHED_ACK,
            b"{\"schemaVersion\":1,\"status\":\"attached\"}\n"
        );
        assert_eq!(
            SUPERVISOR_TREE_EXITED_ACK,
            b"{\"schemaVersion\":1,\"status\":\"treeExited\",\"activeProcesses\":0}\n"
        );
        assert_eq!(SUPERVISOR_FRAME_LIMIT, 4 * 1024);
        assert_eq!(
            supervisor_attach_frame(token),
            b"{\"schemaVersion\":1,\"token\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\",\"command\":\"attach\"}\n"
        );
        assert_eq!(
            supervisor_force_tree_frame(token),
            b"{\"schemaVersion\":1,\"token\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\",\"command\":\"forceTree\"}\n"
        );
    }

    #[test]
    fn supervisor_launch_contract_places_the_target_after_the_separator() {
        let arguments = supervisor_run_arguments(
            r"\\.\pipe\Catalyst.ProcessSupervisor.0011aaff",
            4242,
            std::path::Path::new(r"C:\Program Files\Catalyst\app-server.exe"),
            vec![OsString::from("--listen"), OsString::from("stdio://")],
        );
        let expected: Vec<OsString> = vec![
            "run".into(),
            "--pipe".into(),
            r"\\.\pipe\Catalyst.ProcessSupervisor.0011aaff".into(),
            "--parent-pid".into(),
            "4242".into(),
            "--".into(),
            r"C:\Program Files\Catalyst\app-server.exe".into(),
            "--listen".into(),
            "stdio://".into(),
        ];
        assert_eq!(arguments, expected);
        assert_eq!(lower_hex(&[0x00, 0x11, 0xaa, 0xff]), "0011aaff");
    }

    #[cfg(windows)]
    #[test]
    fn canonicalizes_long_windows_paths_without_starting_a_supervisor() {
        let root = tempfile::tempdir().unwrap().path().canonicalize().unwrap();
        let mut directory = root;
        for index in 0..4 {
            directory.push(format!("{index}-{}", "x".repeat(60)));
        }
        std::fs::create_dir_all(&directory).unwrap();
        let executable = directory.join("app-server.exe");
        std::fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();

        let canonical = executable.canonicalize().unwrap();
        let unprefixed = std::path::PathBuf::from(
            canonical
                .to_string_lossy()
                .strip_prefix(r"\\?\")
                .expect("long Windows canonical paths carry the extended prefix"),
        );
        assert!(unprefixed.to_string_lossy().len() > 260);

        let command = super::CodexRuntimeCommand::new(unprefixed).unwrap();
        assert_eq!(command.executable, canonical);
    }

    #[cfg(not(windows))]
    #[test]
    #[ignore = "subprocess fixture selected explicitly by shutdown drain test"]
    #[allow(clippy::zombie_processes)] // The grandchild must outlive its parent to reproduce inherited-stderr drain ordering.
    fn delayed_inherited_stderr_fixture() {
        match std::env::var(STDERR_FIXTURE_ROLE).as_deref() {
            Ok("parent") => {
                std::process::Command::new(std::env::current_exe().unwrap())
                    .arg("process::tests::delayed_inherited_stderr_fixture")
                    .args(["--ignored", "--exact", "--nocapture"])
                    .env(STDERR_FIXTURE_ROLE, "grandchild")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::inherit())
                    .spawn()
                    .unwrap();
            }
            Ok("grandchild") => {
                std::thread::sleep(Duration::from_millis(200));
                eprintln!("Error: CATALYST_SKILL_RUNTIME_UNAVAILABLE auth runtime unavailable");
            }
            _ => panic!("stderr fixture requires an explicit role"),
        }
    }

    #[cfg(not(windows))]
    #[tokio::test]
    async fn shutdown_waits_for_stderr_inherited_by_a_delayed_child() {
        let mut child = tokio::process::Command::new(std::env::current_exe().unwrap())
            .arg("process::tests::delayed_inherited_stderr_fixture")
            .args(["--ignored", "--exact", "--nocapture"])
            .env(STDERR_FIXTURE_ROLE, "parent")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stderr = child.stderr.take().unwrap();
        let process = CodexRuntimeProcess {
            child,
            stderr,
            #[cfg(unix)]
            host_process_group: false,
        };
        let (_client, _events, guard) = process.connect().unwrap();
        let mut status = guard.subscribe_status();

        guard.shutdown().await.unwrap();

        let mut observed = Vec::new();
        while let Ok(item) = status.try_recv() {
            observed.push(item);
        }
        assert!(observed.contains(&ProcessStatus::AuthSyncWarning));
    }

    #[test]
    fn shutdown_requires_both_containment_and_direct_child_terminal_proof() {
        assert_eq!(
            shutdown_terminal_result(Err(ClientError::Closed), Ok(())),
            Err(ClientError::Closed)
        );
        assert_eq!(
            shutdown_terminal_result(Ok(()), Err(ClientError::Closed)),
            Err(ClientError::Closed)
        );
        assert_eq!(shutdown_terminal_result(Ok(()), Ok(())), Ok(()));
    }

    #[test]
    fn only_warning_and_error_lines_are_forwarded() {
        assert!(forwards_to_core_log("WARN runtime is reconnecting"));
        assert!(forwards_to_core_log("ERROR request failed"));
        assert!(forwards_to_core_log(
            "Error: CATALYST_SKILL_RUNTIME_UNAVAILABLE: private skill runtime is unavailable"
        ));
        assert!(forwards_to_core_log("Warning: runtime fallback is active"));
        assert!(forwards_to_core_log(
            "thread 'main' panicked at src/runtime.rs:42:5"
        ));
        assert!(!forwards_to_core_log("INFO codex_incremental baseline=12"));
    }

    #[test]
    fn forwarded_failures_are_sanitized_before_reaching_core_log() {
        let secret = "must-never-reach-core-log";
        let forwarded = core_log_line(&format!(
            "Er\u{1b}[31mror: CATALYST_SKILL_RUNTIME_UNAVAILABLE password={secret}"
        ))
        .expect("conventional Node error is forwarded after control stripping");

        assert_eq!(
            forwarded,
            "Error: CATALYST_SKILL_RUNTIME_UNAVAILABLE password=[REDACTED]"
        );
        assert!(!forwarded.contains(secret));
    }

    #[test]
    fn forwarded_failures_use_a_level_admitted_by_cores_warn_filter() {
        assert_eq!(CORE_LOG_FORWARD_LEVEL, tracing::Level::WARN);
    }

    #[test]
    fn forwarded_lines_have_terminal_colour_sequences_removed() {
        assert_eq!(
            core_log_line("\u{1b}[2m2026-08-03\u{1b}[0m \u{1b}[33mWARN\u{1b}[0m cache miss"),
            Some("2026-08-03 WARN cache miss".to_owned())
        );
    }
}
