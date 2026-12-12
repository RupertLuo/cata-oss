use std::collections::BTreeMap;
use std::convert::Infallible;
use std::io::{Cursor, Write};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::{Path as AxumPath, State};
use axum::http::{HeaderMap, Response, StatusCode};
use axum::routing::get;
use catalyst_release_runtime::{
    DesktopComponentName, DesktopRuntimeComponent, DesktopRuntimeInstallError,
    DesktopRuntimeInstallRequest, DesktopRuntimeProgress, DesktopRuntimeSelection, RuntimePlatform,
    install_desktop_runtime_with_progress,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use tokio::net::TcpListener;
use zip::ZipWriter;
use zip::write::SimpleFileOptions;

#[derive(Clone)]
struct ServerState {
    assets: Arc<BTreeMap<String, Vec<u8>>>,
    requests: Arc<AtomicUsize>,
}

#[derive(Clone)]
struct ResumeState {
    bytes: Arc<Vec<u8>>,
    requests: Arc<AtomicUsize>,
    observed_range: Arc<AtomicBool>,
}

#[derive(Clone)]
struct RetryState {
    bytes: Arc<Vec<u8>>,
    requests: Arc<AtomicUsize>,
}

#[derive(Clone)]
struct ChunkState {
    bytes: Arc<Vec<u8>>,
}

struct Fixture {
    root: TempDir,
    base_url: String,
    archive: Vec<u8>,
    manifest_sha256: String,
    file_count: u64,
    unpacked_length: u64,
    requests: Arc<AtomicUsize>,
}

#[test]
fn progress_json_uses_the_desktop_camel_case_contract() {
    assert_eq!(
        serde_json::to_value(DesktopRuntimeProgress::Plan {
            components: vec![DesktopComponentName::Funasr],
            total_bytes: 835_206_016,
        })
        .unwrap(),
        json!({
            "type": "plan",
            "components": ["funasr"],
            "totalBytes": 835_206_016,
        }),
    );
    assert_eq!(
        serde_json::to_value(DesktopRuntimeProgress::DownloadProgress {
            component: DesktopComponentName::Funasr,
            completed_bytes: 4_096,
            total_bytes: 835_206_016,
        })
        .unwrap(),
        json!({
            "type": "downloadProgress",
            "component": "funasr",
            "completedBytes": 4_096,
            "totalBytes": 835_206_016,
        }),
    );
}

impl Fixture {
    async fn start(entries: &[(&str, &[u8])]) -> Self {
        let manifest = json!({
            "schemaVersion": 1,
            "component": "python",
            "platform": "windows-x64",
            "files": entries.iter().map(|(path, bytes)| json!({
                "path": path,
                "length": bytes.len(),
                "sha256": sha256(bytes),
                "executable": path.ends_with(".exe")
            })).collect::<Vec<_>>()
        });
        let manifest_bytes = serde_json::to_vec(&manifest).unwrap();
        let manifest_sha256 = sha256(&manifest_bytes);
        let mut archive = Vec::new();
        {
            let mut zip = ZipWriter::new(Cursor::new(&mut archive));
            let options = SimpleFileOptions::default().unix_permissions(0o644);
            zip.start_file("component-manifest.json", options).unwrap();
            zip.write_all(&manifest_bytes).unwrap();
            for (path, bytes) in entries {
                let mode = if path.ends_with(".exe") { 0o755 } else { 0o644 };
                zip.start_file(path, SimpleFileOptions::default().unix_permissions(mode))
                    .unwrap();
                zip.write_all(bytes).unwrap();
            }
            zip.finish().unwrap();
        }
        let mut assets = BTreeMap::new();
        assets.insert("runtime.zip".to_owned(), archive.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let state = ServerState {
            assets: Arc::new(assets),
            requests: Arc::new(AtomicUsize::new(0)),
        };
        let requests = state.requests.clone();
        tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().route("/{name}", get(asset)).with_state(state),
            )
            .await
            .unwrap();
        });
        Self {
            root: TempDir::new().unwrap(),
            base_url,
            archive,
            manifest_sha256,
            file_count: entries.len() as u64,
            unpacked_length: entries.iter().map(|(_, bytes)| bytes.len() as u64).sum(),
            requests,
        }
    }

    fn request(&self) -> DesktopRuntimeInstallRequest {
        DesktopRuntimeInstallRequest {
            selection: DesktopRuntimeSelection {
                platform: RuntimePlatform::WindowsX64,
                signing_key_id: "fixture".to_owned(),
                signing_public_key_pem: "fixture".to_owned(),
                component_set_id: "1".repeat(64),
                lock_digest: "5".repeat(64),
                components: vec![DesktopRuntimeComponent {
                    name: DesktopComponentName::Python,
                    content_id: self.manifest_sha256.clone(),
                    url: format!("{}/runtime.zip", self.base_url),
                    length: self.archive.len() as u64,
                    sha256: sha256(&self.archive),
                    manifest_sha256: self.manifest_sha256.clone(),
                    file_count: self.file_count,
                    unpacked_length: self.unpacked_length,
                }],
            },
            runtime_root: self.root.path().join("runtime cache"),
        }
    }
}

async fn asset(
    State(state): State<ServerState>,
    AxumPath(name): AxumPath<String>,
) -> Response<Body> {
    state.requests.fetch_add(1, Ordering::SeqCst);
    match state.assets.get(&name) {
        Some(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header("content-length", bytes.len())
            .body(Body::from(bytes.clone()))
            .unwrap(),
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Body::empty())
            .unwrap(),
    }
}

#[tokio::test]
async fn streams_verifies_extracts_and_reports_progress() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let mut events = Vec::new();
    let resolution =
        install_desktop_runtime_with_progress(fixture.request(), |event| events.push(event))
            .await
            .unwrap();

    let python = resolution
        .components
        .get(&DesktopComponentName::Python)
        .expect("resolved Python");
    assert_eq!(resolution.schema_version, 2);
    assert_eq!(resolution.component_set_id, "1".repeat(64));
    assert_eq!(std::fs::read(python.join("python.exe")).unwrap(), b"tool");
    assert_eq!(
        std::fs::read(python.join("data/model.bin")).unwrap(),
        b"model"
    );
    assert!(python.join("completion.json").is_file());
    assert!(matches!(
        events.first(),
        Some(DesktopRuntimeProgress::Plan { .. })
    ));
    assert!(
        events
            .iter()
            .any(|event| matches!(event, DesktopRuntimeProgress::DownloadProgress { .. }))
    );
    assert!(matches!(
        events.last(),
        Some(DesktopRuntimeProgress::Completed { .. })
    ));
}

#[tokio::test]
async fn schema_v3_archive_identity_publishes_beside_the_active_schema_v2_cache() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let first = install_desktop_runtime_with_progress(fixture.request(), |_| {})
        .await
        .unwrap();
    let target = first.components[&DesktopComponentName::Python].clone();

    let mut migrated = fixture.request();
    migrated.selection.lock_digest = "6".repeat(64);
    let component = &mut migrated.selection.components[0];
    component.url = format!(
        "https://catalyst-desktop-runtime-prod-hz.oss-cn-hangzhou.aliyuncs.com/desktop-runtime/v3/windows-x64/python/{}/{}.zip",
        component.content_id, component.sha256
    );
    let second = install_desktop_runtime_with_progress(migrated, |_| {})
        .await
        .unwrap();
    let migrated_target = &second.components[&DesktopComponentName::Python];
    assert_ne!(migrated_target, &target);
    assert_eq!(
        migrated_target.file_name().unwrap(),
        fixture.request().selection.components[0].sha256.as_str()
    );
    assert!(target.join("completion.json").is_file());
    assert_eq!(
        std::fs::read(migrated_target.join("python.exe")).unwrap(),
        b"tool"
    );
    let completion: serde_json::Value =
        serde_json::from_slice(&std::fs::read(migrated_target.join("completion.json")).unwrap())
            .unwrap();
    assert_eq!(completion["lockDigest"], json!("6".repeat(64)));
    assert_eq!(fixture.requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn archive_digest_mismatch_fails_without_publishing_component() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let mut request = fixture.request();
    request.selection.components[0].sha256 = "0".repeat(64);
    assert_eq!(
        install_desktop_runtime_with_progress(request, |_| {})
            .await
            .unwrap_err(),
        DesktopRuntimeInstallError::Integrity
    );
    assert!(!contains_completion(fixture.root.path()));
}

async fn resumable_asset(State(state): State<ResumeState>, headers: HeaderMap) -> Response<Body> {
    let request = state.requests.fetch_add(1, Ordering::SeqCst);
    if request == 0 {
        let half = state.bytes.len() / 2;
        let truncated = Bytes::copy_from_slice(&state.bytes[..half]);
        return Response::builder()
            .status(StatusCode::OK)
            .body(Body::from_stream(futures_util::stream::once(async move {
                Ok::<_, Infallible>(truncated)
            })))
            .unwrap();
    }
    let offset = headers
        .get("range")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("bytes="))
        .and_then(|value| value.strip_suffix('-'))
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);
    state.observed_range.store(offset > 0, Ordering::SeqCst);
    let body = state.bytes[offset..].to_vec();
    Response::builder()
        .status(StatusCode::PARTIAL_CONTENT)
        .header("content-length", body.len())
        .header(
            "content-range",
            format!(
                "bytes {offset}-{}/{}",
                state.bytes.len() - 1,
                state.bytes.len()
            ),
        )
        .body(Body::from(body))
        .unwrap()
}

async fn retryable_asset(State(state): State<RetryState>) -> Response<Body> {
    if state.requests.fetch_add(1, Ordering::SeqCst) == 0 {
        return Response::builder()
            .status(StatusCode::SERVICE_UNAVAILABLE)
            .header("retry-after", "0")
            .body(Body::empty())
            .unwrap();
    }
    Response::builder()
        .status(StatusCode::OK)
        .header("content-length", state.bytes.len())
        .body(Body::from(state.bytes.as_ref().clone()))
        .unwrap()
}

async fn chunked_asset(State(state): State<ChunkState>) -> Response<Body> {
    let length = state.bytes.len();
    let chunk_size = length.div_ceil(4);
    let stream =
        futures_util::stream::unfold((state.bytes, 0_usize), move |(bytes, offset)| async move {
            if offset >= bytes.len() {
                return None;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            let end = (offset + chunk_size).min(bytes.len());
            let chunk = Bytes::copy_from_slice(&bytes[offset..end]);
            Some((Ok::<_, Infallible>(chunk), (bytes, end)))
        });
    Response::builder()
        .status(StatusCode::OK)
        .header("content-length", length)
        .body(Body::from_stream(stream))
        .unwrap()
}

#[tokio::test]
async fn response_length_mismatch_fails_before_extracting() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let mut request = fixture.request();
    request.selection.components[0].length += 1;
    assert_eq!(
        install_desktop_runtime_with_progress(request, |_| {})
            .await
            .unwrap_err(),
        DesktopRuntimeInstallError::Integrity
    );
    assert!(!contains_completion(fixture.root.path()));
}

#[tokio::test]
async fn insufficient_disk_space_fails_before_opening_the_network() {
    let fixture = Fixture::start(&[("python.exe", b"tool")]).await;
    let mut request = fixture.request();
    request.selection.components[0].length = u64::MAX / 4;
    let downloads = request.runtime_root.join(".downloads");
    std::fs::create_dir_all(&downloads).unwrap();
    let obsolete = downloads.join(format!("{}.zip", "1".repeat(64)));
    std::fs::write(&obsolete, b"obsolete").unwrap();

    assert_eq!(
        install_desktop_runtime_with_progress(request, |_| {})
            .await
            .unwrap_err(),
        DesktopRuntimeInstallError::InsufficientSpace
    );
    assert_eq!(fixture.requests.load(Ordering::SeqCst), 0);
    assert!(
        !obsolete.exists(),
        "download GC must run before space preflight"
    );
}

#[tokio::test]
async fn interrupted_download_resumes_from_the_partial_file() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let state = ResumeState {
        bytes: Arc::new(fixture.archive.clone()),
        requests: Arc::new(AtomicUsize::new(0)),
        observed_range: Arc::new(AtomicBool::new(false)),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/runtime.zip", listener.local_addr().unwrap());
    let server_state = state.clone();
    tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new()
                .route("/runtime.zip", get(resumable_asset))
                .with_state(server_state),
        )
        .await
        .unwrap();
    });
    let mut request = fixture.request();
    request.selection.components[0].url = url;
    install_desktop_runtime_with_progress(request, |_| {})
        .await
        .expect("the same installation attempt resumes after a truncated response");
    assert_eq!(state.requests.load(Ordering::SeqCst), 2);
    assert!(state.observed_range.load(Ordering::SeqCst));
}

#[tokio::test]
async fn retryable_http_failure_recovers_without_user_action() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let state = RetryState {
        bytes: Arc::new(fixture.archive.clone()),
        requests: Arc::new(AtomicUsize::new(0)),
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/runtime.zip", listener.local_addr().unwrap());
    let server_state = state.clone();
    tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new()
                .route("/runtime.zip", get(retryable_asset))
                .with_state(server_state),
        )
        .await
        .unwrap();
    });
    let mut request = fixture.request();
    request.selection.components[0].url = url;

    install_desktop_runtime_with_progress(request, |_| {})
        .await
        .expect("transient server failure should retry automatically");
    assert_eq!(state.requests.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn download_failure_uses_verified_previous_component_and_leases_it() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let first = install_desktop_runtime_with_progress(fixture.request(), |_| {})
        .await
        .expect("the previous component is installed first");
    let previous = first.components[&DesktopComponentName::Python].clone();

    let mut fallback_request = fixture.request();
    let component = &mut fallback_request.selection.components[0];
    component.content_id = "9".repeat(64);
    component.manifest_sha256 = "8".repeat(64);
    component.sha256 = "7".repeat(64);
    component.url = "http://127.0.0.1:9/unavailable.zip".to_owned();

    let resolution = install_desktop_runtime_with_progress(fallback_request.clone(), |_| {})
        .await
        .expect("the verified previous component is a safe fallback");
    assert_eq!(
        resolution.components[&DesktopComponentName::Python],
        previous
    );
    let lease: serde_json::Value =
        serde_json::from_slice(&std::fs::read(resolution.lease_path).unwrap()).unwrap();
    assert_eq!(
        lease["components"]["python"],
        previous.file_name().unwrap().to_string_lossy().as_ref()
    );
}

#[tokio::test]
async fn fast_chunk_stream_does_not_flood_progress_observers() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/runtime.zip", listener.local_addr().unwrap());
    let state = ChunkState {
        bytes: Arc::new(fixture.archive.clone()),
    };
    tokio::spawn(async move {
        axum::serve(
            listener,
            Router::new()
                .route("/runtime.zip", get(chunked_asset))
                .with_state(state),
        )
        .await
        .unwrap();
    });
    let mut request = fixture.request();
    request.selection.components[0].url = url;
    let mut download_events = 0;

    install_desktop_runtime_with_progress(request, |event| {
        if matches!(event, DesktopRuntimeProgress::DownloadProgress { .. }) {
            download_events += 1;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        download_events, 1,
        "only the terminal byte count should bypass the 250ms throttle"
    );
}

#[tokio::test]
async fn server_ignoring_range_restarts_from_zero_without_appending() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let request = fixture.request();
    let component = &request.selection.components[0];
    let downloads = request.runtime_root.join(".downloads");
    std::fs::create_dir_all(&downloads).unwrap();
    std::fs::write(
        downloads.join(format!("{}.zip.partial", component.sha256)),
        &fixture.archive[..fixture.archive.len() / 2],
    )
    .unwrap();

    let resolution = install_desktop_runtime_with_progress(request, |_| {})
        .await
        .expect("200 response restarts download");
    assert!(
        resolution
            .components
            .get(&DesktopComponentName::Python)
            .unwrap()
            .join("python.exe")
            .is_file()
    );
}

#[tokio::test]
async fn complete_verified_partial_is_promoted_without_network() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let mut request = fixture.request();
    let component = &request.selection.components[0];
    let downloads = request.runtime_root.join(".downloads");
    std::fs::create_dir_all(&downloads).unwrap();
    std::fs::write(
        downloads.join(format!("{}.zip.partial", component.sha256)),
        &fixture.archive,
    )
    .unwrap();
    request.selection.components[0].url = "http://127.0.0.1:9/offline.zip".to_owned();

    let resolution = install_desktop_runtime_with_progress(request, |_| {})
        .await
        .expect("a complete verified partial needs no network retry");
    assert!(
        resolution.components[&DesktopComponentName::Python]
            .join("python.exe")
            .is_file()
    );
    assert_eq!(fixture.requests.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn manifest_digest_mismatch_fails_after_safe_extraction() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let mut request = fixture.request();
    request.selection.components[0].content_id = "0".repeat(64);
    request.selection.components[0].manifest_sha256 = "0".repeat(64);
    assert_eq!(
        install_desktop_runtime_with_progress(request, |_| {})
            .await
            .unwrap_err(),
        DesktopRuntimeInstallError::ManifestInvalid
    );
    assert!(!contains_completion(fixture.root.path()));
}

#[tokio::test]
async fn declared_unpacked_length_mismatch_fails_before_publishing_component() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let mut request = fixture.request();
    request.selection.components[0].unpacked_length += 1;
    assert_eq!(
        install_desktop_runtime_with_progress(request, |_| {})
            .await
            .unwrap_err(),
        DesktopRuntimeInstallError::ArchiveUnsafe
    );
    assert!(!contains_completion(fixture.root.path()));
}

#[tokio::test]
async fn traversal_archive_is_rejected_before_escape() {
    let fixture = Fixture::start(&[("../escape.txt", b"escape")]).await;
    assert_eq!(
        install_desktop_runtime_with_progress(fixture.request(), |_| {})
            .await
            .unwrap_err(),
        DesktopRuntimeInstallError::ArchiveUnsafe
    );
    assert!(!fixture.root.path().join("escape.txt").exists());
}

#[tokio::test]
async fn absolute_archive_path_is_rejected() {
    for path in [
        "C:/escape.txt",
        r"C:\escape.txt",
        r"folder\escape.txt",
        r"\\server\share\escape.txt",
    ] {
        let fixture = Fixture::start(&[(path, b"escape")]).await;
        assert_eq!(
            install_desktop_runtime_with_progress(fixture.request(), |_| {})
                .await
                .unwrap_err(),
            DesktopRuntimeInstallError::ArchiveUnsafe,
            "archive path {path:?} must be rejected on every host"
        );
        assert!(!fixture.root.path().join("escape.txt").exists());
    }
}

#[tokio::test]
async fn archive_entry_count_mismatch_is_rejected_before_extracting() {
    let fixture = Fixture::start(&[("first.bin", b"a"), ("second.bin", b"b")]).await;
    let mut request = fixture.request();
    request.selection.components[0].file_count -= 1;
    assert_eq!(
        install_desktop_runtime_with_progress(request, |_| {})
            .await
            .unwrap_err(),
        DesktopRuntimeInstallError::ArchiveUnsafe
    );
    assert!(!contains_completion(fixture.root.path()));
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn contains_completion(root: &Path) -> bool {
    walkdir(root).iter().any(|path| {
        path.file_name()
            .is_some_and(|name| name == "completion.json")
    })
}

fn walkdir(root: &Path) -> Vec<std::path::PathBuf> {
    if !root.exists() {
        return Vec::new();
    }
    let mut paths = Vec::new();
    let mut pending = vec![root.to_path_buf()];
    while let Some(path) = pending.pop() {
        paths.push(path.clone());
        if let Ok(entries) = std::fs::read_dir(path) {
            pending.extend(entries.flatten().map(|entry| entry.path()));
        }
    }
    paths
}

#[test]
fn downloader_and_verifier_keep_large_payloads_out_of_memory() {
    let source = include_str!("../src/desktop_component_install.rs");
    assert!(source.contains("response.bytes_stream()"));
    assert!(source.contains("let mut buffer = vec![0_u8; 1024 * 1024]"));
    assert!(!source.contains("response.bytes().await"));
    assert!(!source.contains("fs::read(archive"));
}

#[tokio::test]
async fn ready_component_skips_network_even_when_archive_cache_is_missing() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let request = fixture.request();
    install_desktop_runtime_with_progress(request.clone(), |_| {})
        .await
        .unwrap();
    std::fs::remove_dir_all(request.runtime_root.join(".downloads")).unwrap();
    let requests_before = fixture.requests.load(Ordering::SeqCst);
    let mut offline = request;
    offline.selection.components[0].url = "http://127.0.0.1:9/offline.zip".to_owned();

    install_desktop_runtime_with_progress(offline, |_| {})
        .await
        .expect("ready tree needs no network or archive cache");
    assert_eq!(fixture.requests.load(Ordering::SeqCst), requests_before);
}

#[tokio::test]
async fn unleased_corrupt_component_repairs_from_the_verified_archive() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let request = fixture.request();
    let first = install_desktop_runtime_with_progress(request.clone(), |_| {})
        .await
        .unwrap();
    let target = first.components[&DesktopComponentName::Python].clone();
    std::fs::remove_file(first.lease_path).unwrap();
    std::fs::write(target.join("data/model.bin"), b"corrupt").unwrap();
    let requests_before = fixture.requests.load(Ordering::SeqCst);

    let repaired = install_desktop_runtime_with_progress(request, |_| {})
        .await
        .expect("regenerable component cache should self-repair");
    assert_eq!(
        std::fs::read(repaired.components[&DesktopComponentName::Python].join("data/model.bin"))
            .unwrap(),
        b"model"
    );
    assert_eq!(fixture.requests.load(Ordering::SeqCst), requests_before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_installers_share_one_download_and_publish_one_tree() {
    let large = vec![7_u8; 4 * 1024 * 1024];
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", &large)]).await;
    let first = fixture.request();
    let second = first.clone();
    let (left, right) = tokio::join!(
        install_desktop_runtime_with_progress(first, |_| {}),
        install_desktop_runtime_with_progress(second, |_| {})
    );
    let left = left.expect("first installer");
    let right = right.expect("second installer");
    assert_eq!(left.components, right.components);
    assert_eq!(fixture.requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn successful_install_writes_resolution_and_active_lease() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let request = fixture.request();
    let resolution = install_desktop_runtime_with_progress(request.clone(), |_| {})
        .await
        .unwrap();
    assert!(request.runtime_root.join("resolution.json").is_file());
    assert!(resolution.lease_path.is_file());
    let saved: catalyst_release_runtime::DesktopRuntimeResolution = serde_json::from_slice(
        &std::fs::read(request.runtime_root.join("resolution.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(saved, resolution);
}

#[tokio::test]
async fn clean_startup_gc_keeps_current_previous_leased_and_young_partial() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let request = fixture.request();
    let namespace = request.runtime_root.join("components/python");
    let leases = request.runtime_root.join("leases");
    std::fs::create_dir_all(&namespace).unwrap();
    std::fs::create_dir_all(&leases).unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let leased = "6".repeat(64);
    let expired = "7".repeat(64);
    let previous = "8".repeat(64);
    for (content, created) in [(&leased, 100_u64), (&expired, 200), (&previous, 300)] {
        let directory = namespace.join(content);
        std::fs::create_dir_all(&directory).unwrap();
        std::fs::write(
            directory.join("completion.json"),
            serde_json::to_vec(&json!({"createdAtUnixSeconds": created})).unwrap(),
        )
        .unwrap();
    }
    std::fs::write(
        leases.join("active.json"),
        serde_json::to_vec(&json!({
            "createdAtUnixSeconds": now - 8 * 24 * 60 * 60,
            "components": {"python": leased}
        }))
        .unwrap(),
    )
    .unwrap();
    std::fs::write(
        leases.join("expired.json"),
        serde_json::to_vec(&json!({
            "createdAtUnixSeconds": now - 8 * 24 * 60 * 60,
            "components": {"python": expired}
        }))
        .unwrap(),
    )
    .unwrap();
    let expired_lease = std::fs::File::options()
        .write(true)
        .open(leases.join("expired.json"))
        .unwrap();
    expired_lease
        .set_times(std::fs::FileTimes::new().set_modified(
            std::time::UNIX_EPOCH + std::time::Duration::from_secs(now - 8 * 24 * 60 * 60),
        ))
        .unwrap();
    let stale_partial = namespace.join(".partial-stale");
    let young_partial = namespace.join(".partial-young");
    for (directory, created) in [(&stale_partial, now - 25 * 60 * 60), (&young_partial, now)] {
        std::fs::create_dir_all(directory).unwrap();
        std::fs::write(
            directory.join(".partial-state.json"),
            serde_json::to_vec(&json!({"createdAtUnixSeconds": created})).unwrap(),
        )
        .unwrap();
    }

    let resolution = install_desktop_runtime_with_progress(request, |_| {})
        .await
        .unwrap();
    let current = resolution
        .components
        .get(&DesktopComponentName::Python)
        .unwrap();
    assert!(current.is_dir());
    assert!(namespace.join(&leased).is_dir());
    assert!(namespace.join(&previous).is_dir());
    assert!(!namespace.join(&expired).exists());
    assert!(!stale_partial.exists());
    assert!(young_partial.is_dir());
    assert!(!leases.join("expired.json").exists());
}

#[tokio::test]
async fn cache_gc_removes_old_archives_and_stale_download_partials() {
    let fixture = Fixture::start(&[("python.exe", b"tool"), ("data/model.bin", b"model")]).await;
    let request = fixture.request();
    install_desktop_runtime_with_progress(request.clone(), |_| {})
        .await
        .unwrap();
    let downloads = request.runtime_root.join(".downloads");
    let old_hash = "1".repeat(64);
    let old_archive = downloads.join(format!("{old_hash}.zip"));
    let stale_partial = downloads.join(format!("{old_hash}.zip.partial"));
    std::fs::write(&old_archive, b"old archive").unwrap();
    std::fs::write(&stale_partial, b"old partial").unwrap();
    let stale = std::time::SystemTime::now() - std::time::Duration::from_secs(25 * 60 * 60);
    let stale_file = std::fs::File::options()
        .write(true)
        .open(&stale_partial)
        .unwrap();
    stale_file
        .set_times(std::fs::FileTimes::new().set_modified(stale))
        .unwrap();

    install_desktop_runtime_with_progress(request.clone(), |_| {})
        .await
        .unwrap();

    assert!(!old_archive.exists());
    assert!(!stale_partial.exists());
    assert!(
        downloads
            .join(format!("{}.zip", request.selection.components[0].sha256))
            .is_file()
    );
}
