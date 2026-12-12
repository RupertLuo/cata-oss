use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

use crate::application::artifact_copy_service::{ArtifactConflictStrategy, ArtifactCopyError};
use crate::application::ports::artifact_copy::ArtifactCopyFilesystem;

pub struct LocalArtifactCopyGateway {
    artifact_root: PathBuf,
}

impl LocalArtifactCopyGateway {
    pub fn new(artifact_root: PathBuf) -> Self {
        Self { artifact_root }
    }
}

impl ArtifactCopyFilesystem for LocalArtifactCopyGateway {
    fn canonical_project_root(&self, root: &Path) -> Result<PathBuf, ArtifactCopyError> {
        fs::canonicalize(root).map_err(io)
    }

    fn copy_object(
        &self,
        digest: &str,
        project_root: &Path,
        relative_destination: &str,
        conflict: ArtifactConflictStrategy,
    ) -> Result<String, ArtifactCopyError> {
        let source = self.artifact_root.join("objects").join(digest);
        let source_metadata = fs::symlink_metadata(&source).map_err(io)?;
        if !source_metadata.is_file() || source_metadata.file_type().is_symlink() {
            return Err(ArtifactCopyError::InvalidSource);
        }
        let requested = Path::new(relative_destination);
        let parent_relative = requested.parent().unwrap_or_else(|| Path::new(""));
        let parent = secure_directories(project_root, parent_relative)?;
        let requested_name = requested
            .file_name()
            .ok_or(ArtifactCopyError::InvalidDestination)?;
        let destination = resolve_destination(&parent, requested_name, conflict)?;
        let relative_path = destination
            .strip_prefix(project_root)
            .map_err(|_| ArtifactCopyError::InvalidDestination)?
            .to_string_lossy()
            .replace('\\', "/");
        copy_atomically(
            &source,
            &destination,
            conflict == ArtifactConflictStrategy::Overwrite,
        )?;
        Ok(relative_path)
    }
}

fn secure_directories(root: &Path, relative: &Path) -> Result<PathBuf, ArtifactCopyError> {
    let mut current = root.to_path_buf();
    for component in relative.components() {
        let Component::Normal(segment) = component else {
            return Err(ArtifactCopyError::InvalidDestination);
        };
        current.push(segment);
        if current.exists() {
            let metadata = fs::symlink_metadata(&current).map_err(io)?;
            if !metadata.is_dir() || metadata.file_type().is_symlink() {
                return Err(ArtifactCopyError::InvalidDestination);
            }
        } else {
            fs::create_dir(&current).map_err(io)?;
        }
    }
    let canonical = fs::canonicalize(&current).map_err(io)?;
    if !canonical.starts_with(root) {
        return Err(ArtifactCopyError::InvalidDestination);
    }
    Ok(canonical)
}

fn resolve_destination(
    parent: &Path,
    name: &std::ffi::OsStr,
    strategy: ArtifactConflictStrategy,
) -> Result<PathBuf, ArtifactCopyError> {
    let requested = parent.join(name);
    if !requested.exists() {
        return Ok(requested);
    }
    if fs::symlink_metadata(&requested)
        .map_err(io)?
        .file_type()
        .is_symlink()
    {
        return Err(ArtifactCopyError::InvalidDestination);
    }
    match strategy {
        ArtifactConflictStrategy::Fail => Err(ArtifactCopyError::Conflict),
        ArtifactConflictStrategy::Overwrite => Ok(requested),
        ArtifactConflictStrategy::Rename => {
            let path = Path::new(name);
            let stem = path
                .file_stem()
                .and_then(|value| value.to_str())
                .ok_or(ArtifactCopyError::InvalidDestination)?;
            let extension = path.extension().and_then(|value| value.to_str());
            for index in 1..10_000 {
                let candidate = match extension {
                    Some(ext) => format!("{stem} ({index}).{ext}"),
                    None => format!("{stem} ({index})"),
                };
                let candidate = parent.join(candidate);
                if !candidate.exists() {
                    return Ok(candidate);
                }
            }
            Err(ArtifactCopyError::Conflict)
        }
    }
}

fn copy_atomically(
    source: &Path,
    destination: &Path,
    overwrite: bool,
) -> Result<(), ArtifactCopyError> {
    let file_name = destination
        .file_name()
        .ok_or(ArtifactCopyError::InvalidDestination)?;
    let file_name_lossy = file_name.to_string_lossy();
    let temporary =
        destination.with_file_name(format!(".{}.copy-{}", file_name_lossy, std::process::id()));
    let mut input = fs::File::open(source).map_err(io)?;
    let mut output = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&temporary)
        .map_err(io)?;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = input.read(&mut buffer).map_err(io)?;
        if read == 0 {
            break;
        }
        output.write_all(&buffer[..read]).map_err(io)?;
    }
    output.sync_all().map_err(io)?;
    if destination.exists() && overwrite {
        let backup = destination.with_file_name(format!(
            ".{}.backup-{}",
            file_name_lossy,
            std::process::id()
        ));
        fs::rename(destination, &backup).map_err(io)?;
        if let Err(error) = fs::rename(&temporary, destination) {
            let _ = fs::rename(&backup, destination);
            return Err(io(error));
        }
        fs::remove_file(backup).map_err(io)?;
    } else {
        fs::rename(temporary, destination).map_err(io)?;
    }
    Ok(())
}

fn io(_: std::io::Error) -> ArtifactCopyError {
    ArtifactCopyError::Io
}
