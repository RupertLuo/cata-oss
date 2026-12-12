use std::{
    collections::BTreeMap,
    ffi::{OsString, c_void},
    fs::OpenOptions,
    io::{Read, Write},
    mem::size_of,
    os::windows::{ffi::OsStringExt, fs::MetadataExt},
    path::{Path, PathBuf},
    sync::mpsc::{self, Receiver},
    thread,
    time::Duration,
};

use catalyst_doctor_engine::{
    ComponentId, MAX_STAGE_ACK_BYTES, NATIVE_PREFLIGHT_FAILED_SUPPORT_CODE,
    NATIVE_PREFLIGHT_TIMEOUT_SUPPORT_CODE, STARTUP_STAGE_ACK_TIMEOUT_MS, StageWireFrame,
    StartupStage, StartupStageAck, StartupStageEvent, WINDOWS_CHILD_EXIT_SIGNAL_GRACE_MS,
    WINDOWS_NATIVE_PREFLIGHT_TIMEOUT_MS,
};
use windows::{
    Win32::{
        Foundation::{CloseHandle, ERROR_PIPE_CONNECTED, GetLastError, HANDLE, HLOCAL, LocalFree},
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
                SDDL_REVISION_1,
            },
            GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
            TOKEN_USER, TokenUser,
        },
        Storage::FileSystem::{
            FILE_ATTRIBUTE_REPARSE_POINT, PIPE_ACCESS_DUPLEX, ReadFile, WriteFile,
        },
        System::{
            Pipes::{
                ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_TYPE_BYTE, PIPE_WAIT,
            },
            Threading::{
                CREATE_UNICODE_ENVIRONMENT, CreateProcessW, GetCurrentProcess, GetExitCodeProcess,
                OpenProcessToken, PROCESS_INFORMATION, STARTUPINFOW,
            },
        },
        UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW},
    },
    core::{PCWSTR, PWSTR},
};

use crate::windows::{electron_runtime_recovery::RecoveryFailure, startup_blocking_support_code};
use crate::{
    BoundedTaskError, ChildHandle, ElectronLaunch, LaunchError, LaunchPlatform, LaunchSignal,
    StageChannelServer, StartupSession, receive_supervision_signal, run_owned_task_with_timeout,
};

const PIPE_BUFFER_BYTES: u32 = 8_193;

pub struct WindowsPlatform {
    child: Option<OwnedHandle>,
    pipe: Option<OwnedHandle>,
    channel: Option<StageChannelServer>,
    signal_receiver: Option<Receiver<LaunchSignal>>,
    session: Option<StartupSession>,
}

impl WindowsPlatform {
    pub const fn new() -> Self {
        Self {
            child: None,
            pipe: None,
            channel: None,
            signal_receiver: None,
            session: None,
        }
    }
}

impl Default for WindowsPlatform {
    fn default() -> Self {
        Self::new()
    }
}

impl LaunchPlatform for WindowsPlatform {
    fn prepare_launch_environment(&mut self) -> Result<PathBuf, &'static str> {
        match run_owned_task_with_timeout(
            "catalyst-native-preflight",
            Duration::from_millis(WINDOWS_NATIVE_PREFLIGHT_TIMEOUT_MS),
            resolve_and_preflight_install_root,
        ) {
            Ok(result) => result,
            Err(BoundedTaskError::DeadlineExceeded) => Err(NATIVE_PREFLIGHT_TIMEOUT_SUPPORT_CODE),
            Err(BoundedTaskError::WorkerUnavailable) => Err(NATIVE_PREFLIGHT_FAILED_SUPPORT_CODE),
        }
    }

    fn start_stage_channel(&mut self, session: &StartupSession) -> Result<(), LaunchError> {
        self.session = Some(session.clone());
        self.pipe = Some(create_user_only_pipe(&session.stage_pipe)?);
        self.channel = Some(
            StageChannelServer::create(&session.credential, &session.startup_session_id)
                .map_err(|_| LaunchError::Platform)?,
        );
        Ok(())
    }

    fn spawn_electron(&mut self, request: &ElectronLaunch) -> Result<ChildHandle, LaunchError> {
        let process = create_process(request)?;
        let pid = process.pid;
        if let (Some(channel), Some(pipe)) = (self.channel.take(), self.pipe.take()) {
            let (sender, receiver) = mpsc::channel();
            let watcher = thread::Builder::new()
                .name("catalyst-startup-stage-pipe".into())
                .spawn(move || run_stage_pipe(pipe, channel, sender));
            if watcher.is_ok() {
                self.signal_receiver = Some(receiver);
            }
        }
        self.child = Some(process.handle);
        Ok(ChildHandle::from_pid(pid))
    }

    fn next_signal(&mut self, deadline_ms: u64) -> Result<LaunchSignal, LaunchError> {
        let receiver = self
            .signal_receiver
            .as_ref()
            .ok_or(LaunchError::SignalClosed)?;
        let child = self.child.as_ref();
        receive_supervision_signal(
            receiver,
            Duration::from_millis(deadline_ms),
            Duration::from_millis(WINDOWS_CHILD_EXIT_SIGNAL_GRACE_MS),
            || child_exit_code(child),
        )
    }

    fn show_startup_failure(
        &mut self,
        session: &StartupSession,
        code: &str,
        _facts: &BTreeMap<String, String>,
    ) -> Result<(), LaunchError> {
        #[cfg(feature = "startup-fault-injection")]
        if std::env::var("CATALYST_TEST_BUILD").as_deref() == Ok("1") {
            return Ok(());
        }
        show_startup_failure(code, &session.incident_id);
        Ok(())
    }
}

fn native_preflight_support_code(install_root: &Path) -> Option<&'static str> {
    if let Err(failure) =
        crate::windows::electron_runtime_recovery::ensure_ffmpeg_ready(install_root)
    {
        return Some(match failure {
            RecoveryFailure::InstallIntegrity => "CAT-INSTALL-INTEGRITY-FAILED",
            RecoveryFailure::RecoveryFailed => "CAT-ELECTRON-RUNTIME-RECOVERY-FAILED",
        });
    }
    startup_blocking_support_code(install_root)
}

fn resolve_and_preflight_install_root() -> Result<PathBuf, &'static str> {
    let launcher = std::env::current_exe().map_err(|_| "CAT-INSTALL-ROOT-INVALID")?;
    reject_reparse_point(&launcher).map_err(|_| "CAT-INSTALL-ROOT-INVALID")?;
    let install_root = launcher.parent().ok_or("CAT-INSTALL-ROOT-INVALID")?;
    reject_reparse_point(install_root).map_err(|_| "CAT-INSTALL-ROOT-INVALID")?;
    let install_root = install_root
        .canonicalize()
        .map_err(|_| "CAT-INSTALL-ROOT-INVALID")?;
    if let Some(code) = native_preflight_support_code(&install_root) {
        return Err(code);
    }
    Ok(install_root)
}

fn child_exit_code(child: Option<&OwnedHandle>) -> Result<Option<i32>, LaunchError> {
    let Some(child) = child else {
        return Ok(None);
    };
    let mut code = 0_u32;
    // SAFETY: child owns a valid process handle and code points to writable memory.
    unsafe { GetExitCodeProcess(child.0, &mut code) }.map_err(|_| LaunchError::Platform)?;
    if code == 259 {
        Ok(None)
    } else {
        Ok(Some(code as i32))
    }
}

struct SpawnedProcess {
    handle: OwnedHandle,
    pid: u32,
}

struct OwnedHandle(HANDLE);

// Windows kernel handles may be waited on and closed from another thread.
unsafe impl Send for OwnedHandle {}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        // SAFETY: OwnedHandle is constructed only from owned, valid handles and drops once.
        let _ = unsafe { CloseHandle(self.0) };
    }
}

fn create_process(request: &ElectronLaunch) -> Result<SpawnedProcess, LaunchError> {
    if !request.executable.is_file() {
        return Err(LaunchError::Platform);
    }
    reject_reparse_point(&request.executable)?;
    // canonicalize() produces a verbatim path on Windows. Electron exits during native bootstrap
    // when that path is passed as lpApplicationName, so retain it for validation but not spawning.
    let executable = win32_process_path(&request.executable);
    let application = wide_os(executable.as_os_str());
    let mut command_line = build_command_line(&executable, &request.arguments);
    let current_directory = executable.parent().ok_or(LaunchError::Platform)?;
    let current_directory = wide_os(current_directory.as_os_str());
    let environment = environment_block(&request.environment);
    let startup = STARTUPINFOW {
        cb: size_of::<STARTUPINFOW>() as u32,
        ..Default::default()
    };
    let mut process = PROCESS_INFORMATION::default();
    // SAFETY: all strings and the environment block are NUL-terminated and remain alive;
    // output structures are valid and no handles are inherited.
    unsafe {
        CreateProcessW(
            PCWSTR(application.as_ptr()),
            Some(PWSTR(command_line.as_mut_ptr())),
            None,
            None,
            false,
            CREATE_UNICODE_ENVIRONMENT,
            Some(environment.as_ptr().cast::<c_void>()),
            PCWSTR(current_directory.as_ptr()),
            &startup,
            &mut process,
        )
    }
    .map_err(|_| LaunchError::Platform)?;
    // SAFETY: CreateProcessW returned an owned thread handle that is not otherwise used.
    unsafe { CloseHandle(process.hThread) }.map_err(|_| LaunchError::Platform)?;
    Ok(SpawnedProcess {
        handle: OwnedHandle(process.hProcess),
        pid: process.dwProcessId,
    })
}

fn run_stage_pipe(
    pipe: OwnedHandle,
    mut channel: StageChannelServer,
    sender: mpsc::Sender<LaunchSignal>,
) {
    // SAFETY: pipe owns a valid server-side named-pipe handle and no OVERLAPPED is used.
    let connected = unsafe { ConnectNamedPipe(pipe.0, None) };
    if connected.is_err() {
        // SAFETY: GetLastError is read immediately after ConnectNamedPipe on this thread.
        let already_connected = unsafe { GetLastError() } == ERROR_PIPE_CONNECTED;
        if !already_connected {
            return;
        }
    }

    let mut pending = Vec::new();
    loop {
        let mut buffer = [0_u8; PIPE_BUFFER_BYTES as usize];
        let mut read = 0_u32;
        // SAFETY: pipe remains valid and buffer/read are writable for the duration of the call.
        if unsafe { ReadFile(pipe.0, Some(&mut buffer), Some(&mut read), None) }.is_err() {
            return;
        }
        if read == 0 {
            return;
        }
        pending.extend_from_slice(&buffer[..read as usize]);
        if pending.len() > PIPE_BUFFER_BYTES as usize {
            return;
        }
        while let Some(newline) = pending.iter().position(|byte| *byte == b'\n') {
            let mut frame: Vec<u8> = pending.drain(..=newline).collect();
            frame.pop();
            let Ok(event) = channel.accept_frame(&frame) else {
                return;
            };
            if event.stage == StartupStage::StartupCompleted {
                if write_startup_ack(pipe, &event) {
                    let _ = sender.send(LaunchSignal::StartupCompleted);
                }
                return;
            }
            if sender.send(LaunchSignal::StageProgress(event)).is_err() {
                return;
            }
        }
    }
}

fn write_startup_ack(pipe: OwnedHandle, event: &StartupStageEvent) -> bool {
    let Ok(ack) = StartupStageAck::accepted(event) else {
        return false;
    };
    let Ok(mut encoded) = serde_json::to_vec(&ack) else {
        return false;
    };
    encoded.push(b'\n');
    if encoded.len() > MAX_STAGE_ACK_BYTES {
        return false;
    }
    matches!(
        run_owned_task_with_timeout(
            "catalyst-startup-stage-ack",
            Duration::from_millis(STARTUP_STAGE_ACK_TIMEOUT_MS),
            move || write_startup_ack_frame(pipe, &encoded),
        ),
        Ok(Ok(()))
    )
}

fn write_startup_ack_frame(pipe: OwnedHandle, encoded: &[u8]) -> Result<(), LaunchError> {
    let mut written = 0_u32;
    // SAFETY: the worker exclusively owns the connected pipe; encoded/written remain valid for
    // the synchronous call and the bounded ACK is smaller than the configured pipe buffer.
    unsafe { WriteFile(pipe.0, Some(encoded), Some(&mut written), None) }
        .map_err(|_| LaunchError::Platform)?;
    if written as usize != encoded.len() {
        return Err(LaunchError::Platform);
    }
    Ok(())
}

fn create_user_only_pipe(name: &str) -> Result<OwnedHandle, LaunchError> {
    create_user_only_pipe_with_access(name, PIPE_ACCESS_DUPLEX)
}

fn create_user_only_pipe_with_access(
    name: &str,
    access: windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES,
) -> Result<OwnedHandle, LaunchError> {
    let sid = current_user_sid()?;
    let sddl = wide(&format!("D:P(A;;GA;;;{sid})"));
    let mut descriptor = PSECURITY_DESCRIPTOR::default();
    // SAFETY: SDDL is NUL-terminated; descriptor points to writable output storage.
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
    }
    .map_err(|_| LaunchError::Platform)?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: false.into(),
    };
    let name = wide(name);
    // SAFETY: name and security attributes are valid for this call; the descriptor is freed below.
    let handle = unsafe {
        CreateNamedPipeW(
            PCWSTR(name.as_ptr()),
            access,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            PIPE_BUFFER_BYTES,
            PIPE_BUFFER_BYTES,
            0,
            Some(&attributes),
        )
    };
    // SAFETY: descriptor was allocated by LocalAlloc through the conversion API.
    let _ = unsafe { LocalFree(Some(HLOCAL(descriptor.0))) };
    if handle.is_invalid() {
        Err(LaunchError::Platform)
    } else {
        Ok(OwnedHandle(handle))
    }
}

fn current_user_sid() -> Result<String, LaunchError> {
    let mut token = HANDLE::default();
    // SAFETY: token is writable and GetCurrentProcess returns a valid pseudo-handle.
    unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }
        .map_err(|_| LaunchError::Platform)?;
    let token = OwnedHandle(token);
    let mut needed = 0_u32;
    // SAFETY: a zero-sized first query is the documented way to obtain the required size.
    let _ = unsafe { GetTokenInformation(token.0, TokenUser, None, 0, &mut needed) };
    if needed < size_of::<TOKEN_USER>() as u32 {
        return Err(LaunchError::Platform);
    }
    let words = (needed as usize).div_ceil(size_of::<usize>());
    let mut buffer = vec![0_usize; words];
    // SAFETY: buffer is suitably aligned and at least `needed` bytes long.
    unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            Some(buffer.as_mut_ptr().cast::<c_void>()),
            needed,
            &mut needed,
        )
    }
    .map_err(|_| LaunchError::Platform)?;
    // SAFETY: GetTokenInformation initialized a TOKEN_USER at the start of the aligned buffer.
    let user = unsafe { &*(buffer.as_ptr().cast::<TOKEN_USER>()) };
    let mut sid_text = PWSTR::null();
    // SAFETY: TOKEN_USER contains a valid SID and sid_text is writable output storage.
    unsafe { ConvertSidToStringSidW(user.User.Sid, &mut sid_text) }
        .map_err(|_| LaunchError::Platform)?;
    // SAFETY: the conversion API returned a NUL-terminated string pointer.
    let sid = unsafe { PCWSTR(sid_text.0).to_string() }.map_err(|_| LaunchError::Platform)?;
    // SAFETY: sid_text was allocated by LocalAlloc through ConvertSidToStringSidW.
    let _ = unsafe { LocalFree(Some(HLOCAL(sid_text.0.cast::<c_void>()))) };
    Ok(sid)
}

pub fn run_launcher_smoke_child() -> Result<(), LaunchError> {
    write_test_stages(&[StartupStage::StartupCompleted])?;
    thread::sleep(Duration::from_secs(5));
    Ok(())
}

#[cfg(feature = "startup-fault-injection")]
pub fn run_launcher_fault_child(value: &str) -> Result<(), LaunchError> {
    use crate::TestFault;

    let fault = TestFault::parse(value).ok_or(LaunchError::Platform)?;
    let stages: &[StartupStage] = match fault {
        TestFault::ElectronSpawn => return Err(LaunchError::Platform),
        TestFault::ElectronReady => &[],
        TestFault::VendorCheck => &[StartupStage::ElectronReady],
        TestFault::LocalBackendSpawn => &[
            StartupStage::ElectronReady,
            StartupStage::VendorCheckComplete,
            StartupStage::LocalBackendSpawnRequested,
        ],
        TestFault::LocalBackendTransport => &[
            StartupStage::ElectronReady,
            StartupStage::VendorCheckComplete,
            StartupStage::LocalBackendSpawnRequested,
            StartupStage::LocalBackendProcessStarted,
        ],
        TestFault::RendererLoad => &[
            StartupStage::ElectronReady,
            StartupStage::VendorCheckComplete,
            StartupStage::LocalBackendSpawnRequested,
            StartupStage::LocalBackendProcessStarted,
            StartupStage::LocalBackendTransportReady,
            StartupStage::RendererLoadStarted,
        ],
    };
    if !stages.is_empty() {
        write_test_stages(stages)?;
    }
    thread::sleep(Duration::from_millis(500));
    Ok(())
}

#[cfg(feature = "startup-fault-injection")]
pub fn write_startup_test_result(outcome: &crate::LaunchOutcome) -> Result<(), LaunchError> {
    let result_id = std::env::var("CATALYST_TEST_RESULT_ID").map_err(|_| LaunchError::Platform)?;
    if result_id.is_empty()
        || result_id.len() > 64
        || !result_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err(LaunchError::Platform);
    }
    let (status, incident_id, startup_session_id, code, last_confirmed_stage) = match outcome {
        crate::LaunchOutcome::Started => ("Started", None, None, None, None),
        crate::LaunchOutcome::StartupFailed {
            incident_id,
            code,
            last_confirmed_stage,
        } => {
            let suffix = incident_id
                .strip_prefix("incident-")
                .ok_or(LaunchError::Platform)?;
            (
                "StartupFailed",
                Some(incident_id.as_str()),
                Some(format!("startup-{suffix}")),
                Some(code.as_str()),
                last_confirmed_stage
                    .and_then(|stage| serde_json::to_value(stage).ok())
                    .and_then(|value| value.as_str().map(str::to_owned)),
            )
        }
    };
    let directory = diagnostics_directory()?.join("acceptance");
    std::fs::create_dir_all(&directory).map_err(|_| LaunchError::Platform)?;
    reject_reparse_point(&directory)?;
    let destination = directory.join(format!("{result_id}.json"));
    let temporary = directory.join(format!("{result_id}.{}.tmp", std::process::id()));
    let document = serde_json::json!({
        "schemaVersion": 1,
        "resultId": result_id,
        "status": status,
        "incidentId": incident_id,
        "startupSessionId": startup_session_id,
        "supportCode": code,
        "lastConfirmedStage": last_confirmed_stage,
    });
    let encoded = serde_json::to_vec(&document).map_err(|_| LaunchError::Platform)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|_| LaunchError::Platform)?;
    file.write_all(&encoded)
        .map_err(|_| LaunchError::Platform)?;
    file.flush().map_err(|_| LaunchError::Platform)?;
    drop(file);
    std::fs::rename(&temporary, destination).map_err(|_| LaunchError::Platform)
}

fn write_test_stages(stages: &[StartupStage]) -> Result<(), LaunchError> {
    let startup_session_id =
        std::env::var(crate::STARTUP_SESSION_ENV).map_err(|_| LaunchError::Platform)?;
    let stage_pipe = std::env::var(crate::STAGE_PIPE_ENV).map_err(|_| LaunchError::Platform)?;
    let credential =
        std::env::var(crate::STAGE_CREDENTIAL_ENV).map_err(|_| LaunchError::Platform)?;
    // The credential is needed only for this one frame and must not remain in inherited state.
    unsafe { std::env::remove_var(crate::STAGE_CREDENTIAL_ENV) };
    let process_instance_id = format!("launcher-smoke-{}", std::process::id());
    let mut frames = Vec::new();
    let mut terminal_event = None;
    for (index, stage) in stages.iter().copied().enumerate() {
        let component = match stage {
            StartupStage::ElectronReady => ComponentId::ElectronShell,
            StartupStage::VendorCheckComplete => ComponentId::Installation,
            StartupStage::LocalBackendSpawnRequested
            | StartupStage::LocalBackendProcessStarted
            | StartupStage::LocalBackendTransportReady => ComponentId::LocalBackend,
            StartupStage::RendererLoadStarted
            | StartupStage::RendererReady
            | StartupStage::StartupCompleted => ComponentId::Renderer,
            _ => ComponentId::Launcher,
        };
        let wire = StageWireFrame {
            credential: credential.clone(),
            event: StartupStageEvent {
                schema_version: 1,
                startup_session_id: startup_session_id.clone(),
                process_instance_id: process_instance_id.clone(),
                sequence: index as u64 + 1,
                monotonic_ms: index as u64,
                stage,
                component,
                facts: BTreeMap::new(),
            },
        };
        wire.event.validate().map_err(|_| LaunchError::Platform)?;
        if wire.event.stage == StartupStage::StartupCompleted {
            terminal_event = Some(wire.event.clone());
        }
        frames.extend(serde_json::to_vec(&wire).map_err(|_| LaunchError::Platform)?);
        frames.push(b'\n');
    }
    let mut pipe = OpenOptions::new()
        .read(true)
        .write(true)
        .open(stage_pipe)
        .map_err(|_| LaunchError::Platform)?;
    pipe.write_all(&frames).map_err(|_| LaunchError::Platform)?;
    pipe.flush().map_err(|_| LaunchError::Platform)?;
    if let Some(event) = terminal_event {
        let expected = StartupStageAck::accepted(&event).map_err(|_| LaunchError::Platform)?;
        let received = run_owned_task_with_timeout(
            "catalyst-startup-stage-test-ack",
            Duration::from_millis(STARTUP_STAGE_ACK_TIMEOUT_MS),
            move || read_startup_ack(pipe),
        )
        .map_err(|_| LaunchError::Platform)??;
        if received != expected {
            return Err(LaunchError::Platform);
        }
    }
    Ok(())
}

fn read_startup_ack(mut pipe: std::fs::File) -> Result<StartupStageAck, LaunchError> {
    let mut encoded = [0_u8; MAX_STAGE_ACK_BYTES];
    let mut used = 0_usize;
    loop {
        if used == encoded.len() {
            return Err(LaunchError::Platform);
        }
        let read = pipe
            .read(&mut encoded[used..])
            .map_err(|_| LaunchError::Platform)?;
        if read == 0 {
            return Err(LaunchError::Platform);
        }
        used += read;
        if let Some(newline) = encoded[..used].iter().position(|byte| *byte == b'\n') {
            if newline + 1 != used {
                return Err(LaunchError::Platform);
            }
            let ack: StartupStageAck =
                serde_json::from_slice(&encoded[..newline]).map_err(|_| LaunchError::Platform)?;
            ack.validate().map_err(|_| LaunchError::Platform)?;
            return Ok(ack);
        }
    }
}

#[cfg(feature = "startup-fault-injection")]
fn diagnostics_directory() -> Result<PathBuf, LaunchError> {
    let local = std::env::var_os("LOCALAPPDATA").ok_or(LaunchError::Platform)?;
    Ok(PathBuf::from(local)
        .join("Catalyst")
        .join("Diagnostics")
        .join("startup"))
}

fn reject_reparse_point(path: &Path) -> Result<(), LaunchError> {
    let metadata = std::fs::symlink_metadata(path).map_err(|_| LaunchError::Platform)?;
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
        Err(LaunchError::Platform)
    } else {
        Ok(())
    }
}

fn environment_block(additions: &BTreeMap<String, String>) -> Vec<u16> {
    let mut values = BTreeMap::<String, String>::new();
    for (key, value) in std::env::vars() {
        if !matches!(
            key.as_str(),
            crate::STARTUP_SESSION_ENV | crate::STAGE_PIPE_ENV | crate::STAGE_CREDENTIAL_ENV
        ) {
            values.insert(key, value);
        }
    }
    values.extend(additions.clone());
    let mut block = Vec::new();
    for (key, value) in values {
        block.extend(format!("{key}={value}").encode_utf16());
        block.push(0);
    }
    block.push(0);
    block
}

fn build_command_line(executable: &Path, arguments: &[String]) -> Vec<u16> {
    let mut command = quote_windows_argument(&executable.to_string_lossy());
    for argument in arguments {
        command.push(' ');
        command.push_str(&quote_windows_argument(argument));
    }
    wide(&command)
}

fn quote_windows_argument(argument: &str) -> String {
    if !argument.is_empty()
        && !argument
            .chars()
            .any(|character| character.is_whitespace() || character == '"')
    {
        return argument.into();
    }
    let mut quoted = String::from("\"");
    let mut backslashes = 0;
    for character in argument.chars() {
        if character == '\\' {
            backslashes += 1;
        } else if character == '"' {
            quoted.push_str(&"\\".repeat(backslashes * 2 + 1));
            quoted.push('"');
            backslashes = 0;
        } else {
            quoted.push_str(&"\\".repeat(backslashes));
            backslashes = 0;
            quoted.push(character);
        }
    }
    quoted.push_str(&"\\".repeat(backslashes * 2));
    quoted.push('"');
    quoted
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn show_launcher_failure() {
    show_startup_failure("CAT-LAUNCHER-INTERNAL", "unavailable");
}

fn show_startup_failure(code: &str, incident_id: &str) {
    let title = wide("Cata 无法启动");
    let message = wide(&format!(
        "Cata 启动未完成。请重新启动；若问题持续，请重新运行已签名安装器。\r\n\r\n支持代码：{code}\r\n事件：{incident_id}"
    ));
    // SAFETY: title/message are NUL-terminated and remain alive for the call.
    let _ = unsafe {
        MessageBoxW(
            None,
            PCWSTR(message.as_ptr()),
            PCWSTR(title.as_ptr()),
            MB_OK | MB_ICONERROR,
        )
    };
}

fn wide_os(value: &std::ffi::OsStr) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    value.encode_wide().chain(std::iter::once(0)).collect()
}

fn win32_process_path(path: &Path) -> PathBuf {
    use std::os::windows::ffi::OsStrExt;

    let encoded = path.as_os_str().encode_wide().collect::<Vec<_>>();
    let verbatim_prefix = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    if !encoded.starts_with(&verbatim_prefix) {
        return path.to_owned();
    }
    let unc_prefix = [b'U' as u16, b'N' as u16, b'C' as u16, b'\\' as u16];
    let ascii_uppercase = |value: u16| {
        if (b'a' as u16..=b'z' as u16).contains(&value) {
            value - (b'a' - b'A') as u16
        } else {
            value
        }
    };
    if encoded.len() >= 8
        && encoded[4..8]
            .iter()
            .zip(unc_prefix)
            .all(|(actual, expected)| ascii_uppercase(*actual) == expected)
    {
        let mut compatible = vec![b'\\' as u16, b'\\' as u16];
        compatible.extend_from_slice(&encoded[8..]);
        return PathBuf::from(OsString::from_wide(&compatible));
    }
    let drive_letter = encoded.get(4).copied().is_some_and(|value| {
        (b'A' as u16..=b'Z' as u16).contains(&value) || (b'a' as u16..=b'z' as u16).contains(&value)
    });
    if encoded.len() >= 6 && drive_letter && encoded[5] == b':' as u16 {
        return PathBuf::from(OsString::from_wide(&encoded[4..]));
    }
    path.to_owned()
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use super::{quote_windows_argument, win32_process_path};

    #[test]
    fn removes_verbatim_prefixes_before_starting_electron() {
        assert_eq!(
            win32_process_path(Path::new(r"\\?\D:\cata\Catalyst\Cata.exe")),
            PathBuf::from(r"D:\cata\Catalyst\Cata.exe")
        );
        assert_eq!(
            win32_process_path(Path::new(r"\\?\UNC\server\share\Cata.exe")),
            PathBuf::from(r"\\server\share\Cata.exe")
        );
        assert_eq!(
            win32_process_path(Path::new(r"D:\cata\Catalyst\Cata.exe")),
            PathBuf::from(r"D:\cata\Catalyst\Cata.exe")
        );
    }

    #[test]
    fn quotes_spaces_quotes_and_trailing_backslashes_for_create_process() {
        assert_eq!(quote_windows_argument("plain"), "plain");
        assert_eq!(quote_windows_argument("two words"), r#""two words""#);
        assert_eq!(quote_windows_argument(r#"a"b"#), r#""a\"b""#);
        assert_eq!(
            quote_windows_argument(r#"C:\path with space\"#),
            r#""C:\path with space\\""#
        );
    }
}
