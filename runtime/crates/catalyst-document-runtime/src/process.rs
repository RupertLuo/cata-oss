use std::collections::BTreeMap;
use std::ffi::OsString;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::AsyncRead;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::DocumentRuntimeCode;
use crate::DocumentRuntimeError;

const MAX_PROCESS_OUTPUT_BYTES: usize = 32 * 1024 * 1024;
const PROCESS_TREE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const PROCESS_TREE_POLL_INTERVAL: Duration = Duration::from_millis(5);

#[derive(Clone, Debug)]
pub struct ProcessRequest {
    pub executable: PathBuf,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
    pub timeout: Duration,
}

#[derive(Clone, Debug)]
pub struct ProcessResult {
    pub success: bool,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

pub type ProcessFuture<'a> =
    Pin<Box<dyn Future<Output = Result<ProcessResult, DocumentRuntimeError>> + Send + 'a>>;
pub type CancellationFuture<'a> = Pin<Box<dyn Future<Output = ()> + Send + 'a>>;

pub trait ProcessCancellation: Send + Sync {
    fn is_cancelled(&self) -> bool;
    fn cancelled(&self) -> CancellationFuture<'_>;
}

pub trait ProcessRunner: Send + Sync {
    fn run<'a>(&'a self, request: ProcessRequest) -> ProcessFuture<'a>;

    fn run_cancellable<'a>(
        &'a self,
        request: ProcessRequest,
        cancellation: &'a dyn ProcessCancellation,
    ) -> ProcessFuture<'a> {
        Box::pin(async move {
            tokio::select! {
                result = self.run(request) => result,
                _ = cancellation.cancelled() => Err(cancelled_error()),
            }
        })
    }
}

#[derive(Clone, Debug, Default)]
pub struct SystemProcessRunner;

// Unix cancellation is intentionally cooperative: the direct child is reaped through its
// `Child` handle and ordinary descendants are terminated through a dedicated process group.
// It is not an adversarial container and must only execute renderer bytes from an authorized
// exact private Skill release with verified ciphertext integrity. A trusted renderer must not
// daemonize, call `setsid`, or deliberately escape its inherited process group. Windows uses
// a Job Object and has a stronger kernel-enforced descendant boundary.

impl ProcessRunner for SystemProcessRunner {
    fn run<'a>(&'a self, request: ProcessRequest) -> ProcessFuture<'a> {
        Box::pin(run_system_process(request, None))
    }

    fn run_cancellable<'a>(
        &'a self,
        request: ProcessRequest,
        cancellation: &'a dyn ProcessCancellation,
    ) -> ProcessFuture<'a> {
        Box::pin(run_system_process(request, Some(cancellation)))
    }
}

async fn run_system_process(
    request: ProcessRequest,
    cancellation: Option<&dyn ProcessCancellation>,
) -> Result<ProcessResult, DocumentRuntimeError> {
    let mut command = Command::new(&request.executable);
    command
        .args(&request.args)
        .current_dir(&request.cwd)
        .envs(&request.env)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    process_tree::configure(&mut command);
    let mut child = command
        .spawn()
        .map_err(|_| DocumentRuntimeError::new(DocumentRuntimeCode::DocumentRenderFailed))?;
    let mut process_tree = match process_tree::ProcessTree::attach(&child) {
        Ok(process_tree) => process_tree,
        Err(_) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err(process_error());
        }
    };
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| DocumentRuntimeError::new(DocumentRuntimeCode::DocumentRenderFailed))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| DocumentRuntimeError::new(DocumentRuntimeCode::DocumentRenderFailed))?;
    let stdout = tokio::spawn(read_output(stdout));
    let stderr = tokio::spawn(read_output(stderr));
    let timeout = tokio::time::sleep(request.timeout);
    tokio::pin!(timeout);

    #[derive(Clone, Copy)]
    enum Completion {
        Exited(std::process::ExitStatus),
        Cancelled,
        TimedOut,
        WaitFailed,
    }
    let completion = match cancellation {
        Some(cancellation) => {
            tokio::select! {
                    status = child.wait() => status.map_or(Completion::WaitFailed, Completion::Exited),
                _ = cancellation.cancelled() => Completion::Cancelled,
                _ = &mut timeout => Completion::TimedOut,
            }
        }
        None => {
            tokio::select! {
                    status = child.wait() => status.map_or(Completion::WaitFailed, Completion::Exited),
                _ = &mut timeout => Completion::TimedOut,
            }
        }
    };

    let status = match completion {
        Completion::Exited(status) => {
            if process_tree.terminate().is_err()
                || wait_for_empty_process_tree(&process_tree).await.is_err()
            {
                stdout.abort();
                stderr.abort();
                let _ = stdout.await;
                let _ = stderr.await;
                return Err(process_error());
            }
            status
        }
        Completion::Cancelled | Completion::TimedOut | Completion::WaitFailed => {
            let tree_result = process_tree.terminate();
            let _ = child.start_kill();
            let wait_result = child.wait().await;
            let drain_result = if tree_result.is_ok() {
                wait_for_empty_process_tree(&process_tree).await
            } else {
                Err(std::io::Error::other("process tree termination failed"))
            };
            stdout.abort();
            stderr.abort();
            let _ = stdout.await;
            let _ = stderr.await;
            if tree_result.is_err() || wait_result.is_err() || drain_result.is_err() {
                return Err(process_error());
            }
            return Err(match completion {
                Completion::Cancelled => cancelled_error(),
                Completion::TimedOut => {
                    DocumentRuntimeError::new(DocumentRuntimeCode::DocumentRenderTimeout)
                }
                Completion::WaitFailed => process_error(),
                Completion::Exited(_) => unreachable!(),
            });
        }
    };
    let stdout = stdout.await;
    let stderr = stderr.await;
    let stdout = stdout.map_err(|_| process_error())??;
    let stderr = stderr.map_err(|_| process_error())??;
    if stdout.len().saturating_add(stderr.len()) > MAX_PROCESS_OUTPUT_BYTES {
        return Err(DocumentRuntimeError::new(
            DocumentRuntimeCode::DocumentRenderValidationFailed,
        ));
    }
    Ok(ProcessResult {
        success: status.success(),
        stdout,
        stderr,
    })
}

async fn wait_for_empty_process_tree(
    process_tree: &process_tree::ProcessTree,
) -> std::io::Result<()> {
    tokio::time::timeout(PROCESS_TREE_DRAIN_TIMEOUT, process_tree.wait_empty())
        .await
        .map_err(|_| {
            std::io::Error::new(std::io::ErrorKind::TimedOut, "process tree drain timed out")
        })?
}

async fn read_output(output: impl AsyncRead + Unpin) -> Result<Vec<u8>, DocumentRuntimeError> {
    let mut bytes = Vec::new();
    output
        .take((MAX_PROCESS_OUTPUT_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| process_error())?;
    Ok(bytes)
}

fn process_error() -> DocumentRuntimeError {
    DocumentRuntimeError::new(DocumentRuntimeCode::DocumentRenderFailed)
}

fn cancelled_error() -> DocumentRuntimeError {
    DocumentRuntimeError::new(DocumentRuntimeCode::DocumentRenderFailed)
}

#[cfg(unix)]
mod process_tree {
    use std::io;
    use std::os::unix::process::CommandExt;

    use tokio::process::{Child, Command};

    pub(super) fn configure(command: &mut Command) {
        command.as_std_mut().process_group(0);
    }

    pub(super) struct ProcessTree {
        process_group: i32,
        terminated: bool,
    }

    impl ProcessTree {
        pub(super) fn attach(child: &Child) -> io::Result<Self> {
            let process_group = child
                .id()
                .and_then(|id| i32::try_from(id).ok())
                .ok_or_else(|| io::Error::other("child process identifier unavailable"))?;
            Ok(Self {
                process_group,
                terminated: false,
            })
        }

        pub(super) fn terminate(&mut self) -> io::Result<()> {
            if self.terminated {
                return Ok(());
            }
            // SAFETY: the negative PID targets only the dedicated process group created above.
            let result = unsafe { libc::kill(-self.process_group, libc::SIGKILL) };
            if result == 0 {
                self.terminated = true;
                return Ok(());
            }
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(libc::ESRCH) {
                self.terminated = true;
                Ok(())
            } else {
                Err(error)
            }
        }

        pub(super) async fn wait_empty(&self) -> io::Result<()> {
            let mut poll = tokio::time::interval(super::PROCESS_TREE_POLL_INTERVAL);
            loop {
                poll.tick().await;
                // SAFETY: signal zero only probes the dedicated process group's existence.
                if unsafe { libc::kill(-self.process_group, 0) } == -1 {
                    let error = io::Error::last_os_error();
                    match error.raw_os_error() {
                        Some(libc::ESRCH) => return Ok(()),
                        Some(libc::EPERM) => {}
                        _ => return Err(error),
                    }
                }
            }
        }
    }

    impl Drop for ProcessTree {
        fn drop(&mut self) {
            let _ = self.terminate();
        }
    }
}

#[cfg(windows)]
mod process_tree {
    use std::ffi::c_void;
    use std::io;
    use std::mem::size_of;
    use std::os::windows::process::CommandExt;
    use std::ptr;

    use tokio::process::{Child, Command};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, TH32CS_SNAPTHREAD, THREADENTRY32, Thread32First, Thread32Next,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
        QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
    };
    use windows_sys::Win32::System::Threading::{
        CREATE_SUSPENDED, OpenThread, ResumeThread, THREAD_SUSPEND_RESUME,
    };

    pub(super) fn configure(command: &mut Command) {
        command.as_std_mut().creation_flags(CREATE_SUSPENDED);
    }

    pub(super) struct ProcessTree {
        job: HANDLE,
        terminated: bool,
    }

    // SAFETY: a Job Object handle is a kernel-managed value that may be used and
    // closed from any thread; `ProcessTree` retains unique ownership of it.
    unsafe impl Send for ProcessTree {}
    // SAFETY: immutable Job Object queries are thread-safe, and Rust prevents the
    // uniquely owned handle from being dropped while a shared reference exists.
    unsafe impl Sync for ProcessTree {}

    impl ProcessTree {
        pub(super) fn attach(child: &Child) -> io::Result<Self> {
            let process = child
                .raw_handle()
                .map(|handle| handle as HANDLE)
                .ok_or_else(|| io::Error::other("child process handle unavailable"))?;
            // SAFETY: null security/name pointers request an unnamed job with default security.
            let job = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
            if job.is_null() {
                return Err(io::Error::last_os_error());
            }
            let tree = Self {
                job,
                terminated: false,
            };
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            // SAFETY: `limits` has the exact layout and size required by this information class.
            let configured = unsafe {
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    (&raw const limits).cast::<c_void>(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if configured == 0 {
                return Err(io::Error::last_os_error());
            }
            // The child is CREATE_SUSPENDED, closing the assignment race before it can spawn.
            // Assignment failure (including an incompatible parent job) is fail-closed.
            let assigned = unsafe { AssignProcessToJobObject(job, process) };
            if assigned == 0 {
                return Err(io::Error::last_os_error());
            }
            resume_primary_thread(
                child
                    .id()
                    .ok_or_else(|| io::Error::other("child process identifier unavailable"))?,
            )?;
            Ok(tree)
        }

        pub(super) fn terminate(&mut self) -> io::Result<()> {
            if self.terminated {
                return Ok(());
            }
            // SAFETY: `job` is an owned, live Job Object handle.
            if unsafe { TerminateJobObject(self.job, 1) } == 0 {
                return Err(io::Error::last_os_error());
            }
            self.terminated = true;
            Ok(())
        }

        pub(super) async fn wait_empty(&self) -> io::Result<()> {
            let mut poll = tokio::time::interval(super::PROCESS_TREE_POLL_INTERVAL);
            loop {
                poll.tick().await;
                let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
                // SAFETY: `accounting` has the exact layout and size requested here.
                let queried = unsafe {
                    QueryInformationJobObject(
                        self.job,
                        JobObjectBasicAccountingInformation,
                        (&raw mut accounting).cast::<c_void>(),
                        size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                        ptr::null_mut(),
                    )
                };
                if queried == 0 {
                    return Err(io::Error::last_os_error());
                }
                if accounting.ActiveProcesses == 0 {
                    return Ok(());
                }
            }
        }
    }

    impl Drop for ProcessTree {
        fn drop(&mut self) {
            // KILL_ON_JOB_CLOSE is the final fail-closed containment backstop.
            unsafe { CloseHandle(self.job) };
        }
    }

    fn resume_primary_thread(process_id: u32) -> io::Result<()> {
        // SAFETY: Toolhelp returns an owned snapshot handle checked below.
        let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
        if snapshot == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..THREADENTRY32::default()
        };
        // SAFETY: `entry` advertises its exact initialized size.
        let mut found = unsafe { Thread32First(snapshot, &mut entry) } != 0;
        while found {
            if entry.th32OwnerProcessID == process_id {
                // SAFETY: the thread ID came from the live Toolhelp snapshot.
                let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
                if !thread.is_null() {
                    // SAFETY: `thread` is opened with THREAD_SUSPEND_RESUME access.
                    let resumed = unsafe { ResumeThread(thread) };
                    unsafe { CloseHandle(thread) };
                    unsafe { CloseHandle(snapshot) };
                    if resumed != u32::MAX {
                        return Ok(());
                    }
                    return Err(io::Error::last_os_error());
                }
            }
            // SAFETY: snapshot and entry remain valid for enumeration.
            found = unsafe { Thread32Next(snapshot, &mut entry) } != 0;
        }
        unsafe { CloseHandle(snapshot) };
        Err(io::Error::other("suspended child thread unavailable"))
    }
}

#[cfg(not(any(unix, windows)))]
mod process_tree {
    use std::io;

    use tokio::process::{Child, Command};

    pub(super) fn configure(_command: &mut Command) {}

    pub(super) struct ProcessTree;

    impl ProcessTree {
        pub(super) fn attach(_child: &Child) -> io::Result<Self> {
            Ok(Self)
        }

        pub(super) fn terminate(&mut self) -> io::Result<()> {
            Ok(())
        }

        pub(super) async fn wait_empty(&self) -> io::Result<()> {
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    use tokio::sync::Notify;

    use super::*;

    struct TestCancellation {
        cancelled: AtomicBool,
        notify: Notify,
    }

    impl TestCancellation {
        fn new() -> Self {
            Self {
                cancelled: AtomicBool::new(false),
                notify: Notify::new(),
            }
        }

        fn cancel(&self) {
            self.cancelled.store(true, Ordering::Release);
            self.notify.notify_waiters();
        }
    }

    impl ProcessCancellation for TestCancellation {
        fn is_cancelled(&self) -> bool {
            self.cancelled.load(Ordering::Acquire)
        }

        fn cancelled(&self) -> CancellationFuture<'_> {
            Box::pin(async move {
                loop {
                    let notified = self.notify.notified();
                    if self.is_cancelled() {
                        return;
                    }
                    notified.await;
                }
            })
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancellation_kills_the_cooperative_process_group_and_reaps_the_direct_child() {
        let temp = tempfile::tempdir().unwrap();
        let started = temp.path().join("started");
        let grandchild_started = temp.path().join("grandchild-started");
        let late = temp.path().join("late");
        let cancellation = Arc::new(TestCancellation::new());
        let child_cancellation = Arc::clone(&cancellation);
        let request = ProcessRequest {
            executable: std::env::current_exe().unwrap(),
            args: vec![
                "--ignored".into(),
                "--exact".into(),
                "process::tests::cancellation_child_fixture".into(),
            ],
            cwd: temp.path().to_path_buf(),
            env: BTreeMap::from([
                (
                    "CATALYST_PROCESS_TEST_STARTED".to_string(),
                    started.display().to_string(),
                ),
                (
                    "CATALYST_PROCESS_TEST_LATE".to_string(),
                    late.display().to_string(),
                ),
                (
                    "CATALYST_PROCESS_TEST_GRANDCHILD_STARTED".to_string(),
                    grandchild_started.display().to_string(),
                ),
            ]),
            timeout: Duration::from_secs(30),
        };
        let execution = tokio::spawn(async move {
            SystemProcessRunner
                .run_cancellable(request, child_cancellation.as_ref())
                .await
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while !started.is_file() || !grandchild_started.is_file() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        let pid = fs::read_to_string(&started).unwrap();
        let grandchild_pid = fs::read_to_string(&grandchild_started).unwrap();

        cancellation.cancel();
        assert!(execution.await.unwrap().is_err());
        assert!(!late.exists());
        let direct_alive = std::process::Command::new("kill")
            .args(["-0", pid.trim()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success();
        let grandchild_alive = std::process::Command::new("kill")
            .args(["-0", grandchild_pid.trim()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .unwrap()
            .success();
        if grandchild_alive {
            let _ = std::process::Command::new("kill")
                .args(["-9", grandchild_pid.trim()])
                .status();
        }
        assert!(!direct_alive, "cancelled direct child was not reaped");
        assert!(!grandchild_alive, "cancelled grandchild survived");
        assert!(
            !late.exists(),
            "cancelled grandchild performed a late write"
        );
    }

    #[test]
    #[ignore = "launched by cancellation_kills_the_cooperative_process_group_and_reaps_the_direct_child"]
    fn cancellation_child_fixture() {
        let Ok(started) = std::env::var("CATALYST_PROCESS_TEST_STARTED") else {
            return;
        };
        let late = std::env::var("CATALYST_PROCESS_TEST_LATE").unwrap();
        fs::write(started, std::process::id().to_string()).unwrap();
        let grandchild_started = std::env::var("CATALYST_PROCESS_TEST_GRANDCHILD_STARTED").unwrap();
        let mut grandchild = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "process::tests::cancellation_grandchild_fixture",
            ])
            .env("CATALYST_PROCESS_TEST_LATE", &late)
            .env(
                "CATALYST_PROCESS_TEST_GRANDCHILD_STARTED",
                grandchild_started,
            )
            .spawn()
            .unwrap();
        std::thread::sleep(Duration::from_secs(30));
        grandchild.wait().unwrap();
        fs::write(late, b"late").unwrap();
    }

    #[test]
    #[ignore = "launched by cancellation_child_fixture"]
    fn cancellation_grandchild_fixture() {
        let started = std::env::var("CATALYST_PROCESS_TEST_GRANDCHILD_STARTED").unwrap();
        let late = std::env::var("CATALYST_PROCESS_TEST_LATE").unwrap();
        fs::write(started, std::process::id().to_string()).unwrap();
        std::thread::sleep(Duration::from_millis(500));
        fs::write(late, b"late").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn unix_cleanup_never_enumerates_or_signals_bare_descendant_pids() {
        let source = include_str!("process.rs");
        for forbidden in [
            concat!("proc_", "listchildpids"),
            concat!("read_dir(\"", "/proc\")"),
            concat!("children", "_of("),
        ] {
            assert!(
                !source.contains(forbidden),
                "Unix cleanup must not reintroduce PID enumeration: {forbidden}"
            );
        }
    }
}
