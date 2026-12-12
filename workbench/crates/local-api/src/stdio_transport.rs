//! stdio JSONL transport for the local API.
//!
//! Full-stdio alignment (mirrors the official Codex desktop wiring): instead of
//! serving HTTP+WS on a loopback TCP port, the core drives the *same* axum
//! `Router` in-process. The Electron main process is the sole broker over this
//! child's stdin/stdout; the renderer talks only to main over IPC.
//!
//! Frame protocol — newline-delimited JSON, one frame per line.
//!
//! Outbound (core → main), tagged by `t`:
//!   - `{"t":"startup","stage":..,"sequence":N,"elapsedMs":N}` (before bootstrap)
//!   - `{"t":"bootstrap","apiVersion":..,"serviceInstanceId":..,"capabilityToken":..,"desktopHostCapabilityToken":..,"diagnosticExportVersion":1}`
//!   - `{"t":"res","id":N,"status":u16,"headers":[[k,v]..],"body":"<base64>"}`
//!   - `{"t":"evt","event":<EventEnvelope>}`
//!   - `{"t":"evtResync","latest":N}`  (mirror of the WS `resyncRequired` message)
//!   - `{"t":"evtSubscribed","id":N,"serviceInstanceId":..,"latest":N}`
//!   - `{"t":"diagnosticExportFinal","exportId":..,"finalSequence":N,"lossSummary":..}`
//!
//! Inbound (main → core), tagged by `t`:
//!   - `{"t":"req","id":N,"method":..,"path":..,"headers":[[k,v]..],"body":"<base64>"|null}`
//!   - `{"t":"sub","id":N,"after":N}`  ((re)start the event stream from a cursor)
//!   - `{"t":"diagnosticExport","exportId":..}` (Main-owned observability cut)
//!   - development feature only: `{"t":"mockAccountControl","id":N,"state":..}`
//!
//! Requests reuse the existing auth middleware unchanged: the broker injects the
//! `authorization: Bearer <capabilityToken>` and `origin` headers per request
//! frame, exactly as the HTTP client does today.

use axum::body::Body;
use axum::http::{Method, Request, StatusCode, Uri};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::future::Future;
use std::io;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::{self, Sender};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc::UnboundedSender};
use tokio::task::JoinSet;
use tower::ServiceExt as _;

use crate::{ApiState, EventJournal, Replay, build_router};

const MAX_ACTIVE_REQUESTS: usize = 128;
const MAX_IN_FLIGHT_REQUEST_MEMORY_BYTES: usize = 256 * 1024 * 1024;
const MAX_REQUEST_BODY_BYTES: usize = 100 * 1024 * 1024;
const MAX_REQUEST_BODY_BASE64_BYTES: usize = MAX_REQUEST_BODY_BYTES.div_ceil(3) * 4;
const MAX_REQUEST_METADATA_BYTES: usize = 1024 * 1024;
const MAX_INBOUND_FRAME_BYTES: usize = MAX_REQUEST_BODY_BASE64_BYTES + MAX_REQUEST_METADATA_BYTES;
const MAX_OUTBOUND_FRAME_BYTES: usize = 512 * 1024 * 1024;
const MAX_RESPONSE_FRAME_OVERHEAD_BYTES: usize = 1024 * 1024;
/// The peer's 512 MiB budget covers the entire JSONL frame, including base64 expansion.
const MAX_RESPONSE_BODY_BYTES: usize =
    ((MAX_OUTBOUND_FRAME_BYTES - MAX_RESPONSE_FRAME_OVERHEAD_BYTES) / 4) * 3;
const MAX_METHOD_BYTES: usize = 32;
const MAX_PATH_BYTES: usize = 64 * 1024;
const MAX_HEADER_COUNT: usize = 128;
const MAX_HEADER_NAME_BYTES: usize = 256;
const MAX_HEADER_VALUE_BYTES: usize = 16 * 1024;
const MAX_HEADER_TOTAL_BYTES: usize = 64 * 1024;
const INBOUND_CHANNEL_CAPACITY: usize = 1;
const OUTBOUND_CHANNEL_CAPACITY: usize = 1;
const STDIO_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const DIAGNOSTIC_SCHEMA_VERSION: u16 = 1;
const DIAGNOSTIC_LOSS_SCHEMA_VERSION: u16 = 1;
const MAX_DIAGNOSTIC_COUNT: u64 = 9_007_199_254_740_991;
const DIAGNOSTIC_CHANNEL_CAPACITY: usize = 128;
const DIAGNOSTIC_OPERATION_HEADER: &str = "x-catalyst-diagnostic-operation-id";

tokio::task_local! {
    static STDIO_DIAGNOSTIC_OPERATION_ID: Option<String>;
}

pub fn current_stdio_diagnostic_operation_id() -> Option<String> {
    STDIO_DIAGNOSTIC_OPERATION_ID
        .try_with(Clone::clone)
        .unwrap_or_default()
}

async fn scope_stdio_diagnostic_operation_id<F>(
    operation_id: Option<String>,
    future: F,
) -> F::Output
where
    F: Future,
{
    STDIO_DIAGNOSTIC_OPERATION_ID
        .scope(operation_id, future)
        .await
}

struct OutboundFrame {
    line: String,
    subscription_generation: Option<u64>,
    completed_request_id: Option<u64>,
    _response_body_slot: Option<OwnedSemaphorePermit>,
}

impl OutboundFrame {
    fn business(line: String) -> Self {
        Self {
            line,
            subscription_generation: None,
            completed_request_id: None,
            _response_body_slot: None,
        }
    }

    fn response(line: String, completed_request_id: Option<u64>) -> Self {
        Self {
            line,
            subscription_generation: None,
            completed_request_id,
            _response_body_slot: None,
        }
    }

    fn buffered_response(
        line: String,
        completed_request_id: u64,
        response_body_slot: OwnedSemaphorePermit,
    ) -> Self {
        Self {
            line,
            subscription_generation: None,
            completed_request_id: Some(completed_request_id),
            _response_body_slot: Some(response_body_slot),
        }
    }

    fn subscription(line: String, generation: u64) -> Self {
        Self {
            line,
            subscription_generation: Some(generation),
            completed_request_id: None,
            _response_body_slot: None,
        }
    }
}

enum ReaderEvent {
    Line(Vec<u8>),
    Eof,
    Oversized,
    Failed,
}

enum BoundedLine {
    Line(Vec<u8>),
    Eof,
    Oversized,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RequestValidationError {
    Invalid,
    TooLarge,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RequestAdmission {
    Admitted,
    Duplicate,
    Overloaded,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StdioDiagnosticOperation {
    LocalApiBootstrap,
    LocalApiSnapshot,
    LocalApiAccountRead,
    LocalApiAccountMutation,
    LocalApiRuntimeRead,
    LocalApiThreadRead,
    LocalApiThreadMutation,
    LocalApiTurnMutation,
    LocalApiInteractionRead,
    LocalApiInteractionMutation,
    LocalApiWorkspaceRead,
    LocalApiWorkspaceMutation,
    LocalApiSettingsRead,
    LocalApiSettingsMutation,
    LocalApiAutomationRead,
    LocalApiAutomationMutation,
    LocalApiIntegrationRead,
    LocalApiIntegrationMutation,
    LocalApiProviderRead,
    LocalApiProviderMutation,
    LocalApiMeetingRead,
    LocalApiMeetingMutation,
    LocalApiPptProRead,
    LocalApiPptProMutation,
    LocalApiSelectedChannelRead,
    LocalApiSelectedChannelMutation,
    LocalApiResearchRead,
    LocalApiResearchMutation,
    LocalApiTransferStationRead,
    LocalApiTransferStationMutation,
    LocalApiDesktopHostRead,
    AgentRuntimeInitialize,
    AgentRuntimeDesktopHandshake,
    AgentRuntimeAccountStatus,
    AgentRuntimeAccountLogin,
    AgentRuntimeAccountRegister,
    AgentRuntimeAccountRecovery,
    AgentRuntimeAccountRedeem,
    AgentRuntimeAccountLogout,
    AgentRuntimeAccountUsage,
    AgentRuntimeProviderList,
    AgentRuntimeScheduleParse,
    AgentRuntimeModelAnalysis,
    AgentRuntimeCredentialList,
    AgentRuntimeCredentialStore,
    AgentRuntimeCredentialRevalidate,
    AgentRuntimeCredentialDelete,
    AgentRuntimeArtifactList,
    AgentRuntimeArtifactContent,
    AgentRuntimeCapabilityCatalog,
    AgentRuntimeCapabilityPrewarm,
    AgentRuntimeThreadList,
    AgentRuntimeThreadStart,
    AgentRuntimeThreadRead,
    AgentRuntimeThreadResume,
    AgentRuntimeThreadMutation,
    AgentRuntimeTurnStart,
    AgentRuntimeTurnSteer,
    AgentRuntimeTurnInterrupt,
    AgentRuntimeProjectList,
    AgentRuntimeProjectMutation,
    AgentRuntimeTaskList,
    AgentRuntimeTaskMutation,
    AgentRuntimePlacementRead,
    AgentRuntimePlacementList,
    AgentRuntimePlacementMutation,
    AgentRuntimeFileList,
    AgentRuntimeFileInvalidationRead,
    AgentRuntimeIntegrationRead,
    AgentRuntimeIntegrationMutation,
    AgentRuntimeUsageSubmit,
    AgentRuntimeWindowsSandboxReadiness,
    AgentRuntimeWindowsSandboxSetup,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StdioDiagnosticResult {
    Ok,
    Closed,
    Protocol,
    Timeout,
    Overloaded,
    Remote,
    Unavailable,
    InvalidRequest,
    Unauthorized,
    Forbidden,
    NotFound,
    Conflict,
    InternalError,
    CallerDetached,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StdioRuntimeDiagnosticPhase {
    Started,
    Terminal,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(
    tag = "component",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum StdioDiagnosticEvent {
    AgentRuntime {
        phase: StdioRuntimeDiagnosticPhase,
        sequence: u64,
        runtime_request_id: i64,
        parent_operation_id: Option<String>,
        operation: StdioDiagnosticOperation,
        #[serde(skip_serializing_if = "Option::is_none")]
        result: Option<StdioDiagnosticResult>,
        #[serde(skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
    LocalBackend {
        operation_id: String,
        operation: StdioDiagnosticOperation,
        result: StdioDiagnosticResult,
        duration_ms: u64,
    },
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticQueueLoss {
    pub accepted: u64,
    pub forwarded: u64,
    pub dropped: u64,
    pub rejected: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StdioDiagnosticRelayEvent {
    event: Option<StdioDiagnosticEvent>,
    // These cumulative snapshots are evidence-loss lower bounds for the current service attempt.
    // They do not identify a Runtime request and must never be interpreted as a Local API child span.
    runtime_observer: Option<DiagnosticQueueLoss>,
    runtime_relay: Option<DiagnosticQueueLoss>,
    export_cut: Option<StdioDiagnosticExportCut>,
    stdio_export_loss: Option<DiagnosticQueueLoss>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct StdioDiagnosticExportCut {
    export_id: String,
    final_sequence: u64,
}

#[derive(Default)]
struct DiagnosticLossCounters {
    state: Mutex<DiagnosticQueueLoss>,
}

impl StdioDiagnosticEvent {
    pub fn agent_runtime_started(
        sequence: u64,
        runtime_request_id: i64,
        parent_operation_id: Option<String>,
        operation: StdioDiagnosticOperation,
    ) -> Self {
        Self::AgentRuntime {
            phase: StdioRuntimeDiagnosticPhase::Started,
            sequence,
            runtime_request_id,
            parent_operation_id,
            operation,
            result: None,
            duration_ms: None,
        }
    }

    pub fn agent_runtime_terminal(
        sequence: u64,
        runtime_request_id: i64,
        parent_operation_id: Option<String>,
        operation: StdioDiagnosticOperation,
        result: StdioDiagnosticResult,
        duration_ms: u64,
    ) -> Self {
        Self::AgentRuntime {
            phase: StdioRuntimeDiagnosticPhase::Terminal,
            sequence,
            runtime_request_id,
            parent_operation_id,
            operation,
            result: Some(result),
            duration_ms: Some(duration_ms),
        }
    }

    fn local_backend(
        operation_id: String,
        operation: StdioDiagnosticOperation,
        result: StdioDiagnosticResult,
        duration_ms: u64,
    ) -> Self {
        Self::LocalBackend {
            operation_id,
            operation,
            result,
            duration_ms,
        }
    }
}

impl StdioDiagnosticRelayEvent {
    pub fn agent_runtime(
        event: StdioDiagnosticEvent,
        runtime_observer: DiagnosticQueueLoss,
        runtime_relay: DiagnosticQueueLoss,
    ) -> Self {
        Self {
            event: Some(event),
            runtime_observer: Some(runtime_observer),
            runtime_relay: Some(runtime_relay),
            export_cut: None,
            stdio_export_loss: None,
        }
    }

    fn local_backend(event: StdioDiagnosticEvent) -> Self {
        Self {
            event: Some(event),
            runtime_observer: None,
            runtime_relay: None,
            export_cut: None,
            stdio_export_loss: None,
        }
    }

    pub fn export_cut(
        export_id: String,
        final_sequence: u64,
        runtime_observer: DiagnosticQueueLoss,
        runtime_relay: DiagnosticQueueLoss,
    ) -> Self {
        Self {
            event: None,
            runtime_observer: Some(runtime_observer),
            runtime_relay: Some(runtime_relay),
            export_cut: Some(StdioDiagnosticExportCut {
                export_id,
                final_sequence,
            }),
            stdio_export_loss: None,
        }
    }

    pub fn event(&self) -> &StdioDiagnosticEvent {
        self.event
            .as_ref()
            .expect("relay event contains a diagnostic")
    }

    pub fn runtime_observer_loss(&self) -> Option<DiagnosticQueueLoss> {
        self.runtime_observer
    }

    pub fn runtime_relay_loss(&self) -> Option<DiagnosticQueueLoss> {
        self.runtime_relay
    }

    pub fn export_cut_identity(&self) -> Option<(&str, u64)> {
        self.export_cut
            .as_ref()
            .map(|cut| (cut.export_id.as_str(), cut.final_sequence))
    }
}

impl DiagnosticLossCounters {
    fn snapshot(&self) -> DiagnosticQueueLoss {
        *self.state.lock().unwrap_or_else(|error| error.into_inner())
    }
}

/// Bootstrap advertised after startup progress frames. No TCP address in stdio mode.
pub struct StdioBootstrap {
    pub api_version: String,
    pub service_instance_id: String,
    pub capability_token: String,
    pub desktop_host_capability_token: String,
}

#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
enum InFrame {
    Req {
        id: u64,
        method: String,
        path: String,
        #[serde(default)]
        headers: Vec<(String, String)>,
        #[serde(default)]
        body: Option<String>,
    },
    Sub {
        id: u64,
        #[serde(default)]
        after: u64,
    },
    DiagnosticExport {
        #[serde(rename = "exportId")]
        export_id: String,
    },
    #[cfg(feature = "mock-product-account")]
    MockAccountControl {
        id: u64,
        state: crate::MockProductAccountState,
    },
}

/// Serve the local API over stdin/stdout until stdin reaches EOF (the broker
/// closed the pipe, i.e. the desktop shell is gone).
pub async fn serve_stdio(
    state: ApiState,
    bootstrap: StdioBootstrap,
    diagnostics: Option<mpsc::Receiver<StdioDiagnosticRelayEvent>>,
    runtime_diagnostic_export: Option<mpsc::Sender<String>>,
) -> std::io::Result<()> {
    serve_stdio_with_io(
        state,
        bootstrap,
        diagnostics,
        runtime_diagnostic_export,
        tokio::io::stdin(),
        tokio::io::stdout(),
    )
    .await
}

async fn serve_stdio_with_io<R, W>(
    state: ApiState,
    bootstrap: StdioBootstrap,
    diagnostics: Option<mpsc::Receiver<StdioDiagnosticRelayEvent>>,
    runtime_diagnostic_export: Option<mpsc::Sender<String>>,
    input: R,
    output: W,
) -> io::Result<()>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let router = build_router(state.clone());
    let journal = state.event_journal();
    let service_instance_id = bootstrap.service_instance_id.clone();

    let (out_tx, out_rx) = mpsc::channel::<OutboundFrame>(OUTBOUND_CHANNEL_CAPACITY);
    let (diagnostic_tx, diagnostic_rx) =
        mpsc::channel::<StdioDiagnosticRelayEvent>(DIAGNOSTIC_CHANNEL_CAPACITY);
    let diagnostic_loss = Arc::new(DiagnosticLossCounters::default());
    let (reader_tx, mut reader_rx) = mpsc::channel(INBOUND_CHANNEL_CAPACITY);
    let (request_written_tx, mut request_written_rx) = mpsc::unbounded_channel();
    let subscription_generation = Arc::new(AtomicU64::new(0));
    let response_body_slot = Arc::new(Semaphore::new(1));
    let request_memory_budget = Arc::new(Semaphore::new(MAX_IN_FLIGHT_REQUEST_MEMORY_BYTES));

    let writer_service_instance_id = service_instance_id.clone();
    let writer_generation = subscription_generation.clone();
    let mut writer = tokio::spawn(write_output(
        output,
        out_rx,
        diagnostic_rx,
        writer_service_instance_id,
        writer_generation,
        request_written_tx,
        diagnostic_loss.clone(),
    ));
    let reader = tokio::spawn(read_input(input, reader_tx));

    // Startup progress frames may already have been written by Local Backend initialization.
    let bootstrap_frame = serde_json::json!({
        "t": "bootstrap",
        "apiVersion": bootstrap.api_version,
        "serviceInstanceId": bootstrap.service_instance_id,
        "capabilityToken": bootstrap.capability_token,
        "desktopHostCapabilityToken": bootstrap.desktop_host_capability_token,
        "diagnosticExportVersion": 1,
    });
    let mut terminal_error = out_tx
        .send(OutboundFrame::business(bootstrap_frame.to_string()))
        .await
        .err()
        .map(|_| transport_closed());

    // Runtime observations may be buffered while the Agent Runtime handshakes, but bootstrap always
    // enters the writer first. Forwarding is non-blocking: a full or closed diagnostic queue costs
    // evidence only and never feeds back into the Runtime request.
    let runtime_diagnostic_task = diagnostics.map(|mut diagnostics| {
        let diagnostic_tx = diagnostic_tx.clone();
        let diagnostic_loss = diagnostic_loss.clone();
        tokio::spawn(async move {
            while let Some(mut event) = diagnostics.recv().await {
                if event.export_cut.is_some() {
                    event.stdio_export_loss = Some(diagnostic_loss.snapshot());
                    if diagnostic_tx.send(event).await.is_err() {
                        break;
                    }
                } else if !try_send_diagnostic(&diagnostic_tx, &diagnostic_loss, event) {
                    break;
                }
            }
        })
    });

    // Managed mode: the desktop shell owns this process through stdin. Keep a
    // Ctrl+C listener installed so Windows' default handler does not terminate
    // us on console-group broadcasts; only stdin EOF shuts the core down.
    let ctrl_c_task = tokio::spawn(async {
        loop {
            if tokio::signal::ctrl_c().await.is_err() {
                return;
            }
            eprintln!("ignoring console ctrl_c broadcast");
        }
    });

    let mut event_task: Option<tokio::task::JoinHandle<()>> = None;
    let mut requests = JoinSet::new();
    let mut pending_request_ids = HashSet::new();
    let mut executing_request_ids = HashSet::new();
    let mut writer_finished = false;
    let mut request_completion_open = true;
    while terminal_error.is_none() {
        tokio::select! {
            writer_result = &mut writer => {
                writer_finished = true;
                eprintln!("stdio_transport_closed");
                terminal_error = Some(match writer_result {
                    Ok(Err(_)) | Ok(Ok(())) => transport_closed(),
                    Err(_) => transport_internal_error(),
                });
                break;
            }
            reader_event = reader_rx.recv() => {
                let Some(reader_event) = reader_event else {
                    eprintln!("stdio_transport_input_failed");
                    terminal_error = Some(transport_input_failed());
                    break;
                };
                let line = match reader_event {
                    ReaderEvent::Line(line) => line,
                    ReaderEvent::Eof => {
                        eprintln!("shutdown trigger: stdin_eof");
                        break;
                    }
                    ReaderEvent::Oversized => {
                        eprintln!("stdio_transport_frame_too_large");
                        terminal_error = Some(transport_frame_too_large());
                        break;
                    }
                    ReaderEvent::Failed => {
                        eprintln!("stdio_transport_input_failed");
                        terminal_error = Some(transport_input_failed());
                        break;
                    }
                };
                if line.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                let frame: InFrame = match serde_json::from_slice(&line) {
                    Ok(frame) => frame,
                    Err(_) => {
                        eprintln!("stdio_transport_protocol_invalid");
                        terminal_error = Some(transport_protocol_invalid());
                        break;
                    }
                };
                match frame {
                    InFrame::Req { id, method, path, headers, body } => {
                        if id == 0 {
                            eprintln!("stdio_transport_request_id_invalid");
                            terminal_error = Some(transport_protocol_invalid());
                            break;
                        }
                        match admit_request(
                            &mut pending_request_ids,
                            id,
                            executing_request_ids.len(),
                            MAX_ACTIVE_REQUESTS,
                        ) {
                            RequestAdmission::Duplicate => {
                                eprintln!("stdio_transport_request_id_in_use");
                                terminal_error = Some(transport_protocol_invalid());
                                break;
                            }
                            RequestAdmission::Overloaded => {
                                if !send_stable_error_response(
                                    &out_tx,
                                    id,
                                    429,
                                    "stdio_request_overloaded",
                                    "The Local Backend transport is at capacity.",
                                    Some(id),
                                ).await {
                                    terminal_error = Some(transport_closed());
                                    break;
                                }
                                continue;
                            }
                            RequestAdmission::Admitted => {}
                        }
                        if let Err(error) = validate_request(&method, &path, &headers, body.as_deref()) {
                            let sent = match error {
                                RequestValidationError::Invalid => send_stable_error_response(
                                    &out_tx,
                                    id,
                                    400,
                                    "stdio_request_invalid",
                                    "The Local Backend transport request is invalid.",
                                    Some(id),
                                ).await,
                                RequestValidationError::TooLarge => send_stable_error_response(
                                    &out_tx,
                                    id,
                                    413,
                                    "stdio_request_too_large",
                                    "The Local Backend transport request is too large.",
                                    Some(id),
                                ).await,
                            };
                            if !sent {
                                terminal_error = Some(transport_closed());
                                break;
                            }
                            continue;
                        }
                        let request_memory_permit = match request_memory_cost(body.as_deref()) {
                            0 => None,
                            cost => match request_memory_budget
                                .clone()
                                .try_acquire_many_owned(cost.try_into().unwrap_or(u32::MAX))
                            {
                                Ok(permit) => Some(permit),
                                Err(_) => {
                                    if !send_stable_error_response(
                                        &out_tx,
                                        id,
                                        429,
                                        "stdio_request_overloaded",
                                        "The Local Backend transport is at capacity.",
                                        Some(id),
                                    ).await {
                                        terminal_error = Some(transport_closed());
                                        break;
                                    }
                                    continue;
                                }
                            },
                        };
                        executing_request_ids.insert(id);
                        let router = router.clone();
                        let out_tx = out_tx.clone();
                        let diagnostic_tx = diagnostic_tx.clone();
                        let diagnostic_loss = diagnostic_loss.clone();
                        let response_body_slot = response_body_slot.clone();
                        requests.spawn(async move {
                            let _request_memory_permit = request_memory_permit;
                            handle_request(
                                router,
                                &out_tx,
                                &diagnostic_tx,
                                &diagnostic_loss,
                                &response_body_slot,
                                id,
                                method,
                                path,
                                headers,
                                body,
                            )
                            .await;
                            id
                        });
                    }
                    InFrame::Sub { id, after } => {
                        if id == 0 {
                            eprintln!("stdio_transport_subscription_id_invalid");
                            terminal_error = Some(transport_protocol_invalid());
                            break;
                        }
                        let generation = subscription_generation
                            .fetch_add(1, Ordering::AcqRel)
                            .wrapping_add(1);
                        if let Some(handle) = event_task.take() {
                            handle.abort();
                        }
                        let journal = journal.clone();
                        let out_tx = out_tx.clone();
                        let service_instance_id = service_instance_id.clone();
                        event_task = Some(tokio::spawn(async move {
                            stream_events(
                                journal,
                                out_tx,
                                id,
                                &service_instance_id,
                                after,
                                generation,
                            )
                            .await;
                        }));
                    }
                    InFrame::DiagnosticExport { export_id } => {
                        if !valid_diagnostic_operation_id(&export_id) {
                            eprintln!("stdio_transport_diagnostic_export_id_invalid");
                            terminal_error = Some(transport_protocol_invalid());
                            break;
                        }
                        let Some(exporter) = runtime_diagnostic_export.as_ref() else {
                            continue;
                        };
                        if exporter.send(export_id).await.is_err() {
                            continue;
                        }
                    }
                    #[cfg(feature = "mock-product-account")]
                    InFrame::MockAccountControl { id, state: next } => {
                        if id == 0 {
                            eprintln!("stdio_transport_mock_control_id_invalid");
                            terminal_error = Some(transport_protocol_invalid());
                            break;
                        }
                        let result = match state.mock_product_account_control() {
                            Some(control) => control.transition(next).await,
                            None => Err(crate::ApiCommandError::stable(
                                403,
                                "mock_product_account_disabled",
                                "Mock Product Account control is disabled.",
                                None,
                            )),
                        };
                        let frame = match result {
                            Ok(transition) => {
                                transition.apply(&state);
                                serde_json::json!({
                                    "t": "mockAccountResult",
                                    "id": id,
                                    "ok": true,
                                })
                            }
                            Err(error) => serde_json::json!({
                                "t": "mockAccountResult",
                                "id": id,
                                "ok": false,
                                "code": error.code,
                            }),
                        };
                        if out_tx.send(OutboundFrame::business(frame.to_string())).await.is_err() {
                            terminal_error = Some(transport_closed());
                            break;
                        }
                    }
                }
            }
            completed = request_written_rx.recv(), if request_completion_open => {
                match completed {
                    Some(id) => {
                        pending_request_ids.remove(&id);
                        executing_request_ids.remove(&id);
                    }
                    None => request_completion_open = false,
                }
            }
            completed = requests.join_next(), if !requests.is_empty() => {
                if completed.is_some_and(|result| result.is_err()) {
                    eprintln!("stdio_transport_request_task_failed");
                    terminal_error = Some(transport_internal_error());
                    break;
                }
            }
        }
    }

    subscription_generation.fetch_add(1, Ordering::AcqRel);
    if let Some(handle) = event_task.take() {
        abort_and_join_task(handle).await;
    }
    if let Some(handle) = runtime_diagnostic_task {
        abort_and_join_task(handle).await;
    }
    abort_and_join_task(ctrl_c_task).await;
    abort_and_join_task(reader).await;
    abort_and_join_all(&mut requests).await;
    drop(diagnostic_tx);
    drop(out_tx);
    if !writer_finished {
        abort_and_join_task(writer).await;
    }
    match terminal_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

async fn abort_and_join_task<T>(task: tokio::task::JoinHandle<T>) {
    task.abort();
    let _ = task.await;
}

async fn abort_and_join_all<T: 'static>(tasks: &mut JoinSet<T>) {
    tasks.abort_all();
    while tasks.join_next().await.is_some() {}
}

async fn read_input<R>(input: R, sender: Sender<ReaderEvent>)
where
    R: AsyncRead + Unpin,
{
    let mut reader = BufReader::new(input);
    loop {
        let event = match read_bounded_line(&mut reader, MAX_INBOUND_FRAME_BYTES).await {
            Ok(BoundedLine::Line(line)) => ReaderEvent::Line(line),
            Ok(BoundedLine::Eof) => ReaderEvent::Eof,
            Ok(BoundedLine::Oversized) => ReaderEvent::Oversized,
            Err(_) => ReaderEvent::Failed,
        };
        let terminal = !matches!(event, ReaderEvent::Line(_));
        if sender.send(event).await.is_err() || terminal {
            return;
        }
    }
}

async fn read_bounded_line<R>(reader: &mut R, maximum_bytes: usize) -> io::Result<BoundedLine>
where
    R: AsyncBufRead + Unpin,
{
    let mut line = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return if line.is_empty() {
                Ok(BoundedLine::Eof)
            } else {
                Ok(BoundedLine::Line(line))
            };
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let consumed = newline.map_or(available.len(), |index| index + 1);
        let content_bytes = consumed.saturating_sub(usize::from(newline.is_some()));
        if line.len().saturating_add(content_bytes) > maximum_bytes {
            return Ok(BoundedLine::Oversized);
        }
        line.extend_from_slice(&available[..consumed]);
        reader.consume(consumed);
        if newline.is_some() {
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(BoundedLine::Line(line));
        }
    }
}

async fn write_output<W>(
    mut output: W,
    mut out_rx: mpsc::Receiver<OutboundFrame>,
    mut diagnostic_rx: mpsc::Receiver<StdioDiagnosticRelayEvent>,
    service_instance_id: String,
    subscription_generation: Arc<AtomicU64>,
    request_written_tx: UnboundedSender<u64>,
    diagnostic_loss: Arc<DiagnosticLossCounters>,
) -> io::Result<()>
where
    W: AsyncWrite + Unpin,
{
    let mut diagnostics_open = true;
    loop {
        let frame = tokio::select! {
            biased;
            frame = out_rx.recv() => match frame {
                Some(frame) => frame,
                None => break,
            },
            event = diagnostic_rx.recv(), if diagnostics_open => match event {
                Some(event) => {
                    let stdio_loss = diagnostic_loss.snapshot();
                    let line = match event.export_cut.as_ref() {
                        Some(export) => diagnostic_export_final_frame(
                            &service_instance_id,
                            export,
                            event.runtime_observer.expect("export cut has observer loss"),
                            event.runtime_relay.expect("export cut has relay loss"),
                            event
                                .stdio_export_loss
                                .expect("export cut has frozen stdio loss"),
                        ),
                        None => diagnostic_frame(&service_instance_id, event, stdio_loss),
                    };
                    OutboundFrame::business(line)
                },
                None => {
                    diagnostics_open = false;
                    continue;
                }
            },
        };
        if frame
            .subscription_generation
            .is_some_and(|generation| generation != subscription_generation.load(Ordering::Acquire))
        {
            continue;
        }
        if frame.line.len() > MAX_OUTBOUND_FRAME_BYTES {
            return Err(transport_frame_too_large());
        }
        write_frame(&mut output, frame.line.as_bytes(), STDIO_WRITE_TIMEOUT).await?;
        if let Some(id) = frame.completed_request_id {
            let _ = request_written_tx.send(id);
        }
    }
    Ok(())
}

async fn write_frame<W>(output: &mut W, line: &[u8], timeout: Duration) -> io::Result<()>
where
    W: AsyncWrite + Unpin,
{
    tokio::time::timeout(timeout, async {
        output.write_all(line).await?;
        output.write_all(b"\n").await?;
        output.flush().await
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "stdio transport write timed out"))?
}

fn validate_request(
    method: &str,
    path: &str,
    headers: &[(String, String)],
    body: Option<&str>,
) -> Result<(), RequestValidationError> {
    validate_request_lengths(method, path, headers, body.map(str::len))
}

fn validate_request_lengths(
    method: &str,
    path: &str,
    headers: &[(String, String)],
    body_bytes: Option<usize>,
) -> Result<(), RequestValidationError> {
    if method.is_empty()
        || method.len() > MAX_METHOD_BYTES
        || path.is_empty()
        || path.len() > MAX_PATH_BYTES
        || headers.len() > MAX_HEADER_COUNT
    {
        return Err(RequestValidationError::Invalid);
    }
    let mut header_bytes = 0_usize;
    for (name, value) in headers {
        if name.is_empty()
            || name.len() > MAX_HEADER_NAME_BYTES
            || value.len() > MAX_HEADER_VALUE_BYTES
        {
            return Err(RequestValidationError::Invalid);
        }
        header_bytes = header_bytes
            .saturating_add(name.len())
            .saturating_add(value.len());
        if header_bytes > MAX_HEADER_TOTAL_BYTES {
            return Err(RequestValidationError::Invalid);
        }
    }
    if body_bytes.is_some_and(|encoded| encoded > MAX_REQUEST_BODY_BASE64_BYTES) {
        return Err(RequestValidationError::TooLarge);
    }
    Ok(())
}

fn admit_request(
    pending: &mut HashSet<u64>,
    id: u64,
    executing: usize,
    maximum: usize,
) -> RequestAdmission {
    if !pending.insert(id) {
        RequestAdmission::Duplicate
    } else if executing >= maximum {
        RequestAdmission::Overloaded
    } else {
        RequestAdmission::Admitted
    }
}

fn request_memory_cost(body: Option<&str>) -> usize {
    body.map_or(0, |encoded| {
        encoded
            .len()
            .saturating_add(encoded.len().saturating_div(4).saturating_mul(3))
    })
}

async fn send_stable_error_response(
    out_tx: &Sender<OutboundFrame>,
    id: u64,
    status: u16,
    code: &'static str,
    message: &'static str,
    completed_request_id: Option<u64>,
) -> bool {
    eprintln!("{code}");
    let _ = message;
    let frame = serde_json::json!({
        "t": "res",
        "id": id,
        "status": status,
        "headers": [],
        "body": "",
    });
    out_tx
        .send(OutboundFrame::response(
            frame.to_string(),
            completed_request_id,
        ))
        .await
        .is_ok()
}

fn transport_closed() -> io::Error {
    io::Error::new(io::ErrorKind::BrokenPipe, "stdio transport closed")
}

fn transport_input_failed() -> io::Error {
    io::Error::new(io::ErrorKind::BrokenPipe, "stdio transport input failed")
}

fn transport_frame_too_large() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "stdio transport frame is too large",
    )
}

fn transport_protocol_invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "stdio transport protocol is invalid",
    )
}

fn transport_internal_error() -> io::Error {
    io::Error::other("stdio transport task failed")
}

#[allow(clippy::too_many_arguments)]
async fn handle_request(
    router: axum::Router,
    out_tx: &Sender<OutboundFrame>,
    diagnostic_tx: &mpsc::Sender<StdioDiagnosticRelayEvent>,
    diagnostic_loss: &DiagnosticLossCounters,
    response_body_slot: &Arc<Semaphore>,
    id: u64,
    method: String,
    path: String,
    mut headers: Vec<(String, String)>,
    body: Option<String>,
) {
    let diagnostic = start_local_api_diagnostic(&method, &path, &mut headers);
    let body_bytes = match body {
        Some(encoded) => match base64::engine::general_purpose::STANDARD.decode(encoded) {
            Ok(bytes) if bytes.len() <= MAX_REQUEST_BODY_BYTES => bytes,
            Ok(_) => {
                send_stable_error_response(
                    out_tx,
                    id,
                    413,
                    "stdio_request_too_large",
                    "The Local Backend transport request is too large.",
                    Some(id),
                )
                .await;
                finish_local_api_diagnostic(
                    diagnostic_tx,
                    diagnostic_loss,
                    diagnostic,
                    StatusCode::PAYLOAD_TOO_LARGE,
                );
                return;
            }
            Err(_) => {
                send_stable_error_response(
                    out_tx,
                    id,
                    400,
                    "stdio_request_invalid",
                    "The Local Backend transport request is invalid.",
                    Some(id),
                )
                .await;
                finish_local_api_diagnostic(
                    diagnostic_tx,
                    diagnostic_loss,
                    diagnostic,
                    StatusCode::BAD_REQUEST,
                );
                return;
            }
        },
        None => Vec::new(),
    };

    let mut builder = Request::builder()
        .method(method.as_str())
        .uri(path.as_str());
    for (name, value) in &headers {
        builder = builder.header(name, value);
    }
    let request = match builder.body(Body::from(body_bytes)) {
        Ok(request) => request,
        Err(_) => {
            send_stable_error_response(
                out_tx,
                id,
                400,
                "stdio_request_invalid",
                "The Local Backend transport request is invalid.",
                Some(id),
            )
            .await;
            finish_local_api_diagnostic(
                diagnostic_tx,
                diagnostic_loss,
                diagnostic,
                StatusCode::BAD_REQUEST,
            );
            return;
        }
    };

    // axum's Router Service is infallible.
    let parent_operation_id = diagnostic
        .as_ref()
        .map(|diagnostic| diagnostic.operation_id.clone());
    let response =
        match scope_stdio_diagnostic_operation_id(parent_operation_id, router.oneshot(request))
            .await
        {
            Ok(response) => response,
            Err(_) => {
                send_stable_error_response(
                    out_tx,
                    id,
                    500,
                    "stdio_response_failed",
                    "The Local Backend transport could not produce a response.",
                    Some(id),
                )
                .await;
                finish_local_api_diagnostic(
                    diagnostic_tx,
                    diagnostic_loss,
                    diagnostic,
                    StatusCode::INTERNAL_SERVER_ERROR,
                );
                return;
            }
        };
    let (parts, body) = response.into_parts();
    let response_body_slot = match response_body_slot.clone().acquire_owned().await {
        Ok(permit) => permit,
        Err(_) => return,
    };
    let response_status = parts.status;
    let frame = match encode_response_frame(
        id,
        parts,
        body,
        MAX_RESPONSE_BODY_BYTES,
        MAX_OUTBOUND_FRAME_BYTES,
    )
    .await
    {
        Ok(frame) => frame,
        Err(ResponseEncodingError::TooLarge) => {
            send_stable_error_response(
                out_tx,
                id,
                502,
                "stdio_response_too_large",
                "The Local Backend response is too large for this transport.",
                Some(id),
            )
            .await;
            finish_local_api_diagnostic(
                diagnostic_tx,
                diagnostic_loss,
                diagnostic,
                StatusCode::BAD_GATEWAY,
            );
            return;
        }
        Err(ResponseEncodingError::Invalid) => {
            send_stable_error_response(
                out_tx,
                id,
                502,
                "stdio_response_invalid",
                "The Local Backend response is invalid for this transport.",
                Some(id),
            )
            .await;
            finish_local_api_diagnostic(
                diagnostic_tx,
                diagnostic_loss,
                diagnostic,
                StatusCode::BAD_GATEWAY,
            );
            return;
        }
    };
    let _ = out_tx
        .send(OutboundFrame::buffered_response(
            frame,
            id,
            response_body_slot,
        ))
        .await;
    finish_local_api_diagnostic(diagnostic_tx, diagnostic_loss, diagnostic, response_status);
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum ResponseEncodingError {
    TooLarge,
    Invalid,
}

async fn encode_response_frame(
    id: u64,
    parts: axum::http::response::Parts,
    body: Body,
    maximum_body_bytes: usize,
    maximum_frame_bytes: usize,
) -> Result<String, ResponseEncodingError> {
    let bytes = axum::body::to_bytes(body, maximum_body_bytes)
        .await
        .map_err(|_| ResponseEncodingError::TooLarge)?;
    let response_headers =
        bounded_response_headers(&parts.headers).ok_or(ResponseEncodingError::Invalid)?;
    let frame = serde_json::json!({
        "t": "res",
        "id": id,
        "status": parts.status.as_u16(),
        "headers": response_headers,
        "body": base64::engine::general_purpose::STANDARD.encode(&bytes),
    })
    .to_string();
    if frame.len() > maximum_frame_bytes {
        return Err(ResponseEncodingError::TooLarge);
    }
    Ok(frame)
}

fn bounded_response_headers(headers: &axum::http::HeaderMap) -> Option<Vec<(String, String)>> {
    if headers.len() > MAX_HEADER_COUNT {
        return None;
    }
    let mut total = 0_usize;
    let mut response_headers = Vec::with_capacity(headers.len());
    for (name, value) in headers {
        let value = value.to_str().ok()?;
        if name.as_str().len() > MAX_HEADER_NAME_BYTES || value.len() > MAX_HEADER_VALUE_BYTES {
            return None;
        }
        total = total
            .saturating_add(name.as_str().len())
            .saturating_add(value.len());
        if total > MAX_HEADER_TOTAL_BYTES {
            return None;
        }
        response_headers.push((name.as_str().to_owned(), value.to_owned()));
    }
    Some(response_headers)
}

struct PendingLocalApiDiagnostic {
    operation_id: String,
    operation: StdioDiagnosticOperation,
    started: Instant,
}

fn start_local_api_diagnostic(
    method: &str,
    path: &str,
    headers: &mut Vec<(String, String)>,
) -> Option<PendingLocalApiDiagnostic> {
    let mut submitted_ids = Vec::new();
    headers.retain(|(name, value)| {
        if name.eq_ignore_ascii_case(DIAGNOSTIC_OPERATION_HEADER) {
            submitted_ids.push(value.clone());
            false
        } else {
            true
        }
    });
    let [operation_id] = submitted_ids.as_slice() else {
        return None;
    };
    if !valid_diagnostic_operation_id(operation_id) {
        return None;
    }
    let operation = classify_local_api_operation(method, path)?;
    Some(PendingLocalApiDiagnostic {
        operation_id: operation_id.clone(),
        operation,
        started: Instant::now(),
    })
}

fn finish_local_api_diagnostic(
    diagnostic_tx: &mpsc::Sender<StdioDiagnosticRelayEvent>,
    diagnostic_loss: &DiagnosticLossCounters,
    diagnostic: Option<PendingLocalApiDiagnostic>,
    status: StatusCode,
) {
    let Some(diagnostic) = diagnostic else {
        return;
    };
    let event = StdioDiagnosticEvent::local_backend(
        diagnostic.operation_id,
        diagnostic.operation,
        diagnostic_result_for_status(status),
        diagnostic
            .started
            .elapsed()
            .as_millis()
            .try_into()
            .unwrap_or(u64::MAX),
    );
    let _ = try_send_diagnostic(
        diagnostic_tx,
        diagnostic_loss,
        StdioDiagnosticRelayEvent::local_backend(event),
    );
}

fn try_send_diagnostic(
    sender: &mpsc::Sender<StdioDiagnosticRelayEvent>,
    loss: &DiagnosticLossCounters,
    event: StdioDiagnosticRelayEvent,
) -> bool {
    let mut counters = loss.state.lock().unwrap_or_else(|error| error.into_inner());
    let count = counters.accepted < MAX_DIAGNOSTIC_COUNT;
    match sender.try_reserve() {
        Ok(permit) => {
            if count {
                counters.accepted += 1;
                counters.forwarded += 1;
            }
            permit.send(event);
            true
        }
        Err(mpsc::error::TrySendError::Full(())) => {
            if count {
                counters.accepted += 1;
                counters.dropped += 1;
            }
            true
        }
        Err(mpsc::error::TrySendError::Closed(())) => {
            if count {
                counters.accepted += 1;
                counters.rejected += 1;
            }
            false
        }
    }
}

fn diagnostic_frame(
    service_instance_id: &str,
    event: StdioDiagnosticRelayEvent,
    stdio_diagnostic: DiagnosticQueueLoss,
) -> String {
    // Piggyback on an already-admitted typed diagnostic instead of enqueueing a second loss event
    // into the same bounded channel. If this frame is lost, Main must retain lower-bound semantics.
    serde_json::json!({
        "t": "diagnostic",
        "schemaVersion": DIAGNOSTIC_SCHEMA_VERSION,
        "serviceInstanceId": service_instance_id,
        "event": event.event.expect("relay event contains a diagnostic"),
        "lossSummary": {
            "schemaVersion": DIAGNOSTIC_LOSS_SCHEMA_VERSION,
            "runtimeObserver": event.runtime_observer,
            "runtimeRelay": event.runtime_relay,
            "stdioDiagnostic": stdio_diagnostic,
        },
    })
    .to_string()
}

fn diagnostic_export_final_frame(
    service_instance_id: &str,
    export: &StdioDiagnosticExportCut,
    runtime_observer: DiagnosticQueueLoss,
    runtime_relay: DiagnosticQueueLoss,
    stdio_diagnostic: DiagnosticQueueLoss,
) -> String {
    serde_json::json!({
        "t": "diagnosticExportFinal",
        "schemaVersion": DIAGNOSTIC_SCHEMA_VERSION,
        "serviceInstanceId": service_instance_id,
        "exportId": export.export_id,
        "finalSequence": export.final_sequence,
        "lossSummary": {
            "schemaVersion": DIAGNOSTIC_LOSS_SCHEMA_VERSION,
            "runtimeObserver": runtime_observer,
            "runtimeRelay": runtime_relay,
            "stdioDiagnostic": stdio_diagnostic,
        },
    })
    .to_string()
}

fn valid_diagnostic_operation_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => matches!(byte.to_ascii_lowercase(), b'8' | b'9' | b'a' | b'b'),
            _ => byte.is_ascii_hexdigit(),
        })
}

fn classify_local_api_operation(method: &str, raw_uri: &str) -> Option<StdioDiagnosticOperation> {
    let method = Method::from_bytes(method.as_bytes()).ok()?;
    let uri: Uri = raw_uri.parse().ok()?;
    let path = uri.path();
    let read = method == Method::GET || method == Method::HEAD;
    Some(match path {
        "/v1/bootstrap" => StdioDiagnosticOperation::LocalApiBootstrap,
        "/v1/snapshot" => StdioDiagnosticOperation::LocalApiSnapshot,
        "/v1/events" | "/v1/capabilities" | "/v1/launchers" => {
            StdioDiagnosticOperation::LocalApiRuntimeRead
        }
        "/v1/capabilities/prewarm" => StdioDiagnosticOperation::LocalApiRuntimeRead,
        "/v1/thread-metadata/list" => StdioDiagnosticOperation::LocalApiThreadRead,
        _ if path.starts_with("/v1/account/") => {
            if read {
                StdioDiagnosticOperation::LocalApiAccountRead
            } else {
                StdioDiagnosticOperation::LocalApiAccountMutation
            }
        }
        _ if path == "/v1/threads" || path.starts_with("/v1/threads/") => {
            if read {
                StdioDiagnosticOperation::LocalApiThreadRead
            } else if path.contains("/turns") {
                StdioDiagnosticOperation::LocalApiTurnMutation
            } else {
                StdioDiagnosticOperation::LocalApiThreadMutation
            }
        }
        _ if path == "/v1/interactions" || path.starts_with("/v1/interactions/") => {
            if read {
                StdioDiagnosticOperation::LocalApiInteractionRead
            } else {
                StdioDiagnosticOperation::LocalApiInteractionMutation
            }
        }
        _ if path == "/v1/artifacts" || path.starts_with("/v1/artifacts/") => {
            if read {
                StdioDiagnosticOperation::LocalApiThreadRead
            } else {
                StdioDiagnosticOperation::LocalApiThreadMutation
            }
        }
        _ if path.starts_with("/v1/projects")
            || path.starts_with("/v1/tasks")
            || path.starts_with("/v1/file-roots") =>
        {
            if read {
                StdioDiagnosticOperation::LocalApiWorkspaceRead
            } else {
                StdioDiagnosticOperation::LocalApiWorkspaceMutation
            }
        }
        _ if path.starts_with("/v1/settings") => {
            if read {
                StdioDiagnosticOperation::LocalApiSettingsRead
            } else {
                StdioDiagnosticOperation::LocalApiSettingsMutation
            }
        }
        _ if path.starts_with("/v1/todos") => {
            if read {
                StdioDiagnosticOperation::LocalApiWorkspaceRead
            } else {
                StdioDiagnosticOperation::LocalApiWorkspaceMutation
            }
        }
        _ if path.starts_with("/v1/automations") || path.starts_with("/v1/automation-runs") => {
            if read {
                StdioDiagnosticOperation::LocalApiAutomationRead
            } else {
                StdioDiagnosticOperation::LocalApiAutomationMutation
            }
        }
        _ if path.starts_with("/v1/integrations") => {
            if read {
                StdioDiagnosticOperation::LocalApiIntegrationRead
            } else {
                StdioDiagnosticOperation::LocalApiIntegrationMutation
            }
        }
        _ if path.starts_with("/v1/providers") || path.starts_with("/v1/credentials") => {
            if read {
                StdioDiagnosticOperation::LocalApiProviderRead
            } else {
                StdioDiagnosticOperation::LocalApiProviderMutation
            }
        }
        _ if path.starts_with("/v1/meetings") || path.starts_with("/v1/meeting-transcription") => {
            if read {
                StdioDiagnosticOperation::LocalApiMeetingRead
            } else {
                StdioDiagnosticOperation::LocalApiMeetingMutation
            }
        }
        _ if path.starts_with("/v1/ppt-pro") => {
            if read {
                StdioDiagnosticOperation::LocalApiPptProRead
            } else {
                StdioDiagnosticOperation::LocalApiPptProMutation
            }
        }
        _ if path.starts_with("/v1/selected-channel") => {
            if read {
                StdioDiagnosticOperation::LocalApiSelectedChannelRead
            } else {
                StdioDiagnosticOperation::LocalApiSelectedChannelMutation
            }
        }
        _ if path.starts_with("/v1/research-repository") => {
            if read {
                StdioDiagnosticOperation::LocalApiResearchRead
            } else {
                StdioDiagnosticOperation::LocalApiResearchMutation
            }
        }
        _ if path.starts_with("/v1/transfer-station") => {
            if read {
                StdioDiagnosticOperation::LocalApiTransferStationRead
            } else {
                StdioDiagnosticOperation::LocalApiTransferStationMutation
            }
        }
        _ if path.starts_with("/v1/desktop/") && read => {
            StdioDiagnosticOperation::LocalApiDesktopHostRead
        }
        _ => return None,
    })
}

fn diagnostic_result_for_status(status: StatusCode) -> StdioDiagnosticResult {
    match status.as_u16() {
        200..=399 => StdioDiagnosticResult::Ok,
        400 | 405 | 411 | 413 | 415 | 422 => StdioDiagnosticResult::InvalidRequest,
        401 => StdioDiagnosticResult::Unauthorized,
        403 => StdioDiagnosticResult::Forbidden,
        404 => StdioDiagnosticResult::NotFound,
        408 | 504 => StdioDiagnosticResult::Timeout,
        409 => StdioDiagnosticResult::Conflict,
        429 => StdioDiagnosticResult::Overloaded,
        502 | 503 => StdioDiagnosticResult::Unavailable,
        500..=599 => StdioDiagnosticResult::InternalError,
        _ => StdioDiagnosticResult::InternalError,
    }
}

/// Mirror `router::stream_events`: replay from the cursor, then stream live
/// events, re-replaying on broadcast lag and emitting a resync frame when the
/// journal can no longer bridge the gap.
async fn stream_events(
    journal: EventJournal,
    out_tx: Sender<OutboundFrame>,
    subscription_id: u64,
    service_instance_id: &str,
    after: u64,
    generation: u64,
) {
    let mut receiver = journal.subscribe();
    let mut last_sent = after;

    if !send_replay(&journal, &out_tx, &mut last_sent, generation).await {
        return;
    }
    let subscribed = serde_json::json!({
        "t": "evtSubscribed",
        "id": subscription_id,
        "serviceInstanceId": service_instance_id,
        "latest": last_sent,
    });
    if !send_subscription_frame(&out_tx, subscribed.to_string(), generation).await {
        return;
    }

    loop {
        match receiver.recv().await {
            Ok(event) if event.sequence() > last_sent => {
                last_sent = event.sequence();
                match send_event(&out_tx, &event, generation).await {
                    EventSend::Sent => {}
                    EventSend::Oversized => {
                        let _ = send_resync(&out_tx, event.sequence(), generation).await;
                        break;
                    }
                    EventSend::Closed => break,
                }
            }
            Ok(_) => {}
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                if !send_replay(&journal, &out_tx, &mut last_sent, generation).await {
                    break;
                }
            }
            Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
        }
    }
}

async fn send_replay(
    journal: &EventJournal,
    out_tx: &Sender<OutboundFrame>,
    last_sent: &mut u64,
    generation: u64,
) -> bool {
    match journal.replay_after(*last_sent) {
        Replay::Events(events) => {
            for event in events {
                if event.sequence() <= *last_sent {
                    continue;
                }
                *last_sent = event.sequence();
                match send_event(out_tx, &event, generation).await {
                    EventSend::Sent => {}
                    EventSend::Oversized => {
                        let _ = send_resync(out_tx, event.sequence(), generation).await;
                        return false;
                    }
                    EventSend::Closed => return false,
                }
            }
            true
        }
        Replay::ResyncRequired { latest } => {
            let _ = send_resync(out_tx, latest, generation).await;
            false
        }
    }
}

enum EventSend {
    Sent,
    Oversized,
    Closed,
}

async fn send_event(
    out_tx: &Sender<OutboundFrame>,
    event: &crate::EventEnvelope,
    generation: u64,
) -> EventSend {
    const PREFIX: &[u8] = br#"{"t":"evt","event":"#;
    const SUFFIX: &[u8] = b"}";
    let frame_len = PREFIX
        .len()
        .saturating_add(event.serialized().len())
        .saturating_add(SUFFIX.len());
    if frame_len > MAX_OUTBOUND_FRAME_BYTES {
        return EventSend::Oversized;
    }
    let mut frame = Vec::with_capacity(frame_len);
    frame.extend_from_slice(PREFIX);
    frame.extend_from_slice(event.serialized());
    frame.extend_from_slice(SUFFIX);
    let frame = String::from_utf8(frame).expect("EventJournal stores serialized JSON envelopes");
    if frame.len() > MAX_OUTBOUND_FRAME_BYTES {
        return EventSend::Oversized;
    }
    if send_subscription_frame(out_tx, frame, generation).await {
        EventSend::Sent
    } else {
        EventSend::Closed
    }
}

async fn send_resync(out_tx: &Sender<OutboundFrame>, latest: u64, generation: u64) -> bool {
    send_subscription_frame(
        out_tx,
        serde_json::json!({"t": "evtResync", "latest": latest}).to_string(),
        generation,
    )
    .await
}

async fn send_subscription_frame(
    out_tx: &Sender<OutboundFrame>,
    line: String,
    generation: u64,
) -> bool {
    line.len() <= MAX_OUTBOUND_FRAME_BYTES
        && out_tx
            .send(OutboundFrame::subscription(line, generation))
            .await
            .is_ok()
}

#[cfg(test)]
mod tests {
    // Responsibility (core): input/response framing and bounded admission; writer loss/timeout
    // and task abort/join; subscription generation, replay-before-ack and service identity;
    // diagnostic allowlisting/request scope, queue loss counters and frozen export-cut output.
    // Fixture owner: this module; case-local duplex IO, channels, counters and EventJournal,
    // with concurrent stream/inspection futures scoped together. Versioned diagnostic JSON is
    // producer contract evidence; no real stdin/stdout process or Main broker is launched.
    // Trigger: the corresponding stdio group, shared wire contract or IO/queue fixture changes.
    // Minimum: cargo test --locked -p catalyst-local-api --lib stdio_transport::tests::<case> -- --exact
    // Replace <case> with the full function name per 320; shared module setup may select the group.
    // Specialized regression triggered by mock account control changes:
    // cargo test --locked -p catalyst-local-api --features mock-product-account --lib stdio_transport::tests::mock_product_account_control_is_a_stdio_state_transition_without_identity_input -- --exact
    // This test decodes a control frame, not production account authentication.
    // Does not prove OS pipe/process cleanup, Main handoff, real account auth or release qualification.
    use std::collections::HashSet;
    use std::sync::Arc;
    use std::sync::atomic::AtomicU64;
    use std::time::Duration;

    use axum::body::Body;
    use axum::http::StatusCode;
    use serde_json::Value;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

    use super::InFrame;
    use super::{
        BoundedLine, DIAGNOSTIC_OPERATION_HEADER, DiagnosticLossCounters, DiagnosticQueueLoss,
        MAX_OUTBOUND_FRAME_BYTES, MAX_REQUEST_BODY_BASE64_BYTES, MAX_RESPONSE_BODY_BYTES,
        OutboundFrame, RequestAdmission, RequestValidationError, ResponseEncodingError,
        StdioDiagnosticEvent, StdioDiagnosticOperation, StdioDiagnosticRelayEvent,
        StdioDiagnosticResult, abort_and_join_all, abort_and_join_task, admit_request,
        classify_local_api_operation, diagnostic_export_final_frame, diagnostic_frame,
        encode_response_frame, finish_local_api_diagnostic, read_bounded_line, request_memory_cost,
        scope_stdio_diagnostic_operation_id, send_stable_error_response,
        start_local_api_diagnostic, stream_events, try_send_diagnostic, validate_request_lengths,
        write_frame, write_output,
    };
    use crate::{EventJournal, current_stdio_diagnostic_operation_id};

    #[test]
    fn runtime_diagnostic_frame_matches_versioned_contract() {
        let frame = diagnostic_frame(
            "service-random",
            StdioDiagnosticRelayEvent::agent_runtime(
                StdioDiagnosticEvent::agent_runtime_terminal(
                    3,
                    17,
                    None,
                    StdioDiagnosticOperation::AgentRuntimeThreadRead,
                    StdioDiagnosticResult::Timeout,
                    30_001,
                ),
                DiagnosticQueueLoss {
                    accepted: 4,
                    forwarded: 3,
                    dropped: 1,
                    rejected: 0,
                },
                DiagnosticQueueLoss {
                    accepted: 3,
                    forwarded: 3,
                    dropped: 0,
                    rejected: 0,
                },
            ),
            DiagnosticQueueLoss {
                accepted: 3,
                forwarded: 2,
                dropped: 1,
                rejected: 0,
            },
        );
        let value: Value = serde_json::from_str(&frame).unwrap();
        let contract: Value = serde_json::from_str(include_str!(
            "../tests/fixtures/diagnostic-contract-v1.json"
        ))
        .unwrap();

        assert_eq!(contract["contractRevision"], 2);
        assert_eq!(value, contract["frame"]);
        let encoded = value.to_string();
        for forbidden in ["method", "params", "path", "account", "message"] {
            assert!(!encoded.contains(forbidden));
        }

        let started = serde_json::to_value(StdioDiagnosticEvent::agent_runtime_started(
            4,
            42,
            None,
            StdioDiagnosticOperation::AgentRuntimeTurnStart,
        ))
        .unwrap();
        assert_eq!(started["phase"], "started");
        assert_eq!(started["parentOperationId"], Value::Null);
        assert!(started.get("result").is_none());
        assert!(started.get("durationMs").is_none());
    }

    #[test]
    fn diagnostic_export_final_frame_freezes_all_runtime_queue_counters() {
        let frame: Value = serde_json::from_str(&diagnostic_export_final_frame(
            "service-random",
            &super::StdioDiagnosticExportCut {
                export_id: "00000000-0000-4000-8000-000000000001".to_owned(),
                final_sequence: 7,
            },
            DiagnosticQueueLoss {
                accepted: 7,
                forwarded: 7,
                dropped: 0,
                rejected: 0,
            },
            DiagnosticQueueLoss {
                accepted: 7,
                forwarded: 7,
                dropped: 0,
                rejected: 0,
            },
            DiagnosticQueueLoss {
                accepted: 7,
                forwarded: 7,
                dropped: 0,
                rejected: 0,
            },
        ))
        .unwrap();
        assert_eq!(frame["t"], "diagnosticExportFinal");
        assert_eq!(frame["finalSequence"], 7);
        assert_eq!(frame["lossSummary"]["runtimeObserver"]["dropped"], 0);
        assert_eq!(frame["lossSummary"]["runtimeRelay"]["rejected"], 0);
        assert_eq!(frame["lossSummary"]["stdioDiagnostic"]["forwarded"], 7);
    }

    #[test]
    fn diagnostic_export_input_accepts_the_desktop_camel_case_contract() {
        let frame: InFrame = serde_json::from_str(
            r#"{"t":"diagnosticExport","exportId":"00000000-0000-4000-8000-000000000001"}"#,
        )
        .unwrap();

        assert!(matches!(
            frame,
            InFrame::DiagnosticExport { export_id }
                if export_id == "00000000-0000-4000-8000-000000000001"
        ));
    }

    #[test]
    fn local_api_diagnostic_strips_and_validates_the_main_owned_header() {
        let operation_id = "01234567-89ab-4def-8123-456789abcdef";
        let mut headers = vec![
            ("accept".to_owned(), "application/json".to_owned()),
            (
                DIAGNOSTIC_OPERATION_HEADER.to_ascii_uppercase(),
                operation_id.to_owned(),
            ),
        ];
        let diagnostic = start_local_api_diagnostic(
            "GET",
            "/v1/threads/customer-id?token=must-not-cross",
            &mut headers,
        )
        .unwrap();

        assert_eq!(diagnostic.operation_id, operation_id);
        assert_eq!(
            diagnostic.operation,
            StdioDiagnosticOperation::LocalApiThreadRead
        );
        assert_eq!(
            headers,
            vec![("accept".to_owned(), "application/json".to_owned())]
        );

        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        let loss = DiagnosticLossCounters::default();
        finish_local_api_diagnostic(&sender, &loss, Some(diagnostic), StatusCode::OK);
        let relay = receiver.try_recv().unwrap();
        let event = serde_json::to_value(relay.event()).unwrap();
        assert_eq!(
            event,
            serde_json::json!({
                "component": "localBackend",
                "operationId": operation_id,
                "operation": "localApiThreadRead",
                "result": "ok",
                "durationMs": event["durationMs"],
            })
        );
        let encoded = event.to_string();
        assert!(!encoded.contains("customer-id"));
        assert!(!encoded.contains("must-not-cross"));
        let frame: Value =
            serde_json::from_str(&diagnostic_frame("service-random", relay, loss.snapshot()))
                .unwrap();
        assert!(frame["lossSummary"]["runtimeObserver"].is_null());
        assert!(frame["lossSummary"]["runtimeRelay"].is_null());
        assert_eq!(
            frame["lossSummary"]["stdioDiagnostic"],
            serde_json::json!({
                "accepted": 1,
                "forwarded": 1,
                "dropped": 0,
                "rejected": 0,
            })
        );

        let mut artifact_headers = vec![(
            DIAGNOSTIC_OPERATION_HEADER.to_owned(),
            operation_id.to_owned(),
        )];
        assert_eq!(
            start_local_api_diagnostic(
                "GET",
                "/v1/artifacts/private-artifact?query=secret",
                &mut artifact_headers,
            )
            .unwrap()
            .operation,
            StdioDiagnosticOperation::LocalApiThreadRead,
        );
    }

    #[tokio::test]
    async fn stdio_diagnostic_context_is_request_scoped_and_not_spawn_inherited() {
        let operation_id = "01234567-89ab-4def-8123-456789abcdef".to_owned();
        let (direct, background) =
            scope_stdio_diagnostic_operation_id(Some(operation_id.clone()), async {
                let direct = current_stdio_diagnostic_operation_id();
                let background = tokio::spawn(async { current_stdio_diagnostic_operation_id() })
                    .await
                    .unwrap();
                (direct, background)
            })
            .await;

        assert_eq!(direct, Some(operation_id));
        assert_eq!(background, None);
        assert_eq!(current_stdio_diagnostic_operation_id(), None);
    }

    #[test]
    fn full_or_closed_diagnostic_queue_drops_completion_without_failure() {
        let operation_id = "01234567-89ab-4def-8123-456789abcdef";
        let pending = || {
            let mut headers = vec![(
                DIAGNOSTIC_OPERATION_HEADER.to_owned(),
                operation_id.to_owned(),
            )];
            start_local_api_diagnostic("GET", "/v1/snapshot", &mut headers).unwrap()
        };
        let existing = StdioDiagnosticEvent::agent_runtime_terminal(
            1,
            1,
            None,
            StdioDiagnosticOperation::AgentRuntimeInitialize,
            StdioDiagnosticResult::Ok,
            1,
        );

        let (full_sender, mut full_receiver) = tokio::sync::mpsc::channel(1);
        full_sender
            .try_send(StdioDiagnosticRelayEvent::local_backend(existing.clone()))
            .unwrap();
        let full_loss = DiagnosticLossCounters::default();
        finish_local_api_diagnostic(&full_sender, &full_loss, Some(pending()), StatusCode::OK);
        assert_eq!(full_receiver.try_recv().unwrap().event(), &existing);
        assert!(full_receiver.try_recv().is_err());
        assert_eq!(
            full_loss.snapshot(),
            DiagnosticQueueLoss {
                accepted: 1,
                forwarded: 0,
                dropped: 1,
                rejected: 0,
            }
        );

        let (closed_sender, closed_receiver) = tokio::sync::mpsc::channel(1);
        drop(closed_receiver);
        let closed_loss = DiagnosticLossCounters::default();
        finish_local_api_diagnostic(
            &closed_sender,
            &closed_loss,
            Some(pending()),
            StatusCode::OK,
        );
        assert_eq!(
            closed_loss.snapshot(),
            DiagnosticQueueLoss {
                accepted: 1,
                forwarded: 0,
                dropped: 0,
                rejected: 1,
            }
        );
    }

    #[test]
    fn diagnostic_loss_snapshot_never_observes_a_torn_admission() {
        let (sender, _receiver) = tokio::sync::mpsc::channel(1);
        let sender = Arc::new(sender);
        let loss = Arc::new(DiagnosticLossCounters::default());
        let workers = (0..4)
            .map(|_| {
                let sender = sender.clone();
                let loss = loss.clone();
                std::thread::spawn(move || {
                    for _ in 0..2_000 {
                        let event = StdioDiagnosticRelayEvent::local_backend(
                            StdioDiagnosticEvent::local_backend(
                                "00000000-0000-4000-8000-000000000001".to_owned(),
                                StdioDiagnosticOperation::LocalApiSnapshot,
                                StdioDiagnosticResult::Ok,
                                1,
                            ),
                        );
                        assert!(try_send_diagnostic(&sender, &loss, event));
                    }
                })
            })
            .collect::<Vec<_>>();

        while workers.iter().any(|worker| !worker.is_finished()) {
            let snapshot = loss.snapshot();
            assert_eq!(
                snapshot.accepted,
                snapshot.forwarded + snapshot.dropped + snapshot.rejected,
            );
            std::thread::yield_now();
        }
        for worker in workers {
            worker.join().unwrap();
        }
        let snapshot = loss.snapshot();
        assert_eq!(snapshot.accepted, 8_000);
        assert_eq!(snapshot.accepted, snapshot.forwarded + snapshot.dropped);
        assert_eq!(snapshot.rejected, 0);
    }

    #[test]
    fn local_api_diagnostic_ignores_unknown_routes_and_invalid_or_duplicate_ids() {
        for mut headers in [
            vec![(
                DIAGNOSTIC_OPERATION_HEADER.to_owned(),
                "not-a-uuid".to_owned(),
            )],
            vec![
                (
                    DIAGNOSTIC_OPERATION_HEADER.to_owned(),
                    "01234567-89ab-4def-8123-456789abcdef".to_owned(),
                ),
                (
                    DIAGNOSTIC_OPERATION_HEADER.to_owned(),
                    "fedcba98-7654-4abc-8123-fedcba987654".to_owned(),
                ),
            ],
        ] {
            assert!(start_local_api_diagnostic("GET", "/v1/snapshot", &mut headers).is_none());
            assert!(headers.is_empty(), "reserved headers are always stripped");
        }

        assert_eq!(
            classify_local_api_operation("GET", "/v1/not-allowlisted?secret=value"),
            None
        );
    }

    #[test]
    fn inbound_frames_keep_additive_fields_but_reject_duplicate_keys() {
        let frame: InFrame = serde_json::from_value(serde_json::json!({
            "t": "req",
            "id": 9,
            "method": "GET",
            "path": "/v1/snapshot",
            "futureField": {"ignored": true},
        }))
        .unwrap();
        let InFrame::Req { id, path, .. } = frame else {
            panic!("expected request frame")
        };
        assert_eq!(id, 9);
        assert_eq!(path, "/v1/snapshot");

        assert!(
            serde_json::from_str::<InFrame>(
                r#"{"t":"req","id":9,"id":10,"method":"GET","path":"/v1/snapshot"}"#,
            )
            .is_err()
        );
    }

    #[test]
    fn request_limits_accept_a_100_mib_decoded_body_budget_without_allocating_it() {
        let headers = vec![(
            "content-type".to_owned(),
            "application/octet-stream".to_owned(),
        )];
        assert_eq!(
            validate_request_lengths(
                "POST",
                "/v1/ppt-pro/files",
                &headers,
                Some(MAX_REQUEST_BODY_BASE64_BYTES),
            ),
            Ok(()),
        );
        assert_eq!(
            validate_request_lengths(
                "POST",
                "/v1/ppt-pro/files",
                &headers,
                Some(MAX_REQUEST_BODY_BASE64_BYTES + 1),
            ),
            Err(RequestValidationError::TooLarge),
        );
    }

    #[test]
    fn request_admission_rejects_duplicate_and_over_capacity_ids() {
        let mut pending = HashSet::new();
        assert_eq!(
            admit_request(&mut pending, 1, 0, 1),
            RequestAdmission::Admitted
        );
        assert_eq!(
            admit_request(&mut pending, 1, 0, 1),
            RequestAdmission::Duplicate
        );
        assert_eq!(
            admit_request(&mut pending, 2, 1, 1),
            RequestAdmission::Overloaded
        );
        assert_eq!(pending, HashSet::from([1, 2]));
        assert_eq!(request_memory_cost(None), 0);
        assert_eq!(request_memory_cost(Some("e30=")), 7);
    }

    #[tokio::test]
    async fn bounded_line_reader_accepts_the_limit_and_rejects_the_next_byte() {
        let (mut input, output) = tokio::io::duplex(32);
        input.write_all(b"1234\r\n").await.unwrap();
        drop(input);
        let mut reader = BufReader::new(output);
        let BoundedLine::Line(line) = read_bounded_line(&mut reader, 5).await.unwrap() else {
            panic!("expected a bounded line")
        };
        assert_eq!(line, b"1234");

        let (mut input, output) = tokio::io::duplex(32);
        input.write_all(b"12345\n").await.unwrap();
        drop(input);
        let mut reader = BufReader::new(output);
        assert!(matches!(
            read_bounded_line(&mut reader, 4).await.unwrap(),
            BoundedLine::Oversized
        ));
    }

    #[tokio::test]
    async fn transport_rejections_use_the_existing_response_wire_with_a_stable_safe_body() {
        let (sender, mut receiver) = tokio::sync::mpsc::channel(1);
        assert!(
            send_stable_error_response(
                &sender,
                17,
                429,
                "stdio_request_overloaded",
                "The Local Backend transport is at capacity.",
                None,
            )
            .await
        );
        let frame: Value = serde_json::from_str(&receiver.recv().await.unwrap().line).unwrap();
        assert_eq!(frame["t"], "res");
        assert_eq!(frame["id"], 17);
        assert_eq!(frame["status"], 429);
        assert_eq!(frame["headers"], serde_json::json!([]));
        assert_eq!(frame["body"], "");
    }

    #[tokio::test]
    async fn oversized_response_body_or_frame_never_preserves_the_router_success() {
        let response = axum::response::Response::new(Body::from(vec![b'x'; 9]));
        let (parts, body) = response.into_parts();
        assert_eq!(
            encode_response_frame(3, parts, body, 8, 1024)
                .await
                .unwrap_err(),
            ResponseEncodingError::TooLarge,
        );

        let response = axum::response::Response::new(Body::from("ok"));
        let (parts, body) = response.into_parts();
        assert_eq!(
            encode_response_frame(3, parts, body, 8, 8)
                .await
                .unwrap_err(),
            ResponseEncodingError::TooLarge,
        );
        const { assert!(MAX_RESPONSE_BODY_BYTES * 4 / 3 < MAX_OUTBOUND_FRAME_BYTES) };
    }

    #[tokio::test]
    async fn writer_propagates_pipe_loss() {
        let (output, peer) = tokio::io::duplex(64);
        drop(peer);
        let (sender, receiver) = tokio::sync::mpsc::channel(1);
        sender
            .send(OutboundFrame::business("must-fail".to_owned()))
            .await
            .unwrap();
        drop(sender);
        let (diagnostic_sender, diagnostic_receiver) = tokio::sync::mpsc::channel(1);
        drop(diagnostic_sender);
        let (written_sender, _written_receiver) = tokio::sync::mpsc::unbounded_channel();
        assert!(
            write_output(
                output,
                receiver,
                diagnostic_receiver,
                "service-1".to_owned(),
                Arc::new(AtomicU64::new(0)),
                written_sender,
                Arc::new(DiagnosticLossCounters::default()),
            )
            .await
            .is_err()
        );
    }

    #[tokio::test]
    async fn writer_uses_the_stdio_snapshot_frozen_at_the_export_cut() {
        let (output, peer) = tokio::io::duplex(4096);
        let (out_sender, out_receiver) = tokio::sync::mpsc::channel(1);
        let (diagnostic_sender, diagnostic_receiver) = tokio::sync::mpsc::channel(1);
        let (written_sender, _written_receiver) = tokio::sync::mpsc::unbounded_channel();
        let diagnostic_loss = Arc::new(DiagnosticLossCounters::default());
        *diagnostic_loss
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = DiagnosticQueueLoss {
            accepted: 9,
            forwarded: 9,
            dropped: 0,
            rejected: 0,
        };
        let mut cut = StdioDiagnosticRelayEvent::export_cut(
            "00000000-0000-4000-8000-000000000001".to_owned(),
            0,
            DiagnosticQueueLoss::default(),
            DiagnosticQueueLoss::default(),
        );
        cut.stdio_export_loss = Some(DiagnosticQueueLoss::default());
        let writer = write_output(
            output,
            out_receiver,
            diagnostic_receiver,
            "service-1".to_owned(),
            Arc::new(AtomicU64::new(0)),
            written_sender,
            diagnostic_loss,
        );
        let inspect = async move {
            diagnostic_sender.send(cut).await.unwrap();
            let mut reader = BufReader::new(peer);
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            let frame: Value = serde_json::from_str(line.trim()).unwrap();
            assert_eq!(frame["lossSummary"]["stdioDiagnostic"]["accepted"], 0);
            drop(out_sender);
            drop(diagnostic_sender);
        };
        // Scoped futures drop together on assertion failure or timeout.
        let (result, ()) = tokio::time::timeout(Duration::from_secs(1), async {
            tokio::join!(writer, inspect)
        })
        .await
        .expect("diagnostic export writer must finish after its senders close");
        result.unwrap();
    }

    #[tokio::test]
    async fn frame_writer_times_out_when_the_peer_stops_reading() {
        let (mut output, _peer) = tokio::io::duplex(1);
        let error = write_frame(&mut output, &[b'x'; 1024], Duration::from_millis(10))
            .await
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
    }

    #[tokio::test]
    async fn aborting_request_tasks_joins_every_owner_before_transport_returns() {
        struct DropSignal(tokio::sync::mpsc::UnboundedSender<u8>);

        impl Drop for DropSignal {
            fn drop(&mut self) {
                let _ = self.0.send(1);
            }
        }

        let (dropped_tx, mut dropped_rx) = tokio::sync::mpsc::unbounded_channel();
        let mut requests = tokio::task::JoinSet::new();
        for _ in 0..3 {
            let signal = DropSignal(dropped_tx.clone());
            requests.spawn(async move {
                let _signal = signal;
                std::future::pending::<()>().await;
            });
        }
        tokio::task::yield_now().await;

        abort_and_join_all(&mut requests).await;

        assert!(requests.is_empty());
        let mut dropped = 0;
        while dropped_rx.try_recv().is_ok() {
            dropped += 1;
        }
        assert_eq!(dropped, 3);
    }

    #[tokio::test]
    async fn aborting_an_owned_task_waits_for_its_state_to_drop() {
        struct DropSignal(Option<tokio::sync::oneshot::Sender<()>>);

        impl Drop for DropSignal {
            fn drop(&mut self) {
                if let Some(sender) = self.0.take() {
                    let _ = sender.send(());
                }
            }
        }

        let (dropped_tx, dropped_rx) = tokio::sync::oneshot::channel();
        let task = tokio::spawn(async move {
            let _signal = DropSignal(Some(dropped_tx));
            std::future::pending::<()>().await;
        });
        tokio::task::yield_now().await;

        abort_and_join_task(task).await;

        assert!(dropped_rx.await.is_ok());
    }

    #[tokio::test]
    async fn writer_discards_queued_frames_from_a_superseded_subscription() {
        let (output, mut peer) = tokio::io::duplex(4096);
        let (sender, receiver) = tokio::sync::mpsc::channel(4);
        sender
            .send(OutboundFrame::subscription("old-resync".to_owned(), 1))
            .await
            .unwrap();
        sender
            .send(OutboundFrame::response("response".to_owned(), Some(22)))
            .await
            .unwrap();
        sender
            .send(OutboundFrame::subscription("new-ack".to_owned(), 2))
            .await
            .unwrap();
        drop(sender);
        let (diagnostic_sender, diagnostic_receiver) = tokio::sync::mpsc::channel(1);
        drop(diagnostic_sender);
        let (written_sender, mut written_receiver) = tokio::sync::mpsc::unbounded_channel();
        write_output(
            output,
            receiver,
            diagnostic_receiver,
            "service-1".to_owned(),
            Arc::new(AtomicU64::new(2)),
            written_sender,
            Arc::new(DiagnosticLossCounters::default()),
        )
        .await
        .unwrap();
        let mut output = String::new();
        peer.read_to_string(&mut output).await.unwrap();
        assert_eq!(output, "response\nnew-ack\n");
        assert_eq!(written_receiver.try_recv().unwrap(), 22);
    }

    #[cfg(feature = "mock-product-account")]
    #[test]
    fn mock_product_account_control_is_a_stdio_state_transition_without_identity_input() {
        let frame: InFrame = serde_json::from_value(serde_json::json!({
            "t": "mockAccountControl",
            "id": 17,
            "state": "activeA",
        }))
        .unwrap();

        let InFrame::MockAccountControl { id, state } = frame else {
            panic!("expected mock Product Account control frame")
        };
        assert_eq!(id, 17);
        assert_eq!(state, crate::MockProductAccountState::ActiveA);
    }

    #[tokio::test]
    async fn subscription_ack_follows_replay_and_binds_service_identity() {
        let journal = EventJournal::new("service-upgrade", 8);
        journal.publish(1, "thread.updated", serde_json::json!({"id": "thread-1"}));
        let (sender, mut receiver) = tokio::sync::mpsc::channel(4);
        let stream = stream_events(journal, sender, 7, "service-upgrade", 0, 1);
        let inspect = async {
            let replay: Value = serde_json::from_str(
                &tokio::time::timeout(Duration::from_secs(1), receiver.recv())
                    .await
                    .unwrap()
                    .unwrap()
                    .line,
            )
            .unwrap();
            let subscribed: Value = serde_json::from_str(
                &tokio::time::timeout(Duration::from_secs(1), receiver.recv())
                    .await
                    .unwrap()
                    .unwrap()
                    .line,
            )
            .unwrap();

            assert_eq!(replay["t"], "evt");
            assert_eq!(replay["event"]["sequence"], 1);
            assert_eq!(
                subscribed,
                serde_json::json!({
                    "t": "evtSubscribed",
                    "id": 7,
                    "serviceInstanceId": "service-upgrade",
                    "latest": 1,
                })
            );
        };
        // Dropping the scoped stream releases its owner on success and panic.
        tokio::select! {
            () = stream => panic!("subscription ended before replay and acknowledgement"),
            () = inspect => {}
        }
    }
}
