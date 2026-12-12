use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    mem::size_of,
    os::windows::{ffi::OsStrExt, fs::MetadataExt},
    path::Path,
};

use sha2::{Digest, Sha256};
use windows::{
    Win32::{
        Foundation::{CloseHandle, WAIT_OBJECT_0},
        Storage::FileSystem::{FILE_ATTRIBUTE_REPARSE_POINT, MoveFileW},
        System::Threading::{GetExitCodeProcess, WaitForSingleObject},
        UI::{
            Shell::{SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW, ShellExecuteExW},
            WindowsAndMessaging::SW_SHOWNORMAL,
        },
    },
    core::PCWSTR,
};

const RECOVERY_LOCK: &str =
    include_str!("../../../desktop/build/windows-electron-recovery.lock.json");
const PRIMARY_NAME: &str = "ffmpeg.dll";
const BACKUP_NAME: &str = "ffmpeg.dll.bak";
const ELEVATED_ARGUMENT: &str = "--repair-electron-ffmpeg";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RecoveryFailure {
    InstallIntegrity,
    RecoveryFailed,
}

pub fn ensure_ffmpeg_ready(install_root: &Path) -> Result<(), RecoveryFailure> {
    validate_install_root(install_root).map_err(|_| RecoveryFailure::RecoveryFailed)?;
    let expected = expected_identity().map_err(|_| RecoveryFailure::RecoveryFailed)?;
    let primary = install_root.join(PRIMARY_NAME);
    match std::fs::symlink_metadata(&primary) {
        Ok(_) => {
            return validate_file(&primary, &expected)
                .map_err(|_| RecoveryFailure::InstallIntegrity);
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(RecoveryFailure::RecoveryFailed),
    }
    let backup = install_root.join(BACKUP_NAME);
    validate_file(&backup, &expected).map_err(|_| RecoveryFailure::RecoveryFailed)?;
    match restore_missing_primary(install_root, &backup, &primary, &expected) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied => {
            run_elevated_repair().map_err(|_| RecoveryFailure::RecoveryFailed)?;
            validate_file(&primary, &expected).map_err(|_| RecoveryFailure::RecoveryFailed)
        }
        Err(_) => Err(RecoveryFailure::RecoveryFailed),
    }
}

pub fn run_elevated_repair_child() -> Result<(), RecoveryFailure> {
    let executable = std::env::current_exe().map_err(|_| RecoveryFailure::RecoveryFailed)?;
    let root = executable
        .parent()
        .ok_or(RecoveryFailure::RecoveryFailed)?
        .canonicalize()
        .map_err(|_| RecoveryFailure::RecoveryFailed)?;
    validate_install_root(&root).map_err(|_| RecoveryFailure::RecoveryFailed)?;
    let expected = expected_identity().map_err(|_| RecoveryFailure::RecoveryFailed)?;
    let primary = root.join(PRIMARY_NAME);
    if primary.exists() {
        return validate_file(&primary, &expected).map_err(|_| RecoveryFailure::InstallIntegrity);
    }
    let backup = root.join(BACKUP_NAME);
    validate_file(&backup, &expected).map_err(|_| RecoveryFailure::RecoveryFailed)?;
    restore_missing_primary(&root, &backup, &primary, &expected)
        .map_err(|_| RecoveryFailure::RecoveryFailed)
}

pub fn is_elevated_repair_argument(argument: &str) -> bool {
    argument == ELEVATED_ARGUMENT
}

struct ExpectedIdentity {
    length: u64,
    sha256: [u8; 32],
}

fn expected_identity() -> Result<ExpectedIdentity, ()> {
    let value: serde_json::Value = serde_json::from_str(RECOVERY_LOCK).map_err(|_| ())?;
    if value
        .get("schemaVersion")
        .and_then(serde_json::Value::as_u64)
        != Some(1)
        || value
            .get("electronVersion")
            .and_then(serde_json::Value::as_str)
            != Some("43.1.0")
    {
        return Err(());
    }
    let file = value
        .get("files")
        .and_then(|files| files.get(PRIMARY_NAME))
        .ok_or(())?;
    let length = file
        .get("length")
        .and_then(serde_json::Value::as_u64)
        .ok_or(())?;
    let encoded = file
        .get("sha256")
        .and_then(serde_json::Value::as_str)
        .ok_or(())?;
    if encoded.len() != 64 {
        return Err(());
    }
    let mut sha256 = [0_u8; 32];
    for (index, byte) in sha256.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&encoded[index * 2..index * 2 + 2], 16).map_err(|_| ())?;
    }
    Ok(ExpectedIdentity { length, sha256 })
}

fn validate_install_root(root: &Path) -> Result<(), ()> {
    if !root.is_absolute() {
        return Err(());
    }
    let metadata = std::fs::symlink_metadata(root).map_err(|_| ())?;
    if !metadata.is_dir() || is_reparse(&metadata) {
        return Err(());
    }
    Ok(())
}

fn validate_file(path: &Path, expected: &ExpectedIdentity) -> Result<(), ()> {
    let named = std::fs::symlink_metadata(path).map_err(|_| ())?;
    if !named.is_file() || is_reparse(&named) || named.file_size() != expected.length {
        return Err(());
    }
    let mut file = File::open(path).map_err(|_| ())?;
    let opened = file.metadata().map_err(|_| ())?;
    if !opened.is_file() || opened.file_size() != expected.length {
        return Err(());
    }
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).map_err(|_| ())?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    if digest.finalize().as_slice() != expected.sha256 {
        return Err(());
    }
    Ok(())
}

fn restore_missing_primary(
    install_root: &Path,
    backup: &Path,
    primary: &Path,
    expected: &ExpectedIdentity,
) -> std::io::Result<()> {
    let mut random = [0_u8; 16];
    getrandom::fill(&mut random)
        .map_err(|_| std::io::Error::other("secure recovery identity unavailable"))?;
    let suffix = random
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let staging = install_root.join(format!(".ffmpeg-recovery-{suffix}.tmp"));
    let result = (|| {
        let mut source = File::open(backup)?;
        let mut destination = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&staging)?;
        std::io::copy(&mut source, &mut destination)?;
        destination.flush()?;
        destination.sync_all()?;
        validate_file(&staging, expected)
            .map_err(|_| std::io::Error::other("staged ffmpeg identity mismatch"))?;
        match move_file_no_replace(&staging, primary) {
            Ok(()) => {}
            Err(error) => match std::fs::symlink_metadata(primary) {
                Ok(_) => {
                    validate_file(primary, expected).map_err(|_| {
                        std::io::Error::other("concurrent ffmpeg target is invalid")
                    })?;
                    let _ = std::fs::remove_file(&staging);
                    return Ok(());
                }
                Err(metadata_error) if metadata_error.kind() == std::io::ErrorKind::NotFound => {
                    return Err(error);
                }
                Err(metadata_error) => return Err(metadata_error),
            },
        }
        validate_file(primary, expected)
            .map_err(|_| std::io::Error::other("restored ffmpeg identity mismatch"))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&staging);
    }
    result
}

fn move_file_no_replace(source: &Path, target: &Path) -> std::io::Result<()> {
    let source = wide(source.as_os_str());
    let target = wide(target.as_os_str());
    // SAFETY: both paths are NUL-terminated and remain alive until MoveFileW returns.
    unsafe { MoveFileW(PCWSTR(source.as_ptr()), PCWSTR(target.as_ptr())) }
        .map_err(|_| std::io::Error::last_os_error())
}

fn run_elevated_repair() -> Result<(), ()> {
    let executable = std::env::current_exe().map_err(|_| ())?;
    let verb = wide("runas");
    let file = wide(executable.as_os_str());
    let parameters = wide(ELEVATED_ARGUMENT);
    let mut info = SHELLEXECUTEINFOW {
        cbSize: size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS,
        lpVerb: PCWSTR(verb.as_ptr()),
        lpFile: PCWSTR(file.as_ptr()),
        lpParameters: PCWSTR(parameters.as_ptr()),
        nShow: SW_SHOWNORMAL.0,
        ..Default::default()
    };
    // SAFETY: every pointer is NUL-terminated and remains alive until ShellExecuteExW returns.
    unsafe { ShellExecuteExW(&mut info) }.map_err(|_| ())?;
    if info.hProcess.is_invalid() {
        return Err(());
    }
    // SAFETY: hProcess is returned by ShellExecuteExW with SEE_MASK_NOCLOSEPROCESS.
    let wait = unsafe { WaitForSingleObject(info.hProcess, 60_000) };
    let mut exit_code = u32::MAX;
    // SAFETY: the process handle remains valid until it is closed below.
    let status = unsafe { GetExitCodeProcess(info.hProcess, &mut exit_code) };
    // SAFETY: this branch owns the process handle exactly once.
    let _ = unsafe { CloseHandle(info.hProcess) };
    if wait != WAIT_OBJECT_0 || status.is_err() || exit_code != 0 {
        return Err(());
    }
    Ok(())
}

fn is_reparse(metadata: &std::fs::Metadata) -> bool {
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
}

fn wide(value: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    value
        .as_ref()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{ExpectedIdentity, restore_missing_primary, validate_file};
    use sha2::{Digest, Sha256};

    fn identity(bytes: &[u8]) -> ExpectedIdentity {
        ExpectedIdentity {
            length: bytes.len() as u64,
            sha256: Sha256::digest(bytes).into(),
        }
    }

    #[test]
    fn restores_a_missing_primary_without_consuming_the_backup() {
        let root = tempfile::tempdir().unwrap();
        let bytes = b"signed-electron-ffmpeg-fixture";
        let expected = identity(bytes);
        let backup = root.path().join("ffmpeg.dll.bak");
        let primary = root.path().join("ffmpeg.dll");
        std::fs::write(&backup, bytes).unwrap();

        restore_missing_primary(root.path(), &backup, &primary, &expected).unwrap();

        assert_eq!(std::fs::read(&primary).unwrap(), bytes);
        assert_eq!(std::fs::read(&backup).unwrap(), bytes);
        validate_file(&primary, &expected).unwrap();
    }

    #[test]
    fn never_replaces_an_existing_corrupt_primary() {
        let root = tempfile::tempdir().unwrap();
        let bytes = b"signed-electron-ffmpeg-fixture";
        let expected = identity(bytes);
        let backup = root.path().join("ffmpeg.dll.bak");
        let primary = root.path().join("ffmpeg.dll");
        std::fs::write(&backup, bytes).unwrap();
        std::fs::write(&primary, b"customer-or-attacker-file").unwrap();

        assert!(restore_missing_primary(root.path(), &backup, &primary, &expected).is_err());
        assert_eq!(
            std::fs::read(&primary).unwrap(),
            b"customer-or-attacker-file"
        );
    }
}
