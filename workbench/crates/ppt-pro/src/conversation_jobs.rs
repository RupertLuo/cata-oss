//! Durable origin-to-native-task references, scoped by the existing PPT owner store.
//! This journal never owns turn state: that is read from the native thread.
use super::*;

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PptConversationJob {
    pub origin_thread_id: String,
    pub origin_turn_id: String,
    pub request_id: String,
    pub fingerprint: String,
    pub child_thread_id: Option<String>,
}

impl PptProStore {
    fn job_path(&self, origin: &str, request: &str) -> Result<PathBuf, PptProError> {
        if !valid_opaque_id(origin) || request.is_empty() || request.len() > 256 {
            return Err(PptProError::InvalidSource);
        }
        let root = self
            .root
            .join("conversation-jobs")
            .join(format!("{:x}", Sha256::digest(origin)));
        create_private_dir(&root)?;
        if fs::symlink_metadata(&root)
            .map_err(storage_io_error)?
            .file_type()
            .is_symlink()
        {
            return Err(PptProError::InvalidSource);
        }
        let key = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&(origin, request)).map_err(|_| PptProError::InvalidSource)?
            )
        );
        Ok(root.join(format!("{key}.json")))
    }

    pub fn conversation_job(
        &self,
        origin: &str,
        request: &str,
    ) -> Result<Option<PptConversationJob>, PptProError> {
        let path = self.job_path(origin, request)?;
        match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() && meta.len() < 8192 => {}
            _ => return Err(PptProError::StorageUnavailable),
        }
        let value: PptConversationJob =
            serde_json::from_slice(&fs::read(path).map_err(storage_io_error)?)
                .map_err(|_| PptProError::StorageUnavailable)?;
        if value.origin_thread_id != origin || value.request_id != request {
            return Err(PptProError::StorageUnavailable);
        }
        Ok(Some(value))
    }

    fn cancellation_path(&self, origin: &str, turn: &str) -> Result<PathBuf, PptProError> {
        if !valid_opaque_id(turn) {
            return Err(PptProError::InvalidSource);
        }
        let path = self.job_path(origin, "lookup")?;
        Ok(path
            .parent()
            .ok_or(PptProError::InvalidSource)?
            .join(format!("cancelled-{:x}.flag", Sha256::digest(turn))))
    }
    pub fn conversation_turn_cancelled(
        &self,
        origin: &str,
        turn: &str,
    ) -> Result<bool, PptProError> {
        let path = self.cancellation_path(origin, turn)?;
        match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() && meta.len() < 8192 => {}
            _ => return Err(PptProError::StorageUnavailable),
        }
        let identity: (String, String) =
            serde_json::from_slice(&fs::read(path).map_err(storage_io_error)?)
                .map_err(|_| PptProError::StorageUnavailable)?;
        if identity != (origin.to_owned(), turn.to_owned()) {
            return Err(PptProError::StorageUnavailable);
        }
        Ok(true)
    }
    pub async fn request_conversation_turn_cancellation(
        &self,
        origin: &str,
        turn: &str,
    ) -> Result<(), PptProError> {
        let _guard = self.mutation.lock().await;
        if self.conversation_turn_cancelled(origin, turn)? {
            return Ok(());
        }
        write_private_file(
            &self.cancellation_path(origin, turn)?,
            &serde_json::to_vec(&(origin, turn)).map_err(|_| PptProError::StorageUnavailable)?,
        )
    }

    pub fn conversation_jobs_for_turn(
        &self,
        origin: &str,
        turn: &str,
    ) -> Result<Vec<PptConversationJob>, PptProError> {
        let parent = self
            .job_path(origin, "lookup")?
            .parent()
            .ok_or(PptProError::InvalidSource)?
            .to_owned();
        let mut jobs = Vec::new();
        for (index, entry) in fs::read_dir(parent)
            .map_err(storage_io_error)?
            .take(1025)
            .enumerate()
        {
            if index == 1024 {
                return Err(PptProError::StorageUnavailable);
            }
            let entry = entry.map_err(storage_io_error)?;
            if entry.path().extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            let meta = fs::symlink_metadata(entry.path()).map_err(storage_io_error)?;
            if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > 8192 {
                return Err(PptProError::StorageUnavailable);
            }
            let job: PptConversationJob =
                serde_json::from_slice(&fs::read(entry.path()).map_err(storage_io_error)?)
                    .map_err(|_| PptProError::StorageUnavailable)?;
            if job.origin_thread_id != origin
                || self.job_path(origin, &job.request_id)? != entry.path()
            {
                return Err(PptProError::StorageUnavailable);
            }
            if job.origin_turn_id == turn {
                jobs.push(job);
            }
        }
        if jobs.len() > 1024 {
            return Err(PptProError::StorageUnavailable);
        }
        Ok(jobs)
    }

    pub fn conversation_job_cancelled(
        &self,
        origin: &str,
        request: &str,
    ) -> Result<bool, PptProError> {
        let path = self.job_path(origin, request)?.with_extension("cancelled");
        match fs::symlink_metadata(&path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() && meta.len() < 8192 => {}
            _ => return Err(PptProError::StorageUnavailable),
        }
        let identity: (String, String) =
            serde_json::from_slice(&fs::read(path).map_err(storage_io_error)?)
                .map_err(|_| PptProError::StorageUnavailable)?;
        if identity != (origin.into(), request.into()) {
            return Err(PptProError::StorageUnavailable);
        }
        Ok(true)
    }
    pub async fn request_conversation_job_cancellation(
        &self,
        origin: &str,
        request: &str,
    ) -> Result<(), PptProError> {
        let _guard = self.mutation.lock().await;
        self.conversation_job(origin, request)?
            .ok_or(PptProError::InvalidSource)?;
        if self.conversation_job_cancelled(origin, request)? {
            return Ok(());
        }
        write_private_file(
            &self.job_path(origin, request)?.with_extension("cancelled"),
            &serde_json::to_vec(&(origin, request)).map_err(|_| PptProError::InvalidSource)?,
        )
    }

    /// Claim before native task creation. An interrupted unbound claim is retained as unknown,
    /// never blindly replayed; a new explicit user attempt must use a different request ID.
    pub async fn claim_conversation_job(
        &self,
        job: &PptConversationJob,
    ) -> Result<bool, PptProError> {
        let _guard = self.mutation.lock().await;
        if let Some(existing) = self.conversation_job(&job.origin_thread_id, &job.request_id)? {
            if existing.fingerprint != job.fingerprint {
                return Err(PptProError::ConversationRequestConflict);
            }
            return Ok(false);
        }
        let path = self.job_path(&job.origin_thread_id, &job.request_id)?;
        write_private_file(
            &path,
            &serde_json::to_vec(job).map_err(|_| PptProError::StorageUnavailable)?,
        )?;
        Ok(true)
    }

    pub async fn bind_conversation_job(
        &self,
        origin: &str,
        request: &str,
        child: &str,
    ) -> Result<(), PptProError> {
        let _guard = self.mutation.lock().await;
        let mut job = self
            .conversation_job(origin, request)?
            .ok_or(PptProError::InvalidSource)?;
        if job.child_thread_id.as_deref().is_some_and(|id| id != child) {
            return Err(PptProError::InvalidSource);
        }
        job.child_thread_id = Some(child.to_owned());
        let path = self.job_path(origin, request)?;
        let staging = path.with_extension("part");
        // A stale staging file is not authoritative; preserve the original claim on failure.
        if staging.exists() {
            fs::remove_file(&staging).map_err(storage_io_error)?;
        }
        write_private_file(
            &staging,
            &serde_json::to_vec(&job).map_err(|_| PptProError::StorageUnavailable)?,
        )?;
        fs::rename(staging, path).map_err(storage_io_error)
    }
}
