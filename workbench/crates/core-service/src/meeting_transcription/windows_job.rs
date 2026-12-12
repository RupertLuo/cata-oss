use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use tokio::process::Command;

const SUPERVISOR_FILENAMES: [&str; 2] = [
    "Catalyst Process Supervisor.exe",
    "catalyst-process-supervisor.exe",
];
const TOKEN_ENV: &str = "CATALYST_PROCESS_SUPERVISOR_TOKEN";
const PIPE_PREFIX: &str = r"\\.\pipe\Catalyst.ProcessSupervisor.";
const ATTACH_TIMEOUT: Duration = Duration::from_secs(5);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(16);
const RETRY_INTERVAL: Duration = Duration::from_millis(20);
const FRAME_LIMIT: usize = 4 * 1024;
const ATTACHED: &[u8] = b"{\"schemaVersion\":1,\"status\":\"attached\"}\n";
const TREE_EXITED: &[u8] =
    b"{\"schemaVersion\":1,\"status\":\"treeExited\",\"activeProcesses\":0}\n";

pub(super) struct PendingControl {
    pipe: String,
    token: String,
}

#[derive(Clone)]
struct Control {
    channel: Arc<Mutex<File>>,
    token: String,
}

pub(super) fn supervised_command(
    target: &Path,
    arguments: &[String],
    process_supervisor: Option<&Path>,
) -> std::io::Result<(Command, PendingControl)> {
    use std::os::windows::process::CommandExt;

    let supervisor = supervisor_executable(process_supervisor)?;
    let target = process_executable(target);
    let (suffix, token) = credentials()?;
    let pipe = format!("{PIPE_PREFIX}{suffix}");
    let mut command = Command::new(supervisor);
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    command
        .arg("run")
        .arg("--pipe")
        .arg(&pipe)
        .arg("--parent-pid")
        .arg(std::process::id().to_string())
        .arg("--")
        .arg(target)
        .args(arguments)
        .env(TOKEN_ENV, &token)
        .as_std_mut()
        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    Ok((command, PendingControl { pipe, token }))
}

pub(super) fn attach(pid: u32, pending: PendingControl) -> std::io::Result<()> {
    let deadline = Instant::now() + ATTACH_TIMEOUT;
    let mut channel = loop {
        match OpenOptions::new()
            .read(true)
            .write(true)
            .open(&pending.pipe)
        {
            Ok(channel) => break channel,
            Err(_) if Instant::now() < deadline => thread::sleep(RETRY_INTERVAL),
            Err(error) => return Err(error),
        }
    };
    channel.write_all(&attach_frame(&pending.token))?;
    channel.flush()?;
    if read_frame(&mut channel)? != ATTACHED {
        return Err(std::io::Error::other(
            "meeting supervisor attachment rejected",
        ));
    }
    controls().lock().map_err(lock_error)?.insert(
        pid,
        Control {
            channel: Arc::new(Mutex::new(channel)),
            token: pending.token,
        },
    );
    Ok(())
}

pub(super) async fn force_and_release(pid: u32) -> std::io::Result<()> {
    control_and_release(pid).await
}

async fn control_and_release(pid: u32) -> std::io::Result<()> {
    let control = controls()
        .lock()
        .map_err(lock_error)?
        .get(&pid)
        .cloned()
        .ok_or_else(|| std::io::Error::other("meeting supervisor ownership unavailable"))?;
    tokio::time::timeout(
        CONTROL_TIMEOUT,
        tokio::task::spawn_blocking(move || {
            let mut channel = control.channel.lock().map_err(lock_error)?;
            let _ = channel.write_all(&force_frame(&control.token));
            let _ = channel.flush();
            if read_frame(&mut channel)? != TREE_EXITED {
                return Err(std::io::Error::other(
                    "meeting supervisor did not prove an empty Job",
                ));
            }
            Ok(())
        }),
    )
    .await
    .map_err(|_| std::io::Error::other("meeting supervisor control timed out"))?
    .map_err(|_| std::io::Error::other("meeting supervisor control task failed"))??;
    controls().lock().map_err(lock_error)?.remove(&pid);
    Ok(())
}

fn controls() -> &'static Mutex<HashMap<u32, Control>> {
    static CONTROLS: OnceLock<Mutex<HashMap<u32, Control>>> = OnceLock::new();
    CONTROLS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn credentials() -> std::io::Result<(String, String)> {
    let mut pipe = [0_u8; 16];
    let mut token = [0_u8; 32];
    getrandom::fill(&mut pipe)
        .map_err(|_| std::io::Error::other("meeting supervisor pipe credential unavailable"))?;
    getrandom::fill(&mut token)
        .map_err(|_| std::io::Error::other("meeting supervisor token unavailable"))?;
    Ok((hex::encode(pipe), hex::encode(token)))
}

fn attach_frame(token: &str) -> Vec<u8> {
    format!("{{\"schemaVersion\":1,\"token\":\"{token}\",\"command\":\"attach\"}}\n").into_bytes()
}

fn force_frame(token: &str) -> Vec<u8> {
    format!("{{\"schemaVersion\":1,\"token\":\"{token}\",\"command\":\"forceTree\"}}\n")
        .into_bytes()
}

fn read_frame(reader: &mut File) -> std::io::Result<Vec<u8>> {
    let mut frame = Vec::new();
    let mut byte = [0_u8; 1];
    loop {
        if frame.len() == FRAME_LIMIT {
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

fn lock_error<T>(_: std::sync::PoisonError<T>) -> std::io::Error {
    std::io::Error::other("meeting supervisor ownership lock poisoned")
}

/// Prefers the supervisor the host resolved and handed to this process. Only a
/// core started without one falls back to probing next to its own executable,
/// which cannot find the supervisor in a source-development layout where it is
/// built under `apps/desktop/build/windows-native` rather than beside
/// `target/debug/catalyst-core-service.exe`.
fn supervisor_executable(process_supervisor: Option<&Path>) -> std::io::Result<PathBuf> {
    match process_supervisor {
        Some(supervisor) => supervisor
            .canonicalize()
            .ok()
            .filter(|canonical| canonical.is_file())
            .ok_or_else(|| std::io::Error::other("meeting process supervisor unavailable")),
        None => {
            let executable_dir = std::env::current_exe()?
                .parent()
                .ok_or_else(|| std::io::Error::other("meeting supervisor directory unavailable"))?
                .to_path_buf();
            resolve_supervisor(&executable_dir)
        }
    }
}

fn resolve_supervisor(executable_dir: &Path) -> std::io::Result<PathBuf> {
    let roots = [
        executable_dir.to_path_buf(),
        executable_dir.join("..").join("..").join(".."),
    ];
    roots
        .into_iter()
        .flat_map(|root| {
            SUPERVISOR_FILENAMES
                .into_iter()
                .map(move |filename| root.join(filename))
        })
        .find_map(|candidate| {
            candidate
                .canonicalize()
                .ok()
                .filter(|canonical| canonical.is_file())
        })
        .ok_or_else(|| std::io::Error::other("meeting process supervisor unavailable"))
}

fn process_executable(target: &Path) -> PathBuf {
    use std::ffi::OsString;
    use std::os::windows::ffi::{OsStrExt as _, OsStringExt as _};

    const VERBATIM_PREFIX: [u16; 4] = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    const UNC_PREFIX: [u16; 4] = [b'U' as u16, b'N' as u16, b'C' as u16, b'\\' as u16];
    const MAX_PATH_WITH_NUL: usize = 260;

    let encoded = target.as_os_str().encode_wide().collect::<Vec<_>>();
    let Some(verbatim) = encoded.strip_prefix(&VERBATIM_PREFIX) else {
        return target.to_path_buf();
    };
    let normalized = if verbatim.len() >= 3
        && ((b'A' as u16..=b'Z' as u16).contains(&verbatim[0])
            || (b'a' as u16..=b'z' as u16).contains(&verbatim[0]))
        && verbatim[1] == b':' as u16
        && matches!(verbatim[2], value if value == b'\\' as u16 || value == b'/' as u16)
    {
        verbatim.to_vec()
    } else if let Some(unc) = verbatim.strip_prefix(&UNC_PREFIX) {
        [b'\\' as u16, b'\\' as u16]
            .into_iter()
            .chain(unc.iter().copied())
            .collect()
    } else {
        return target.to_path_buf();
    };
    if normalized.len() + 1 > MAX_PATH_WITH_NUL {
        return target.to_path_buf();
    }
    PathBuf::from(OsString::from_wide(&normalized))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_the_cargo_development_supervisor_name() {
        let directory = tempfile::tempdir().unwrap();
        let supervisor = directory.path().join("catalyst-process-supervisor.exe");
        std::fs::write(&supervisor, b"fixture").unwrap();

        assert_eq!(
            resolve_supervisor(directory.path()).unwrap(),
            supervisor.canonicalize().unwrap()
        );
    }

    #[test]
    fn prefers_the_supervisor_the_host_resolved() {
        let host = tempfile::tempdir().unwrap();
        let supervisor = host.path().join("Catalyst Process Supervisor.exe");
        std::fs::write(&supervisor, b"fixture").unwrap();

        assert_eq!(
            supervisor_executable(Some(supervisor.as_path())).unwrap(),
            supervisor.canonicalize().unwrap()
        );
    }

    #[test]
    fn rejects_a_handed_in_supervisor_that_is_not_a_file() {
        let host = tempfile::tempdir().unwrap();

        assert!(
            supervisor_executable(Some(&host.path().join("Catalyst Process Supervisor.exe")))
                .is_err()
        );
    }

    #[test]
    fn removes_a_short_verbatim_prefix_before_starting_a_windows_program() {
        assert_eq!(
            process_executable(Path::new(
                r"\\?\C:\Program Files\Catalyst\funasr\bin\catalyst-funasr.exe"
            )),
            PathBuf::from(r"C:\Program Files\Catalyst\funasr\bin\catalyst-funasr.exe")
        );
        assert_eq!(
            process_executable(Path::new(r"C:\Catalyst\catalyst-funasr.exe")),
            PathBuf::from(r"C:\Catalyst\catalyst-funasr.exe")
        );
    }
}
