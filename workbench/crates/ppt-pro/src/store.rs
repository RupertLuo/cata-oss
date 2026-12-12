// Boundary: PPT Pro personal-template storage; owns private local copies and metadata only.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use crate::{
    FRAME_PACK_COMPILER_VERSION, FRAME_PACK_MANIFEST, PptProError, TemplateCompilationAttempt,
    TemplateCompilationFailureReason, TemplateCompilationStage, TemplateKind, TemplateRecord,
    TemplateStatus, ValidatedFramePack,
    ingest::{copy_template_source, preflight_powerpoint_bytes},
    model::{storage_io_error, supported_reference_extension},
    validate_frame_pack,
};

#[path = "conversation_jobs.rs"]
mod conversation_jobs;
pub use conversation_jobs::PptConversationJob;

const INDEX_FILE: &str = "index.json";
const PREVIOUS_INDEX_FILE: &str = "index.json.previous";
const STAGING_SOURCE_FILE: &str = ".import.pptx.part";
const FRAME_PACKS_DIR: &str = "frame-packs";
const IMPORT_HANDLES_DIR: &str = "handles";
const IMPORT_BLOBS_DIR: &str = "blobs";
const IMPORT_CONTENT_FILE: &str = "content";
const OWNERS_DIR: &str = "owners";
const INDEX_SCHEMA_VERSION: u32 = 2;
const LEGACY_RECEIPT_FILE: &str = "legacy-owner.json";
const LEGACY_RECEIPT_STAGING_FILE: &str = ".legacy-owner.json.part";
pub const TEMPLATE_COMPILATION_LEASE_SECONDS: i64 = 180;
static LEGACY_BACKFILL_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn validated_reference_name<'a>(name: &'a str, bytes: &[u8]) -> Result<&'a str, PptProError> {
    let name = Path::new(name)
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty() && value.chars().count() <= 160)
        .ok_or(PptProError::InvalidSource)?;
    let extension = Path::new(name)
        .extension()
        .and_then(|value| value.to_str())
        .map(str::to_ascii_lowercase)
        .filter(|value| supported_reference_extension(value))
        .ok_or(PptProError::UnsupportedReference)?;
    if bytes.is_empty() || bytes.len() > 100 * 1024 * 1024 {
        return Err(PptProError::InvalidSource);
    }
    if matches!(extension.as_str(), "csv" | "tsv")
        && (std::str::from_utf8(bytes).is_err() || bytes.contains(&0))
    {
        return Err(PptProError::InvalidSource);
    }
    if extension == "pptx" {
        preflight_powerpoint_bytes(bytes)?;
    }
    Ok(name)
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PptOwnerContext {
    account_id: String,
    owner_namespace_id: String,
}

impl PptOwnerContext {
    pub fn new(
        account_id: impl Into<String>,
        owner_namespace_id: impl Into<String>,
    ) -> Result<Self, PptProError> {
        let context = Self {
            account_id: account_id.into(),
            owner_namespace_id: owner_namespace_id.into(),
        };
        if !valid_opaque_id(&context.account_id)
            || !valid_owner_namespace_id(&context.owner_namespace_id)
        {
            return Err(PptProError::InvalidSource);
        }
        Ok(context)
    }

    pub fn account_id(&self) -> &str {
        &self.account_id
    }

    pub fn owner_namespace_id(&self) -> &str {
        &self.owner_namespace_id
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StoredTemplate {
    pub record: TemplateRecord,
    pub source_path: PathBuf,
    pub frame_pack_path: Option<PathBuf>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImportedFile {
    pub id: String,
    pub name: String,
    pub sha256: String,
    pub size_bytes: u64,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub lease: ImportLease,
    #[serde(skip)]
    pub path: PathBuf,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase", deny_unknown_fields)]
pub enum ImportLease {
    #[default]
    Available,
    Materialized {
        thread_id: String,
        materialized_at: String,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MaterializedImportLease {
    pub thread_id: String,
    pub file_ids: Vec<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LegacyBackfillOutcome {
    pub templates: usize,
    pub import_handles: usize,
}

pub struct PptProStore {
    base_root: PathBuf,
    owner: PptOwnerContext,
    root: PathBuf,
    imports_root: PathBuf,
    mutation: Mutex<()>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TemplateIndex {
    schema_version: u32,
    account_id: String,
    owner_namespace_id: String,
    templates: Vec<TemplateRecord>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyTemplateIndex {
    templates: Vec<TemplateRecord>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LegacyOwnerReceipt {
    schema_version: u32,
    account_id: String,
    owner_namespace_id: String,
}

impl TemplateIndex {
    fn empty(owner: &PptOwnerContext) -> Self {
        Self {
            schema_version: INDEX_SCHEMA_VERSION,
            account_id: owner.account_id.clone(),
            owner_namespace_id: owner.owner_namespace_id.clone(),
            templates: Vec::new(),
        }
    }
}

impl PptProStore {
    /// Legacy unscoped construction is retained only as a compile-time compatibility boundary.
    /// It never opens or creates personal data.
    pub fn open(_root: PathBuf) -> Result<Self, PptProError> {
        Err(PptProError::OwnerRequired)
    }

    pub fn open_for_owner(root: PathBuf, owner: PptOwnerContext) -> Result<Self, PptProError> {
        create_private_dir(&root)?;
        {
            let _legacy_guard = LEGACY_BACKFILL_LOCK
                .lock()
                .map_err(|_| PptProError::StorageUnavailable)?;
            remove_if_exists(&root.join(LEGACY_RECEIPT_STAGING_FILE))?;
        }
        let base_root = root;
        let owner_root = base_root.join(OWNERS_DIR).join(owner.owner_namespace_id());
        create_private_dir(&owner_root)?;
        let imports_root = owner_root.join("imports");
        create_private_dir(&imports_root)?;
        create_private_dir(&imports_root.join(IMPORT_HANDLES_DIR))?;
        create_private_dir(&imports_root.join(IMPORT_BLOBS_DIR))?;
        recover_import_transactions(&imports_root)?;
        let root = owner_root.join("templates");
        create_private_dir(&root)?;
        create_private_dir(&root.join("sources"))?;
        let frame_packs_root = root.join(FRAME_PACKS_DIR);
        create_private_dir(&frame_packs_root)?;
        remove_if_exists(&root.join(STAGING_SOURCE_FILE))?;

        let index_path = root.join(INDEX_FILE);
        let previous_path = root.join(PREVIOUS_INDEX_FILE);
        if !index_path.exists() && previous_path.exists() {
            fs::rename(&previous_path, &index_path).map_err(storage_io_error)?;
        } else if !index_path.exists() {
            write_new_index(&index_path, &TemplateIndex::empty(&owner))?;
        }
        let mut index = read_index(&index_path, &owner)?;
        recover_frame_pack_transactions(&frame_packs_root, &index)?;
        let recovered_compilation = reconcile_compilation_records(&mut index, Utc::now());
        let store = Self {
            base_root,
            owner,
            root,
            imports_root,
            mutation: Mutex::new(()),
        };
        if !recovered_compilation.is_empty() {
            store.replace_index(&index)?;
        }
        Ok(store)
    }

    pub fn owner(&self) -> &PptOwnerContext {
        &self.owner
    }

    /// Claims pre-owner data for an externally authorized legacy owner. The singleton receipt is
    /// published before any owner-visible copy, so a crash cannot let a second account claim the
    /// same legacy source. Original files are copied or hard-linked and are never moved/deleted.
    pub async fn backfill_legacy_owner(&self) -> Result<LegacyBackfillOutcome, PptProError> {
        let _guard = self.mutation.lock().await;
        let _legacy_guard = LEGACY_BACKFILL_LOCK
            .lock()
            .map_err(|_| PptProError::StorageUnavailable)?;
        self.claim_legacy_receipt()?;
        let templates = self.backfill_legacy_templates()?;
        let import_handles = self.backfill_legacy_imports()?;
        Ok(LegacyBackfillOutcome {
            templates,
            import_handles,
        })
    }

    fn claim_legacy_receipt(&self) -> Result<(), PptProError> {
        let receipt_path = self.base_root.join(LEGACY_RECEIPT_FILE);
        if receipt_path.exists() {
            let receipt: LegacyOwnerReceipt =
                serde_json::from_slice(&fs::read(&receipt_path).map_err(storage_io_error)?)
                    .map_err(|_| PptProError::StorageUnavailable)?;
            if receipt.schema_version > 1 {
                return Err(PptProError::SchemaTooNew);
            }
            if receipt.schema_version != 1
                || receipt.account_id != self.owner.account_id
                || receipt.owner_namespace_id != self.owner.owner_namespace_id
            {
                return Err(PptProError::OwnerConflict);
            }
            return Ok(());
        }
        let staging = self.base_root.join(LEGACY_RECEIPT_STAGING_FILE);
        remove_if_exists(&staging)?;
        let receipt = LegacyOwnerReceipt {
            schema_version: 1,
            account_id: self.owner.account_id.clone(),
            owner_namespace_id: self.owner.owner_namespace_id.clone(),
        };
        let bytes = serde_json::to_vec(&receipt).map_err(|_| PptProError::StorageUnavailable)?;
        write_private_file(&staging, &bytes)?;
        fs::rename(&staging, receipt_path).map_err(storage_io_error)
    }

    fn backfill_legacy_templates(&self) -> Result<usize, PptProError> {
        let legacy_root = self.base_root.join("templates");
        let legacy_index_path = legacy_root.join(INDEX_FILE);
        if !legacy_index_path.exists() {
            return Ok(0);
        }
        let legacy: LegacyTemplateIndex =
            serde_json::from_slice(&fs::read(&legacy_index_path).map_err(storage_io_error)?)
                .map_err(|_| PptProError::StorageUnavailable)?;
        if legacy
            .templates
            .iter()
            .any(|record| record.kind != TemplateKind::Personal || !valid_personal_id(&record.id))
        {
            return Err(PptProError::StorageUnavailable);
        }
        let mut index = read_index(&self.index_path(), &self.owner)?;
        let mut added = 0;
        for record in legacy.templates {
            if let Some(existing) = index.templates.iter().find(|item| item.id == record.id) {
                if existing.source_sha256 != record.source_sha256 {
                    return Err(PptProError::StorageUnavailable);
                }
                continue;
            }
            let legacy_source = legacy_root
                .join("sources")
                .join(format!("{}.pptx", record.id));
            let source = fs::read(&legacy_source).map_err(|_| PptProError::StorageUnavailable)?;
            if source.len() as u64 != record.size_bytes
                || format!("{:x}", Sha256::digest(&source)) != record.source_sha256
            {
                return Err(PptProError::StorageUnavailable);
            }
            let target_source = self
                .root
                .join("sources")
                .join(format!("{}.pptx", record.id));
            if !target_source.exists() {
                write_private_file(&target_source, &source)?;
            } else if fs::read(&target_source).map_err(storage_io_error)? != source {
                return Err(PptProError::StorageUnavailable);
            }
            if record.status == TemplateStatus::Ready {
                let legacy_pack = legacy_root.join(FRAME_PACKS_DIR).join(&record.id);
                let validated = validate_frame_pack(
                    &legacy_pack,
                    Some(&record.source_sha256),
                    Some(record.size_bytes),
                )?;
                let target_pack = self.root.join(FRAME_PACKS_DIR).join(&record.id);
                if !target_pack.exists() {
                    let staging = self
                        .root
                        .join(FRAME_PACKS_DIR)
                        .join(format!(".{}.legacy.part", record.id));
                    remove_dir_if_exists(&staging)?;
                    copy_validated_pack(&validated, &staging)?;
                    fs::rename(staging, target_pack).map_err(storage_io_error)?;
                }
            }
            index.templates.push(record);
            added += 1;
        }
        if added > 0 {
            self.replace_index(&index)?;
        }
        Ok(added)
    }

    fn backfill_legacy_imports(&self) -> Result<usize, PptProError> {
        let legacy_imports = self.base_root.join("imports");
        let legacy_handles = legacy_imports.join(IMPORT_HANDLES_DIR);
        let legacy_blobs = legacy_imports.join(IMPORT_BLOBS_DIR);
        if !legacy_handles.is_dir() || !legacy_blobs.is_dir() {
            return Ok(0);
        }
        let mut added = 0;
        for record in read_import_records(&legacy_imports)? {
            if self
                .imports_root
                .join(IMPORT_HANDLES_DIR)
                .join(&record.id)
                .exists()
            {
                continue;
            }
            validate_blob(
                &legacy_blobs.join(&record.sha256),
                &record.sha256,
                record.size_bytes,
            )?;
            let owner_blob = self
                .imports_root
                .join(IMPORT_BLOBS_DIR)
                .join(&record.sha256);
            if !owner_blob.exists() {
                create_private_dir(&owner_blob)?;
                fs::hard_link(
                    legacy_blobs.join(&record.sha256).join(IMPORT_CONTENT_FILE),
                    owner_blob.join(IMPORT_CONTENT_FILE),
                )
                .map_err(storage_io_error)?;
            }
            let handle = self.imports_root.join(IMPORT_HANDLES_DIR).join(&record.id);
            let staging = self
                .imports_root
                .join(IMPORT_HANDLES_DIR)
                .join(format!(".{}.legacy.part", record.id));
            remove_dir_if_exists(&staging)?;
            create_private_dir(&staging)?;
            fs::hard_link(
                owner_blob.join(IMPORT_CONTENT_FILE),
                staging.join(&record.name),
            )
            .map_err(storage_io_error)?;
            let mut owned = record;
            owned.lease = ImportLease::Available;
            write_private_file(
                &staging.join("record.json"),
                &serde_json::to_vec(&owned).map_err(|_| PptProError::StorageUnavailable)?,
            )?;
            fs::rename(staging, handle).map_err(storage_io_error)?;
            added += 1;
        }
        Ok(added)
    }

    pub async fn import_file(&self, name: &str, bytes: &[u8]) -> Result<ImportedFile, PptProError> {
        self.import_file_with_writer(name, bytes, write_private_file)
            .await
    }

    /// The same bounded validation used by import, without claiming a job or writing a handle.
    pub fn validate_reference_file(name: &str, bytes: &[u8]) -> Result<(), PptProError> {
        validated_reference_name(name, bytes).map(|_| ())
    }

    async fn import_file_with_writer<F>(
        &self,
        name: &str,
        bytes: &[u8],
        write_file: F,
    ) -> Result<ImportedFile, PptProError>
    where
        F: Fn(&Path, &[u8]) -> Result<(), PptProError>,
    {
        let name = validated_reference_name(name, bytes)?;
        let sha256 = format!("{:x}", Sha256::digest(bytes));
        let _guard = self.mutation.lock().await;
        let handles_root = self.imports_root.join(IMPORT_HANDLES_DIR);
        let blobs_root = self.imports_root.join(IMPORT_BLOBS_DIR);
        let id = new_import_id(&handles_root)?;
        let final_root = handles_root.join(&id);
        let staging_root = handles_root.join(format!(".{id}.part"));
        create_private_dir(&staging_root)?;
        let blob_root = blobs_root.join(&sha256);
        let blob_path = blob_root.join(IMPORT_CONTENT_FILE);
        let source_path = staging_root.join(name);
        let record_path = staging_root.join("record.json");
        let mut record = ImportedFile {
            id: id.clone(),
            name: name.to_owned(),
            sha256: sha256.clone(),
            size_bytes: bytes.len() as u64,
            created_at: Utc::now().to_rfc3339(),
            lease: ImportLease::Available,
            path: source_path,
        };
        let created_blob = if blob_root.exists() {
            validate_blob(&blob_root, &sha256, bytes.len() as u64)?;
            false
        } else {
            let staging_blob = blobs_root.join(format!(".{id}.part"));
            create_private_dir(&staging_blob)?;
            let staging_content = staging_blob.join(IMPORT_CONTENT_FILE);
            let result = write_file(&staging_content, bytes)
                .and_then(|()| fs::rename(&staging_blob, &blob_root).map_err(storage_io_error));
            if let Err(error) = result {
                let _ = fs::remove_dir_all(&staging_blob);
                let _ = fs::remove_dir_all(&staging_root);
                return Err(error);
            }
            true
        };
        let result = (|| {
            fs::hard_link(&blob_path, staging_root.join(name)).map_err(storage_io_error)?;
            let record_bytes =
                serde_json::to_vec(&record).map_err(|_| PptProError::StorageUnavailable)?;
            write_file(&record_path, &record_bytes)?;
            fs::rename(&staging_root, &final_root).map_err(storage_io_error)?;
            Ok::<_, PptProError>(())
        })();
        if let Err(error) = result {
            let _ = fs::remove_dir_all(&staging_root);
            if created_blob {
                let _ = fs::remove_dir_all(&blob_root);
            }
            return Err(error);
        }
        record.path = final_root.join(name);
        Ok(record)
    }

    pub fn resolve_import(&self, id: &str) -> Result<ImportedFile, PptProError> {
        if !valid_import_id(id) {
            return Err(PptProError::InvalidSource);
        }
        let root = self.imports_root.join(IMPORT_HANDLES_DIR).join(id);
        let bytes = fs::read(root.join("record.json")).map_err(|_| PptProError::InvalidSource)?;
        let mut record: ImportedFile =
            serde_json::from_slice(&bytes).map_err(|_| PptProError::InvalidSource)?;
        if record.id != id || record.size_bytes == 0 || record.sha256.len() != 64 {
            return Err(PptProError::InvalidSource);
        }
        Path::new(&record.name)
            .extension()
            .and_then(|value| value.to_str())
            .map(str::to_ascii_lowercase)
            .filter(|value| supported_reference_extension(value))
            .ok_or(PptProError::InvalidSource)?;
        let path = root.join(&record.name);
        let metadata = fs::symlink_metadata(&path).map_err(|_| PptProError::InvalidSource)?;
        if metadata.file_type().is_symlink()
            || !metadata.is_file()
            || metadata.len() != record.size_bytes
        {
            return Err(PptProError::InvalidSource);
        }
        let source = fs::read(&path).map_err(|_| PptProError::InvalidSource)?;
        if format!("{:x}", Sha256::digest(&source)) != record.sha256 {
            return Err(PptProError::InvalidSource);
        }
        validate_blob(
            &self
                .imports_root
                .join(IMPORT_BLOBS_DIR)
                .join(&record.sha256),
            &record.sha256,
            record.size_bytes,
        )?;
        record.path = path;
        Ok(record)
    }

    pub async fn remove_import(&self, id: &str) -> Result<(), PptProError> {
        if !valid_import_id(id) {
            return Err(PptProError::InvalidSource);
        }
        let _guard = self.mutation.lock().await;
        let root = self.imports_root.join(IMPORT_HANDLES_DIR).join(id);
        let sha256 = match self.resolve_import(id) {
            Ok(record) if record.lease == ImportLease::Available => Some(record.sha256),
            Ok(_) => return Err(PptProError::InvalidSource),
            Err(_) if !root.exists() => None,
            Err(error) => return Err(error),
        };
        if root.exists() {
            fs::remove_dir_all(&root).map_err(|_| PptProError::StorageUnavailable)?;
        }
        if let Some(sha256) = sha256
            && !blob_has_handles(&self.imports_root, &sha256)?
        {
            remove_dir_if_exists(&self.imports_root.join(IMPORT_BLOBS_DIR).join(sha256))?;
        }
        Ok(())
    }

    pub async fn claim_imports_for_materialization(
        &self,
        ids: &[String],
        thread_id: &str,
    ) -> Result<(), PptProError> {
        if thread_id.is_empty() {
            return Err(PptProError::InvalidSource);
        }
        let _guard = self.mutation.lock().await;
        let materialized_at = Utc::now().to_rfc3339();
        let mut records = ids
            .iter()
            .map(|id| self.resolve_import(id))
            .collect::<Result<Vec<_>, _>>()?;
        if records
            .iter()
            .any(|record| record.lease != ImportLease::Available)
        {
            return Err(PptProError::InvalidSource);
        }
        for position in 0..records.len() {
            records[position].lease = ImportLease::Materialized {
                thread_id: thread_id.to_owned(),
                materialized_at: materialized_at.clone(),
            };
            if let Err(error) = replace_import_record(&self.imports_root, &records[position]) {
                for record in &mut records[..position] {
                    record.lease = ImportLease::Available;
                    let _ = replace_import_record(&self.imports_root, record);
                }
                return Err(error);
            }
        }
        Ok(())
    }

    pub async fn reset_imports_available(
        &self,
        ids: &[String],
        expected_thread_id: &str,
    ) -> Result<(), PptProError> {
        let _guard = self.mutation.lock().await;
        for id in ids {
            let mut record = self.resolve_import(id)?;
            match &record.lease {
                ImportLease::Available => continue,
                ImportLease::Materialized { thread_id, .. } if thread_id == expected_thread_id => {}
                ImportLease::Materialized { .. } => return Err(PptProError::InvalidSource),
            }
            record.lease = ImportLease::Available;
            replace_import_record(&self.imports_root, &record)?;
        }
        Ok(())
    }

    /// Consumes only imports materialized for the accepted Turn. Missing handles are treated as
    /// an idempotent retry; existing Available or foreign-thread handles are never deleted.
    pub async fn consume_materialized_imports(
        &self,
        ids: &[String],
        expected_thread_id: &str,
    ) -> Result<(), PptProError> {
        if expected_thread_id.is_empty() || ids.iter().any(|id| !valid_import_id(id)) {
            return Err(PptProError::InvalidSource);
        }
        let _guard = self.mutation.lock().await;
        let handles_root = self.imports_root.join(IMPORT_HANDLES_DIR);
        for id in ids {
            let root = handles_root.join(id);
            if !root.exists() {
                continue;
            }
            let record = self.resolve_import(id)?;
            match &record.lease {
                ImportLease::Materialized { thread_id, .. } if thread_id == expected_thread_id => {}
                ImportLease::Available | ImportLease::Materialized { .. } => {
                    return Err(PptProError::InvalidSource);
                }
            }
        }
        for id in ids {
            let root = handles_root.join(id);
            if root.exists() {
                fs::remove_dir_all(root).map_err(storage_io_error)?;
            }
        }
        recover_import_transactions(&self.imports_root)
    }

    pub fn materialized_import_leases_older_than(
        &self,
        age: Duration,
    ) -> Result<Vec<MaterializedImportLease>, PptProError> {
        let cutoff = Utc::now()
            - chrono::Duration::from_std(age).map_err(|_| PptProError::StorageUnavailable)?;
        let mut by_thread = std::collections::BTreeMap::<String, Vec<String>>::new();
        for record in read_import_records(&self.imports_root)? {
            let ImportLease::Materialized {
                thread_id,
                materialized_at,
            } = record.lease
            else {
                continue;
            };
            let expired = DateTime::parse_from_rfc3339(&materialized_at)
                .map(|value| value.with_timezone(&Utc) <= cutoff)
                .unwrap_or(true);
            if expired {
                by_thread.entry(thread_id).or_default().push(record.id);
            }
        }
        Ok(by_thread
            .into_iter()
            .map(|(thread_id, mut file_ids)| {
                file_ids.sort();
                MaterializedImportLease {
                    thread_id,
                    file_ids,
                }
            })
            .collect())
    }

    pub fn list_templates(&self) -> Result<Vec<StoredTemplate>, PptProError> {
        let index = read_index(&self.index_path(), &self.owner)?;
        index
            .templates
            .into_iter()
            .map(|record| self.stored_template(record))
            .collect()
    }

    pub async fn import_template(
        &self,
        source: &Path,
        display_name: &str,
    ) -> Result<StoredTemplate, PptProError> {
        let display_name = display_name.trim();
        if display_name.is_empty() || display_name.chars().count() > 120 {
            return Err(PptProError::InvalidSource);
        }
        let _guard = self.mutation.lock().await;
        let staging_source = self.root.join(STAGING_SOURCE_FILE);
        remove_if_exists(&staging_source)?;
        let copied = match copy_template_source(source, &staging_source) {
            Ok(copied) => copied,
            Err(error) => {
                let _ = fs::remove_file(&staging_source);
                return Err(error);
            }
        };

        let mut index = read_index(&self.index_path(), &self.owner)?;
        if let Some(record) = index
            .templates
            .iter()
            .find(|record| record.source_sha256 == copied.sha256)
            .cloned()
        {
            remove_if_exists(&staging_source)?;
            return self.stored_template(record);
        }

        let id = format!("personal-{}", copied.sha256);
        let source_path = self.root.join("sources").join(format!("{id}.pptx"));
        // The index has no record for this content hash, so an exact deterministic source at this
        // path can only be a remnant of an interrupted unpublished import. Clear it before retrying.
        remove_if_exists(&source_path)?;

        fs::rename(&staging_source, &source_path).map_err(|_| PptProError::StorageUnavailable)?;

        let record = TemplateRecord {
            id,
            kind: TemplateKind::Personal,
            display_name: display_name.to_owned(),
            source_sha256: copied.sha256,
            size_bytes: copied.size_bytes,
            created_at: Some(Utc::now().to_rfc3339()),
            status: TemplateStatus::NeedsCompile,
            compiler_version: None,
            available_roles: Vec::new(),
            compiled_at: None,
            compilation: None,
        };
        index.templates.push(record.clone());
        if let Err(error) = self.replace_index(&index) {
            let _ = fs::remove_file(&source_path);
            return Err(error);
        }
        Ok(StoredTemplate {
            record,
            source_path,
            frame_pack_path: None,
        })
    }

    /// Atomically claims a durable source for one background compilation. `false` means another
    /// compiler already owns it, or the current compiler version is already ready for reuse.
    pub async fn claim_template_compilation(
        &self,
        template_id: &str,
    ) -> Result<(StoredTemplate, bool), PptProError> {
        let _guard = self.mutation.lock().await;
        let mut index = read_index(&self.index_path(), &self.owner)?;
        if !reconcile_compilation_records(&mut index, Utc::now()).is_empty() {
            self.replace_index(&index)?;
        }
        let position = index
            .templates
            .iter()
            .position(|record| record.id == template_id)
            .ok_or(PptProError::TemplateNotFound)?;
        let current = self.stored_template(index.templates[position].clone())?;
        if current.record.status == TemplateStatus::Compiling
            || (current.record.status == TemplateStatus::Ready
                && current.record.compiler_version.as_deref() == Some(FRAME_PACK_COMPILER_VERSION))
        {
            return Ok((current, false));
        }
        let record = &mut index.templates[position];
        let now = Utc::now();
        let generation = record
            .compilation
            .as_ref()
            .map(|attempt| attempt.generation.saturating_add(1))
            .unwrap_or(1);
        record.status = TemplateStatus::Compiling;
        record.compiler_version = None;
        record.available_roles.clear();
        record.compiled_at = None;
        record.compilation = Some(TemplateCompilationAttempt {
            generation,
            started_at: now.to_rfc3339(),
            deadline_at: (now + chrono::Duration::seconds(TEMPLATE_COMPILATION_LEASE_SECONDS))
                .to_rfc3339(),
            stage: TemplateCompilationStage::Claimed,
            failure_reason: None,
        });
        let record = record.clone();
        self.replace_index(&index)?;
        Ok((self.stored_template(record)?, true))
    }

    /// Releases a failed background claim while retaining the reusable source for explicit retry.
    pub async fn fail_template_compilation(
        &self,
        template_id: &str,
        generation: u64,
        reason: TemplateCompilationFailureReason,
    ) -> Result<bool, PptProError> {
        let _guard = self.mutation.lock().await;
        let mut index = read_index(&self.index_path(), &self.owner)?;
        let record = index
            .templates
            .iter_mut()
            .find(|record| record.id == template_id)
            .ok_or(PptProError::TemplateNotFound)?;
        if record.status != TemplateStatus::Compiling
            || record
                .compilation
                .as_ref()
                .map(|attempt| attempt.generation)
                != Some(generation)
        {
            return Ok(false);
        }
        record.status = TemplateStatus::NeedsCompile;
        record.compiler_version = None;
        record.available_roles.clear();
        record.compiled_at = None;
        if let Some(attempt) = &mut record.compilation {
            attempt.failure_reason = Some(reason);
        }
        self.replace_index(&index)?;
        Ok(true)
    }

    pub async fn update_template_compilation_stage(
        &self,
        template_id: &str,
        generation: u64,
        stage: TemplateCompilationStage,
    ) -> Result<bool, PptProError> {
        let _guard = self.mutation.lock().await;
        let mut index = read_index(&self.index_path(), &self.owner)?;
        let record = index
            .templates
            .iter_mut()
            .find(|record| record.id == template_id)
            .ok_or(PptProError::TemplateNotFound)?;
        let Some(attempt) = record.compilation.as_mut() else {
            return Ok(false);
        };
        if record.status != TemplateStatus::Compiling
            || attempt.generation != generation
            || !compilation_attempt_is_live(attempt, Utc::now())
            || stage < attempt.stage
            || stage == TemplateCompilationStage::Published
        {
            return Ok(false);
        }
        if stage == attempt.stage {
            return Ok(true);
        }
        attempt.stage = stage;
        self.replace_index(&index)?;
        Ok(true)
    }

    pub async fn reconcile_template_compilations(
        &self,
    ) -> Result<Vec<StoredTemplate>, PptProError> {
        self.reconcile_template_compilations_at(Utc::now()).await
    }

    pub async fn reconcile_template_compilations_at(
        &self,
        now: DateTime<Utc>,
    ) -> Result<Vec<StoredTemplate>, PptProError> {
        let _guard = self.mutation.lock().await;
        let mut index = read_index(&self.index_path(), &self.owner)?;
        let changed_ids = reconcile_compilation_records(&mut index, now);
        if changed_ids.is_empty() {
            return Ok(Vec::new());
        }
        self.replace_index(&index)?;
        changed_ids
            .into_iter()
            .filter_map(|id| {
                index
                    .templates
                    .iter()
                    .find(|record| record.id == id)
                    .cloned()
            })
            .map(|record| self.stored_template(record))
            .collect()
    }

    /// Atomically publishes an uploaded source and its already-validated reusable Frame Pack.
    /// Existing ready content-addressed assets are reused without rewriting either durable copy.
    pub async fn publish_compiled_template(
        &self,
        source: &Path,
        frame_pack_root: &Path,
        display_name: &str,
    ) -> Result<StoredTemplate, PptProError> {
        self.publish_compiled_template_inner(source, frame_pack_root, display_name, None)
            .await?
            .ok_or(PptProError::CompilationFailed)
    }

    pub async fn complete_template_compilation(
        &self,
        source: &Path,
        frame_pack_root: &Path,
        display_name: &str,
        generation: u64,
    ) -> Result<Option<StoredTemplate>, PptProError> {
        self.publish_compiled_template_inner(
            source,
            frame_pack_root,
            display_name,
            Some(generation),
        )
        .await
    }

    async fn publish_compiled_template_inner(
        &self,
        source: &Path,
        frame_pack_root: &Path,
        display_name: &str,
        expected_generation: Option<u64>,
    ) -> Result<Option<StoredTemplate>, PptProError> {
        let display_name = display_name.trim();
        if display_name.is_empty() || display_name.chars().count() > 120 {
            return Err(PptProError::InvalidSource);
        }
        let _guard = self.mutation.lock().await;
        let staging_source = self.root.join(STAGING_SOURCE_FILE);
        remove_if_exists(&staging_source)?;
        let copied = match copy_template_source(source, &staging_source) {
            Ok(copied) => copied,
            Err(error) => {
                let _ = fs::remove_file(&staging_source);
                return Err(error);
            }
        };
        let validated = validate_frame_pack(
            frame_pack_root,
            Some(&copied.sha256),
            Some(copied.size_bytes),
        )?;

        let mut index = read_index(&self.index_path(), &self.owner)?;
        let id = format!("personal-{}", copied.sha256);
        if let Some(generation) = expected_generation {
            let current = index.templates.iter().find(|record| record.id == id);
            let owns_claim = current.is_some_and(|record| {
                record.status == TemplateStatus::Compiling
                    && record
                        .compilation
                        .as_ref()
                        .map(|attempt| attempt.generation)
                        == Some(generation)
                    && record
                        .compilation
                        .as_ref()
                        .is_some_and(|attempt| compilation_attempt_is_live(attempt, Utc::now()))
            });
            if !owns_claim {
                remove_if_exists(&staging_source)?;
                return Ok(None);
            }
        }
        if let Some(record) = index
            .templates
            .iter()
            .find(|record| {
                record.source_sha256 == copied.sha256
                    && record.status == TemplateStatus::Ready
                    && record.compiler_version.as_deref() == Some(FRAME_PACK_COMPILER_VERSION)
            })
            .cloned()
        {
            remove_if_exists(&staging_source)?;
            let stored = self.stored_template(record)?;
            if stored.record.status == TemplateStatus::Ready {
                return Ok(Some(stored));
            }
        }

        let source_path = self.root.join("sources").join(format!("{id}.pptx"));
        let final_pack = self.root.join(FRAME_PACKS_DIR).join(&id);
        let staging_pack = self.root.join(FRAME_PACKS_DIR).join(format!(".{id}.part"));
        remove_dir_if_exists(&staging_pack)?;
        copy_validated_pack(&validated, &staging_pack)?;
        validate_frame_pack(&staging_pack, Some(&copied.sha256), Some(copied.size_bytes))?;

        if !source_path.exists() {
            fs::rename(&staging_source, &source_path)
                .map_err(|_| PptProError::StorageUnavailable)?;
        } else {
            remove_if_exists(&staging_source)?;
        }
        let previous_pack = self
            .root
            .join(FRAME_PACKS_DIR)
            .join(format!(".{id}.previous"));
        remove_dir_if_exists(&previous_pack)?;
        if final_pack.exists() {
            fs::rename(&final_pack, &previous_pack).map_err(|_| PptProError::StorageUnavailable)?;
        }
        if fs::rename(&staging_pack, &final_pack).is_err() {
            let _ = fs::remove_dir_all(&staging_pack);
            let _ = fs::rename(&previous_pack, &final_pack);
            return Err(PptProError::StorageUnavailable);
        }

        let compiled_at = Utc::now().to_rfc3339();
        let mut compilation = index
            .templates
            .iter()
            .find(|record| record.id == id)
            .and_then(|record| record.compilation.clone());
        if let Some(attempt) = &mut compilation {
            attempt.stage = TemplateCompilationStage::Published;
            attempt.failure_reason = None;
        }
        let record = TemplateRecord {
            id: id.clone(),
            kind: TemplateKind::Personal,
            display_name: index
                .templates
                .iter()
                .find(|record| record.id == id)
                .map(|record| record.display_name.clone())
                .unwrap_or_else(|| display_name.to_owned()),
            source_sha256: copied.sha256,
            size_bytes: copied.size_bytes,
            created_at: index
                .templates
                .iter()
                .find(|record| record.id == id)
                .and_then(|record| record.created_at.clone())
                .or_else(|| Some(compiled_at.clone())),
            status: TemplateStatus::Ready,
            compiler_version: Some(validated.compiler_version),
            available_roles: validated.available_roles,
            compiled_at: Some(compiled_at),
            compilation,
        };
        index.templates.retain(|existing| existing.id != id);
        index.templates.push(record.clone());
        if let Err(error) = self.replace_index(&index) {
            let _ = fs::remove_dir_all(&final_pack);
            let _ = fs::rename(&previous_pack, &final_pack);
            return Err(error);
        }
        remove_dir_if_exists(&previous_pack)?;
        Ok(Some(StoredTemplate {
            record,
            source_path,
            frame_pack_path: Some(final_pack),
        }))
    }

    pub fn template_by_source_sha256(
        &self,
        source_sha256: &str,
    ) -> Result<Option<StoredTemplate>, PptProError> {
        read_index(&self.index_path(), &self.owner)?
            .templates
            .into_iter()
            .find(|record| record.source_sha256 == source_sha256)
            .map(|record| self.stored_template(record))
            .transpose()
    }

    pub async fn remove_template(&self, template_id: &str) -> Result<(), PptProError> {
        let _guard = self.mutation.lock().await;
        let mut index = read_index(&self.index_path(), &self.owner)?;
        let position = index
            .templates
            .iter()
            .position(|record| record.id == template_id)
            .ok_or(PptProError::TemplateNotFound)?;
        let record = index.templates.remove(position);
        self.replace_index(&index)?;
        let stored = self.stored_template(record)?;
        remove_if_exists(&stored.source_path)?;
        if let Some(frame_pack_path) = stored.frame_pack_path {
            remove_dir_if_exists(&frame_pack_path)?;
        }
        Ok(())
    }

    pub async fn rename_template(
        &self,
        template_id: &str,
        display_name: &str,
    ) -> Result<StoredTemplate, PptProError> {
        let display_name = display_name.trim();
        if display_name.is_empty() || display_name.chars().count() > 120 {
            return Err(PptProError::InvalidSource);
        }
        let _guard = self.mutation.lock().await;
        let mut index = read_index(&self.index_path(), &self.owner)?;
        let record = index
            .templates
            .iter_mut()
            .find(|record| record.id == template_id)
            .ok_or(PptProError::TemplateNotFound)?;
        record.display_name = display_name.to_owned();
        let record = record.clone();
        self.replace_index(&index)?;
        self.stored_template(record)
    }

    pub fn managed_source_path(&self, template_id: &str) -> Result<PathBuf, PptProError> {
        Ok(self.personal_record(template_id)?.source_path)
    }

    pub fn ready_frame_pack_path(&self, template_id: &str) -> Result<PathBuf, PptProError> {
        let stored = self.personal_record(template_id)?;
        if stored.record.status != TemplateStatus::Ready
            || stored.record.compiler_version.as_deref() != Some(FRAME_PACK_COMPILER_VERSION)
        {
            return Err(PptProError::TemplateNeedsCompile);
        }
        stored
            .frame_pack_path
            .ok_or(PptProError::TemplateNeedsCompile)
    }

    fn personal_record(&self, template_id: &str) -> Result<StoredTemplate, PptProError> {
        let record = read_index(&self.index_path(), &self.owner)?
            .templates
            .into_iter()
            .find(|record| record.id == template_id)
            .ok_or(PptProError::TemplateNotFound)?;
        self.stored_template(record)
    }

    fn stored_template(&self, record: TemplateRecord) -> Result<StoredTemplate, PptProError> {
        if record.kind != TemplateKind::Personal || !valid_personal_id(&record.id) {
            return Err(PptProError::StorageUnavailable);
        }
        let source_path = self
            .root
            .join("sources")
            .join(format!("{}.pptx", record.id));
        if !source_path.is_file() {
            return Err(PptProError::StorageUnavailable);
        }
        let frame_pack_path = (record.status == TemplateStatus::Ready)
            .then(|| self.root.join(FRAME_PACKS_DIR).join(&record.id));
        if let Some(pack) = &frame_pack_path
            && validate_frame_pack(pack, Some(&record.source_sha256), Some(record.size_bytes))
                .is_err()
        {
            let mut invalid = record;
            invalid.status = TemplateStatus::Invalid;
            return Ok(StoredTemplate {
                record: invalid,
                source_path,
                frame_pack_path: Some(pack.clone()),
            });
        }
        Ok(StoredTemplate {
            record,
            source_path,
            frame_pack_path,
        })
    }

    fn replace_index(&self, index: &TemplateIndex) -> Result<(), PptProError> {
        let temporary = self.root.join(".index.json.part");
        remove_if_exists(&temporary)?;
        write_new_index(&temporary, index)?;
        let current = self.index_path();
        let previous = self.root.join(PREVIOUS_INDEX_FILE);
        remove_if_exists(&previous)?;
        fs::rename(&current, &previous).map_err(storage_io_error)?;
        if let Err(error) = fs::rename(&temporary, &current) {
            let _ = fs::rename(&previous, &current);
            let _ = fs::remove_file(&temporary);
            return Err(storage_io_error(error));
        }
        Ok(())
    }

    fn index_path(&self) -> PathBuf {
        self.root.join(INDEX_FILE)
    }
}

fn read_index(path: &Path, owner: &PptOwnerContext) -> Result<TemplateIndex, PptProError> {
    let bytes = fs::read(path).map_err(|_| PptProError::StorageUnavailable)?;
    let index: TemplateIndex =
        serde_json::from_slice(&bytes).map_err(|_| PptProError::StorageUnavailable)?;
    if index.schema_version > INDEX_SCHEMA_VERSION {
        return Err(PptProError::SchemaTooNew);
    }
    if index.schema_version != INDEX_SCHEMA_VERSION
        || index.account_id != owner.account_id
        || index.owner_namespace_id != owner.owner_namespace_id
    {
        return Err(PptProError::StorageUnavailable);
    }
    if index
        .templates
        .iter()
        .any(|record| record.kind != TemplateKind::Personal || !valid_personal_id(&record.id))
    {
        return Err(PptProError::StorageUnavailable);
    }
    Ok(index)
}

fn reconcile_compilation_records(index: &mut TemplateIndex, now: DateTime<Utc>) -> Vec<String> {
    let mut changed = Vec::new();
    for record in &mut index.templates {
        if record.status != TemplateStatus::Compiling {
            continue;
        }
        let failure_reason = match record.compilation.as_ref() {
            Some(attempt) => match DateTime::parse_from_rfc3339(&attempt.deadline_at) {
                Ok(deadline) if deadline.with_timezone(&Utc) > now => continue,
                Ok(_) => TemplateCompilationFailureReason::DeadlineExceeded,
                Err(_) => TemplateCompilationFailureReason::LeaseInvalid,
            },
            None => TemplateCompilationFailureReason::LeaseInvalid,
        };
        record.status = TemplateStatus::NeedsCompile;
        record.compiler_version = None;
        record.available_roles.clear();
        record.compiled_at = None;
        if let Some(attempt) = &mut record.compilation {
            attempt.failure_reason = Some(failure_reason);
        } else {
            record.compilation = Some(TemplateCompilationAttempt {
                generation: 0,
                started_at: now.to_rfc3339(),
                deadline_at: now.to_rfc3339(),
                stage: TemplateCompilationStage::Claimed,
                failure_reason: Some(failure_reason),
            });
        }
        changed.push(record.id.clone());
    }
    changed
}

fn compilation_attempt_is_live(attempt: &TemplateCompilationAttempt, now: DateTime<Utc>) -> bool {
    DateTime::parse_from_rfc3339(&attempt.deadline_at)
        .map(|deadline| deadline.with_timezone(&Utc) > now)
        .unwrap_or(false)
}

fn write_new_index(path: &Path, index: &TemplateIndex) -> Result<(), PptProError> {
    use std::io::Write;

    let bytes = serde_json::to_vec(index).map_err(|_| PptProError::StorageUnavailable)?;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(storage_io_error)?;
    file.write_all(&bytes)
        .and_then(|_| file.flush())
        .and_then(|_| file.sync_all())
        .map_err(storage_io_error)
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), PptProError> {
    use std::io::Write;

    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(storage_io_error)?;
    file.write_all(bytes)
        .and_then(|_| file.flush())
        .and_then(|_| file.sync_all())
        .map_err(storage_io_error)
}

fn create_private_dir(path: &Path) -> Result<(), PptProError> {
    fs::create_dir_all(path).map_err(storage_io_error)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(storage_io_error)?;
    }
    Ok(())
}

fn replace_import_record(imports_root: &Path, record: &ImportedFile) -> Result<(), PptProError> {
    let root = imports_root.join(IMPORT_HANDLES_DIR).join(&record.id);
    let current = root.join("record.json");
    let staging = root.join("record.json.part");
    let previous = root.join("record.json.previous");
    remove_if_exists(&staging)?;
    remove_if_exists(&previous)?;
    let bytes = serde_json::to_vec(record).map_err(|_| PptProError::StorageUnavailable)?;
    write_private_file(&staging, &bytes)?;
    fs::rename(&current, &previous).map_err(storage_io_error)?;
    if let Err(error) = fs::rename(&staging, &current) {
        let _ = fs::rename(&previous, &current);
        let _ = fs::remove_file(&staging);
        return Err(storage_io_error(error));
    }
    remove_if_exists(&previous)
}

fn recover_import_record_transaction(root: &Path) -> Result<(), PptProError> {
    let current = root.join("record.json");
    let staging = root.join("record.json.part");
    let previous = root.join("record.json.previous");
    if !current.exists() && previous.exists() {
        fs::rename(&previous, &current).map_err(|_| PptProError::StorageUnavailable)?;
    }
    remove_if_exists(&staging)?;
    remove_if_exists(&previous)?;
    if !current.is_file() {
        return Err(PptProError::StorageUnavailable);
    }
    Ok(())
}

fn read_import_records(imports_root: &Path) -> Result<Vec<ImportedFile>, PptProError> {
    let mut records = Vec::new();
    for entry in fs::read_dir(imports_root.join(IMPORT_HANDLES_DIR))
        .map_err(|_| PptProError::StorageUnavailable)?
    {
        let entry = entry.map_err(|_| PptProError::StorageUnavailable)?;
        let id = entry
            .file_name()
            .into_string()
            .map_err(|_| PptProError::StorageUnavailable)?;
        if id.starts_with('.') {
            continue;
        }
        if !valid_import_id(&id) {
            return Err(PptProError::StorageUnavailable);
        }
        let bytes = fs::read(entry.path().join("record.json"))
            .map_err(|_| PptProError::StorageUnavailable)?;
        let record: ImportedFile =
            serde_json::from_slice(&bytes).map_err(|_| PptProError::StorageUnavailable)?;
        if record.id != id || !valid_sha256(&record.sha256) || record.size_bytes == 0 {
            return Err(PptProError::StorageUnavailable);
        }
        records.push(record);
    }
    Ok(records)
}

fn new_import_id(handles_root: &Path) -> Result<String, PptProError> {
    static NEXT_IMPORT_HANDLE: AtomicU64 = AtomicU64::new(0);
    for _ in 0..8 {
        let counter = NEXT_IMPORT_HANDLE.fetch_add(1, Ordering::Relaxed);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| PptProError::StorageUnavailable)?
            .as_nanos();
        let mut identity = Sha256::new();
        identity.update(std::process::id().to_le_bytes());
        identity.update(now.to_le_bytes());
        identity.update(counter.to_le_bytes());
        let id = format!("file-{:x}", identity.finalize());
        if !handles_root.join(&id).exists() && !handles_root.join(format!(".{id}.part")).exists() {
            return Ok(id);
        }
    }
    Err(PptProError::StorageUnavailable)
}

fn validate_blob(root: &Path, sha256: &str, size_bytes: u64) -> Result<(), PptProError> {
    let metadata = fs::symlink_metadata(root).map_err(|_| PptProError::InvalidSource)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(PptProError::InvalidSource);
    }
    let content = root.join(IMPORT_CONTENT_FILE);
    let metadata = fs::symlink_metadata(&content).map_err(|_| PptProError::InvalidSource)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() || metadata.len() != size_bytes {
        return Err(PptProError::InvalidSource);
    }
    let bytes = fs::read(content).map_err(|_| PptProError::InvalidSource)?;
    if format!("{:x}", Sha256::digest(bytes)) != sha256 {
        return Err(PptProError::InvalidSource);
    }
    Ok(())
}

fn recover_import_transactions(imports_root: &Path) -> Result<(), PptProError> {
    let handles_root = imports_root.join(IMPORT_HANDLES_DIR);
    let blobs_root = imports_root.join(IMPORT_BLOBS_DIR);
    migrate_legacy_imports(imports_root, &handles_root, &blobs_root)?;
    for root in [&handles_root, &blobs_root] {
        for entry in fs::read_dir(root).map_err(|_| PptProError::StorageUnavailable)? {
            let entry = entry.map_err(|_| PptProError::StorageUnavailable)?;
            let name = entry
                .file_name()
                .into_string()
                .map_err(|_| PptProError::StorageUnavailable)?;
            if name.starts_with('.') && name.ends_with(".part") {
                remove_path(entry.path())?;
            }
        }
    }
    for entry in fs::read_dir(&handles_root).map_err(|_| PptProError::StorageUnavailable)? {
        let entry = entry.map_err(|_| PptProError::StorageUnavailable)?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| PptProError::StorageUnavailable)?;
        if name.starts_with('.') {
            continue;
        }
        if !valid_import_id(&name) {
            return Err(PptProError::StorageUnavailable);
        }
        recover_import_record_transaction(&entry.path())?;
    }

    let referenced = referenced_import_blobs(imports_root)?;
    for entry in fs::read_dir(&blobs_root).map_err(|_| PptProError::StorageUnavailable)? {
        let entry = entry.map_err(|_| PptProError::StorageUnavailable)?;
        let sha256 = entry
            .file_name()
            .into_string()
            .map_err(|_| PptProError::StorageUnavailable)?;
        if sha256.starts_with('.') {
            continue;
        }
        if !valid_sha256(&sha256) {
            return Err(PptProError::StorageUnavailable);
        }
        match referenced.get(&sha256) {
            Some(size_bytes) => validate_blob(&entry.path(), &sha256, *size_bytes)?,
            None => remove_path(entry.path())?,
        }
    }
    if referenced
        .keys()
        .any(|sha256| !blobs_root.join(sha256).exists())
    {
        return Err(PptProError::StorageUnavailable);
    }
    Ok(())
}

fn migrate_legacy_imports(
    imports_root: &Path,
    handles_root: &Path,
    blobs_root: &Path,
) -> Result<(), PptProError> {
    for entry in fs::read_dir(imports_root).map_err(|_| PptProError::StorageUnavailable)? {
        let entry = entry.map_err(|_| PptProError::StorageUnavailable)?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| PptProError::StorageUnavailable)?;
        if matches!(name.as_str(), IMPORT_HANDLES_DIR | IMPORT_BLOBS_DIR) {
            continue;
        }
        if name.starts_with('.') && name.ends_with(".part") {
            remove_path(entry.path())?;
            continue;
        }
        if !valid_import_id(&name) {
            return Err(PptProError::StorageUnavailable);
        }
        let legacy_root = entry.path();
        let record_bytes = fs::read(legacy_root.join("record.json"))
            .map_err(|_| PptProError::StorageUnavailable)?;
        let mut record: ImportedFile =
            serde_json::from_slice(&record_bytes).map_err(|_| PptProError::StorageUnavailable)?;
        let legacy_content = legacy_root.join(&record.name);
        let source = fs::read(&legacy_content).map_err(|_| PptProError::StorageUnavailable)?;
        if source.len() as u64 != record.size_bytes
            || format!("{:x}", Sha256::digest(&source)) != record.sha256
        {
            return Err(PptProError::StorageUnavailable);
        }
        let blob_root = blobs_root.join(&record.sha256);
        if !blob_root.exists() {
            create_private_dir(&blob_root)?;
            write_private_file(&blob_root.join(IMPORT_CONTENT_FILE), &source)?;
        }
        record.created_at = if record.created_at.is_empty() {
            Utc::now().to_rfc3339()
        } else {
            record.created_at
        };
        record.lease = ImportLease::Available;
        let handle_root = handles_root.join(&record.id);
        create_private_dir(&handle_root)?;
        fs::hard_link(
            blob_root.join(IMPORT_CONTENT_FILE),
            handle_root.join(&record.name),
        )
        .map_err(|_| PptProError::StorageUnavailable)?;
        let serialized =
            serde_json::to_vec(&record).map_err(|_| PptProError::StorageUnavailable)?;
        write_private_file(&handle_root.join("record.json"), &serialized)?;
        fs::remove_dir_all(legacy_root).map_err(|_| PptProError::StorageUnavailable)?;
    }
    Ok(())
}

fn referenced_import_blobs(
    imports_root: &Path,
) -> Result<std::collections::HashMap<String, u64>, PptProError> {
    let mut referenced = std::collections::HashMap::new();
    for record in read_import_records(imports_root)? {
        if let Some(previous) = referenced.insert(record.sha256, record.size_bytes)
            && previous != record.size_bytes
        {
            return Err(PptProError::StorageUnavailable);
        }
    }
    Ok(referenced)
}

fn blob_has_handles(imports_root: &Path, sha256: &str) -> Result<bool, PptProError> {
    Ok(referenced_import_blobs(imports_root)?.contains_key(sha256))
}

fn recover_frame_pack_transactions(
    frame_packs_root: &Path,
    index: &TemplateIndex,
) -> Result<(), PptProError> {
    for entry in fs::read_dir(frame_packs_root).map_err(|_| PptProError::StorageUnavailable)? {
        let entry = entry.map_err(|_| PptProError::StorageUnavailable)?;
        let name = entry
            .file_name()
            .into_string()
            .map_err(|_| PptProError::StorageUnavailable)?;
        let Some(transaction) = name.strip_prefix('.') else {
            continue;
        };
        if transaction.ends_with(".legacy.part") {
            remove_path(entry.path())?;
            continue;
        }
        if let Some(id) = transaction.strip_suffix(".part") {
            if valid_personal_id(id) {
                remove_path(entry.path())?;
            }
            continue;
        }
        let Some(id) = transaction.strip_suffix(".previous") else {
            continue;
        };
        if !valid_personal_id(id) {
            continue;
        }
        let final_pack = frame_packs_root.join(id);
        let index_requires_pack = index.templates.iter().any(|record| {
            record.id == id
                && record.status == TemplateStatus::Ready
                && record.compiler_version.as_deref() == Some(FRAME_PACK_COMPILER_VERSION)
        });
        if !final_pack.exists() && index_requires_pack {
            let metadata =
                fs::symlink_metadata(entry.path()).map_err(|_| PptProError::StorageUnavailable)?;
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(PptProError::StorageUnavailable);
            }
            fs::rename(entry.path(), final_pack).map_err(|_| PptProError::StorageUnavailable)?;
        } else {
            remove_path(entry.path())?;
        }
    }
    Ok(())
}

fn remove_path(path: PathBuf) -> Result<(), PptProError> {
    let metadata = fs::symlink_metadata(&path).map_err(|_| PptProError::StorageUnavailable)?;
    if metadata.file_type().is_symlink() || metadata.is_file() {
        fs::remove_file(path).map_err(|_| PptProError::StorageUnavailable)
    } else if metadata.is_dir() {
        fs::remove_dir_all(path).map_err(|_| PptProError::StorageUnavailable)
    } else {
        Err(PptProError::StorageUnavailable)
    }
}

fn remove_if_exists(path: &Path) -> Result<(), PptProError> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(PptProError::StorageUnavailable),
    }
}

fn remove_dir_if_exists(path: &Path) -> Result<(), PptProError> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(PptProError::StorageUnavailable),
    }
}

fn copy_validated_pack(pack: &ValidatedFramePack, destination: &Path) -> Result<(), PptProError> {
    create_private_dir(destination)?;
    let result = (|| {
        for relative in pack
            .files
            .iter()
            .map(PathBuf::as_path)
            .chain(std::iter::once(Path::new(FRAME_PACK_MANIFEST)))
        {
            let target = destination.join(relative);
            if let Some(parent) = target.parent() {
                create_private_dir(parent)?;
            }
            let bytes =
                fs::read(pack.root.join(relative)).map_err(|_| PptProError::FramePackInvalid)?;
            write_private_file(&target, &bytes)?;
        }
        Ok::<(), PptProError>(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(destination);
    }
    result
}

fn valid_personal_id(value: &str) -> bool {
    value.strip_prefix("personal-").is_some_and(|digest| {
        digest.len() == 64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit())
    })
}

fn valid_import_id(value: &str) -> bool {
    value.strip_prefix("file-").is_some_and(valid_sha256)
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn valid_opaque_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 1_024
        && value.trim() == value
        && !value.chars().any(char::is_control)
}

fn valid_owner_namespace_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

#[cfg(test)]
mod tests {
    use super::{PptOwnerContext, PptProStore, write_private_file};
    use crate::{PptProError, model::storage_io_error};

    fn owner() -> PptOwnerContext {
        PptOwnerContext::new("account-a", "owner_a").unwrap()
    }

    #[test]
    fn enospc_and_quota_codes_map_to_the_typed_storage_full_failure() {
        #[cfg(target_os = "macos")]
        let codes = [28, 69];
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let codes = [28, 122];
        #[cfg(windows)]
        let codes = [28, 39, 112, 1295, 1816];
        #[cfg(not(any(
            target_os = "macos",
            target_os = "linux",
            target_os = "android",
            windows
        )))]
        let codes = [28, 69, 122];
        for code in codes {
            assert!(matches!(
                storage_io_error(std::io::Error::from_raw_os_error(code)),
                PptProError::StorageFull
            ));
        }
        #[cfg(any(target_os = "macos", target_os = "linux", target_os = "android"))]
        assert!(matches!(
            storage_io_error(std::io::Error::from_raw_os_error(39)),
            PptProError::StorageUnavailable
        ));
    }

    #[tokio::test]
    async fn failed_handle_record_write_removes_staging_and_new_blob() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("library");
        let store = PptProStore::open_for_owner(root.clone(), owner()).unwrap();
        let error = store
            .import_file_with_writer("brief.pdf", b"evidence", |path, bytes| {
                if path.ends_with("record.json") {
                    return Err(PptProError::StorageFull);
                }
                write_private_file(path, bytes)
            })
            .await
            .unwrap_err();

        assert!(matches!(error, PptProError::StorageFull));
        assert_eq!(
            std::fs::read_dir(root.join("owners/owner_a/imports/handles"))
                .unwrap()
                .count(),
            0
        );
        assert_eq!(
            std::fs::read_dir(root.join("owners/owner_a/imports/blobs"))
                .unwrap()
                .count(),
            0
        );
    }

    #[tokio::test]
    async fn accepted_turn_consumes_only_its_materialized_imports_idempotently() {
        let temp = tempfile::tempdir().unwrap();
        let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
        let imported = store.import_file("brief.pdf", b"evidence").await.unwrap();
        store
            .claim_imports_for_materialization(std::slice::from_ref(&imported.id), "thread-a")
            .await
            .unwrap();

        assert!(
            store
                .consume_materialized_imports(std::slice::from_ref(&imported.id), "thread-b")
                .await
                .is_err()
        );
        assert!(store.resolve_import(&imported.id).is_ok());
        store
            .consume_materialized_imports(std::slice::from_ref(&imported.id), "thread-a")
            .await
            .unwrap();
        store
            .consume_materialized_imports(std::slice::from_ref(&imported.id), "thread-a")
            .await
            .unwrap();
        assert!(store.resolve_import(&imported.id).is_err());
    }

    #[tokio::test]
    async fn consume_rejects_an_available_handle_without_deleting_it() {
        let temp = tempfile::tempdir().unwrap();
        let store = PptProStore::open_for_owner(temp.path().join("library"), owner()).unwrap();
        let imported = store.import_file("brief.pdf", b"evidence").await.unwrap();

        assert!(
            store
                .consume_materialized_imports(std::slice::from_ref(&imported.id), "thread-a")
                .await
                .is_err()
        );
        assert!(store.resolve_import(&imported.id).is_ok());
    }
}
