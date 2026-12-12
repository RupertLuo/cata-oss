//! Filesystem boundary for native completed output snapshots.
use crate::application::artifacts::completed_output_capture::{
    CaptureCandidate, CompletedOutputStore,
};
use crate::infrastructure::sqlite::SharedDatabase;
use catalyst_desktop_core::application::artifact_service::{
    ArtifactService, FinalizeArtifactCommand,
};
use catalyst_desktop_core::domain::artifacts::{
    ArtifactCaptureKind, ArtifactCompletionStatus, ArtifactProvenance,
};
use catalyst_desktop_core::infrastructure::fs::artifact_store::FilesystemArtifactStore;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read,
    path::{Component, Path, PathBuf},
};

pub(crate) struct NativeCompletedOutputStore {
    database: SharedDatabase,
    root: PathBuf,
}
impl NativeCompletedOutputStore {
    pub(crate) fn new(database: SharedDatabase, root: PathBuf) -> Self {
        Self { database, root }
    }
}
impl CompletedOutputStore for NativeCompletedOutputStore {
    fn capture(
        &self,
        thread_id: &str,
        turn_id: &str,
        cwd: &str,
        candidate: &CaptureCandidate,
    ) -> Result<(), String> {
        let fail = || "Completed artifact could not be captured".to_string();
        if thread_id.is_empty()
            || turn_id.is_empty()
            || thread_id.len() > 256
            || turn_id.len() > 256
        {
            return Err(fail());
        }
        let root = fs::canonicalize(cwd).map_err(|_| fail())?;
        if !root.is_dir() {
            return Err(fail());
        }
        let supplied = Path::new(&candidate.path);
        let relative = if supplied.is_absolute() {
            // Match the native cwd spelling first (macOS /var aliases are valid cwd spellings).
            supplied
                .strip_prefix(cwd)
                .or_else(|_| supplied.strip_prefix(&root))
                .map_err(|_| fail())?
        } else {
            supplied
        };
        if relative.as_os_str().is_empty()
            || relative
                .components()
                .any(|part| !matches!(part, Component::Normal(_)))
        {
            return Err(fail());
        }
        let relative_text = relative.to_str().ok_or_else(fail)?.replace('\\', "/");
        let file = open_owned_file(&root, relative).map_err(|_| fail())?;
        let before = file.metadata().map_err(|_| fail())?;
        if !before.is_file() || before.len() == 0 || before.len() > candidate.max_bytes as u64 {
            return Err(fail());
        }
        let mut bytes = Vec::with_capacity(before.len() as usize);
        let mut limited = file.take(candidate.max_bytes as u64 + 1);
        limited.read_to_end(&mut bytes).map_err(|_| fail())?;
        let after = limited.get_ref().metadata().map_err(|_| fail())?;
        if bytes.len() > candidate.max_bytes
            || bytes.len() as u64 != before.len()
            || after.len() != before.len()
            || after.modified().ok() != before.modified().ok()
        {
            return Err(fail());
        }
        let digest = format!("{:x}", Sha256::digest(&bytes));
        if candidate
            .expected_digest
            .as_ref()
            .is_some_and(|expected| *expected != digest)
        {
            return Err(fail());
        }
        let identity = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&(thread_id, turn_id, &relative_text)).map_err(|_| fail())?
            )
        );
        let database = self.database.lock().map_err(|_| fail())?;
        let store = FilesystemArtifactStore::new(self.root.clone(), database.connection())
            .map_err(|_| fail())?;
        let client_request_id = format!("native-completed-output:{identity}");
        let artifact_id = format!("{:x}", Sha256::digest(client_request_id.as_bytes()));
        let existing = store
            .content(&artifact_id, candidate.max_bytes)
            .map_err(|_| fail())?
            .is_some();
        let service = ArtifactService::new(store);
        // A turn owns one frozen version per path, even if the source changes before a replay.
        // A later native turn gets a new identity and cannot replace the earlier bytes.
        if !existing {
            service
                .stage_bytes(&identity, &relative_text, &bytes)
                .map_err(|_| fail())?;
        }
        let now = chrono::Utc::now().timestamp();
        service
            .finalize(FinalizeArtifactCommand {
                client_request_id,
                run_id: identity,
                relative_name: relative_text.clone(),
                mime_type: match relative
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .as_str()
                {
                    "html" => "text/html",
                    "pdf" => "application/pdf",
                    "csv" => "text/csv",
                    "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    "pptx" => {
                        "application/vnd.openxmlformats-officedocument.presentationml.presentation"
                    }
                    "docx" => {
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                    }
                    _ => "application/octet-stream",
                }
                .to_string(),
                provenance: ArtifactProvenance {
                    thread_id: thread_id.into(),
                    turn_id: turn_id.into(),
                    quickstart_id: None,
                    config_version: None,
                    skill_releases: vec![],
                },
                source_relative_path: relative_text,
                capture_kind: ArtifactCaptureKind::ExplicitModified,
                completion_status: ArtifactCompletionStatus::Complete,
                created_at: now,
                finalized_at: now,
            })
            .map_err(|_| fail())?;
        Ok(())
    }
}

#[cfg(unix)]
fn open_owned_file(root: &Path, relative: &Path) -> std::io::Result<fs::File> {
    use rustix::fs::{Mode, OFlags, open, openat};
    // Resolve every segment through already opened directory handles. Renaming an ancestor or
    // replacing a component with a symlink cannot redirect the read outside the native cwd.
    let mut directory = fs::File::from(open(
        root,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?);
    let mut segments = relative.components().peekable();
    while let Some(Component::Normal(name)) = segments.next() {
        let mut flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK;
        if segments.peek().is_some() {
            flags |= OFlags::DIRECTORY;
        }
        directory = fs::File::from(openat(&directory, name, flags, Mode::empty())?);
    }
    Ok(directory)
}

#[cfg(not(unix))]
fn open_owned_file(root: &Path, relative: &Path) -> std::io::Result<fs::File> {
    // Windows reparse points are not allowed in a declared delivery path.
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    let mut current = root.to_path_buf();
    let root_lease = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .custom_flags(0x00200000 | 0x02000000)
        .open(root)?;
    if root_lease.metadata()?.file_attributes() & 0x400 != 0 {
        return Err(std::io::Error::other("reparse root refused"));
    }
    let mut directory_leases = vec![root_lease];
    let mut segments = relative.components().peekable();
    while let Some(Component::Normal(name)) = segments.next() {
        current.push(name);
        let file = fs::OpenOptions::new()
            .read(true)
            .share_mode(1) // Deny concurrent writers and rename/delete while each ancestor is held.
            .custom_flags(0x00200000 | 0x02000000) // OPEN_REPARSE_POINT | BACKUP_SEMANTICS
            .open(&current)?;
        if file.metadata()?.file_attributes() & 0x400 != 0 {
            return Err(std::io::Error::other("reparse point refused"));
        }
        if segments.peek().is_none() {
            return Ok(file);
        }
        if !file.metadata()?.is_dir() {
            return Err(std::io::Error::other("directory required"));
        }
        directory_leases.push(file);
    }
    Err(std::io::Error::other("file required"))
}
