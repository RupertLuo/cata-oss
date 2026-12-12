use std::path::{Path, PathBuf};

use chrono::Utc;
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

use crate::content::{is_sha256, verify_pdf_file};
use crate::store::{BrokerReportStore, DownloadRecord};
use crate::{BrokerReport, BrokerReportService, ContentError, ServiceError};

const MAX_FILENAME_BYTES: usize = 255;
const PDF_SUFFIX: &str = ".pdf";
const RECOVERY_PREFIX: &str = ".previous-";
const SESSION_CACHE_CAP_BYTES: u64 = 1 << 30;

impl BrokerReportService {
    pub async fn prepare_file(&self, account_id: &str, id: &str) -> Result<PathBuf, ServiceError> {
        self.prepare_file_with_progress(account_id, id, &|_, _| {})
            .await
    }

    pub async fn prepare_file_with_progress(
        &self,
        account_id: &str,
        id: &str,
        progress: &(dyn Fn(u64, u64) + Send + Sync),
    ) -> Result<PathBuf, ServiceError> {
        let (_, path) = self
            .prepare_download_with_progress(account_id, id, progress)
            .await?;
        let path = tokio::fs::canonicalize(path).await?;
        tokio::fs::File::open(&path).await?;
        Ok(path)
    }

    pub async fn download(&self, account_id: &str, id: &str) -> Result<BrokerReport, ServiceError> {
        self.download_with_progress(account_id, id, &|_, _| {})
            .await
    }

    pub async fn download_with_progress(
        &self,
        account_id: &str,
        id: &str,
        progress: &(dyn Fn(u64, u64) + Send + Sync),
    ) -> Result<BrokerReport, ServiceError> {
        self.prepare_download_with_progress(account_id, id, progress)
            .await
            .map(|(report, _)| report)
    }

    async fn prepare_download_with_progress(
        &self,
        account_id: &str,
        id: &str,
        progress: &(dyn Fn(u64, u64) + Send + Sync),
    ) -> Result<(BrokerReport, PathBuf), ServiceError> {
        let report = self
            .store
            .report(account_id, id)
            .map_err(ServiceError::from)?
            .ok_or(ContentError::ReportNotFound)?;
        let mut previous = None;
        if let Some(record) = self
            .store
            .download_record(account_id, id)
            .map_err(ServiceError::from)?
        {
            match self.resolve_verified_download(&report, &record).await? {
                Some(path) if record.content_version == report.content_version => {
                    return Ok((report, path));
                }
                Some(path) => previous = Some((record, path)),
                None => self.invalidate_download(account_id, id, &record).await?,
            }
        }

        let content = self.remote_content(&report, None).await?;
        if content.status != 200 || content.content_length != report.size_bytes {
            return Err(ContentError::Integrity("headers").into());
        }
        let expected_sha256 = content
            .sha256
            .as_deref()
            .filter(|value| is_sha256(value))
            .ok_or(ContentError::Integrity("sha256"))?
            .to_ascii_lowercase();
        let staging = StagingPath(self.staging_path()?);
        write_staging_pdf(
            staging.as_path(),
            content.stream,
            report.size_bytes,
            &expected_sha256,
            progress,
        )
        .await?;

        let path = self
            .install_verified_download(
                account_id,
                &report,
                previous,
                staging.as_path(),
                &expected_sha256,
            )
            .await?;
        let report = self
            .store
            .report(account_id, id)
            .map_err(ServiceError::from)?
            .ok_or(ServiceError::ReportNotFound)?;
        Ok((report, path))
    }

    async fn install_verified_download(
        &self,
        account_id: &str,
        report: &BrokerReport,
        previous: Option<(DownloadRecord, PathBuf)>,
        staging: &Path,
        expected_sha256: &str,
    ) -> Result<PathBuf, ServiceError> {
        let destination = self.store.download_destination(report)?;
        let directory = self.store.download_dir(&report.id)?;
        tokio::fs::create_dir_all(&directory).await?;

        let recovery = if let Some((record, path)) = &previous {
            let recovery = self
                .store
                .recovery_download_path(&report.id, &record.content_version)?;
            if recovery.exists() {
                return Err(ContentError::InvalidContent("download_layout").into());
            }
            tokio::fs::rename(path, &recovery).await?;
            Some((path.clone(), recovery))
        } else {
            None
        };

        let reused_existing = previous.is_none()
            && destination.exists()
            && verify_pdf_file(&destination, report.size_bytes, expected_sha256).await?;
        if reused_existing {
            tokio::fs::remove_file(staging).await?;
        } else {
            if destination.exists() {
                if let Some((old_path, recovery)) = &recovery {
                    if let Err(error) = tokio::fs::rename(recovery, old_path).await {
                        return Err(error.into());
                    }
                    return Err(ContentError::InvalidContent("download_layout").into());
                }
                tokio::fs::remove_file(&destination).await?;
            }
            if let Err(error) = tokio::fs::rename(staging, &destination).await {
                if let Some((old_path, recovery)) = &recovery {
                    tokio::fs::rename(recovery, old_path).await?;
                }
                return Err(error.into());
            }
        }

        if let Err(error) = self.store.record_download(
            account_id,
            &report.id,
            &report.content_version,
            Utc::now().timestamp_millis(),
            report.size_bytes,
            expected_sha256,
        ) {
            if !reused_existing {
                remove_file_if_exists(&destination).await?;
            }
            if let Some((old_path, recovery)) = &recovery {
                tokio::fs::rename(recovery, old_path).await?;
            }
            return Err(ServiceError::from(error));
        }

        if let Some((_, recovery)) = recovery {
            let _ = tokio::fs::remove_file(recovery).await;
        }
        Ok(destination)
    }

    pub(crate) async fn resolve_verified_download(
        &self,
        report: &BrokerReport,
        record: &DownloadRecord,
    ) -> Result<Option<PathBuf>, ServiceError> {
        let directory = self.store.download_dir(&report.id)?;
        let mut entries = match tokio::fs::read_dir(&directory).await {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let mut ordinary_pdfs = Vec::new();
        let mut recovery_pdfs = Vec::new();
        while let Some(entry) = entries.next_entry().await? {
            let file_type = entry.file_type().await?;
            if file_type.is_dir() {
                return Err(ContentError::InvalidContent("download_layout").into());
            }
            if !file_type.is_file() {
                continue;
            }
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                return Err(ContentError::InvalidContent("download_layout").into());
            };
            if Path::new(name)
                .extension()
                .and_then(|extension| extension.to_str())
                .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
            {
                if name.starts_with('.') {
                    let Some(version) = name
                        .strip_prefix(RECOVERY_PREFIX)
                        .and_then(|value| value.strip_suffix(PDF_SUFFIX))
                        .filter(|value| valid_public_value(value, "cv_"))
                    else {
                        return Err(ContentError::InvalidContent("download_layout").into());
                    };
                    recovery_pdfs.push((version.to_owned(), entry.path()));
                } else {
                    ordinary_pdfs.push(entry.path());
                }
            }
        }
        if ordinary_pdfs.len() > 1 || recovery_pdfs.len() > 1 {
            return Err(ContentError::InvalidContent("download_layout").into());
        }

        let ordinary = ordinary_pdfs.pop();
        let ordinary_matches = match &ordinary {
            Some(path) => verify_pdf_file(path, record.size_bytes, &record.sha256).await?,
            None => false,
        };
        let recovery = recovery_pdfs.pop();
        let recovery_matches = match &recovery {
            Some((_, path)) => verify_pdf_file(path, record.size_bytes, &record.sha256).await?,
            None => false,
        };
        let ordinary_present = ordinary.is_some();
        let recovery_present = recovery.is_some();

        if ordinary_matches {
            let path = ordinary.expect("matching ordinary PDF exists");
            if let Some((_, recovery_path)) = recovery {
                tokio::fs::remove_file(recovery_path).await?;
            }
            return self.migrate_legacy_download(report, record, path).await;
        }

        if recovery_matches {
            let (_, recovery_path) = recovery.expect("matching recovery PDF exists");
            if let Some(ordinary_path) = ordinary {
                tokio::fs::remove_file(ordinary_path).await?;
            }
            let destination = self.store.download_destination(report)?;
            tokio::fs::rename(recovery_path, &destination).await?;
            return Ok(Some(destination));
        }
        if let Some(path) = ordinary {
            tokio::fs::remove_file(path).await?;
        }
        if let Some((_, path)) = recovery {
            tokio::fs::remove_file(path).await?;
        }
        if ordinary_present || recovery_present {
            return Err(ContentError::Integrity("stored_pdf").into());
        }
        Ok(None)
    }

    async fn migrate_legacy_download(
        &self,
        report: &BrokerReport,
        record: &DownloadRecord,
        path: PathBuf,
    ) -> Result<Option<PathBuf>, ServiceError> {
        let legacy = self
            .store
            .legacy_download_path(&report.id, &record.content_version)?;
        if path == legacy {
            let destination = self.store.download_destination(report)?;
            if destination != path {
                tokio::fs::rename(&path, &destination).await?;
                return Ok(Some(destination));
            }
        }
        Ok(Some(path))
    }

    pub(crate) fn staging_path(&self) -> Result<PathBuf, ServiceError> {
        let mut random = [0_u8; 16];
        getrandom::fill(&mut random).map_err(|_| ContentError::InvalidContent("random"))?;
        Ok(self
            .store
            .staging_root()
            .join(format!("{}.part", hex::encode(random))))
    }
}

impl BrokerReportStore {
    pub(crate) fn downloads_root(&self) -> PathBuf {
        self.root.join("downloads")
    }

    pub(crate) fn session_cache_root(&self) -> PathBuf {
        self.root.join("session-cache")
    }

    pub(crate) fn session_cache_path(
        &self,
        account_id: &str,
        id: &str,
        content_version: &str,
    ) -> Result<PathBuf, ContentError> {
        if !valid_public_value(id, "rh_") || !valid_public_value(content_version, "cv_") {
            return Err(ContentError::InvalidContent("cache_identity"));
        }
        let account_partition = hex::encode(Sha256::digest(account_id.as_bytes()));
        Ok(self
            .session_cache_root()
            .join(account_partition)
            .join(id)
            .join(format!("{content_version}.pdf")))
    }

    pub(crate) fn staging_root(&self) -> PathBuf {
        self.root.join("staging")
    }

    pub(crate) fn download_dir(&self, id: &str) -> Result<PathBuf, ContentError> {
        if !valid_public_value(id, "rh_") {
            return Err(ContentError::InvalidContent("download_identity"));
        }
        Ok(self.downloads_root().join(id))
    }

    pub(crate) fn legacy_download_path(
        &self,
        id: &str,
        content_version: &str,
    ) -> Result<PathBuf, ContentError> {
        if !valid_public_value(id, "rh_") || !valid_public_value(content_version, "cv_") {
            return Err(ContentError::InvalidContent("download_identity"));
        }
        Ok(self
            .download_dir(id)?
            .join(format!("{content_version}.pdf")))
    }

    pub(crate) fn download_destination(
        &self,
        report: &BrokerReport,
    ) -> Result<PathBuf, ContentError> {
        Ok(self
            .download_dir(&report.id)?
            .join(safe_report_filename(&report.title)))
    }

    pub(crate) fn recovery_download_path(
        &self,
        id: &str,
        content_version: &str,
    ) -> Result<PathBuf, ContentError> {
        if !valid_public_value(content_version, "cv_") {
            return Err(ContentError::InvalidContent("download_identity"));
        }
        Ok(self
            .download_dir(id)?
            .join(format!("{RECOVERY_PREFIX}{content_version}.pdf")))
    }
}

pub(crate) fn cleanup_storage(store: &BrokerReportStore) -> Result<(), ServiceError> {
    reconcile_session_storage(store)?;
    let downloads = store.downloads_root();
    std::fs::create_dir_all(&downloads)?;
    // Durable PDF bytes may be referenced by more than one account. Authorization comes from an
    // account-owned report row, never from path knowledge, so startup cleanup must not infer that
    // an unreferenced-looking directory is safe to delete.
    Ok(())
}

pub(crate) fn clear_session_storage(store: &BrokerReportStore) -> Result<(), ServiceError> {
    let staging = store.staging_root();
    if staging.exists() {
        std::fs::remove_dir_all(&staging)?;
    }
    std::fs::create_dir_all(&staging)?;
    Ok(())
}

pub(crate) fn clear_session_cache(store: &BrokerReportStore) -> Result<(), ServiceError> {
    let cache = store.session_cache_root();
    if cache.exists() {
        std::fs::remove_dir_all(&cache)?;
    }
    std::fs::create_dir_all(&cache)?;
    clear_session_storage(store)
}

fn reconcile_session_storage(store: &BrokerReportStore) -> Result<(), ServiceError> {
    let cache = store.session_cache_root();
    std::fs::create_dir_all(&cache)?;
    enforce_session_cache_cap(store)?;
    clear_session_storage(store)
}

pub(crate) fn enforce_session_cache_cap(store: &BrokerReportStore) -> Result<(), ServiceError> {
    let cache = store.session_cache_root();
    std::fs::create_dir_all(&cache)?;
    let mut files = Vec::new();
    collect_cache_files(&cache, &mut files)?;
    let mut total = files.iter().map(|entry| entry.size).sum::<u64>();
    files.sort_by_key(|entry| entry.modified);
    for entry in files {
        if total <= SESSION_CACHE_CAP_BYTES {
            break;
        }
        if std::fs::remove_file(&entry.path).is_ok() {
            total = total.saturating_sub(entry.size);
        }
    }
    Ok(())
}

struct CacheFile {
    path: PathBuf,
    size: u64,
    modified: std::time::SystemTime,
}

fn collect_cache_files(path: &Path, files: &mut Vec<CacheFile>) -> Result<(), ServiceError> {
    for entry in std::fs::read_dir(path)? {
        let entry = entry?;
        let entry_path = entry.path();
        let metadata = std::fs::symlink_metadata(&entry_path)?;
        if metadata.is_dir() {
            collect_cache_files(&entry_path, files)?;
        } else if metadata.is_file() {
            files.push(CacheFile {
                path: entry_path,
                size: metadata.len(),
                modified: metadata.modified().unwrap_or(std::time::UNIX_EPOCH),
            });
        } else {
            let _ = std::fs::remove_file(entry_path);
        }
    }
    Ok(())
}

struct StagingPath(PathBuf);

impl StagingPath {
    fn as_path(&self) -> &Path {
        &self.0
    }
}

impl Drop for StagingPath {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

async fn remove_file_if_exists(path: &Path) -> Result<(), std::io::Error> {
    match tokio::fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

async fn write_staging_pdf(
    path: &Path,
    mut stream: crate::BrokerReportByteStream,
    expected_size: u64,
    expected_sha256: &str,
    progress: &(dyn Fn(u64, u64) + Send + Sync),
) -> Result<(), ContentError> {
    let mut file = tokio::fs::File::create(path).await?;
    let mut hash = Sha256::new();
    let mut size = 0_u64;
    let mut magic = Vec::with_capacity(5);
    while let Some(chunk) = stream.next().await {
        let chunk = chunk?;
        size = size
            .checked_add(chunk.len() as u64)
            .ok_or(ContentError::Integrity("size"))?;
        if size > expected_size {
            return Err(ContentError::Integrity("size"));
        }
        if magic.len() < 5 {
            magic.extend_from_slice(&chunk[..chunk.len().min(5 - magic.len())]);
        }
        hash.update(&chunk);
        file.write_all(&chunk).await?;
        progress(size, expected_size);
    }
    file.sync_all().await?;
    if magic != b"%PDF-" {
        return Err(ContentError::Integrity("pdf_magic"));
    }
    if size != expected_size {
        return Err(ContentError::Integrity("size"));
    }
    if hex::encode(hash.finalize()) != expected_sha256 {
        return Err(ContentError::Integrity("sha256"));
    }
    Ok(())
}

fn valid_public_value(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
    })
}

fn safe_report_filename(title: &str) -> String {
    let mut stem = title.trim().trim_end_matches([' ', '.']).to_owned();
    while stem
        .get(stem.len().saturating_sub(PDF_SUFFIX.len())..)
        .is_some_and(|suffix| suffix.eq_ignore_ascii_case(PDF_SUFFIX))
    {
        stem.truncate(stem.len() - PDF_SUFFIX.len());
        stem = stem.trim_end_matches([' ', '.']).to_owned();
    }
    stem = stem
        .chars()
        .map(|character| {
            if character.is_control()
                || matches!(
                    character,
                    '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*'
                )
            {
                '_'
            } else {
                character
            }
        })
        .collect::<String>();
    stem = stem.trim().trim_end_matches([' ', '.']).to_owned();
    if stem.starts_with('.') {
        stem.insert(0, '_');
    }

    let max_stem_bytes = MAX_FILENAME_BYTES - PDF_SUFFIX.len();
    while stem.len() > max_stem_bytes {
        stem.pop();
    }
    stem = stem.trim_end_matches([' ', '.']).to_owned();
    if stem.is_empty() {
        stem = "研报".to_owned();
    }
    if is_windows_reserved_stem(&stem) {
        stem.insert(0, '_');
    }
    format!("{stem}{PDF_SUFFIX}")
}

fn is_windows_reserved_stem(stem: &str) -> bool {
    let basename = stem.split('.').next().unwrap_or(stem).to_ascii_uppercase();
    matches!(basename.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CLOCK$")
        || basename
            .strip_prefix("COM")
            .or_else(|| basename.strip_prefix("LPT"))
            .is_some_and(|number| {
                matches!(number, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9")
            })
}
