use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard};

use bytes::Bytes;
use futures_util::{Stream, StreamExt};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;

use crate::store::DownloadRecord;
use crate::{BrokerReport, BrokerReportService, ReportHubError, ServiceError};

pub type BrokerReportByteStream =
    Pin<Box<dyn Stream<Item = Result<Bytes, io::Error>> + Send + 'static>>;

pub struct BrokerReportContent {
    pub status: u16,
    pub content_type: String,
    pub content_length: u64,
    pub content_range: Option<String>,
    pub sha256: Option<String>,
    pub stream: BrokerReportByteStream,
}

impl BrokerReportService {
    pub async fn open_content(
        &self,
        account_id: &str,
        id: &str,
        range: Option<&str>,
    ) -> Result<BrokerReportContent, ServiceError> {
        let report = self
            .store
            .report(account_id, id)
            .map_err(ServiceError::from)?
            .ok_or(ContentError::ReportNotFound)?;
        crate::download::enforce_session_cache_cap(&self.store)?;
        parse_range(range, report.size_bytes)?;
        let mut outdated_download = None;
        if let Some(record) = self
            .store
            .download_record(account_id, id)
            .map_err(ServiceError::from)?
        {
            match self.resolve_verified_download(&report, &record).await? {
                Some(path) if record.content_version == report.content_version => {
                    return open_local_pdf(&path, &record, range)
                        .await
                        .map_err(ServiceError::from);
                }
                Some(path) => outdated_download = Some((record, path)),
                None => self.invalidate_download(account_id, id, &record).await?,
            }
        }

        let cache_path = self
            .store
            .session_cache_path(account_id, id, &report.content_version)?;
        let cached_sha256 = match self.session_cache_integrity.sha256(&cache_path) {
            Some(sha256) => Some(sha256),
            None if cache_path.is_file() => Some(hash_file(&cache_path).await?),
            None => None,
        };
        if let Some(sha256) = cached_sha256
            && verify_pdf_file(&cache_path, report.size_bytes, &sha256).await?
        {
            self.session_cache_integrity.record(&cache_path, &sha256);
            return open_pdf(&cache_path, report.size_bytes, Some(sha256), range)
                .await
                .map_err(ServiceError::from);
        }
        self.session_cache_integrity.remove(&cache_path);
        remove_invalid_cache_file(&cache_path).await?;

        match self.remote_content(&report, range).await {
            Ok(content) if range.is_none() => {
                self.cache_remote_content(account_id, &report, content)
                    .await
            }
            Ok(content) => Ok(content),
            Err(ServiceError::Content(ContentError::RangeNotSatisfiable { .. }))
                if range.is_some() =>
            {
                // Some report providers advertise a PDF but reject all Range requests. Fetch
                // that report once into the verified session cache, then serve the requested
                // range locally without changing the user's download state.
                let content = self.remote_content(&report, None).await?;
                let mut cached = self
                    .cache_remote_content(account_id, &report, content)
                    .await?;
                let sha256 = cached.sha256.clone();
                while let Some(chunk) = cached.stream.next().await {
                    chunk.map_err(ServiceError::Io)?;
                }
                open_pdf(
                    &self
                        .store
                        .session_cache_path(account_id, id, &report.content_version)?,
                    report.size_bytes,
                    sha256,
                    range,
                )
                .await
                .map_err(ServiceError::from)
            }
            Err(remote_error) => match outdated_download {
                Some((record, path)) => match open_local_pdf(&path, &record, range).await {
                    Ok(content) => Ok(content),
                    Err(_) => Err(remote_error),
                },
                None => Err(remote_error),
            },
        }
    }

    async fn cache_remote_content(
        &self,
        account_id: &str,
        report: &BrokerReport,
        mut content: BrokerReportContent,
    ) -> Result<BrokerReportContent, ServiceError> {
        let expected_sha256 = content
            .sha256
            .as_deref()
            .filter(|value| is_sha256(value))
            .ok_or(ContentError::Integrity("sha256"))?
            .to_ascii_lowercase();
        let destination =
            self.store
                .session_cache_path(account_id, &report.id, &report.content_version)?;
        let staging_path = self.staging_path()?;
        let file = tokio::fs::File::create(&staging_path).await.ok();
        let state = SessionCacheWrite {
            source: content.stream,
            file,
            staging: SessionStagingPath::new(staging_path),
            destination,
            expected_size: report.size_bytes,
            expected_sha256,
            received: 0,
            hash: Sha256::new(),
            magic: Vec::with_capacity(5),
            integrity: Arc::clone(&self.session_cache_integrity),
        };
        content.stream = Box::pin(futures_util::stream::try_unfold(
            state,
            |mut state| async move {
                match state.source.next().await {
                    Some(Ok(chunk)) => {
                        state.observe(&chunk).await?;
                        Ok(Some((chunk, state)))
                    }
                    Some(Err(error)) => Err(error),
                    None => {
                        state.finish().await?;
                        Ok(None)
                    }
                }
            },
        ));
        Ok(content)
    }

    pub(crate) async fn remote_content(
        &self,
        report: &BrokerReport,
        range: Option<&str>,
    ) -> Result<BrokerReportContent, ServiceError> {
        let expected_range = parse_range(range, report.size_bytes)?;
        let response = self.hub.content_response(&report.id, range).await?;
        let status = response.status();
        if status == reqwest::StatusCode::NOT_FOUND {
            return Err(ContentError::ReportNotFound.into());
        }
        if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
            return Err(ContentError::RangeNotSatisfiable {
                size: unsatisfied_size(&response).unwrap_or(report.size_bytes),
            }
            .into());
        }
        if status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Err(ReportHubError::RateLimited.into());
        }
        let expected_status = if expected_range.is_some() { 206 } else { 200 };
        if status.as_u16() != expected_status {
            return Err(ReportHubError::Status(status.as_u16()).into());
        }
        let content_type = header(&response, reqwest::header::CONTENT_TYPE)?;
        if content_type.split(';').next() != Some("application/pdf") {
            return Err(ContentError::InvalidContent("content_type").into());
        }
        let content_length = header(&response, reqwest::header::CONTENT_LENGTH)?
            .parse::<u64>()
            .map_err(|_| ContentError::InvalidContent("content_length"))?;
        let expected_length = expected_range
            .map(|(start, end)| end - start + 1)
            .unwrap_or(report.size_bytes);
        if content_length != expected_length {
            return Err(ContentError::InvalidContent("content_length").into());
        }
        let content_version = header_name(&response, "x-catalyst-content-version")?;
        if content_version != report.content_version {
            return Err(ContentError::InvalidContent("content_version").into());
        }
        let sha256 = header_name(&response, "x-catalyst-content-sha256")?;
        if !is_sha256(&sha256) {
            return Err(ContentError::InvalidContent("sha256").into());
        }
        let content_range = match expected_range {
            Some((start, end)) => {
                let actual = header(&response, reqwest::header::CONTENT_RANGE)?;
                if actual != format!("bytes {start}-{end}/{}", report.size_bytes) {
                    return Err(ContentError::InvalidContent("content_range").into());
                }
                Some(actual)
            }
            None => None,
        };
        let stream = response
            .bytes_stream()
            .map(|result| result.map_err(io::Error::other));
        Ok(BrokerReportContent {
            status: expected_status,
            content_type: "application/pdf".to_owned(),
            content_length,
            content_range,
            sha256: Some(sha256.to_ascii_lowercase()),
            stream: Box::pin(stream),
        })
    }

    pub(crate) async fn invalidate_download(
        &self,
        account_id: &str,
        id: &str,
        record: &DownloadRecord,
    ) -> Result<(), ServiceError> {
        let cleared = self
            .store
            .clear_download(account_id, id, &record.content_version, &record.sha256)
            .map_err(ServiceError::from)?;
        // The bytes are a content-addressable physical cache and may still back another account's
        // marker. Clearing this account's reference must never delete the shared PDF.
        let _ = cleared;
        Ok(())
    }
}

async fn open_local_pdf(
    path: &Path,
    record: &DownloadRecord,
    range_header: Option<&str>,
) -> Result<BrokerReportContent, ContentError> {
    open_pdf(
        path,
        record.size_bytes,
        Some(record.sha256.clone()),
        range_header,
    )
    .await
}

async fn open_pdf(
    path: &Path,
    size_bytes: u64,
    sha256: Option<String>,
    range_header: Option<&str>,
) -> Result<BrokerReportContent, ContentError> {
    let range = parse_range(range_header, size_bytes)?;
    let (status, start, end) = match range {
        Some((start, end)) => (206, start, end),
        None => (200, 0, size_bytes - 1),
    };
    let content_length = end - start + 1;
    let mut file = tokio::fs::File::open(path).await?;
    file.seek(std::io::SeekFrom::Start(start)).await?;
    Ok(BrokerReportContent {
        status,
        content_type: "application/pdf".to_owned(),
        content_length,
        content_range: (status == 206).then(|| format!("bytes {start}-{end}/{size_bytes}")),
        sha256,
        stream: Box::pin(ReaderStream::new(file.take(content_length))),
    })
}

async fn remove_invalid_cache_file(path: &Path) -> Result<(), ContentError> {
    match tokio::fs::remove_file(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

pub(crate) async fn verify_pdf_file(
    path: &Path,
    size_bytes: u64,
    sha256: &str,
) -> Result<bool, ContentError> {
    let metadata = match tokio::fs::metadata(path).await {
        Ok(metadata) if metadata.is_file() && metadata.len() == size_bytes => metadata,
        Ok(_) => return Ok(false),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_file() || hash_file(path).await? != sha256.to_ascii_lowercase() {
        return Ok(false);
    }
    let mut file = tokio::fs::File::open(path).await?;
    let mut magic = [0_u8; 5];
    Ok(file.read_exact(&mut magic).await.is_ok() && &magic == b"%PDF-")
}

pub(crate) async fn hash_file(path: &Path) -> Result<String, ContentError> {
    let mut file = tokio::fs::File::open(path).await?;
    let mut buffer = [0_u8; 64 * 1024];
    let mut hash = Sha256::new();
    loop {
        let read = file.read(&mut buffer).await?;
        if read == 0 {
            break;
        }
        hash.update(&buffer[..read]);
    }
    Ok(hex::encode(hash.finalize()))
}

struct SessionCacheWrite {
    source: BrokerReportByteStream,
    file: Option<tokio::fs::File>,
    staging: SessionStagingPath,
    destination: PathBuf,
    expected_size: u64,
    expected_sha256: String,
    received: u64,
    hash: Sha256,
    magic: Vec<u8>,
    integrity: Arc<SessionCacheIntegrity>,
}

impl SessionCacheWrite {
    async fn observe(&mut self, chunk: &Bytes) -> Result<(), io::Error> {
        self.received = self
            .received
            .checked_add(chunk.len() as u64)
            .ok_or_else(|| io::Error::other(ContentError::Integrity("size")))?;
        if self.received > self.expected_size {
            return Err(io::Error::other(ContentError::Integrity("size")));
        }
        if self.magic.len() < 5 {
            self.magic
                .extend_from_slice(&chunk[..chunk.len().min(5 - self.magic.len())]);
        }
        self.hash.update(chunk);
        if let Some(mut file) = self.file.take()
            && file.write_all(chunk).await.is_ok()
        {
            self.file = Some(file);
        }
        Ok(())
    }

    async fn finish(mut self) -> Result<(), io::Error> {
        if self.received != self.expected_size {
            return Err(io::Error::other(ContentError::Integrity("size")));
        }
        if self.magic != b"%PDF-" {
            return Err(io::Error::other(ContentError::Integrity("pdf_magic")));
        }
        if hex::encode(self.hash.finalize()) != self.expected_sha256 {
            return Err(io::Error::other(ContentError::Integrity("sha256")));
        }

        let Some(mut file) = self.file.take() else {
            return Ok(());
        };
        if file.flush().await.is_err() || file.sync_all().await.is_err() {
            return Ok(());
        }
        drop(file);
        if let Some(parent) = self.destination.parent()
            && tokio::fs::create_dir_all(parent).await.is_err()
        {
            return Ok(());
        }
        if verify_pdf_file(&self.destination, self.expected_size, &self.expected_sha256)
            .await
            .unwrap_or(false)
        {
            self.integrity
                .record(&self.destination, &self.expected_sha256);
            if tokio::fs::remove_file(self.staging.path()).await.is_ok() {
                self.staging.disarm();
            }
            return Ok(());
        }
        if remove_invalid_cache_file(&self.destination).await.is_err() {
            return Ok(());
        }
        if tokio::fs::rename(self.staging.path(), &self.destination)
            .await
            .is_ok()
        {
            self.integrity
                .record(&self.destination, &self.expected_sha256);
            self.staging.disarm();
            return Ok(());
        }
        if verify_pdf_file(&self.destination, self.expected_size, &self.expected_sha256)
            .await
            .unwrap_or(false)
        {
            self.integrity
                .record(&self.destination, &self.expected_sha256);
            let _ = tokio::fs::remove_file(self.staging.path()).await;
            self.staging.disarm();
        }
        Ok(())
    }
}

#[derive(Default)]
pub(crate) struct SessionCacheIntegrity {
    sha256_by_path: Mutex<HashMap<PathBuf, String>>,
}

impl SessionCacheIntegrity {
    fn sha256(&self, path: &Path) -> Option<String> {
        self.entries().get(path).cloned()
    }

    fn record(&self, path: &Path, sha256: &str) {
        self.entries().insert(path.to_owned(), sha256.to_owned());
    }

    fn remove(&self, path: &Path) {
        self.entries().remove(path);
    }

    pub(crate) fn clear(&self) {
        self.entries().clear();
    }

    fn entries(&self) -> MutexGuard<'_, HashMap<PathBuf, String>> {
        self.sha256_by_path
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

struct SessionStagingPath(Option<PathBuf>);

impl SessionStagingPath {
    fn new(path: PathBuf) -> Self {
        Self(Some(path))
    }

    fn path(&self) -> &Path {
        self.0.as_deref().expect("active session staging path")
    }

    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for SessionStagingPath {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

pub(crate) fn parse_range(
    header: Option<&str>,
    size: u64,
) -> Result<Option<(u64, u64)>, ContentError> {
    if size == 0 {
        return Err(ContentError::InvalidContent("size"));
    }
    let Some(header) = header else {
        return Ok(None);
    };
    let Some(value) = header.trim().strip_prefix("bytes=") else {
        return Err(ContentError::RangeNotSatisfiable { size });
    };
    if value.contains(',') {
        return Err(ContentError::RangeNotSatisfiable { size });
    }
    let Some((start, end)) = value.split_once('-') else {
        return Err(ContentError::RangeNotSatisfiable { size });
    };
    let start = start
        .parse::<u64>()
        .map_err(|_| ContentError::RangeNotSatisfiable { size })?;
    let requested_end = if end.is_empty() {
        size - 1
    } else {
        end.parse::<u64>()
            .map_err(|_| ContentError::RangeNotSatisfiable { size })?
    };
    if start >= size || start > requested_end {
        return Err(ContentError::RangeNotSatisfiable { size });
    }
    let end = requested_end.min(size - 1);
    Ok(Some((start, end)))
}

fn header(
    response: &reqwest::Response,
    name: reqwest::header::HeaderName,
) -> Result<String, ContentError> {
    response
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .ok_or(ContentError::InvalidContent("header"))
}

fn header_name(response: &reqwest::Response, name: &str) -> Result<String, ContentError> {
    response
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .ok_or(ContentError::InvalidContent("header"))
}

fn unsatisfied_size(response: &reqwest::Response) -> Option<u64> {
    response
        .headers()
        .get(reqwest::header::CONTENT_RANGE)?
        .to_str()
        .ok()?
        .strip_prefix("bytes */")?
        .parse()
        .ok()
}

pub(crate) fn is_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[derive(Debug, Error)]
pub enum ContentError {
    #[error("broker_reports_report_not_found")]
    ReportNotFound,
    #[error("broker_reports_range_not_satisfiable")]
    RangeNotSatisfiable { size: u64 },
    #[error("broker_reports_content_invalid:{0}")]
    InvalidContent(&'static str),
    #[error("broker_reports_content_io")]
    Io(#[from] io::Error),
    #[error("broker_reports_download_integrity_failed:{0}")]
    Integrity(&'static str),
}
