use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Write;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::MutexGuard;
use std::sync::atomic::AtomicI64;
use std::sync::atomic::Ordering;
use std::time::Duration;
use std::time::Instant;

use serde_json::Value;
use serde_json::json;
use tokio::io::AsyncBufRead;
use tokio::io::AsyncBufReadExt;
use tokio::io::AsyncRead;
use tokio::io::AsyncWrite;
use tokio::io::AsyncWriteExt;
use tokio::io::BufReader;
use tokio::sync::Notify;
use tokio::sync::broadcast;
use tokio::sync::mpsc;
use tokio::sync::oneshot;
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::ClientError;
use crate::RpcId;
use crate::RuntimeRequestObservation;
use crate::RuntimeRequestObserver;
use crate::RuntimeRequestOperation;
use crate::RuntimeRequestResult;
use crate::ServerNotification;
use crate::ServerRequest;
use crate::message::IncomingMessage;

// `thread/read` is a single JSON-RPC response and can legitimately contain
// several base64-backed image items from a restored Codex conversation.
// Keep a finite bound for the local child process while allowing image-heavy
// threads to cross the transport without degrading the whole Runtime.
const MAX_LINE_BYTES: usize = 128 * 1024 * 1024;
const MAX_OUTBOUND_RESIDENT_BYTES: usize = 256 * 1024 * 1024;
const MAX_PENDING_REQUESTS: usize = 64;
const MAX_INBOUND_PENDING_REQUESTS: usize = 64;
const MAX_OUTBOUND_QUEUE_COUNT: usize = 64;
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const WRITER_SHUTDOWN_GRACE: Duration = Duration::from_millis(100);
type Pending = HashMap<RpcId, oneshot::Sender<Result<Value, ClientError>>>;

#[doc(hidden)]
#[derive(Clone, Copy, Debug)]
pub struct RuntimeClientConfig {
    pub max_stdout_line_bytes: usize,
    pub max_stderr_line_bytes: usize,
    pub max_outbound_frame_bytes: usize,
    pub max_outbound_resident_bytes: usize,
    pub max_pending_requests: usize,
    pub max_inbound_pending_requests: usize,
    pub max_outbound_queue_count: usize,
    pub request_timeout: Duration,
}

impl Default for RuntimeClientConfig {
    fn default() -> Self {
        Self {
            max_stdout_line_bytes: MAX_LINE_BYTES,
            max_stderr_line_bytes: MAX_LINE_BYTES,
            max_outbound_frame_bytes: MAX_LINE_BYTES,
            max_outbound_resident_bytes: MAX_OUTBOUND_RESIDENT_BYTES,
            max_pending_requests: MAX_PENDING_REQUESTS,
            max_inbound_pending_requests: MAX_INBOUND_PENDING_REQUESTS,
            max_outbound_queue_count: MAX_OUTBOUND_QUEUE_COUNT,
            request_timeout: REQUEST_TIMEOUT,
        }
    }
}

struct OutboundFrame {
    sequence: u64,
    bytes: Vec<u8>,
    resident_bytes: usize,
}

#[derive(Default)]
struct ConnectionState {
    closed: bool,
    pending: Pending,
    inbound_pending: HashSet<RpcId>,
    outgoing: VecDeque<OutboundFrame>,
    outbound_resident_bytes: usize,
    outbound_queue_slots: usize,
    pending_request_count: usize,
    next_outbound_sequence: u64,
}

#[derive(Clone)]
struct ConnectionControl {
    state: Arc<Mutex<ConnectionState>>,
    closed: watch::Sender<Option<ClientError>>,
    writer_shutdown: watch::Sender<bool>,
    reader_shutdown: watch::Sender<bool>,
    writer_wakeup: Arc<Notify>,
}

struct ConnectionOwner {
    control: ConnectionControl,
    supervisor: Mutex<Option<JoinHandle<()>>>,
    joined: watch::Sender<bool>,
}

impl Drop for ConnectionOwner {
    fn drop(&mut self) {
        abort_connection(&self.control, ClientError::Closed);
    }
}

struct PendingRequest {
    state: Arc<Mutex<ConnectionState>>,
    id: RpcId,
    outbound_sequence: u64,
}

struct PendingRuntimeObservation<'a> {
    observer: &'a RuntimeRequestObserver,
    runtime_request_id: i64,
    parent_operation_id: Option<String>,
    operation: RuntimeRequestOperation,
    started: Instant,
    terminal: bool,
}

impl PendingRuntimeObservation<'_> {
    fn finish(&mut self, result: &Result<Value, ClientError>) {
        self.emit_terminal(runtime_request_result(result));
    }

    fn emit_terminal(&mut self, result: RuntimeRequestResult) {
        self.terminal = true;
        let runtime_request_id = self.runtime_request_id;
        let parent_operation_id = self.parent_operation_id.clone();
        let operation = self.operation;
        let duration_ms = self
            .started
            .elapsed()
            .as_millis()
            .try_into()
            .unwrap_or(u64::MAX);
        self.observer
            .observe(move |sequence| RuntimeRequestObservation::Terminal {
                sequence,
                runtime_request_id,
                parent_operation_id,
                operation,
                result,
                duration_ms,
            });
    }
}

impl Drop for PendingRuntimeObservation<'_> {
    fn drop(&mut self) {
        if !self.terminal {
            self.emit_terminal(RuntimeRequestResult::CallerDetached);
        }
    }
}

impl Drop for PendingRequest {
    fn drop(&mut self) {
        let mut state = lock(&self.state);
        state.pending.remove(&self.id);
        state.pending_request_count = state.pending_request_count.saturating_sub(1);
        if let Some(index) = state
            .outgoing
            .iter()
            .position(|frame| frame.sequence == self.outbound_sequence)
            && let Some(frame) = state.outgoing.remove(index)
        {
            state.outbound_queue_slots = state.outbound_queue_slots.saturating_sub(1);
            state.outbound_resident_bytes = state
                .outbound_resident_bytes
                .saturating_sub(frame.resident_bytes);
        }
    }
}

struct OutboundReservation {
    state: Arc<Mutex<ConnectionState>>,
    reserved_bytes: usize,
    queue_slot_owned: bool,
    pending_slot_owned: bool,
}

impl OutboundReservation {
    fn begin(
        state: Arc<Mutex<ConnectionState>>,
        config: RuntimeClientConfig,
        reserve_pending: bool,
    ) -> Result<Self, ClientError> {
        {
            let mut state = lock(&state);
            if state.closed {
                return Err(ClientError::Closed);
            }
            if state.outbound_queue_slots >= config.max_outbound_queue_count
                || (reserve_pending && state.pending_request_count >= config.max_pending_requests)
            {
                return Err(ClientError::LocalAdmissionLimited);
            }
            state.outbound_queue_slots += 1;
            if reserve_pending {
                state.pending_request_count += 1;
            }
        }
        Ok(Self {
            state,
            reserved_bytes: 0,
            queue_slot_owned: true,
            pending_slot_owned: reserve_pending,
        })
    }

    fn reserve_bytes(
        &mut self,
        additional: usize,
        max_resident_bytes: usize,
    ) -> Result<(), ClientError> {
        {
            let mut state = lock(&self.state);
            if state.closed {
                return Err(ClientError::Closed);
            }
            let resident = state
                .outbound_resident_bytes
                .checked_add(additional)
                .ok_or(ClientError::LocalAdmissionLimited)?;
            if resident > max_resident_bytes {
                return Err(ClientError::LocalAdmissionLimited);
            }
            state.outbound_resident_bytes = resident;
        }
        self.reserved_bytes += additional;
        Ok(())
    }

    fn enqueue(
        mut self,
        bytes: Vec<u8>,
        request: Option<(RpcId, oneshot::Sender<Result<Value, ClientError>>)>,
    ) -> Result<u64, ClientError> {
        let transfers_pending = request.is_some();
        let sequence = {
            let mut state = lock(&self.state);
            if state.closed {
                return Err(ClientError::Closed);
            }
            state.next_outbound_sequence = state.next_outbound_sequence.wrapping_add(1);
            let sequence = state.next_outbound_sequence;
            state.outgoing.push_back(OutboundFrame {
                sequence,
                bytes,
                resident_bytes: self.reserved_bytes,
            });
            if let Some((id, sender)) = request {
                state.pending.insert(id, sender);
            }
            sequence
        };
        if transfers_pending {
            self.pending_slot_owned = false;
        }
        self.reserved_bytes = 0;
        self.queue_slot_owned = false;
        Ok(sequence)
    }
}

impl Drop for OutboundReservation {
    fn drop(&mut self) {
        let mut state = lock(&self.state);
        state.outbound_resident_bytes = state
            .outbound_resident_bytes
            .saturating_sub(self.reserved_bytes);
        if self.queue_slot_owned {
            state.outbound_queue_slots = state.outbound_queue_slots.saturating_sub(1);
        }
        if self.pending_slot_owned {
            state.pending_request_count = state.pending_request_count.saturating_sub(1);
        }
    }
}

struct BoundedFrameWriter {
    reservation: OutboundReservation,
    bytes: Vec<u8>,
    config: RuntimeClientConfig,
    failure: Option<ClientError>,
}

impl BoundedFrameWriter {
    fn new(reservation: OutboundReservation, config: RuntimeClientConfig) -> Self {
        Self {
            reservation,
            bytes: Vec::new(),
            config,
            failure: None,
        }
    }

    fn finish(mut self) -> Result<(OutboundReservation, Vec<u8>), ClientError> {
        if let Some(error) = self.failure.take() {
            return Err(error);
        }
        self.reservation
            .reserve_bytes(1, self.config.max_outbound_resident_bytes)?;
        if self.bytes.try_reserve_exact(1).is_err() {
            return Err(ClientError::LocalAdmissionLimited);
        }
        self.bytes.push(b'\n');
        Ok((self.reservation, self.bytes))
    }

    fn fail(&mut self, error: ClientError) -> std::io::Error {
        self.failure = Some(error);
        std::io::Error::other("outbound frame admission failed")
    }
}

impl Write for BoundedFrameWriter {
    fn write(&mut self, buffer: &[u8]) -> std::io::Result<usize> {
        let Some(frame_bytes) = self.bytes.len().checked_add(buffer.len()) else {
            return Err(self.fail(ClientError::LocalAdmissionLimited));
        };
        if frame_bytes > self.config.max_outbound_frame_bytes {
            return Err(self.fail(ClientError::LocalAdmissionLimited));
        }
        if let Err(error) = self
            .reservation
            .reserve_bytes(buffer.len(), self.config.max_outbound_resident_bytes)
        {
            return Err(self.fail(error));
        }
        if self.bytes.try_reserve_exact(buffer.len()).is_err() {
            return Err(self.fail(ClientError::LocalAdmissionLimited));
        }
        self.bytes.extend_from_slice(buffer);
        Ok(buffer.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct JoinCompletion(watch::Sender<bool>);

impl Drop for JoinCompletion {
    fn drop(&mut self) {
        let _ = self.0.send(true);
    }
}

#[derive(Clone)]
pub struct RpcClient {
    owner: Arc<ConnectionOwner>,
    next_id: Arc<AtomicI64>,
    observer: Option<RuntimeRequestObserver>,
    config: RuntimeClientConfig,
}

pub struct RpcEvents {
    pub notifications: broadcast::Receiver<ServerNotification>,
    pub server_requests: mpsc::Receiver<ServerRequest>,
    pub closed: watch::Receiver<Option<ClientError>>,
}

pub struct RpcConnection;

impl RpcConnection {
    pub fn from_io<R, W>(reader: R, writer: W) -> (RpcClient, RpcEvents)
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::from_io_with_observer(reader, writer, None)
    }

    pub fn from_io_with_observer<R, W>(
        reader: R,
        writer: W,
        observer: Option<RuntimeRequestObserver>,
    ) -> (RpcClient, RpcEvents)
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        Self::from_io_with_config(reader, writer, observer, RuntimeClientConfig::default())
    }

    #[doc(hidden)]
    pub fn from_io_with_config<R, W>(
        reader: R,
        writer: W,
        observer: Option<RuntimeRequestObserver>,
        config: RuntimeClientConfig,
    ) -> (RpcClient, RpcEvents)
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (notification_tx, notification_rx) = broadcast::channel(512);
        let (server_request_tx, server_request_rx) = mpsc::channel(64);
        let (closed_tx, closed_rx) = watch::channel(None);
        let (writer_shutdown_tx, mut writer_shutdown_rx) = watch::channel(false);
        let (reader_shutdown_tx, mut reader_shutdown_rx) = watch::channel(false);
        let writer_wakeup = Arc::new(Notify::new());
        let control = ConnectionControl {
            state: Arc::new(Mutex::new(ConnectionState::default())),
            closed: closed_tx,
            writer_shutdown: writer_shutdown_tx,
            reader_shutdown: reader_shutdown_tx,
            writer_wakeup,
        };

        let writer_control = control.clone();
        let writer_task = tokio::spawn(async move {
            let mut writer = writer;
            loop {
                let frame = loop {
                    let frame = {
                        let mut state = lock(&writer_control.state);
                        if state.closed {
                            return;
                        }
                        let frame = state.outgoing.pop_front();
                        if frame.is_some() {
                            state.outbound_queue_slots =
                                state.outbound_queue_slots.saturating_sub(1);
                        }
                        frame
                    };
                    if let Some(frame) = frame {
                        break frame;
                    }
                    tokio::select! {
                        biased;
                        changed = writer_shutdown_rx.changed() => {
                            if changed.is_err() || *writer_shutdown_rx.borrow() {
                                return;
                            }
                        }
                        _ = writer_control.writer_wakeup.notified() => {}
                    }
                };
                let write = writer.write_all(&frame.bytes);
                tokio::pin!(write);
                let write = tokio::select! {
                    biased;
                    changed = writer_shutdown_rx.changed() => {
                        if changed.is_err() || *writer_shutdown_rx.borrow() {
                            tokio::time::timeout(WRITER_SHUTDOWN_GRACE, &mut write)
                                .await
                                .unwrap_or(Err(std::io::ErrorKind::TimedOut.into()))
                        } else {
                            continue;
                        }
                    }
                    write = &mut write => write,
                };
                release_outbound_bytes(&writer_control.state, frame.resident_bytes);
                if *writer_shutdown_rx.borrow() {
                    return;
                }
                if write.is_err() {
                    close_connection(&writer_control, ClientError::Closed);
                    return;
                }
            }
        });

        let reader_control = control.clone();
        let reader_task = tokio::spawn(async move {
            let mut reader = BufReader::new(reader);
            loop {
                let line = match tokio::select! {
                    changed = reader_shutdown_rx.changed() => {
                        if changed.is_err() || *reader_shutdown_rx.borrow() {
                            return;
                        }
                        continue;
                    }
                    read = read_bounded_line(&mut reader, config.max_stdout_line_bytes) => read,
                } {
                    Ok(Some(line)) => line,
                    Ok(None) => {
                        close_connection(&reader_control, ClientError::Closed);
                        return;
                    }
                    Err(BoundedLineError::LimitExceeded) => {
                        abort_connection(&reader_control, ClientError::OutputLimitExceeded);
                        return;
                    }
                    Err(_) => {
                        close_connection(&reader_control, ClientError::Closed);
                        return;
                    }
                };
                let value = match serde_json::from_slice::<Value>(&line) {
                    Ok(value) => value,
                    Err(_) => {
                        close_connection(&reader_control, ClientError::Protocol);
                        return;
                    }
                };
                let message = match IncomingMessage::parse(value) {
                    Ok(message) => message,
                    Err(error) => {
                        close_connection(&reader_control, error);
                        return;
                    }
                };
                match message {
                    IncomingMessage::Response { id, result } => {
                        if let Some(sender) = lock(&reader_control.state).pending.remove(&id) {
                            let _ = sender.send(Ok(result));
                        }
                    }
                    IncomingMessage::Error {
                        id,
                        code,
                        diagnostic,
                    } => {
                        if let Some(sender) = lock(&reader_control.state).pending.remove(&id) {
                            let error = if code == -32001 {
                                ClientError::Overloaded { diagnostic }
                            } else {
                                ClientError::Remote {
                                    rpc_code: code,
                                    diagnostic,
                                }
                            };
                            let _ = sender.send(Err(error));
                        }
                    }
                    IncomingMessage::Notification(notification) => {
                        let _ = notification_tx.send(notification);
                    }
                    IncomingMessage::ServerRequest(request) => {
                        let admitted = {
                            let mut state = lock(&reader_control.state);
                            !state.closed
                                && state.inbound_pending.len() < config.max_inbound_pending_requests
                                && state.inbound_pending.insert(request.id.clone())
                        };
                        if !admitted {
                            close_connection(&reader_control, ClientError::Protocol);
                            return;
                        }
                        tokio::select! {
                            changed = reader_shutdown_rx.changed() => {
                                if changed.is_err() || *reader_shutdown_rx.borrow() {
                                    return;
                                }
                            }
                            sent = server_request_tx.send(request) => {
                                if sent.is_err() {
                                    close_connection(&reader_control, ClientError::Closed);
                                    return;
                                }
                            }
                        }
                    }
                }
            }
        });

        let (joined_tx, _) = watch::channel(false);
        let completion = JoinCompletion(joined_tx.clone());
        let supervisor = tokio::spawn(async move {
            let _completion = completion;
            let _ = tokio::join!(reader_task, writer_task);
        });
        let owner = Arc::new(ConnectionOwner {
            control,
            supervisor: Mutex::new(Some(supervisor)),
            joined: joined_tx,
        });

        (
            RpcClient {
                owner,
                next_id: Arc::new(AtomicI64::new(1)),
                observer,
                config,
            },
            RpcEvents {
                notifications: notification_rx,
                server_requests: server_request_rx,
                closed: closed_rx,
            },
        )
    }
}

impl RpcClient {
    pub async fn request(&self, method: &str, params: Value) -> Result<Value, ClientError> {
        self.request_with_timeout(method, params, self.config.request_timeout)
            .await
    }

    pub(crate) async fn request_with_timeout(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, ClientError> {
        let runtime_request_id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let id = RpcId::Integer(runtime_request_id);
        let mut observation = self.observer.as_ref().and_then(|observer| {
            RuntimeRequestOperation::from_method(method).map(|operation| {
                let parent_operation_id = observer.parent_operation_id();
                observer.observe(|sequence| RuntimeRequestObservation::Started {
                    sequence,
                    runtime_request_id,
                    parent_operation_id: parent_operation_id.clone(),
                    operation,
                });
                PendingRuntimeObservation {
                    observer,
                    runtime_request_id,
                    parent_operation_id,
                    operation,
                    started: Instant::now(),
                    terminal: false,
                }
            })
        });
        let (reservation, frame) = match prepare_frame(
            json!({ "id": id, "method": method, "params": params }),
            self.owner.control.state.clone(),
            self.config,
            true,
        ) {
            Ok(frame) => frame,
            Err(error) => {
                let result = Err(error);
                finish_runtime_observation(observation.as_mut(), &result);
                return result;
            }
        };
        let (sender, receiver) = oneshot::channel();
        let outbound_sequence = match reservation.enqueue(frame, Some((id.clone(), sender))) {
            Ok(sequence) => sequence,
            Err(error) => {
                let result = Err(error);
                finish_runtime_observation(observation.as_mut(), &result);
                return result;
            }
        };
        let pending = PendingRequest {
            state: self.owner.control.state.clone(),
            id: id.clone(),
            outbound_sequence,
        };
        self.owner.control.writer_wakeup.notify_one();
        let result = match tokio::time::timeout(timeout, receiver).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(ClientError::Closed),
            Err(_) => Err(ClientError::Timeout),
        };
        drop(pending);
        finish_runtime_observation(observation.as_mut(), &result);
        result
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<(), ClientError> {
        let (reservation, frame) = prepare_frame(
            json!({ "method": method, "params": params }),
            self.owner.control.state.clone(),
            self.config,
            false,
        )?;
        reservation.enqueue(frame, None)?;
        self.owner.control.writer_wakeup.notify_one();
        Ok(())
    }

    pub async fn respond(&self, id: RpcId, result: Value) -> Result<(), ClientError> {
        self.send_server_response(id.clone(), json!({ "id": id, "result": result }))
            .await
    }

    pub async fn respond_error(
        &self,
        id: RpcId,
        code: i64,
        message: &'static str,
        data: Option<Value>,
    ) -> Result<(), ClientError> {
        let error = match data {
            Some(data) => json!({ "code": code, "message": message, "data": data }),
            None => json!({ "code": code, "message": message }),
        };
        self.send_server_response(id.clone(), json!({ "id": id, "error": error }))
            .await
    }

    pub fn abandon_server_request(&self, id: &RpcId) {
        lock(&self.owner.control.state).inbound_pending.remove(id);
    }

    async fn send_server_response(&self, id: RpcId, response: Value) -> Result<(), ClientError> {
        {
            let mut state = lock(&self.owner.control.state);
            if state.closed {
                return Err(ClientError::Closed);
            }
            if !state.inbound_pending.remove(&id) {
                return Err(ClientError::AlreadyResponded);
            }
        }
        let outbound = prepare_frame(
            response,
            self.owner.control.state.clone(),
            self.config,
            false,
        )
        .and_then(|(reservation, frame)| reservation.enqueue(frame, None));
        if let Err(error) = outbound {
            abort_connection(&self.owner.control, error.clone());
            return Err(error);
        }
        self.owner.control.writer_wakeup.notify_one();
        Ok(())
    }

    pub fn close(&self) {
        abort_connection(&self.owner.control, ClientError::Closed);
    }

    pub(crate) fn close_writer(&self) {
        close_connection(&self.owner.control, ClientError::Closed);
    }

    pub(crate) fn fail_generation(&self, error: ClientError) {
        abort_connection(&self.owner.control, error);
    }

    /// Waits until the connection-owned reader and writer tasks have both ended.
    /// Call [`RpcClient::close`] first when initiating shutdown locally; close
    /// terminates both I/O tasks even when the peer keeps stdout open.
    pub async fn wait_closed(&self) {
        let supervisor = lock(&self.owner.supervisor).take();
        if let Some(supervisor) = supervisor {
            let _ = supervisor.await;
            return;
        }
        let mut joined = self.owner.joined.subscribe();
        while !*joined.borrow() && joined.changed().await.is_ok() {}
    }
}

fn finish_runtime_observation(
    observation: Option<&mut PendingRuntimeObservation<'_>>,
    result: &Result<Value, ClientError>,
) {
    if let Some(observation) = observation {
        observation.finish(result);
    }
}

fn runtime_request_result(result: &Result<Value, ClientError>) -> RuntimeRequestResult {
    match result {
        Ok(_) => RuntimeRequestResult::Ok,
        Err(ClientError::Closed) => RuntimeRequestResult::Closed,
        Err(ClientError::Protocol | ClientError::AlreadyResponded) => {
            RuntimeRequestResult::Protocol
        }
        Err(ClientError::OutputLimitExceeded) => RuntimeRequestResult::OutputLimitExceeded,
        Err(ClientError::Timeout) => RuntimeRequestResult::Timeout,
        Err(ClientError::Overloaded { .. }) => RuntimeRequestResult::Overloaded,
        Err(ClientError::LocalAdmissionLimited) => RuntimeRequestResult::LocalAdmissionLimited,
        Err(ClientError::Remote { .. }) => RuntimeRequestResult::Remote,
        Err(
            ClientError::InvalidExecutable
            | ClientError::InvalidPrivateSkillsRelease
            | ClientError::InvalidProviderCatalog
            | ClientError::Spawn,
        ) => RuntimeRequestResult::Unavailable,
    }
}

fn close_connection(control: &ConnectionControl, error: ClientError) {
    let entries = {
        let mut state = lock(&control.state);
        if state.closed {
            return;
        }
        state.closed = true;
        // Admission, queueing, and the writer stop boundary share this lock. Once
        // closed becomes observable no sender can enqueue behind the shutdown.
        let _ = control.writer_shutdown.send(true);
        state.inbound_pending.clear();
        let queued_count = state.outgoing.len();
        let queued_bytes = state
            .outgoing
            .drain(..)
            .map(|frame| frame.resident_bytes)
            .sum::<usize>();
        state.outbound_queue_slots = state.outbound_queue_slots.saturating_sub(queued_count);
        state.outbound_resident_bytes = state.outbound_resident_bytes.saturating_sub(queued_bytes);
        std::mem::take(&mut state.pending)
    };
    for sender in entries.into_values() {
        let _ = sender.send(Err(error.clone()));
    }
    let _ = control.closed.send(Some(error));
    control.writer_wakeup.notify_waiters();
}

fn abort_connection(control: &ConnectionControl, error: ClientError) {
    close_connection(control, error);
    let _ = control.reader_shutdown.send(true);
}

fn prepare_frame(
    value: Value,
    state: Arc<Mutex<ConnectionState>>,
    config: RuntimeClientConfig,
    reserve_pending: bool,
) -> Result<(OutboundReservation, Vec<u8>), ClientError> {
    let reservation = OutboundReservation::begin(state, config, reserve_pending)?;
    let mut writer = BoundedFrameWriter::new(reservation, config);
    if serde_json::to_writer(&mut writer, &value).is_err() {
        return Err(writer.failure.take().unwrap_or(ClientError::Protocol));
    }
    writer.finish()
}

fn release_outbound_bytes(state: &Mutex<ConnectionState>, bytes: usize) {
    let mut state = lock(state);
    state.outbound_resident_bytes = state.outbound_resident_bytes.saturating_sub(bytes);
}

#[derive(Debug)]
pub(crate) enum BoundedLineError {
    Io,
    LimitExceeded,
}

pub(crate) async fn read_bounded_line<R>(
    reader: &mut R,
    max_line_bytes: usize,
) -> Result<Option<Vec<u8>>, BoundedLineError>
where
    R: AsyncBufRead + Unpin,
{
    let mut line = Vec::new();
    let mut pending_cr = false;
    loop {
        let (consumed, terminated, eof) = {
            let available = reader.fill_buf().await.map_err(|_| BoundedLineError::Io)?;
            if available.is_empty() {
                (0, false, true)
            } else {
                let content_len = available
                    .iter()
                    .position(|byte| *byte == b'\n')
                    .unwrap_or(available.len());
                let content = &available[..content_len];
                let terminated = content_len < available.len();
                if pending_cr && !(content.is_empty() && terminated) {
                    if line.len() >= max_line_bytes {
                        return Err(BoundedLineError::LimitExceeded);
                    }
                    line.push(b'\r');
                }
                let trailing_cr = content.last() == Some(&b'\r');
                let append_len = content.len() - usize::from(trailing_cr);
                if line
                    .len()
                    .checked_add(append_len)
                    .is_none_or(|len| len > max_line_bytes)
                {
                    return Err(BoundedLineError::LimitExceeded);
                }
                line.extend_from_slice(&content[..append_len]);
                pending_cr = trailing_cr && !terminated;
                (content_len + usize::from(terminated), terminated, false)
            }
        };
        reader.consume(consumed);
        if terminated {
            return Ok(Some(line));
        }
        if eof {
            if pending_cr {
                if line.len() >= max_line_bytes {
                    return Err(BoundedLineError::LimitExceeded);
                }
                line.push(b'\r');
            }
            return Ok((!line.is_empty()).then_some(line));
        }
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

#[cfg(test)]
mod tests {
    use std::io::Write as _;
    use std::sync::{Arc, Mutex};

    use tokio::io::BufReader;

    use super::{
        BoundedFrameWriter, BoundedLineError, ConnectionState, OutboundReservation,
        RuntimeClientConfig, read_bounded_line,
    };
    use crate::ClientError;

    #[tokio::test]
    async fn bounded_line_accepts_exact_payload_with_split_crlf() {
        let mut reader = BufReader::with_capacity(5, &b"abcd\r\n"[..]);

        let line = read_bounded_line(&mut reader, 4).await.unwrap();

        assert_eq!(line, Some(b"abcd".to_vec()));
    }

    #[tokio::test]
    async fn bounded_line_rejects_payload_over_limit_before_crlf() {
        let mut reader = BufReader::with_capacity(6, &b"abcde\r\n"[..]);

        let result = read_bounded_line(&mut reader, 4).await;

        assert!(matches!(result, Err(BoundedLineError::LimitExceeded)));
    }

    #[tokio::test]
    async fn bounded_line_preserves_lf_and_eof_semantics() {
        let mut lf_reader = BufReader::new(&b"abcd\n"[..]);
        let mut eof_reader = BufReader::new(&b"abcd"[..]);

        assert_eq!(
            read_bounded_line(&mut lf_reader, 4).await.unwrap(),
            Some(b"abcd".to_vec())
        );
        assert_eq!(
            read_bounded_line(&mut eof_reader, 4).await.unwrap(),
            Some(b"abcd".to_vec())
        );
    }

    #[test]
    fn concurrent_encoders_share_resident_byte_admission_before_enqueue() {
        let state = Arc::new(Mutex::new(ConnectionState::default()));
        let config = RuntimeClientConfig {
            max_outbound_frame_bytes: 8,
            max_outbound_resident_bytes: 8,
            max_outbound_queue_count: 2,
            ..RuntimeClientConfig::default()
        };
        let first = OutboundReservation::begin(state.clone(), config, false).unwrap();
        let second = OutboundReservation::begin(state, config, false).unwrap();
        let mut first = BoundedFrameWriter::new(first, config);
        let mut second = BoundedFrameWriter::new(second, config);

        first.write_all(b"123456").unwrap();
        assert_eq!(
            second.write_all(b"abc").unwrap_err().kind(),
            std::io::ErrorKind::Other
        );
        assert_eq!(second.failure, Some(ClientError::LocalAdmissionLimited));
    }
}
