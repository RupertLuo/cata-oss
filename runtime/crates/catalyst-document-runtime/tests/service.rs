use std::collections::BTreeMap;
use std::collections::VecDeque;
use std::ffi::OsString;
use std::fs;
use std::path::Path;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;

use catalyst_document_runtime::DocumentExecutionRequest;
use catalyst_document_runtime::DocumentRuntimeCode;
use catalyst_document_runtime::DocumentRuntimeError;
use catalyst_document_runtime::DocumentRuntimeReadiness;
use catalyst_document_runtime::DocumentRuntimeService;
use catalyst_document_runtime::ProcessFuture;
use catalyst_document_runtime::ProcessRequest;
use catalyst_document_runtime::ProcessResult;
use catalyst_document_runtime::ProcessRunner;
use serde_json::json;
use sha2::Digest;
use sha2::Sha256;

fn sha256(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

fn expected_test_platform() -> &'static str {
    if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "windows-x64"
    } else if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "darwin-arm64"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "darwin-x64"
    } else {
        "unsupported"
    }
}

fn write_runtime(root: &Path) {
    fs::create_dir_all(root.join("node")).unwrap();
    fs::create_dir_all(root.join("pandoc")).unwrap();
    fs::write(root.join("node/node.exe"), b"node-runtime").unwrap();
    fs::write(root.join("pandoc/pandoc.exe"), b"pandoc-runtime").unwrap();
    fs::write(
        root.join("runtime-manifest.json"),
        serde_json::to_vec_pretty(&json!({
            "schema_version": 1,
            "platform": expected_test_platform(),
            "node": {
                "version": "24.14.0",
                "entrypoint": "node/node.exe",
                "sha256": sha256(b"node-runtime")
            },
            "pandoc": {
                "version": "3.10",
                "entrypoint": "pandoc/pandoc.exe",
                "sha256": sha256(b"pandoc-runtime")
            }
        }))
        .unwrap(),
    )
    .unwrap();
}

fn success(stdout: impl Into<Vec<u8>>) -> Result<ProcessResult, DocumentRuntimeError> {
    Ok(ProcessResult {
        success: true,
        stdout: stdout.into(),
        stderr: Vec::new(),
    })
}

fn renderer_failure(stderr: impl Into<Vec<u8>>) -> Result<ProcessResult, DocumentRuntimeError> {
    Ok(ProcessResult {
        success: false,
        stdout: Vec::new(),
        stderr: stderr.into(),
    })
}

fn preflight_results() -> Vec<Result<ProcessResult, DocumentRuntimeError>> {
    vec![
        success(b"v24.14.0\n".to_vec()),
        success(b"pandoc 3.10\n".to_vec()),
    ]
}

fn execution(entrypoint: &Path, working_directory: &Path) -> DocumentExecutionRequest {
    DocumentExecutionRequest {
        entrypoint: entrypoint.to_path_buf(),
        working_directory: working_directory.to_path_buf(),
        arguments: vec![
            OsString::from("--input"),
            OsString::from("report.evidence.md"),
            OsString::from("--output"),
            OsString::from("report.docx"),
            OsString::from("--strict"),
        ],
        timeout: Duration::from_secs(600),
    }
}

#[tokio::test]
async fn readiness_reports_missing_when_runtime_manifest_is_absent() {
    let runtime = tempfile::tempdir().unwrap();
    let service = DocumentRuntimeService::new(runtime.path().to_path_buf());

    assert_eq!(service.readiness().await, DocumentRuntimeReadiness::Missing);
}

#[tokio::test]
async fn supported_targets_do_not_report_runtime_as_unsupported() {
    if expected_test_platform() == "unsupported" {
        return;
    }
    let runtime = tempfile::tempdir().unwrap();
    assert_ne!(
        DocumentRuntimeService::new(runtime.path().to_path_buf())
            .readiness()
            .await,
        DocumentRuntimeReadiness::Unsupported,
    );
}

#[tokio::test]
async fn readiness_reports_ready_after_successful_preflight() {
    let runtime = tempfile::tempdir().unwrap();
    write_runtime(runtime.path());
    let runner = Arc::new(FakeRunner::new(preflight_results()));
    let service = DocumentRuntimeService::with_runner(runtime.path().to_path_buf(), runner.clone());

    assert_eq!(service.readiness().await, DocumentRuntimeReadiness::Ready);
    assert_eq!(
        runner.calls().len(),
        2,
        "readiness only checks the bundled executable versions"
    );
}

#[tokio::test]
async fn preflight_runs_once_and_execution_injects_pandoc_only() {
    let runtime = tempfile::tempdir().unwrap();
    write_runtime(runtime.path());
    let workspace = tempfile::tempdir().unwrap();
    let private = tempfile::tempdir().unwrap();
    let entrypoint = private.path().join("render.js");
    fs::write(&entrypoint, b"private renderer").unwrap();
    let mut results = preflight_results();
    results.push(success(
        serde_json::to_vec(&json!({"status":"success","checks":{}})).unwrap(),
    ));
    results.push(success(
        serde_json::to_vec(&json!({"status":"success","checks":{"second":true}})).unwrap(),
    ));
    let runner = Arc::new(FakeRunner::new(results));
    let service = DocumentRuntimeService::with_runner(runtime.path().to_path_buf(), runner.clone());

    let first = service
        .execute(execution(&entrypoint, workspace.path()))
        .await
        .unwrap();
    let second = service
        .execute(execution(&entrypoint, workspace.path()))
        .await
        .unwrap();

    assert_eq!(first.renderer_result["status"], "success");
    assert_eq!(second.renderer_result["checks"]["second"], true);
    let calls = runner.calls();
    assert_eq!(calls.len(), 4, "two preflight calls plus two renders");
    let render = &calls[2];
    assert_eq!(render.executable, runtime.path().join("node/node.exe"));
    assert_eq!(render.args.first(), Some(&entrypoint.into_os_string()));
    let pandoc_flag = render
        .args
        .iter()
        .position(|argument| argument == "--pandoc")
        .unwrap();
    let expected_pandoc = runtime
        .path()
        .join("pandoc")
        .join("pandoc.exe")
        .to_string_lossy()
        .into_owned();
    let expected_pandoc = if cfg!(windows) {
        expected_pandoc.replace('/', "\\")
    } else {
        expected_pandoc
    };
    assert_eq!(
        render.args[pandoc_flag + 1],
        OsString::from(expected_pandoc)
    );
    assert!(!render.args.iter().any(|argument| argument == "--officecli"));
    assert!(render.env.is_empty());
}

#[cfg(windows)]
#[tokio::test]
async fn normalizes_a_verbatim_disk_entrypoint_before_invoking_node() {
    let runtime = tempfile::tempdir().unwrap();
    write_runtime(runtime.path());
    let workspace = tempfile::tempdir().unwrap();
    let private = tempfile::tempdir().unwrap();
    let entrypoint = private.path().join("render.js");
    fs::write(&entrypoint, b"private renderer").unwrap();
    let verbatim = PathBuf::from(format!(r"\\?\{}", entrypoint.display()));
    assert!(verbatim.is_file());
    let mut results = preflight_results();
    results.push(success(
        serde_json::to_vec(&json!({"status":"success","checks":{}})).unwrap(),
    ));
    let runner = Arc::new(FakeRunner::new(results));
    let service = DocumentRuntimeService::with_runner(runtime.path().to_path_buf(), runner.clone());

    service
        .execute(execution(&verbatim, workspace.path()))
        .await
        .unwrap();

    let calls = runner.calls();
    assert_eq!(calls.len(), 3);
    assert_eq!(calls[2].args.first(), Some(&entrypoint.into_os_string()));
}

#[tokio::test]
async fn retries_preflight_twice_without_caching_a_transient_failure() {
    let runtime = tempfile::tempdir().unwrap();
    write_runtime(runtime.path());
    let workspace = tempfile::tempdir().unwrap();
    let entrypoint = workspace.path().join("render.js");
    fs::write(&entrypoint, b"renderer").unwrap();
    let runner = Arc::new(FakeRunner::new(vec![
        success(b"v99.0.0".to_vec()),
        success(b"v99.0.0".to_vec()),
        success(b"v24.14.0\n".to_vec()),
        success(b"pandoc 3.10\n".to_vec()),
        success(serde_json::to_vec(&json!({"status":"success"})).unwrap()),
    ]));
    let service = DocumentRuntimeService::with_runner(runtime.path().to_path_buf(), runner.clone());

    let error = service
        .execute(execution(&entrypoint, workspace.path()))
        .await
        .unwrap_err();
    assert_eq!(error.code(), DocumentRuntimeCode::NodeRuntimeInvalid);

    let result = service
        .execute(execution(&entrypoint, workspace.path()))
        .await
        .unwrap();
    assert_eq!(result.renderer_result["status"], "success");
    assert_eq!(runner.calls().len(), 5);
}

#[tokio::test]
async fn maps_timeout_and_invalid_json_to_stable_codes() {
    for (renderer_result, expected) in [
        (
            Err(DocumentRuntimeError::from_code(
                DocumentRuntimeCode::DocumentRenderTimeout,
            )),
            DocumentRuntimeCode::DocumentRenderTimeout,
        ),
        (
            success(b"not-json".to_vec()),
            DocumentRuntimeCode::DocumentRenderValidationFailed,
        ),
    ] {
        let runtime = tempfile::tempdir().unwrap();
        write_runtime(runtime.path());
        let workspace = tempfile::tempdir().unwrap();
        let entrypoint = workspace.path().join("render.js");
        fs::write(&entrypoint, b"renderer").unwrap();
        let mut results = preflight_results();
        results.push(renderer_result);
        let runner = Arc::new(FakeRunner::new(results));
        let service = DocumentRuntimeService::with_runner(runtime.path().to_path_buf(), runner);

        let error = service
            .execute(execution(&entrypoint, workspace.path()))
            .await
            .unwrap_err();

        assert_eq!(error.code(), expected);
    }
}

#[tokio::test]
async fn preserves_only_a_valid_structured_renderer_error_code() {
    for (renderer_result, expected_detail, expected_display) in [
        (
            renderer_failure(
                br#"{"status":"failure","errors":[{"code":"DOCX_VALIDATION_FAILED","message":"private path"}]}"#
                    .to_vec(),
            ),
            Some("DOCX_VALIDATION_FAILED"),
            "DOCUMENT_RENDER_FAILED:DOCX_VALIDATION_FAILED",
        ),
        (
            renderer_failure(
                br#"{"status":"failure","errors":[{"code":"TABLE_COLUMN_LIMIT_EXCEEDED","message":"private table contents"}]}"#
                    .to_vec(),
            ),
            Some("TABLE_COLUMN_LIMIT_EXCEEDED"),
            "DOCUMENT_RENDER_FAILED:TABLE_COLUMN_LIMIT_EXCEEDED",
        ),
        (
            renderer_failure(
                br#"{"status":"failure","errors":[{"code":"not safe/path","message":"private path"}]}"#
                    .to_vec(),
            ),
            None,
            "DOCUMENT_RENDER_FAILED",
        ),
    ] {
        let runtime = tempfile::tempdir().unwrap();
        write_runtime(runtime.path());
        let workspace = tempfile::tempdir().unwrap();
        let entrypoint = workspace.path().join("render.js");
        fs::write(&entrypoint, b"renderer").unwrap();
        let mut results = preflight_results();
        results.push(renderer_result);
        let service = DocumentRuntimeService::with_runner(
            runtime.path().to_path_buf(),
            Arc::new(FakeRunner::new(results)),
        );

        let error = service
            .execute(execution(&entrypoint, workspace.path()))
            .await
            .unwrap_err();

        assert_eq!(error.code(), DocumentRuntimeCode::DocumentRenderFailed);
        assert_eq!(error.renderer_code(), expected_detail);
        assert!(error.renderer_message().is_none());
        assert_eq!(error.to_string(), expected_display);
        assert!(!error.to_string().contains("private path"));
    }
}

#[derive(Debug)]
struct FakeRunner {
    calls: Mutex<Vec<ProcessRequest>>,
    results: Mutex<VecDeque<Result<ProcessResult, DocumentRuntimeError>>>,
}

impl FakeRunner {
    fn new(results: Vec<Result<ProcessResult, DocumentRuntimeError>>) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            results: Mutex::new(results.into()),
        }
    }

    fn calls(&self) -> Vec<ProcessRequest> {
        self.calls.lock().unwrap().clone()
    }
}

impl ProcessRunner for FakeRunner {
    fn run<'a>(&'a self, request: ProcessRequest) -> ProcessFuture<'a> {
        self.calls.lock().unwrap().push(request.clone());
        if request
            .args
            .first()
            .is_some_and(|argument| argument == "create")
        {
            let path = PathBuf::from(&request.args[1]);
            fs::write(path, b"fake docx").unwrap();
        }
        let result = self
            .results
            .lock()
            .unwrap()
            .pop_front()
            .expect("fake runner result must exist");
        Box::pin(async move { result })
    }
}

#[allow(dead_code)]
fn assert_process_request_is_send_sync() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<ProcessRequest>();
    assert_send_sync::<BTreeMap<String, String>>();
}
