use std::{
    ffi::{OsStr, OsString, c_void},
    mem::{size_of, size_of_val},
    os::windows::ffi::OsStrExt,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

use windows::{
    Win32::{
        Foundation::{
            CloseHandle, DUPLICATE_SAME_ACCESS, DuplicateHandle, ERROR_BROKEN_PIPE, ERROR_NO_DATA,
            ERROR_PIPE_CONNECTED, ERROR_PIPE_LISTENING, GetLastError, HANDLE, HLOCAL, LocalFree,
            WAIT_OBJECT_0,
        },
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
                SDDL_REVISION_1,
            },
            GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY,
            TOKEN_USER, TokenUser,
        },
        Storage::FileSystem::{
            FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX, ReadFile, WriteFile,
        },
        System::{
            Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE},
            Environment::{FreeEnvironmentStringsW, GetEnvironmentStringsW},
            JobObjects::{
                CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
                QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
            },
            Pipes::{
                ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_NOWAIT,
                PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PeekNamedPipe,
            },
            Threading::{
                CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
                DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess,
                GetExitCodeProcess, InitializeProcThreadAttributeList,
                LPPROC_THREAD_ATTRIBUTE_LIST, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                PROCESS_INFORMATION, ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW,
                UpdateProcThreadAttribute, WaitForSingleObject,
            },
        },
    },
    core::{PCWSTR, PWSTR},
};

use crate::{
    PROCESS_SUPERVISOR_ACK, PROCESS_SUPERVISOR_ATTACHED_ACK, PROCESS_SUPERVISOR_FRAME_LIMIT,
    PROCESS_SUPERVISOR_HANDLED_FAILURE_EXIT_CODE, ProcessSupervisorCommand, ProcessSupervisorError,
    filter_target_environment_block, primary_terminal_code, validate_attach_frame,
    validate_force_tree_frame,
};

const PIPE_BUFFER_BYTES: u32 = PROCESS_SUPERVISOR_FRAME_LIMIT as u32;
const PIPE_POLL_INTERVAL: Duration = Duration::from_millis(20);
const PIPE_IO_TIMEOUT: Duration = Duration::from_secs(5);
const JOB_TERMINATION_EXIT_CODE: u32 = 125;

// ProcThreadAttributeValue(13, FALSE, TRUE, FALSE). Keeping the value local avoids depending on
// SDK-header availability while retaining the documented Windows 10+ creation-time Job contract.
const PROC_THREAD_ATTRIBUTE_JOB_LIST_VALUE: usize = 0x0002_000D;

pub(crate) fn execute(
    command: ProcessSupervisorCommand,
    token: String,
) -> Result<i32, ProcessSupervisorError> {
    match command {
        ProcessSupervisorCommand::Run {
            pipe,
            parent_pid,
            target,
            arguments,
        } => run(&pipe, parent_pid, &target, &arguments, token),
    }
}

fn run(
    pipe_name: &str,
    parent_pid: u32,
    target: &Path,
    arguments: &[OsString],
    token: String,
) -> Result<i32, ProcessSupervisorError> {
    // The PID remains useful in diagnostics, but it is deliberately not opened or waited on. The
    // authenticated persistent pipe is the parent-generation identity and lifetime proof.
    let _diagnostic_parent_pid = parent_pid;
    if !target.is_file() {
        return Ok(PROCESS_SUPERVISOR_HANDLED_FAILURE_EXIT_CODE);
    }

    let job = match create_kill_on_close_job() {
        Ok(job) => Arc::new(job),
        Err(_) => return Ok(PROCESS_SUPERVISOR_HANDLED_FAILURE_EXIT_CODE),
    };
    let pipe = match create_user_only_control_pipe(pipe_name) {
        Ok(pipe) => pipe,
        Err(_) => return handled_after_proving_empty(&job),
    };
    let pipe = match accept_persistent_attachment(pipe, &token) {
        Ok(pipe) => Arc::new(pipe),
        Err(_) => return handled_after_proving_empty(&job),
    };

    // JOB_LIST makes membership part of CreateProcess itself. A successfully created suspended
    // target can therefore never run outside this Job, and a failed call creates no target handle.
    let spawned = match create_suspended_target_in_job(target, arguments, &job) {
        Ok(spawned) => spawned,
        Err(_) => return handled_after_proving_empty(&job),
    };

    let control_shutdown = Arc::new(AtomicBool::new(false));
    let terminal_ack_claimed = Arc::new(AtomicBool::new(false));
    let terminal_ack_delivered = Arc::new(AtomicBool::new(false));
    let control_thread = {
        let control_job = Arc::clone(&job);
        let pipe = Arc::clone(&pipe);
        let shutdown = Arc::clone(&control_shutdown);
        let ack_claimed = Arc::clone(&terminal_ack_claimed);
        let ack_delivered = Arc::clone(&terminal_ack_delivered);
        let token = token.clone();
        match thread::Builder::new()
            .name("catalyst-process-supervisor-control".into())
            .spawn(move || {
                serve_attached_parent(
                    pipe,
                    control_job,
                    token,
                    shutdown,
                    ack_claimed,
                    ack_delivered,
                )
            }) {
            Ok(thread) => thread,
            Err(_) => {
                quarantine_until_empty(&job);
                return Ok(PROCESS_SUPERVISOR_HANDLED_FAILURE_EXIT_CODE);
            }
        }
    };

    // SAFETY: this is the primary thread returned suspended by CreateProcessW. Atomic Job
    // membership was established by that same CreateProcessW call.
    let resumed = unsafe { ResumeThread(spawned.thread.0) } != u32::MAX;
    let mut target_exit_code = None;
    if resumed {
        // SAFETY: the process handle is owned and remains live for this wait.
        if unsafe { WaitForSingleObject(spawned.process.0, u32::MAX) } == WAIT_OBJECT_0 {
            target_exit_code = primary_exit_code(&spawned.process).ok();
        }
    }

    // This is both the normal descendant drain and the quarantine path for every error after Job
    // creation. No result is returned while ownership is unproven.
    quarantine_until_empty(&job);
    if terminal_ack_claimed
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_ok()
        && write_exact_pipe_frame(&pipe, PROCESS_SUPERVISOR_ACK).is_ok()
    {
        terminal_ack_delivered.store(true, Ordering::Release);
    }
    control_shutdown.store(true, Ordering::Release);
    let control_ok = control_thread.join().is_ok();
    match (
        resumed,
        target_exit_code,
        control_ok,
        terminal_ack_delivered.load(Ordering::Acquire),
    ) {
        (true, Some(exit_code), true, true) => Ok(primary_terminal_code(exit_code)),
        _ => Ok(PROCESS_SUPERVISOR_HANDLED_FAILURE_EXIT_CODE),
    }
}

fn handled_after_proving_empty(job: &OwnedHandle) -> Result<i32, ProcessSupervisorError> {
    quarantine_until_empty(job);
    Ok(PROCESS_SUPERVISOR_HANDLED_FAILURE_EXIT_CODE)
}

fn accept_persistent_attachment(
    pipe: OwnedHandle,
    token: &str,
) -> Result<OwnedHandle, ProcessSupervisorError> {
    let deadline = Instant::now() + PIPE_IO_TIMEOUT;
    loop {
        match connect_control_client(&pipe) {
            ConnectResult::Connected => {
                if let Ok(frame) = read_control_frame(&pipe, Some(deadline), None)
                    && validate_attach_frame(&frame, token)
                    && write_exact_pipe_frame(&pipe, PROCESS_SUPERVISOR_ATTACHED_ACK).is_ok()
                {
                    return Ok(pipe);
                }
                // Before authentication, a malformed frame, short read, or disconnect has no
                // authority over the Job. Drop only that client and keep accepting until the
                // bounded attachment deadline.
                disconnect_control_client(&pipe);
            }
            ConnectResult::Pending => thread::sleep(PIPE_POLL_INTERVAL),
        }
        if Instant::now() >= deadline {
            return Err(ProcessSupervisorError::Platform);
        }
    }
}

fn serve_attached_parent(
    pipe: Arc<OwnedHandle>,
    job: Arc<OwnedHandle>,
    token: String,
    shutdown: Arc<AtomicBool>,
    terminal_ack_claimed: Arc<AtomicBool>,
    terminal_ack_delivered: Arc<AtomicBool>,
) {
    let frame = match read_control_frame(&pipe, None, Some(&shutdown)) {
        Ok(frame) => frame,
        Err(_) if shutdown.load(Ordering::Acquire) => return,
        Err(_) => {
            // EOF is the persistent parent-generation death signal. Malformed or failed I/O
            // also fails closed into the same owned-tree quarantine.
            quarantine_until_empty(&job);
            return;
        }
    };
    if !validate_force_tree_frame(&frame, &token) {
        quarantine_until_empty(&job);
        return;
    }
    quarantine_until_empty(&job);
    if terminal_ack_claimed
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    if write_exact_pipe_frame(&pipe, PROCESS_SUPERVISOR_ACK).is_err() {
        return;
    }
    terminal_ack_delivered.store(true, Ordering::Release);
    // treeExited is terminal for this owned generation. Keeping the pipe open until the main
    // path observes the empty Job prevents a replacement generation from racing the ACK.
}

fn create_kill_on_close_job() -> Result<OwnedHandle, ProcessSupervisorError> {
    // SAFETY: a null name creates an unnamed, non-inheritable Job handle.
    let handle = unsafe { CreateJobObjectW(None, PCWSTR::null()) }
        .map(OwnedHandle)
        .map_err(|_| ProcessSupervisorError::Platform)?;
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: limits is the exact initialized structure requested by this information class.
    unsafe {
        SetInformationJobObject(
            handle.0,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast::<c_void>(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    }
    .map_err(|_| ProcessSupervisorError::Platform)?;
    Ok(handle)
}

fn create_suspended_target_in_job(
    target: &Path,
    arguments: &[OsString],
    job: &OwnedHandle,
) -> Result<SpawnedTarget, ProcessSupervisorError> {
    let application = wide_os(target.as_os_str())?;
    let mut command_line = build_command_line(target.as_os_str(), arguments)?;
    let environment = target_environment_block()?;
    let stdio = inherited_stdio_handles()?;
    let raw_stdio = stdio.iter().map(|handle| handle.0).collect::<Vec<_>>();
    let attributes = ProcThreadAttributeList::with_job_and_handle_list(&job.0, &raw_stdio)?;
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = raw_stdio[0];
    startup.StartupInfo.hStdOutput = raw_stdio[1];
    startup.StartupInfo.hStdError = raw_stdio[2];
    startup.lpAttributeList = attributes.handle;
    let mut process = PROCESS_INFORMATION::default();
    // SAFETY: all referenced buffers and both attribute payloads remain alive for this synchronous
    // call. HANDLE_LIST admits only duplicated stdio; JOB_LIST atomically assigns the new target.
    unsafe {
        CreateProcessW(
            PCWSTR(application.as_ptr()),
            Some(PWSTR(command_line.as_mut_ptr())),
            None,
            None,
            true,
            CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
            Some(environment.as_ptr().cast::<c_void>()),
            PCWSTR::null(),
            &startup.StartupInfo,
            &mut process,
        )
    }
    .map_err(|_| ProcessSupervisorError::Platform)?;
    Ok(SpawnedTarget {
        process: OwnedHandle(process.hProcess),
        thread: OwnedHandle(process.hThread),
    })
}

fn inherited_stdio_handles() -> Result<[OwnedHandle; 3], ProcessSupervisorError> {
    Ok([
        duplicate_inheritable_std_handle(STD_INPUT_HANDLE)?,
        duplicate_inheritable_std_handle(STD_OUTPUT_HANDLE)?,
        duplicate_inheritable_std_handle(STD_ERROR_HANDLE)?,
    ])
}

fn duplicate_inheritable_std_handle(
    kind: windows::Win32::System::Console::STD_HANDLE,
) -> Result<OwnedHandle, ProcessSupervisorError> {
    // SAFETY: GetStdHandle returns a borrowed handle for the requested standard stream.
    let source = unsafe { GetStdHandle(kind) }.map_err(|_| ProcessSupervisorError::Platform)?;
    if source.is_invalid() || source.0.is_null() {
        return Err(ProcessSupervisorError::Platform);
    }
    // SAFETY: source and the process pseudo-handle are valid. The destination duplicate is
    // explicitly inheritable and closed once by OwnedHandle.
    let current = unsafe { GetCurrentProcess() };
    let mut destination = HANDLE::default();
    unsafe {
        DuplicateHandle(
            current,
            source,
            current,
            &mut destination,
            0,
            true,
            DUPLICATE_SAME_ACCESS,
        )
    }
    .map_err(|_| ProcessSupervisorError::Platform)?;
    Ok(OwnedHandle(destination))
}

fn create_user_only_control_pipe(name: &str) -> Result<OwnedHandle, ProcessSupervisorError> {
    let sid = current_user_sid()?;
    let sddl = wide(&format!("D:P(A;;GA;;;{sid})"));
    let mut descriptor = PSECURITY_DESCRIPTOR::default();
    // SAFETY: SDDL is NUL-terminated and descriptor is writable output storage.
    unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(sddl.as_ptr()),
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
    }
    .map_err(|_| ProcessSupervisorError::Platform)?;
    let attributes = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor.0,
        bInheritHandle: false.into(),
    };
    let name = wide(name);
    // SAFETY: name and attributes remain alive. FIRST_PIPE_INSTANCE rejects a colliding owner and
    // the pipe handle itself is not inheritable.
    let pipe = unsafe {
        CreateNamedPipeW(
            PCWSTR(name.as_ptr()),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            PIPE_BUFFER_BYTES,
            PIPE_BUFFER_BYTES,
            0,
            Some(&attributes),
        )
    };
    // SAFETY: the SDDL conversion allocated descriptor through LocalAlloc.
    let _ = unsafe { LocalFree(Some(HLOCAL(descriptor.0))) };
    if pipe.is_invalid() {
        Err(ProcessSupervisorError::Platform)
    } else {
        Ok(OwnedHandle(pipe))
    }
}

fn current_user_sid() -> Result<String, ProcessSupervisorError> {
    let mut token = HANDLE::default();
    // SAFETY: token is writable and GetCurrentProcess returns a valid pseudo-handle.
    unsafe {
        windows::Win32::System::Threading::OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_QUERY,
            &mut token,
        )
    }
    .map_err(|_| ProcessSupervisorError::Platform)?;
    let token = OwnedHandle(token);
    let mut needed = 0_u32;
    // SAFETY: the zero-sized first query discovers the required TOKEN_USER buffer size.
    let _ = unsafe { GetTokenInformation(token.0, TokenUser, None, 0, &mut needed) };
    if needed < size_of::<TOKEN_USER>() as u32 {
        return Err(ProcessSupervisorError::Platform);
    }
    let words = (needed as usize).div_ceil(size_of::<usize>());
    let mut buffer = vec![0_usize; words];
    // SAFETY: buffer is aligned and at least needed bytes long.
    unsafe {
        GetTokenInformation(
            token.0,
            TokenUser,
            Some(buffer.as_mut_ptr().cast::<c_void>()),
            needed,
            &mut needed,
        )
    }
    .map_err(|_| ProcessSupervisorError::Platform)?;
    // SAFETY: GetTokenInformation initialized a TOKEN_USER at the aligned buffer start.
    let user = unsafe { &*(buffer.as_ptr().cast::<TOKEN_USER>()) };
    let mut sid_text = PWSTR::null();
    // SAFETY: TOKEN_USER contains a valid SID and sid_text is writable output storage.
    unsafe { ConvertSidToStringSidW(user.User.Sid, &mut sid_text) }
        .map_err(|_| ProcessSupervisorError::Platform)?;
    // SAFETY: the conversion returned a NUL-terminated string.
    let sid =
        unsafe { PCWSTR(sid_text.0).to_string() }.map_err(|_| ProcessSupervisorError::Platform)?;
    // SAFETY: ConvertSidToStringSidW allocated sid_text through LocalAlloc.
    let _ = unsafe { LocalFree(Some(HLOCAL(sid_text.0.cast::<c_void>()))) };
    Ok(sid)
}

fn connect_control_client(pipe: &OwnedHandle) -> ConnectResult {
    // SAFETY: pipe is an owned synchronous nonblocking server handle.
    match unsafe { ConnectNamedPipe(pipe.0, None) } {
        Ok(()) => ConnectResult::Connected,
        Err(_) => {
            // SAFETY: GetLastError is read immediately after ConnectNamedPipe on this thread.
            let error = unsafe { GetLastError() };
            match error {
                ERROR_PIPE_CONNECTED => ConnectResult::Connected,
                ERROR_NO_DATA | ERROR_BROKEN_PIPE => {
                    disconnect_control_client(pipe);
                    ConnectResult::Pending
                }
                ERROR_PIPE_LISTENING => ConnectResult::Pending,
                _ => ConnectResult::Pending,
            }
        }
    }
}

fn read_control_frame(
    pipe: &OwnedHandle,
    deadline: Option<Instant>,
    shutdown: Option<&AtomicBool>,
) -> Result<Vec<u8>, ProcessSupervisorError> {
    let mut frame = Vec::new();
    loop {
        if shutdown.is_some_and(|shutdown| shutdown.load(Ordering::Acquire)) {
            return Err(ProcessSupervisorError::Platform);
        }
        if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Err(ProcessSupervisorError::Platform);
        }
        let mut available = 0_u32;
        // SAFETY: the pipe is owned and available is writable. Peek does not consume bytes.
        if unsafe { PeekNamedPipe(pipe.0, None, 0, None, Some(&mut available), None) }.is_err() {
            return Err(ProcessSupervisorError::Platform);
        }
        if available == 0 {
            thread::sleep(PIPE_POLL_INTERVAL);
            continue;
        }
        let mut byte = [0_u8; 1];
        let mut read = 0_u32;
        // SAFETY: byte and read are writable and no other thread reads this attached pipe.
        unsafe { ReadFile(pipe.0, Some(&mut byte), Some(&mut read), None) }
            .map_err(|_| ProcessSupervisorError::Platform)?;
        if read != 1 {
            return Err(ProcessSupervisorError::Platform);
        }
        frame.push(byte[0]);
        if frame.len() > PROCESS_SUPERVISOR_FRAME_LIMIT {
            return Err(ProcessSupervisorError::Platform);
        }
        if byte[0] == b'\n' {
            return Ok(frame);
        }
    }
}

fn write_exact_pipe_frame(pipe: &OwnedHandle, frame: &[u8]) -> Result<(), ProcessSupervisorError> {
    let mut written = 0_u32;
    // SAFETY: pipe remains connected and frame is a live fixed buffer for this synchronous call.
    unsafe { WriteFile(pipe.0, Some(frame), Some(&mut written), None) }
        .map_err(|_| ProcessSupervisorError::Platform)?;
    if written as usize == frame.len() {
        Ok(())
    } else {
        Err(ProcessSupervisorError::Platform)
    }
}

fn disconnect_control_client(pipe: &OwnedHandle) {
    // SAFETY: disconnect affects only the current client of this owned server instance.
    let _ = unsafe { DisconnectNamedPipe(pipe.0) };
}

fn active_processes(job: &OwnedHandle) -> Result<u32, ProcessSupervisorError> {
    let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
    // SAFETY: accounting is the exact writable output structure requested by this class.
    unsafe {
        QueryInformationJobObject(
            Some(job.0),
            JobObjectBasicAccountingInformation,
            (&raw mut accounting).cast::<c_void>(),
            size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
            None,
        )
    }
    .map_err(|_| ProcessSupervisorError::Platform)?;
    Ok(accounting.ActiveProcesses)
}

fn quarantine_until_empty(job: &OwnedHandle) {
    loop {
        if matches!(active_processes(job), Ok(0)) {
            return;
        }
        // SAFETY: termination remains scoped to the exact owned Job. Errors are deliberately not
        // terminal: retaining the handle and retrying is the quarantine contract.
        let _ = unsafe { TerminateJobObject(job.0, JOB_TERMINATION_EXIT_CODE) };
        thread::sleep(PIPE_POLL_INTERVAL);
    }
}

fn primary_exit_code(process: &OwnedHandle) -> Result<u32, ProcessSupervisorError> {
    let mut code = 0_u32;
    // SAFETY: process is an owned signaled handle and code is writable.
    unsafe { GetExitCodeProcess(process.0, &mut code) }
        .map_err(|_| ProcessSupervisorError::Platform)?;
    Ok(code)
}

fn target_environment_block() -> Result<Vec<u16>, ProcessSupervisorError> {
    // SAFETY: Windows returns a process-owned, double-NUL-terminated environment block that must
    // be released by FreeEnvironmentStringsW.
    let source = unsafe { GetEnvironmentStringsW() };
    if source.is_null() {
        return Err(ProcessSupervisorError::Platform);
    }
    let mut length = 0_usize;
    // SAFETY: GetEnvironmentStringsW guarantees the terminating double NUL. We only copy through
    // that terminator before releasing the original block.
    unsafe {
        loop {
            if *source.0.add(length) == 0 && *source.0.add(length + 1) == 0 {
                length += 2;
                break;
            }
            length += 1;
        }
    }
    // SAFETY: length includes the documented double terminator within the live source block.
    let copied = unsafe { std::slice::from_raw_parts(source.0, length) }.to_vec();
    // SAFETY: source is exactly the pointer returned above and is freed once after copying.
    unsafe { FreeEnvironmentStringsW(source) }.map_err(|_| ProcessSupervisorError::Platform)?;
    // Filtering the raw block preserves hidden `=C:` entries and the system-provided Windows sort.
    filter_target_environment_block(&copied)
}

fn build_command_line(
    executable: &OsStr,
    arguments: &[OsString],
) -> Result<Vec<u16>, ProcessSupervisorError> {
    let mut command = quote_windows_argument(executable)?;
    for argument in arguments {
        command.push(b' ' as u16);
        command.extend(quote_windows_argument(argument)?);
    }
    command.push(0);
    Ok(command)
}

fn quote_windows_argument(argument: &OsStr) -> Result<Vec<u16>, ProcessSupervisorError> {
    let value = argument.encode_wide().collect::<Vec<_>>();
    if value.contains(&0) {
        return Err(ProcessSupervisorError::InvalidArguments);
    }
    if !value.is_empty() && !value.iter().any(|unit| matches!(*unit, 0x09 | 0x20 | 0x22)) {
        return Ok(value);
    }
    let mut quoted = vec![b'"' as u16];
    let mut backslashes = 0;
    for unit in value {
        if unit == b'\\' as u16 {
            backslashes += 1;
        } else if unit == b'"' as u16 {
            quoted.extend(std::iter::repeat_n(b'\\' as u16, backslashes * 2 + 1));
            quoted.push(b'"' as u16);
            backslashes = 0;
        } else {
            quoted.extend(std::iter::repeat_n(b'\\' as u16, backslashes));
            backslashes = 0;
            quoted.push(unit);
        }
    }
    quoted.extend(std::iter::repeat_n(b'\\' as u16, backslashes * 2));
    quoted.push(b'"' as u16);
    Ok(quoted)
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn wide_os(value: &OsStr) -> Result<Vec<u16>, ProcessSupervisorError> {
    let mut encoded = value.encode_wide().collect::<Vec<_>>();
    if encoded.contains(&0) {
        return Err(ProcessSupervisorError::InvalidArguments);
    }
    encoded.push(0);
    Ok(encoded)
}

enum ConnectResult {
    Connected,
    Pending,
}

struct SpawnedTarget {
    process: OwnedHandle,
    thread: OwnedHandle,
}

struct ProcThreadAttributeList {
    _storage: Vec<usize>,
    handle: LPPROC_THREAD_ATTRIBUTE_LIST,
}

impl ProcThreadAttributeList {
    fn with_job_and_handle_list(
        job: &HANDLE,
        handles: &[HANDLE],
    ) -> Result<Self, ProcessSupervisorError> {
        let mut bytes = 0_usize;
        // SAFETY: the documented discovery call writes only the required size.
        let _ = unsafe { InitializeProcThreadAttributeList(None, 2, None, &mut bytes) };
        if bytes == 0 {
            return Err(ProcessSupervisorError::Platform);
        }
        let mut storage = vec![0_usize; bytes.div_ceil(size_of::<usize>())];
        let handle = LPPROC_THREAD_ATTRIBUTE_LIST(storage.as_mut_ptr().cast::<c_void>());
        // SAFETY: storage is aligned, writable, and lives through attribute deletion.
        unsafe { InitializeProcThreadAttributeList(Some(handle), 2, None, &mut bytes) }
            .map_err(|_| ProcessSupervisorError::Platform)?;
        let update_handles = unsafe {
            // SAFETY: handles contains the live inheritable stdio duplicates through CreateProcess.
            UpdateProcThreadAttribute(
                handle,
                0,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                Some(handles.as_ptr().cast::<c_void>()),
                size_of_val(handles),
                None,
                None,
            )
        };
        let update_job = unsafe {
            // SAFETY: job is an owned live Job handle and this local payload outlives CreateProcess.
            UpdateProcThreadAttribute(
                handle,
                0,
                PROC_THREAD_ATTRIBUTE_JOB_LIST_VALUE,
                Some((job as *const HANDLE).cast::<c_void>()),
                size_of::<HANDLE>(),
                None,
                None,
            )
        };
        if update_handles.is_err() || update_job.is_err() {
            // SAFETY: the attribute list initialized successfully and has not yet been deleted.
            unsafe { DeleteProcThreadAttributeList(handle) };
            return Err(ProcessSupervisorError::Platform);
        }
        Ok(Self {
            _storage: storage,
            handle,
        })
    }
}

impl Drop for ProcThreadAttributeList {
    fn drop(&mut self) {
        // SAFETY: handle was initialized once, remains backed by _storage, and is deleted once.
        unsafe { DeleteProcThreadAttributeList(self.handle) };
    }
}

struct OwnedHandle(HANDLE);

// SAFETY: kernel handles support these wait/query/terminate operations across threads while this
// wrapper retains the single CloseHandle responsibility.
unsafe impl Send for OwnedHandle {}
// SAFETY: shared operations never mutate the HANDLE value and are synchronized by the kernel.
unsafe impl Sync for OwnedHandle {}

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        // SAFETY: OwnedHandle contains an owned valid handle and closes it exactly once.
        let _ = unsafe { CloseHandle(self.0) };
    }
}
