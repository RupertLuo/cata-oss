use std::ffi::OsString;

#[cfg(windows)]
use std::fs::{File, OpenOptions};
#[cfg(windows)]
use std::io::{Read, Write};
#[cfg(windows)]
use std::sync::atomic::{AtomicUsize, Ordering};
#[cfg(windows)]
use std::sync::{Arc, Mutex, mpsc};
#[cfg(windows)]
use std::thread;
#[cfg(windows)]
use std::time::Duration;
#[cfg(windows)]
use std::time::Instant;

#[cfg(windows)]
use tokio::process::Command;

#[cfg(windows)]
use super::CodexRuntimeCommand;
use crate::ClientError;

#[cfg(windows)]
const SUPERVISOR_TOKEN_ENV: &str = "CATALYST_PROCESS_SUPERVISOR_TOKEN";
#[cfg(windows)]
const SUPERVISOR_PIPE_PREFIX: &str = r"\\.\pipe\Catalyst.ProcessSupervisor.";
#[cfg(windows)]
const SUPERVISOR_ATTACH_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(windows)]
const SUPERVISOR_CONTROL_TIMEOUT: Duration = Duration::from_secs(16);
#[cfg(windows)]
const SUPERVISOR_PIPE_RETRY_INTERVAL: Duration = Duration::from_millis(20);
#[cfg(windows)]
static QUARANTINED_SUPERVISORS: AtomicUsize = AtomicUsize::new(0);

#[cfg(any(windows, test))]
pub(super) const SUPERVISOR_ATTACHED_ACK: &[u8] =
    b"{\"schemaVersion\":1,\"status\":\"attached\"}\n";
#[cfg(any(windows, test))]
pub(super) const SUPERVISOR_TREE_EXITED_ACK: &[u8] =
    b"{\"schemaVersion\":1,\"status\":\"treeExited\",\"activeProcesses\":0}\n";
#[cfg(any(windows, test))]
pub(super) const SUPERVISOR_FRAME_LIMIT: usize = 4 * 1024;
#[cfg(any(windows, test))]
const SUPERVISOR_PRIMARY_SUCCESS_EXIT_CODE: i32 = 0;
#[cfg(any(windows, test))]
const SUPERVISOR_PRIMARY_FAILURE_EXIT_CODE: i32 = 64;
#[cfg(any(windows, test))]
const SUPERVISOR_HANDLED_FAILURE_EXIT_CODE: i32 = 65;

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum SupervisorTerminal {
    Clean,
    TreeTerminatedWithError,
    HandledFailureEmpty,
    Unproven,
}

#[cfg(any(windows, test))]
pub(super) fn classify_supervisor_exit(code: Option<i32>) -> SupervisorTerminal {
    match code {
        Some(code) if code == SUPERVISOR_PRIMARY_SUCCESS_EXIT_CODE => SupervisorTerminal::Clean,
        Some(code) if code == SUPERVISOR_PRIMARY_FAILURE_EXIT_CODE => {
            SupervisorTerminal::TreeTerminatedWithError
        }
        Some(code) if code == SUPERVISOR_HANDLED_FAILURE_EXIT_CODE => {
            SupervisorTerminal::HandledFailureEmpty
        }
        Some(_) | None => SupervisorTerminal::Unproven,
    }
}

#[cfg(any(windows, test))]
pub(super) fn supervisor_terminal_result(
    terminal: SupervisorTerminal,
    tree_exit_acknowledged: bool,
) -> Option<Result<(), ClientError>> {
    match (terminal, tree_exit_acknowledged) {
        (SupervisorTerminal::Clean | SupervisorTerminal::TreeTerminatedWithError, true) => {
            Some(Ok(()))
        }
        // 65 is emitted only after the helper has either created no Job/target or synchronously
        // proved its owned Job empty. It is therefore cleanup proof without an attachment or ACK,
        // while still reporting the failed launch/control outcome to the caller.
        (SupervisorTerminal::HandledFailureEmpty, _) => Some(Err(ClientError::Closed)),
        (SupervisorTerminal::Clean | SupervisorTerminal::TreeTerminatedWithError, false)
        | (SupervisorTerminal::Unproven, _) => None,
    }
}

#[cfg(windows)]
#[derive(Clone)]
pub(super) struct WindowsSupervisorControl {
    channel: Arc<Mutex<WindowsSupervisorChannel>>,
    token: String,
}

#[cfg(windows)]
struct WindowsSupervisorChannel {
    pipe: File,
    tree_exited: bool,
}

#[cfg(windows)]
impl WindowsSupervisorControl {
    pub(super) fn attach(pipe: String, token: String) -> Result<Self, ClientError> {
        let (sender, receiver) = mpsc::sync_channel(1);
        thread::Builder::new()
            .name("catalyst-runtime-supervisor-attach".into())
            .spawn(move || {
                let result = (|| {
                    let deadline = Instant::now() + SUPERVISOR_ATTACH_TIMEOUT;
                    let mut channel = loop {
                        match OpenOptions::new().read(true).write(true).open(&pipe) {
                            Ok(channel) => break channel,
                            Err(_) if Instant::now() < deadline => {
                                thread::sleep(SUPERVISOR_PIPE_RETRY_INTERVAL);
                            }
                            Err(_) => return Err(ClientError::Spawn),
                        }
                    };
                    channel
                        .write_all(&supervisor_attach_frame(&token))
                        .and_then(|()| channel.flush())
                        .map_err(|_| ClientError::Spawn)?;
                    let acknowledgement =
                        read_supervisor_frame(&mut channel).map_err(|_| ClientError::Spawn)?;
                    if acknowledgement != SUPERVISOR_ATTACHED_ACK {
                        return Err(ClientError::Spawn);
                    }
                    Ok(Self {
                        channel: Arc::new(Mutex::new(WindowsSupervisorChannel {
                            pipe: channel,
                            tree_exited: false,
                        })),
                        token,
                    })
                })();
                let _ = sender.send(result);
            })
            .map_err(|_| ClientError::Spawn)?;
        receiver
            .recv_timeout(SUPERVISOR_ATTACH_TIMEOUT + Duration::from_secs(1))
            .map_err(|_| ClientError::Spawn)?
    }

    pub(super) async fn force_stop_tree(&self) -> Result<(), ClientError> {
        let channel = Arc::clone(&self.channel);
        let request = supervisor_force_tree_frame(&self.token);
        let worker = tokio::task::spawn_blocking(move || {
            let mut channel = channel.lock().map_err(|_| ClientError::Closed)?;
            if channel.tree_exited {
                return Ok(());
            }
            let _write_result = channel
                .pipe
                .write_all(&request)
                .and_then(|()| channel.pipe.flush());
            // A natural tree exit can race the force request and leave the exact
            // acknowledgement buffered even when the final write observes EOF.
            let acknowledgement =
                read_supervisor_frame(&mut channel.pipe).map_err(|_| ClientError::Closed)?;
            if acknowledgement != SUPERVISOR_TREE_EXITED_ACK {
                return Err(ClientError::Closed);
            }
            channel.tree_exited = true;
            Ok(())
        });
        tokio::time::timeout(SUPERVISOR_CONTROL_TIMEOUT, worker)
            .await
            .map_err(|_| ClientError::Closed)?
            .map_err(|_| ClientError::Closed)?
    }

    pub(super) async fn wait_tree_exit(&self) -> Result<(), ClientError> {
        let channel = Arc::clone(&self.channel);
        let worker = tokio::task::spawn_blocking(move || {
            let mut channel = channel.lock().map_err(|_| ClientError::Closed)?;
            if channel.tree_exited {
                return Ok(());
            }
            let acknowledgement =
                read_supervisor_frame(&mut channel.pipe).map_err(|_| ClientError::Closed)?;
            if acknowledgement != SUPERVISOR_TREE_EXITED_ACK {
                return Err(ClientError::Closed);
            }
            channel.tree_exited = true;
            Ok(())
        });
        tokio::time::timeout(SUPERVISOR_CONTROL_TIMEOUT, worker)
            .await
            .map_err(|_| ClientError::Closed)?
            .map_err(|_| ClientError::Closed)?
    }
}

#[cfg(windows)]
pub(super) fn supervisor_command(
    specification: &CodexRuntimeCommand,
) -> Result<(Command, String, String), ClientError> {
    use std::os::windows::process::CommandExt;

    let configured_executable = specification
        .process_supervisor
        .as_ref()
        .ok_or(ClientError::Spawn)?;
    if !configured_executable.is_absolute() {
        return Err(ClientError::Spawn);
    }
    let executable = configured_executable
        .canonicalize()
        .map_err(|_| ClientError::Spawn)?;
    if !executable.is_file() {
        return Err(ClientError::Spawn);
    }
    let (pipe_suffix, token) = random_supervisor_credentials()?;
    let pipe = format!("{SUPERVISOR_PIPE_PREFIX}{pipe_suffix}");
    let mut command = Command::new(&executable);
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    command
        .args(supervisor_run_arguments(
            &pipe,
            std::process::id(),
            &specification.executable,
            specification.arguments(),
        ))
        .env(SUPERVISOR_TOKEN_ENV, &token)
        .as_std_mut()
        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    if let Some(provider_catalog) = &specification.provider_catalog {
        command.env(super::PROVIDER_CATALOG_ENV, provider_catalog);
    }
    if let Some(local_account_id) = &specification.local_account_id {
        command.env(super::LOCAL_ACCOUNT_ID_ENV, local_account_id);
    }
    Ok((command, pipe, token))
}

#[cfg(any(windows, test))]
pub(super) fn supervisor_attach_frame(token: &str) -> Vec<u8> {
    format!("{{\"schemaVersion\":1,\"token\":\"{token}\",\"command\":\"attach\"}}\n").into_bytes()
}

#[cfg(any(windows, test))]
pub(super) fn supervisor_force_tree_frame(token: &str) -> Vec<u8> {
    format!("{{\"schemaVersion\":1,\"token\":\"{token}\",\"command\":\"forceTree\"}}\n")
        .into_bytes()
}

#[cfg(windows)]
fn read_supervisor_frame(reader: &mut File) -> std::io::Result<Vec<u8>> {
    let mut frame = Vec::new();
    let mut byte = [0_u8; 1];
    loop {
        if frame.len() == SUPERVISOR_FRAME_LIMIT {
            return Err(std::io::Error::from(std::io::ErrorKind::InvalidData));
        }
        if reader.read(&mut byte)? == 0 {
            return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof));
        }
        frame.push(byte[0]);
        if byte[0] == b'\n' {
            return Ok(frame);
        }
    }
}

#[cfg(windows)]
fn random_supervisor_credentials() -> Result<(String, String), ClientError> {
    let mut pipe = [0_u8; 16];
    let mut token = [0_u8; 32];
    getrandom::fill(&mut pipe).map_err(|_| ClientError::Spawn)?;
    getrandom::fill(&mut token).map_err(|_| ClientError::Spawn)?;
    Ok((lower_hex(&pipe), lower_hex(&token)))
}

#[cfg(any(windows, test))]
pub(super) fn lower_hex(bytes: &[u8]) -> String {
    use std::fmt::Write;

    let mut encoded = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(&mut encoded, "{byte:02x}").expect("writing into String cannot fail");
    }
    encoded
}

#[cfg(any(windows, test))]
pub(super) fn supervisor_run_arguments(
    pipe: &str,
    parent_pid: u32,
    target: &std::path::Path,
    target_arguments: Vec<OsString>,
) -> Vec<OsString> {
    let mut arguments = vec![
        OsString::from("run"),
        OsString::from("--pipe"),
        OsString::from(pipe),
        OsString::from("--parent-pid"),
        OsString::from(parent_pid.to_string()),
        OsString::from("--"),
        target.as_os_str().to_owned(),
    ];
    arguments.extend(target_arguments);
    arguments
}

#[cfg(windows)]
pub(super) fn has_quarantined_supervisor() -> bool {
    QUARANTINED_SUPERVISORS.load(Ordering::Acquire) != 0
}

#[cfg(windows)]
pub(super) fn quarantine_supervisor() {
    QUARANTINED_SUPERVISORS.fetch_add(1, Ordering::AcqRel);
}

#[cfg(windows)]
impl super::ProcessCleanup {
    pub(super) async fn run_windows(&mut self) -> Result<(), ClientError> {
        let child = self
            .child
            .as_mut()
            .expect("supervisor child is owned until reaped");
        let (terminal, tree_exit_acknowledged) =
            match tokio::time::timeout(super::GRACEFUL_SHUTDOWN_TIMEOUT, child.wait()).await {
                Ok(Ok(status)) => {
                    let terminal = classify_supervisor_exit(status.code());
                    let acknowledged = if terminal == SupervisorTerminal::HandledFailureEmpty {
                        false
                    } else {
                        self.supervisor
                            .as_ref()
                            .expect("supervisor control accompanies the child")
                            .wait_tree_exit()
                            .await
                            .is_ok()
                    };
                    (terminal, acknowledged)
                }
                Ok(Err(_)) => (SupervisorTerminal::Unproven, false),
                Err(_) => {
                    let tree_exit_acknowledged = self
                        .supervisor
                        .as_ref()
                        .expect("supervisor control accompanies the child")
                        .force_stop_tree()
                        .await
                        .is_ok();
                    // The stop client can lose a race with a naturally closing run owner. Its
                    // non-zero exit is therefore not terminal evidence by itself: make one bounded
                    // observation of the wrapper and classify only its frozen terminal codes.
                    match tokio::time::timeout(super::GRACEFUL_SHUTDOWN_TIMEOUT, child.wait()).await
                    {
                        Ok(Ok(status)) => (
                            classify_supervisor_exit(status.code()),
                            tree_exit_acknowledged,
                        ),
                        Ok(Err(_)) | Err(_) => {
                            (SupervisorTerminal::Unproven, tree_exit_acknowledged)
                        }
                    }
                }
            };

        let Some(result) = supervisor_terminal_result(terminal, tree_exit_acknowledged) else {
            self.enter_windows_quarantine();
            return Err(ClientError::Closed);
        };

        self.child.take();
        self.supervisor.take();
        self.client.close();
        self.client.wait_closed().await;
        if let Some(stderr_task) = self.stderr_task.take() {
            super::finish_stderr_classifier(stderr_task).await;
        }
        result
    }

    pub(super) fn enter_windows_quarantine(&mut self) {
        let Some(child) = self.child.take() else {
            return;
        };
        let control = self
            .supervisor
            .take()
            .expect("supervisor control accompanies the child");
        self.client.close();
        if let Some(stderr_task) = self.stderr_task.take() {
            stderr_task.abort();
        }
        quarantine_supervisor();
        // Unknown wrapper status is not a retryable cleanup state. Retain the exact
        // parent channel and wrapper owner until host termination and permanently
        // reject replacement generations instead of polling an unprovable PID.
        std::mem::forget((child, control));
    }
}
