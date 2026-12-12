use std::fs::{self, OpenOptions};
use std::io::{BufRead, Read, Seek, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

use super::executor::MigrationExecutionError;

pub(super) fn import_native_rollout(
    source: &Path,
    codex_home: &Path,
    thread_id: &str,
) -> Result<PathBuf, MigrationExecutionError> {
    if !source.is_absolute()
        || !fs::symlink_metadata(source)
            .is_ok_and(|metadata| metadata.is_file() && !metadata.file_type().is_symlink())
    {
        return Err(MigrationExecutionError::InvalidSource);
    }
    let mut input = fs::File::open(source).map_err(|_| MigrationExecutionError::InvalidSource)?;
    let mut first_line = String::new();
    std::io::BufReader::new(&input)
        .read_line(&mut first_line)
        .map_err(|_| MigrationExecutionError::InvalidSource)?;
    input
        .rewind()
        .map_err(|_| MigrationExecutionError::InvalidSource)?;
    let meta: serde_json::Value = serde_json::from_str(first_line.trim())
        .map_err(|_| MigrationExecutionError::InvalidSource)?;
    if meta.get("type").and_then(serde_json::Value::as_str) != Some("session_meta")
        || meta
            .pointer("/payload/id")
            .and_then(serde_json::Value::as_str)
            != Some(thread_id)
    {
        return Err(MigrationExecutionError::InvalidSource);
    }
    let timestamp = meta
        .get("timestamp")
        .and_then(serde_json::Value::as_str)
        .and_then(rollout_timestamp)
        .ok_or(MigrationExecutionError::InvalidSource)?;
    let target = codex_home
        .join("sessions")
        .join(&timestamp[0..4])
        .join(&timestamp[5..7])
        .join(&timestamp[8..10])
        .join(format!("rollout-{timestamp}-{thread_id}.jsonl"));
    if target.is_file() {
        return if digest_file(source)? == digest_file(&target)? {
            Ok(target)
        } else {
            Err(MigrationExecutionError::InvalidSource)
        };
    }
    let parent = target
        .parent()
        .ok_or(MigrationExecutionError::InvalidSource)?;
    fs::create_dir_all(parent).map_err(|_| MigrationExecutionError::InvalidSource)?;
    let temporary = target.with_extension(format!("jsonl.import-{}", std::process::id()));
    if temporary.exists() {
        fs::remove_file(&temporary).map_err(|_| MigrationExecutionError::InvalidSource)?;
    }
    let copy_result = copy_and_commit(&mut input, &temporary, &target);
    if copy_result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    copy_result.map(|()| target)
}

fn copy_and_commit(
    input: &mut fs::File,
    temporary: &Path,
    target: &Path,
) -> Result<(), MigrationExecutionError> {
    let mut output = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(temporary)
        .map_err(|_| MigrationExecutionError::InvalidSource)?;
    std::io::copy(input, &mut output).map_err(|_| MigrationExecutionError::InvalidSource)?;
    output
        .flush()
        .map_err(|_| MigrationExecutionError::InvalidSource)?;
    output
        .sync_all()
        .map_err(|_| MigrationExecutionError::InvalidSource)?;
    fs::rename(temporary, target).map_err(|_| MigrationExecutionError::InvalidSource)
}

fn rollout_timestamp(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let separators = [(4, b'-'), (7, b'-'), (10, b'T'), (13, b':'), (16, b':')];
    if bytes.len() < 19
        || separators
            .iter()
            .any(|(index, expected)| bytes.get(*index) != Some(expected))
        || bytes[..19].iter().enumerate().any(|(index, byte)| {
            !separators.iter().any(|(position, _)| *position == index) && !byte.is_ascii_digit()
        })
    {
        return None;
    }
    let mut timestamp = value[..19].to_string();
    timestamp.replace_range(13..14, "-");
    timestamp.replace_range(16..17, "-");
    Some(timestamp)
}

fn digest_file(path: &Path) -> Result<Vec<u8>, MigrationExecutionError> {
    let mut file = fs::File::open(path).map_err(|_| MigrationExecutionError::InvalidSource)?;
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|_| MigrationExecutionError::InvalidSource)?;
        if read == 0 {
            break;
        }
        digest.update(&buffer[..read]);
    }
    Ok(digest.finalize().to_vec())
}
