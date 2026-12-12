use std::{
    ffi::{OsStr, OsString},
    fmt,
    path::PathBuf,
};

pub const PROCESS_SUPERVISOR_TOKEN_ENV: &str = "CATALYST_PROCESS_SUPERVISOR_TOKEN";
pub const PROCESS_SUPERVISOR_FRAME_LIMIT: usize = 4 * 1024;
pub const PROCESS_SUPERVISOR_ATTACHED_ACK: &[u8] =
    b"{\"schemaVersion\":1,\"status\":\"attached\"}\n";
pub const PROCESS_SUPERVISOR_ACK: &[u8] =
    b"{\"schemaVersion\":1,\"status\":\"treeExited\",\"activeProcesses\":0}\n";
pub const PROCESS_SUPERVISOR_PRIMARY_SUCCESS_EXIT_CODE: i32 = 0;
pub const PROCESS_SUPERVISOR_PRIMARY_FAILURE_EXIT_CODE: i32 = 64;
pub const PROCESS_SUPERVISOR_HANDLED_FAILURE_EXIT_CODE: i32 = 65;
pub const PROCESS_SUPERVISOR_UNKNOWN_FAILURE_EXIT_CODE: i32 = 125;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcessSupervisorCommand {
    Run {
        pipe: String,
        parent_pid: u32,
        target: PathBuf,
        arguments: Vec<OsString>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProcessSupervisorError {
    InvalidArguments,
    InvalidControlPipe,
    InvalidToken,
    UnsupportedPlatform,
    Platform,
}

impl fmt::Display for ProcessSupervisorError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        let message = match self {
            Self::InvalidArguments => "invalid command arguments",
            Self::InvalidControlPipe => "invalid control pipe",
            Self::InvalidToken => "invalid supervisor credential",
            Self::UnsupportedPlatform => "the process supervisor requires Windows",
            Self::Platform => "Windows process supervision failed",
        };
        formatter.write_str(message)
    }
}

impl std::error::Error for ProcessSupervisorError {}

pub fn run_process_supervisor(
    arguments: impl IntoIterator<Item = OsString>,
) -> Result<i32, ProcessSupervisorError> {
    let command = parse_process_supervisor_command(arguments)?;
    let token = std::env::var(PROCESS_SUPERVISOR_TOKEN_ENV)
        .map_err(|_| ProcessSupervisorError::InvalidToken)?;
    validate_process_supervisor_token(&token)?;

    #[cfg(windows)]
    {
        crate::process_job::execute(command, token)
    }
    #[cfg(not(windows))]
    {
        let _ = (command, token);
        Err(ProcessSupervisorError::UnsupportedPlatform)
    }
}

pub fn parse_process_supervisor_command(
    arguments: impl IntoIterator<Item = OsString>,
) -> Result<ProcessSupervisorCommand, ProcessSupervisorError> {
    let mut arguments = arguments.into_iter();
    let _program = arguments.next();
    match arguments.next().as_deref() {
        Some(command) if command == OsStr::new("run") => parse_run(arguments.collect()),
        _ => Err(ProcessSupervisorError::InvalidArguments),
    }
}

fn parse_run(arguments: Vec<OsString>) -> Result<ProcessSupervisorCommand, ProcessSupervisorError> {
    if arguments.len() < 6
        || arguments[0] != OsStr::new("--pipe")
        || arguments[2] != OsStr::new("--parent-pid")
        || arguments[4] != OsStr::new("--")
    {
        return Err(ProcessSupervisorError::InvalidArguments);
    }
    let pipe = arguments[1]
        .to_str()
        .ok_or(ProcessSupervisorError::InvalidControlPipe)?
        .to_owned();
    validate_control_pipe(&pipe)?;
    let parent_pid = arguments[3]
        .to_str()
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|value| *value != 0)
        .ok_or(ProcessSupervisorError::InvalidArguments)?;
    let target = PathBuf::from(&arguments[5]);
    if !is_absolute_target(&target) {
        return Err(ProcessSupervisorError::InvalidArguments);
    }
    Ok(ProcessSupervisorCommand::Run {
        pipe,
        parent_pid,
        target,
        arguments: arguments[6..].to_vec(),
    })
}

fn is_absolute_target(target: &std::path::Path) -> bool {
    if target.is_absolute() {
        return true;
    }
    #[cfg(not(windows))]
    {
        let value = target.to_string_lossy().as_bytes().to_vec();
        (value.len() >= 3
            && value[0].is_ascii_alphabetic()
            && value[1] == b':'
            && matches!(value[2], b'\\' | b'/'))
            || value.starts_with(br"\\")
    }
    #[cfg(windows)]
    {
        false
    }
}

fn validate_control_pipe(pipe: &str) -> Result<(), ProcessSupervisorError> {
    if !pipe.starts_with(r"\\.\pipe\")
        || pipe.len() <= r"\\.\pipe\".len()
        || pipe.len() > 240
        || pipe.contains(['\r', '\n', '\0'])
    {
        return Err(ProcessSupervisorError::InvalidControlPipe);
    }
    Ok(())
}

pub(crate) fn validate_process_supervisor_token(token: &str) -> Result<(), ProcessSupervisorError> {
    if token.len() != 64
        || !token
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(ProcessSupervisorError::InvalidToken);
    }
    Ok(())
}

#[cfg(any(windows, test))]
pub(crate) fn validate_attach_frame(frame: &[u8], expected_token: &str) -> bool {
    use subtle::ConstantTimeEq;

    if frame.len() > PROCESS_SUPERVISOR_FRAME_LIMIT
        || validate_process_supervisor_token(expected_token).is_err()
    {
        return false;
    }
    frame.ct_eq(&attach_frame(expected_token)).into()
}

#[cfg(any(windows, test))]
pub(crate) fn attach_frame(token: &str) -> Vec<u8> {
    format!("{{\"schemaVersion\":1,\"token\":\"{token}\",\"command\":\"attach\"}}\n").into_bytes()
}

#[cfg(any(windows, test))]
pub(crate) fn validate_force_tree_frame(frame: &[u8], expected_token: &str) -> bool {
    use subtle::ConstantTimeEq;

    if frame.len() > PROCESS_SUPERVISOR_FRAME_LIMIT
        || validate_process_supervisor_token(expected_token).is_err()
    {
        return false;
    }
    frame.ct_eq(&force_tree_frame(expected_token)).into()
}

#[cfg(any(windows, test))]
pub(crate) fn force_tree_frame(token: &str) -> Vec<u8> {
    format!("{{\"schemaVersion\":1,\"token\":\"{token}\",\"command\":\"forceTree\"}}\n")
        .into_bytes()
}

#[cfg(any(windows, test))]
pub(crate) fn filter_target_environment_block(
    source: &[u16],
) -> Result<Vec<u16>, ProcessSupervisorError> {
    if source.len() < 2 || source[source.len() - 2..] != [0, 0] {
        return Err(ProcessSupervisorError::Platform);
    }

    let token = PROCESS_SUPERVISOR_TOKEN_ENV
        .encode_utf16()
        .collect::<Vec<_>>();
    let mut target = Vec::with_capacity(source.len());
    let mut cursor = 0;
    while source[cursor] != 0 {
        let relative_end = source[cursor..]
            .iter()
            .position(|unit| *unit == 0)
            .ok_or(ProcessSupervisorError::Platform)?;
        let end = cursor + relative_end;
        let entry = &source[cursor..end];
        let separator = if entry.first() == Some(&(b'=' as u16)) {
            entry[1..]
                .iter()
                .position(|unit| *unit == b'=' as u16)
                .map(|position| position + 1)
        } else {
            entry.iter().position(|unit| *unit == b'=' as u16)
        }
        .ok_or(ProcessSupervisorError::Platform)?;
        if !utf16_ascii_eq_ignore_case(&entry[..separator], &token) {
            target.extend_from_slice(entry);
            target.push(0);
        }
        cursor = end + 1;
    }
    if source[cursor..].iter().any(|unit| *unit != 0) {
        return Err(ProcessSupervisorError::Platform);
    }
    if target.is_empty() {
        target.push(0);
    }
    target.push(0);
    Ok(target)
}

#[cfg(any(windows, test))]
fn utf16_ascii_eq_ignore_case(left: &[u16], right: &[u16]) -> bool {
    left.len() == right.len()
        && left.iter().zip(right).all(|(left, right)| {
            let fold = |unit: u16| {
                if (b'a' as u16..=b'z' as u16).contains(&unit) {
                    unit - (b'a' - b'A') as u16
                } else {
                    unit
                }
            };
            fold(*left) == fold(*right)
        })
}

#[cfg(any(windows, test))]
pub(crate) const fn primary_terminal_code(primary_exit_code: u32) -> i32 {
    if primary_exit_code == 0 {
        PROCESS_SUPERVISOR_PRIMARY_SUCCESS_EXIT_CODE
    } else {
        PROCESS_SUPERVISOR_PRIMARY_FAILURE_EXIT_CODE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn os(arguments: &[&str]) -> Vec<OsString> {
        arguments.iter().map(OsString::from).collect()
    }

    #[test]
    fn parses_the_frozen_run_contract_without_reordering_options() {
        assert_eq!(
            parse_process_supervisor_command(os(&[
                "supervisor",
                "run",
                "--pipe",
                r"\\.\pipe\Catalyst.ProcessSupervisor.abc",
                "--parent-pid",
                "42",
                "--",
                r"C:\Program Files\Catalyst\target.exe",
                "--flag",
                "value with spaces",
            ])),
            Ok(ProcessSupervisorCommand::Run {
                pipe: r"\\.\pipe\Catalyst.ProcessSupervisor.abc".into(),
                parent_pid: 42,
                target: PathBuf::from(r"C:\Program Files\Catalyst\target.exe"),
                arguments: os(&["--flag", "value with spaces"]),
            })
        );
    }

    #[test]
    fn rejects_a_relative_target_or_ambiguous_run_shape() {
        assert_eq!(
            parse_process_supervisor_command(os(&[
                "supervisor",
                "run",
                "--pipe",
                r"\\.\pipe\valid",
                "--parent-pid",
                "42",
                "--",
                "target.exe",
            ])),
            Err(ProcessSupervisorError::InvalidArguments)
        );
        assert!(
            parse_process_supervisor_command(os(&[
                "supervisor",
                "run",
                "--parent-pid",
                "42",
                "--pipe",
                r"\\.\pipe\valid",
                "--",
                r"C:\target.exe",
            ]))
            .is_err()
        );
    }

    #[test]
    fn rejects_every_public_command_except_run() {
        assert_eq!(
            parse_process_supervisor_command(os(&[
                "supervisor",
                "stop",
                "--pipe",
                r"\\.\pipe\Catalyst.ProcessSupervisor.abc",
            ])),
            Err(ProcessSupervisorError::InvalidArguments)
        );
    }

    #[test]
    fn validates_lowercase_hex_tokens_without_exposing_them() {
        assert_eq!(validate_process_supervisor_token(TOKEN), Ok(()));
        assert_eq!(
            validate_process_supervisor_token(&TOKEN.to_uppercase()),
            Err(ProcessSupervisorError::InvalidToken)
        );
        assert_eq!(
            validate_process_supervisor_token("short"),
            Err(ProcessSupervisorError::InvalidToken)
        );
    }

    #[test]
    fn accepts_only_the_exact_bounded_authenticated_control_frames() {
        assert_eq!(
            PROCESS_SUPERVISOR_ATTACHED_ACK,
            b"{\"schemaVersion\":1,\"status\":\"attached\"}\n"
        );
        assert_eq!(
            PROCESS_SUPERVISOR_ACK,
            b"{\"schemaVersion\":1,\"status\":\"treeExited\",\"activeProcesses\":0}\n"
        );
        let attach = attach_frame(TOKEN);
        assert!(validate_attach_frame(&attach, TOKEN));
        assert!(!validate_attach_frame(&force_tree_frame(TOKEN), TOKEN));
        let frame = force_tree_frame(TOKEN);
        assert!(validate_force_tree_frame(&frame, TOKEN));
        assert!(!validate_force_tree_frame(
            b"{\"schemaVersion\":1,\"token\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\",\"command\":\"forceTree\",\"extra\":true}\n",
            TOKEN,
        ));
        assert!(!validate_force_tree_frame(
            b"{\"schemaVersion\":1,\"token\":\"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff\",\"command\":\"forceTree\"}\n",
            TOKEN,
        ));
        assert!(!validate_force_tree_frame(
            b"{\"command\":\"forceTree\",\"schemaVersion\":1,\"token\":\"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\"}\n",
            TOKEN,
        ));
        assert!(!validate_force_tree_frame(
            &vec![b'x'; PROCESS_SUPERVISOR_FRAME_LIMIT + 1],
            TOKEN
        ));
    }

    #[test]
    fn filters_the_credential_without_reordering_or_losing_hidden_drive_entries() {
        let source =
            "=C:=C:\\work\0Alpha=one\0CATALYST_process_SUPERVISOR_TOKEN=secret\0zeta=two\0\0"
                .encode_utf16()
                .collect::<Vec<_>>();
        let expected = "=C:=C:\\work\0Alpha=one\0zeta=two\0\0"
            .encode_utf16()
            .collect::<Vec<_>>();
        assert_eq!(filter_target_environment_block(&source), Ok(expected));
    }

    #[test]
    fn emits_a_double_nul_for_an_environment_containing_only_the_credential() {
        let source = format!("{PROCESS_SUPERVISOR_TOKEN_ENV}=secret\0\0")
            .encode_utf16()
            .collect::<Vec<_>>();
        assert_eq!(filter_target_environment_block(&source), Ok(vec![0, 0]));
    }

    #[test]
    fn windows_source_keeps_attach_atomic_assignment_and_quarantine_in_one_owner() {
        let source = include_str!("windows/process_job.rs");
        assert!(source.contains("PROC_THREAD_ATTRIBUTE_JOB_LIST_VALUE"));
        assert!(source.contains("PROC_THREAD_ATTRIBUTE_HANDLE_LIST"));
        assert!(source.contains("accept_persistent_attachment"));
        assert!(source.contains("quarantine_until_empty"));
        assert!(source.contains("terminal_ack_delivered"));
        assert!(source.contains("Before authentication, a malformed frame"));
        assert!(source.contains("EOF is the persistent parent-generation death signal"));
        assert!(source.contains("GetEnvironmentStringsW"));
        assert!(!source.contains("AssignProcessToJobObject"));
        assert!(!source.contains("TerminateProcess"));
        assert!(!source.contains("fn stop("));
        assert!(!source.contains("ProcessSupervisorCommand::Stop"));
        assert!(!source.contains("OpenProcess("));
    }

    #[test]
    fn maps_primary_status_without_confusing_target_125_with_supervisor_failure() {
        assert_eq!(
            primary_terminal_code(0),
            PROCESS_SUPERVISOR_PRIMARY_SUCCESS_EXIT_CODE
        );
        assert_eq!(
            primary_terminal_code(1),
            PROCESS_SUPERVISOR_PRIMARY_FAILURE_EXIT_CODE
        );
        assert_eq!(
            primary_terminal_code(125),
            PROCESS_SUPERVISOR_PRIMARY_FAILURE_EXIT_CODE
        );
        assert_ne!(
            PROCESS_SUPERVISOR_PRIMARY_FAILURE_EXIT_CODE,
            PROCESS_SUPERVISOR_HANDLED_FAILURE_EXIT_CODE,
        );
        assert_ne!(
            PROCESS_SUPERVISOR_HANDLED_FAILURE_EXIT_CODE,
            PROCESS_SUPERVISOR_UNKNOWN_FAILURE_EXIT_CODE,
        );
    }
}
