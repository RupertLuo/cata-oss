use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::path::{Path, PathBuf};

use catalyst_meeting::MinuteKind;
use thiserror::Error;

pub fn discover_minute_outputs(
    directory: &Path,
    selected: &[MinuteKind],
) -> Result<Vec<(MinuteKind, PathBuf)>, MeetingOutputError> {
    let expected = selected.iter().copied().collect::<HashSet<_>>();
    if expected.is_empty() || expected.len() != selected.len() {
        return Err(MeetingOutputError::CandidateMismatch);
    }
    let mut found = scan_minute_outputs(directory)?;
    if found.keys().any(|kind| !expected.contains(kind))
        || selected
            .iter()
            .any(|kind| found.get(kind).map_or(0, Vec::len) != 1)
    {
        return Err(MeetingOutputError::CandidateMismatch);
    }
    selected
        .iter()
        .map(|kind| {
            let path = found
                .remove(kind)
                .and_then(|mut paths| paths.pop())
                .ok_or(MeetingOutputError::CandidateMismatch)?;
            validate_docx_candidate(&path)?;
            Ok((*kind, path))
        })
        .collect()
}

pub(super) fn minute_output_findings(
    directory: &Path,
    selected: &[MinuteKind],
) -> Result<Vec<String>, MeetingOutputError> {
    let found = scan_minute_outputs(directory)?;
    let mut findings = Vec::new();
    for (kind, label) in [
        (MinuteKind::Detailed, "detailed"),
        (MinuteKind::Brief, "brief"),
        (MinuteKind::Redacted, "redacted"),
    ] {
        let paths = found.get(&kind).map(Vec::as_slice).unwrap_or_default();
        if !selected.contains(&kind) {
            if !paths.is_empty() {
                findings.push(format!(
                    "{label}：未选择的交付版本，发现 {} 个文件",
                    paths.len()
                ));
            }
            continue;
        }
        let status = match paths {
            [] => "缺失".to_owned(),
            [path] => match validate_docx_candidate(path) {
                Ok(()) => "DOCX 结构检查通过（未做内容及视觉验收）".to_owned(),
                Err(error) => format!("检查失败：{error}"),
            },
            _ => format!("发现 {} 个候选文件，交付版本不唯一", paths.len()),
        };
        findings.push(format!("{label}：{status}"));
    }
    Ok(findings)
}

fn scan_minute_outputs(
    directory: &Path,
) -> Result<HashMap<MinuteKind, Vec<PathBuf>>, MeetingOutputError> {
    let canonical_root =
        fs::canonicalize(directory).map_err(|_| MeetingOutputError::InvalidDirectory)?;
    let mut found = HashMap::<MinuteKind, Vec<PathBuf>>::new();
    for entry in fs::read_dir(&canonical_root)? {
        let entry = entry?;
        let metadata = fs::symlink_metadata(entry.path())?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            continue;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let Some(kind) = minute_kind_for_name(&name) else {
            continue;
        };
        let candidate = fs::canonicalize(entry.path())?;
        if !candidate.starts_with(&canonical_root) || candidate == canonical_root {
            return Err(MeetingOutputError::UntrustedCandidate);
        }
        found.entry(kind).or_default().push(candidate);
    }
    Ok(found)
}

pub fn validate_docx_candidate(path: &Path) -> Result<(), MeetingOutputError> {
    let metadata =
        fs::symlink_metadata(path).map_err(|_| MeetingOutputError::UntrustedCandidate)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(MeetingOutputError::UntrustedCandidate);
    }
    let file = File::open(path)?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| MeetingOutputError::InvalidDocx)?;
    archive
        .by_name("[Content_Types].xml")
        .map_err(|_| MeetingOutputError::InvalidDocx)?;
    archive
        .by_name("word/document.xml")
        .map_err(|_| MeetingOutputError::InvalidDocx)?;
    Ok(())
}

fn minute_kind_for_name(name: &str) -> Option<MinuteKind> {
    if !name.ends_with(".docx") {
        return None;
    }
    if name == "【会议纪要·详细版】meeting-transcript.docx" {
        Some(MinuteKind::Detailed)
    } else if name == "【会议纪要·精简版】meeting-transcript.docx" {
        Some(MinuteKind::Brief)
    } else if name.starts_with("【会议纪要·脱敏版】") {
        Some(MinuteKind::Redacted)
    } else {
        None
    }
}

#[derive(Debug, Error)]
pub enum MeetingOutputError {
    #[error("meeting output directory is invalid")]
    InvalidDirectory,
    #[error("meeting output candidates do not match the request")]
    CandidateMismatch,
    #[error("meeting output candidate is untrusted")]
    UntrustedCandidate,
    #[error("meeting output is not a valid DOCX")]
    InvalidDocx,
    #[error("meeting output filesystem failed")]
    Filesystem(#[from] std::io::Error),
}

#[cfg(test)]
#[path = "output_tests.rs"]
mod tests;
