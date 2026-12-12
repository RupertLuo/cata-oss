// Responsibility: core RPC correlation, notification/server-request routing, bounded admission,
// caller detach/deadline semantics, and close joining/discarding owned work. Observer cases
// separately prove allowlisting, sanitized diagnostics and request-scope propagation.
// Fixture owner: this file; each case creates independent in-memory duplex IO, client and
// optional observer queue. Peer's actual reads control blocked-write/queued-close ordering.
// Trigger: connection framing, admission, observer or shutdown changes; select the named case.
// Minimum: cargo test --locked -p catalyst-codex-runtime-client --test connection <case> -- --exact
// <case> is the full test function name (320-testing commands); shared setup changes select target.
// Does not prove OS pipes/process reaping, a real Runtime producer, or platform qualification.

use std::time::Duration;

use catalyst_codex_runtime_client::ClientError;
use catalyst_codex_runtime_client::RemoteErrorDiagnostic;
use catalyst_codex_runtime_client::RpcConnection;
use catalyst_codex_runtime_client::RpcId;
use catalyst_codex_runtime_client::RuntimeClientConfig;
use catalyst_codex_runtime_client::{
    RuntimeRequestObservation, RuntimeRequestObserver, RuntimeRequestOperation,
    RuntimeRequestResult,
};
use serde_json::Value;
use serde_json::json;
use tokio::io::AsyncBufRead;
use tokio::io::AsyncBufReadExt;
use tokio::io::AsyncReadExt;
use tokio::io::AsyncWriteExt;
use tokio::io::BufReader;
use tokio::io::duplex;

tokio::task_local! {
    static TEST_PARENT_OPERATION_ID: Option<String>;
}

fn current_test_parent_operation_id() -> Option<String> {
    TEST_PARENT_OPERATION_ID
        .try_with(Clone::clone)
        .unwrap_or_default()
}

async fn read_request<R>(lines: &mut tokio::io::Lines<R>) -> Value
where
    R: AsyncBufRead + Unpin,
{
    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap()
}

#[tokio::test]
async fn observes_started_and_terminal_for_only_allowlisted_runtime_operations() {
    let (client_io, server_io) = duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (observation_tx, mut observations) = tokio::sync::mpsc::channel(4);
    let (client, _events) = RpcConnection::from_io_with_observer(
        client_read,
        client_write,
        Some(RuntimeRequestObserver::new(observation_tx)),
    );

    let response = tokio::spawn(async move {
        client
            .request(
                "thread/read",
                json!({
                    "threadId": "customer-thread-id",
                    "path": "/customer/private/path",
                    "prompt": "customer body",
                }),
            )
            .await
    });
    let mut lines = BufReader::new(server_read).lines();
    let request = read_request(&mut lines).await;
    server_write
        .write_all(format!("{{\"id\":{},\"result\":{{}}}}\n", request["id"]).as_bytes())
        .await
        .unwrap();

    assert_eq!(response.await.unwrap().unwrap(), json!({}));
    assert_eq!(
        observations.recv().await.unwrap(),
        RuntimeRequestObservation::Started {
            sequence: 1,
            runtime_request_id: 1,
            parent_operation_id: None,
            operation: RuntimeRequestOperation::ThreadRead,
        }
    );
    let RuntimeRequestObservation::Terminal {
        sequence,
        runtime_request_id,
        parent_operation_id,
        operation,
        result,
        duration_ms,
    } = observations.recv().await.unwrap()
    else {
        panic!("expected terminal observation")
    };
    assert_eq!(sequence, 2);
    assert_eq!(runtime_request_id, 1);
    assert_eq!(parent_operation_id, None);
    assert_eq!(operation, RuntimeRequestOperation::ThreadRead);
    assert_eq!(result, RuntimeRequestResult::Ok);
    assert!(duration_ms < 30_000);
    assert!(observations.try_recv().is_err());
}

#[tokio::test]
async fn full_observer_and_unknown_methods_never_change_rpc_results() {
    let (client_io, server_io) = duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (observation_tx, _observations) = tokio::sync::mpsc::channel(1);
    observation_tx
        .try_send(RuntimeRequestObservation::Started {
            sequence: 999,
            runtime_request_id: 999,
            parent_operation_id: None,
            operation: RuntimeRequestOperation::Initialize,
        })
        .unwrap();
    let (client, _events) = RpcConnection::from_io_with_observer(
        client_read,
        client_write,
        Some(RuntimeRequestObserver::new(observation_tx)),
    );
    let allowlisted = tokio::spawn({
        let client = client.clone();
        async move { client.request("catalyst/account/status", json!({})).await }
    });
    let unknown = tokio::spawn(async move {
        client
            .request("customer/controlled/method", json!({"secret": "value"}))
            .await
    });
    let mut lines = BufReader::new(server_read).lines();
    for _ in 0..2 {
        let request = read_request(&mut lines).await;
        server_write
            .write_all(
                format!("{{\"id\":{},\"result\":{{\"ok\":true}}}}\n", request["id"]).as_bytes(),
            )
            .await
            .unwrap();
    }

    assert_eq!(allowlisted.await.unwrap().unwrap()["ok"], true);
    assert_eq!(unknown.await.unwrap().unwrap()["ok"], true);
}

#[tokio::test]
async fn concurrent_completion_uses_emission_order_without_false_sequence_gaps() {
    let (client_io, server_io) = duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (observation_tx, mut observations) = tokio::sync::mpsc::channel(8);
    let (client, _events) = RpcConnection::from_io_with_observer(
        client_read,
        client_write,
        Some(RuntimeRequestObserver::new(observation_tx)),
    );
    let mut lines = BufReader::new(server_read).lines();

    let first = tokio::spawn({
        let client = client.clone();
        async move { client.request("thread/read", json!({})).await }
    });
    let first_request = read_request(&mut lines).await;
    let second = tokio::spawn({
        let client = client.clone();
        async move { client.request("thread/read", json!({})).await }
    });
    let second_request = read_request(&mut lines).await;
    server_write
        .write_all(
            format!(
                "{{\"id\":{},\"result\":{{\"order\":2}}}}\n",
                second_request["id"]
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    assert_eq!(second.await.unwrap().unwrap()["order"], 2);
    server_write
        .write_all(
            format!(
                "{{\"id\":{},\"result\":{{\"order\":1}}}}\n",
                first_request["id"]
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    assert_eq!(first.await.unwrap().unwrap()["order"], 1);

    let emitted = [
        observations.recv().await.unwrap(),
        observations.recv().await.unwrap(),
        observations.recv().await.unwrap(),
        observations.recv().await.unwrap(),
    ];
    let sequences = emitted
        .iter()
        .map(|observation| match observation {
            RuntimeRequestObservation::Started { sequence, .. }
            | RuntimeRequestObservation::Terminal { sequence, .. } => *sequence,
            RuntimeRequestObservation::ExportCut { final_sequence, .. } => *final_sequence,
        })
        .collect::<Vec<_>>();
    assert_eq!(sequences, vec![1, 2, 3, 4]);
    assert!(matches!(
        &emitted[2],
        RuntimeRequestObservation::Terminal {
            runtime_request_id: 2,
            ..
        }
    ));
    assert!(matches!(
        &emitted[3],
        RuntimeRequestObservation::Terminal {
            runtime_request_id: 1,
            ..
        }
    ));
}

#[tokio::test]
async fn request_scope_is_inherited_directly_but_not_by_background_tasks() {
    let (client_io, server_io) = duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (observation_tx, mut observations) = tokio::sync::mpsc::channel(8);
    let (client, _events) = RpcConnection::from_io_with_observer(
        client_read,
        client_write,
        Some(
            RuntimeRequestObserver::new(observation_tx)
                .with_parent_operation_id_provider(current_test_parent_operation_id),
        ),
    );
    let mut lines = BufReader::new(server_read).lines();
    let operation_id = "01234567-89ab-4def-8123-456789abcdef".to_owned();

    let direct = tokio::spawn(TEST_PARENT_OPERATION_ID.scope(Some(operation_id.clone()), {
        let client = client.clone();
        async move { client.request("thread/read", json!({})).await }
    }));
    let direct_request = read_request(&mut lines).await;
    server_write
        .write_all(format!("{{\"id\":{},\"result\":{{}}}}\n", direct_request["id"]).as_bytes())
        .await
        .unwrap();
    direct.await.unwrap().unwrap();

    #[expect(
        clippy::async_yields_async,
        reason = "the test must return the spawned handle before the mock server replies"
    )]
    let background =
        TEST_PARENT_OPERATION_ID
            .scope(Some(operation_id.clone()), {
                let client = client.clone();
                async move {
                    tokio::spawn(async move { client.request("thread/read", json!({})).await })
                }
            })
            .await;
    let background_request = read_request(&mut lines).await;
    server_write
        .write_all(format!("{{\"id\":{},\"result\":{{}}}}\n", background_request["id"]).as_bytes())
        .await
        .unwrap();
    background.await.unwrap().unwrap();

    let direct_started = observations.recv().await.unwrap();
    let _direct_terminal = observations.recv().await.unwrap();
    let background_started = observations.recv().await.unwrap();
    assert!(matches!(
        direct_started,
        RuntimeRequestObservation::Started { parent_operation_id: Some(id), .. }
            if id == operation_id
    ));
    assert!(matches!(
        background_started,
        RuntimeRequestObservation::Started {
            parent_operation_id: None,
            ..
        }
    ));
}

#[tokio::test]
async fn correlates_out_of_order_responses() {
    let (client_io, server_io) = duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, _events) = RpcConnection::from_io(client_read, client_write);

    let first = tokio::spawn({
        let client = client.clone();
        async move { client.request("first", json!({"value": 1})).await }
    });
    let second = tokio::spawn({
        let client = client.clone();
        async move { client.request("second", json!({"value": 2})).await }
    });

    let mut lines = BufReader::new(server_read).lines();
    let request_a = read_request(&mut lines).await;
    let request_b = read_request(&mut lines).await;
    for request in [&request_a, &request_b] {
        assert_eq!(request.as_object().unwrap().len(), 3);
        assert!(request.get("jsonrpc").is_none());
    }
    let first_id = [&request_a, &request_b]
        .into_iter()
        .find(|request| request["method"] == "first")
        .unwrap()["id"]
        .clone();
    let second_id = [&request_a, &request_b]
        .into_iter()
        .find(|request| request["method"] == "second")
        .unwrap()["id"]
        .clone();
    server_write
        .write_all(format!("{{\"id\":{second_id},\"result\":{{\"order\":2}}}}\n").as_bytes())
        .await
        .unwrap();
    server_write
        .write_all(format!("{{\"id\":{first_id},\"result\":{{\"order\":1}}}}\n").as_bytes())
        .await
        .unwrap();

    assert_eq!(second.await.unwrap().unwrap()["order"], 2);
    assert_eq!(first.await.unwrap().unwrap()["order"], 1);
}

#[tokio::test]
async fn returns_sanitized_remote_diagnostics_to_the_requester() {
    let (client_io, server_io) = duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, _events) = RpcConnection::from_io(client_read, client_write);

    let response = tokio::spawn(async move { client.request("account/login", json!({})).await });
    let mut lines = BufReader::new(server_read).lines();
    let request = read_request(&mut lines).await;
    let error = serde_json::to_vec(&json!({
        "id": request["id"],
        "error": {
            "code": -32000,
            "message": "login failed password=hunter2",
            "data": {
                "code": "INVALID_CREDENTIALS",
                "action": "retry with Authorization: Bearer secret-token",
                "request": {"password": "must-never-cross"}
            }
        }
    }))
    .unwrap();
    server_write.write_all(&error).await.unwrap();
    server_write.write_all(b"\n").await.unwrap();

    assert_eq!(
        response.await.unwrap().unwrap_err(),
        ClientError::Remote {
            rpc_code: -32000,
            diagnostic: RemoteErrorDiagnostic {
                outcome_unknown: false,
                code: Some("INVALID_CREDENTIALS".to_string()),
                message: Some("login failed password=[REDACTED]".to_string()),
                action: Some("retry with Authorization: [REDACTED]".to_string()),
            },
        }
    );
}

#[tokio::test]
async fn retains_sanitized_diagnostics_for_overloaded_requests() {
    let (client_io, server_io) = duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, _events) = RpcConnection::from_io(client_read, client_write);

    let response = tokio::spawn(async move { client.request("thread/read", json!({})).await });
    let mut lines = BufReader::new(server_read).lines();
    let request = read_request(&mut lines).await;
    let error = serde_json::to_vec(&json!({
        "id": request["id"],
        "error": {
            "code": -32001,
            "message": "retry with token=overload-secret",
            "data": {"code": "SERVER_OVERLOADED", "action": "retry later"}
        }
    }))
    .unwrap();
    server_write.write_all(&error).await.unwrap();
    server_write.write_all(b"\n").await.unwrap();

    assert_eq!(
        response.await.unwrap().unwrap_err(),
        ClientError::Overloaded {
            diagnostic: RemoteErrorDiagnostic {
                outcome_unknown: false,
                code: Some("SERVER_OVERLOADED".to_string()),
                message: Some("retry with token=[REDACTED]".to_string()),
                action: Some("retry later".to_string()),
            },
        }
    );
}

#[tokio::test]
async fn routes_notifications_without_a_pending_entry() {
    let (client_io, mut server_io) = duplex(64 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (_client, mut events) = RpcConnection::from_io(read, write);
    server_io
        .write_all(b"{\"method\":\"item/started\",\"params\":{\"threadId\":\"t1\"}}\n")
        .await
        .unwrap();

    let notification = events.notifications.recv().await.unwrap();
    assert_eq!(notification.method, "item/started");
    assert_eq!(notification.params["threadId"], "t1");
}

#[tokio::test]
async fn routes_server_requests_separately() {
    let (client_io, mut server_io) = duplex(64 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (_client, mut events) = RpcConnection::from_io(read, write);
    server_io
        .write_all(b"{\"id\":\"approval-7\",\"method\":\"item/commandExecution/requestApproval\",\"params\":{\"threadId\":\"t1\"}}\n")
        .await
        .unwrap();

    let request = events.server_requests.recv().await.unwrap();
    assert_eq!(request.id, RpcId::String("approval-7".to_string()));
    assert_eq!(request.method, "item/commandExecution/requestApproval");
}

#[tokio::test]
async fn responds_to_server_request_with_the_original_string_id() {
    let (client_io, mut server_io) = duplex(64 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (client, mut events) = RpcConnection::from_io(read, write);
    server_io
        .write_all(b"{\"id\":\"approval-7\",\"method\":\"item/commandExecution/requestApproval\",\"params\":{}}\n")
        .await
        .unwrap();

    let request = events.server_requests.recv().await.unwrap();
    client
        .respond(request.id, json!({"decision": "decline"}))
        .await
        .unwrap();

    let mut lines = BufReader::new(server_io).lines();
    assert_eq!(
        read_request(&mut lines).await,
        json!({"id": "approval-7", "result": {"decision": "decline"}})
    );
}

#[tokio::test]
async fn responds_to_server_request_errors_with_the_original_integer_id() {
    let (client_io, mut server_io) = duplex(64 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (client, mut events) = RpcConnection::from_io(read, write);
    server_io
        .write_all(b"{\"id\":23,\"method\":\"unknown/request\",\"params\":{}}\n")
        .await
        .unwrap();

    let request = events.server_requests.recv().await.unwrap();
    client
        .respond_error(
            request.id,
            -32601,
            "unsupported server request",
            Some(json!({"method": "unknown/request"})),
        )
        .await
        .unwrap();

    let mut lines = BufReader::new(server_io).lines();
    assert_eq!(
        read_request(&mut lines).await,
        json!({
            "id": 23,
            "error": {
                "code": -32601,
                "message": "unsupported server request",
                "data": {"method": "unknown/request"}
            }
        })
    );
}

#[tokio::test]
async fn rejects_a_second_response_to_the_same_server_request() {
    let (client_io, mut server_io) = duplex(64 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (client, mut events) = RpcConnection::from_io(read, write);
    server_io
        .write_all(b"{\"id\":\"approval-7\",\"method\":\"item/fileChange/requestApproval\",\"params\":{}}\n")
        .await
        .unwrap();

    let request = events.server_requests.recv().await.unwrap();
    client
        .respond(request.id.clone(), json!({"decision": "decline"}))
        .await
        .unwrap();
    assert_eq!(
        client
            .respond(request.id, json!({"decision": "accept"}))
            .await
            .unwrap_err(),
        ClientError::AlreadyResponded
    );

    let mut lines = BufReader::new(server_io).lines();
    let _first = read_request(&mut lines).await;
    assert!(
        tokio::time::timeout(Duration::from_millis(100), lines.next_line())
            .await
            .is_err()
    );
}

#[tokio::test]
async fn failed_server_response_closes_generation_and_releases_pending_work() {
    let config = RuntimeClientConfig {
        max_outbound_frame_bytes: 64,
        request_timeout: Duration::from_secs(5),
        ..RuntimeClientConfig::default()
    };
    let (client_io, server_io) = duplex(64 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, mut events) = RpcConnection::from_io_with_config(read, write, None, config);
    let pending = tokio::spawn({
        let client = client.clone();
        async move { client.request("x", Value::Null).await }
    });
    let mut lines = BufReader::new(server_read).lines();
    let _pending_request = read_request(&mut lines).await;
    server_write
        .write_all(b"{\"id\":7,\"method\":\"approval\",\"params\":{}}\n")
        .await
        .unwrap();
    let request = tokio::time::timeout(Duration::from_secs(1), events.server_requests.recv())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(
        client
            .respond(request.id, json!({"payload": "x".repeat(64)}))
            .await
            .unwrap_err(),
        ClientError::LocalAdmissionLimited
    );
    tokio::time::timeout(Duration::from_secs(1), events.closed.changed())
        .await
        .expect("failed server response should close the RPC generation")
        .unwrap();
    assert_eq!(
        events.closed.borrow().clone(),
        Some(ClientError::LocalAdmissionLimited)
    );
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), pending)
            .await
            .expect("pending Runtime work should be released by generation close")
            .unwrap()
            .unwrap_err(),
        ClientError::LocalAdmissionLimited
    );
}

#[tokio::test]
async fn inbound_server_request_count_is_hard_bounded() {
    let config = RuntimeClientConfig {
        max_inbound_pending_requests: 1,
        ..RuntimeClientConfig::default()
    };
    let (client_io, mut server_io) = duplex(64 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (_client, mut events) = RpcConnection::from_io_with_config(read, write, None, config);
    server_io
        .write_all(b"{\"id\":1,\"method\":\"approval\",\"params\":{}}\n")
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), events.server_requests.recv())
        .await
        .unwrap()
        .unwrap();
    server_io
        .write_all(b"{\"id\":2,\"method\":\"approval\",\"params\":{}}\n")
        .await
        .unwrap();

    tokio::time::timeout(Duration::from_secs(1), events.closed.changed())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(events.closed.borrow().clone(), Some(ClientError::Protocol));
}

#[tokio::test]
async fn abandoning_server_request_is_idempotent_and_releases_inbound_capacity() {
    let config = RuntimeClientConfig {
        max_inbound_pending_requests: 1,
        ..RuntimeClientConfig::default()
    };
    let (client_io, mut server_io) = duplex(64 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (client, mut events) = RpcConnection::from_io_with_config(read, write, None, config);
    server_io
        .write_all(b"{\"id\":1,\"method\":\"approval\",\"params\":{}}\n")
        .await
        .unwrap();
    let request = events.server_requests.recv().await.unwrap();

    client.abandon_server_request(&request.id);
    client.abandon_server_request(&request.id);
    server_io
        .write_all(b"{\"id\":2,\"method\":\"approval\",\"params\":{}}\n")
        .await
        .unwrap();

    assert_eq!(
        events.server_requests.recv().await.unwrap().id,
        RpcId::Integer(2)
    );
    assert!(events.closed.borrow().is_none());
}

#[tokio::test]
async fn invalid_json_closes_with_protocol_error() {
    let (client_io, mut server_io) = duplex(64 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (_client, mut events) = RpcConnection::from_io(read, write);
    server_io.write_all(b"{not-json}\n").await.unwrap();

    events.closed.changed().await.unwrap();
    assert_eq!(events.closed.borrow().clone(), Some(ClientError::Protocol));
}

#[tokio::test]
async fn stdout_limit_accepts_the_exact_boundary_and_rejects_chunked_overflow() {
    let config = RuntimeClientConfig {
        max_stdout_line_bytes: 34,
        ..RuntimeClientConfig::default()
    };
    let (client_io, mut server_io) = duplex(8);
    let (read, write) = tokio::io::split(client_io);
    let (_client, mut events) = RpcConnection::from_io_with_config(read, write, None, config);
    let exact = br#"{"method":"x","params":"12345678"}"#;
    assert_eq!(exact.len(), 34);
    for chunk in exact.chunks(3) {
        server_io.write_all(chunk).await.unwrap();
    }
    server_io.write_all(b"\n").await.unwrap();
    let notification = events.notifications.recv().await.unwrap();
    assert_eq!(notification.method, "x");

    for chunk in [b"12345678".as_slice(); 4] {
        server_io.write_all(chunk).await.unwrap();
    }
    server_io.write_all(b"xxx").await.unwrap();
    events.closed.changed().await.unwrap();
    assert_eq!(
        events.closed.borrow().clone(),
        Some(ClientError::OutputLimitExceeded)
    );
}

#[test]
fn production_transport_limits_preserve_128_mib_single_frames() {
    let config = RuntimeClientConfig::default();
    assert_eq!(config.max_stdout_line_bytes, 128 * 1024 * 1024);
    assert_eq!(config.max_outbound_frame_bytes, 128 * 1024 * 1024);
    assert_eq!(config.max_outbound_resident_bytes, 256 * 1024 * 1024);
    assert_eq!(config.max_inbound_pending_requests, 64);
}

#[tokio::test]
async fn outbound_single_frame_limit_is_local_admission_failure() {
    let config = RuntimeClientConfig {
        max_outbound_frame_bytes: 32,
        ..RuntimeClientConfig::default()
    };
    let (client_io, _server_io) = duplex(64);
    let (read, write) = tokio::io::split(client_io);
    let (client, _events) = RpcConnection::from_io_with_config(read, write, None, config);

    assert_eq!(
        client
            .notify("oversized", json!({"payload": "x".repeat(32)}))
            .await
            .unwrap_err(),
        ClientError::LocalAdmissionLimited
    );
}

#[tokio::test]
async fn local_admission_distinguishes_pending_count_and_resident_bytes() {
    let pending_config = RuntimeClientConfig {
        max_pending_requests: 1,
        request_timeout: Duration::from_secs(5),
        ..RuntimeClientConfig::default()
    };
    let (client_io, server_io) = duplex(64 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (client, _events) = RpcConnection::from_io_with_config(read, write, None, pending_config);
    let first = tokio::spawn({
        let client = client.clone();
        async move { client.request("first", json!({})).await }
    });
    let mut lines = BufReader::new(server_io).lines();
    let _first_request = read_request(&mut lines).await;
    assert_eq!(
        client.request("second", json!({})).await.unwrap_err(),
        ClientError::LocalAdmissionLimited
    );
    first.abort();

    let bytes_config = RuntimeClientConfig {
        max_outbound_resident_bytes: 160,
        ..RuntimeClientConfig::default()
    };
    let (client_io, mut server_io) = duplex(1);
    let (read, write) = tokio::io::split(client_io);
    let (client, _events) = RpcConnection::from_io_with_config(read, write, None, bytes_config);
    client
        .notify("first", json!({"payload": "x".repeat(48)}))
        .await
        .unwrap();
    let mut first_byte = [0_u8];
    tokio::time::timeout(
        Duration::from_secs(1),
        server_io.read_exact(&mut first_byte),
    )
    .await
    .expect("first frame should own resident bytes while writing")
    .unwrap();
    assert_eq!(
        client
            .notify("second", json!({"payload": "x".repeat(48)}))
            .await
            .unwrap_err(),
        ClientError::LocalAdmissionLimited
    );
}

#[tokio::test]
async fn detached_queued_request_releases_its_queue_and_byte_admission() {
    let config = RuntimeClientConfig {
        max_outbound_resident_bytes: 512,
        max_outbound_queue_count: 1,
        request_timeout: Duration::from_secs(5),
        ..RuntimeClientConfig::default()
    };
    let (client_io, mut server_io) = duplex(1);
    let (read, write) = tokio::io::split(client_io);
    let (observation_tx, mut observations) = tokio::sync::mpsc::channel(4);
    let (client, _events) = RpcConnection::from_io_with_config(
        read,
        write,
        Some(RuntimeRequestObserver::new(observation_tx)),
        config,
    );
    client
        .notify("block-writer", json!({"payload": "x".repeat(128)}))
        .await
        .unwrap();
    let mut first_byte = [0_u8];
    tokio::time::timeout(
        Duration::from_secs(1),
        server_io.read_exact(&mut first_byte),
    )
    .await
    .expect("writer should enter the gated current frame")
    .unwrap();

    let queued = tokio::spawn({
        let client = client.clone();
        async move {
            client
                .request("thread/read", json!({"payload": "y".repeat(128)}))
                .await
        }
    });
    tokio::time::timeout(Duration::from_secs(1), observations.recv())
        .await
        .expect("queued request should reach admission")
        .expect("started observation");
    queued.abort();
    assert!(
        tokio::time::timeout(Duration::from_secs(1), queued)
            .await
            .unwrap()
            .unwrap_err()
            .is_cancelled()
    );

    client
        .notify("replacement", json!({"payload": "z".repeat(128)}))
        .await
        .expect("detaching a queued request releases queue and byte ownership");
}

#[tokio::test]
async fn timed_out_queued_request_releases_its_queue_and_byte_admission() {
    let config = RuntimeClientConfig {
        max_outbound_resident_bytes: 512,
        max_outbound_queue_count: 1,
        request_timeout: Duration::from_millis(25),
        ..RuntimeClientConfig::default()
    };
    let (client_io, mut server_io) = duplex(1);
    let (read, write) = tokio::io::split(client_io);
    let (client, _events) = RpcConnection::from_io_with_config(read, write, None, config);
    client
        .notify("block-writer", json!({"payload": "x".repeat(128)}))
        .await
        .unwrap();
    let mut first_byte = [0_u8];
    tokio::time::timeout(
        Duration::from_secs(1),
        server_io.read_exact(&mut first_byte),
    )
    .await
    .expect("writer should enter the gated current frame")
    .unwrap();

    assert_eq!(
        tokio::time::timeout(
            Duration::from_secs(1),
            client.request("queued", json!({"payload": "y".repeat(128)})),
        )
        .await
        .expect("queued request should reach its injected deadline")
        .unwrap_err(),
        ClientError::Timeout
    );
    client
        .notify("replacement", json!({"payload": "z".repeat(128)}))
        .await
        .expect("timing out a queued request releases queue and byte ownership");
}

#[tokio::test]
async fn close_interrupts_a_writer_blocked_inside_write_all() {
    let (client_io, mut server_io) = duplex(1);
    let (read, write) = tokio::io::split(client_io);
    let (client, _events) = RpcConnection::from_io(read, write);
    client
        .notify("blocked", json!({"payload": "x".repeat(4096)}))
        .await
        .unwrap();
    let mut first_byte = [0_u8];
    tokio::time::timeout(
        Duration::from_secs(1),
        server_io.read_exact(&mut first_byte),
    )
    .await
    .expect("writer should enter the current frame before close")
    .unwrap();

    client.close();
    tokio::time::timeout(Duration::from_secs(1), client.wait_closed())
        .await
        .expect("close must cancel a blocked writer");
}

#[tokio::test]
async fn large_malformed_line_closes_with_protocol_error() {
    let (client_io, mut server_io) = duplex(10 * 1024 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (_client, mut events) = RpcConnection::from_io(read, write);
    let oversized = vec![b'x'; 8 * 1024 * 1024 + 1];
    server_io.write_all(&oversized).await.unwrap();
    server_io.write_all(b"\n").await.unwrap();

    events.closed.changed().await.unwrap();
    assert_eq!(events.closed.borrow().clone(), Some(ClientError::Protocol));
}

#[tokio::test]
async fn accepts_large_valid_responses_used_by_image_threads() {
    let (client_io, server_io) = duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, _events) = RpcConnection::from_io(client_read, client_write);

    let response = tokio::spawn(async move { client.request("thread/read", json!({})).await });
    let mut lines = BufReader::new(server_read).lines();
    let request = read_request(&mut lines).await;
    let payload = "x".repeat(9 * 1024 * 1024);
    let encoded = serde_json::to_vec(&json!({
        "id": request["id"],
        "result": { "payload": payload },
    }))
    .unwrap();
    server_write.write_all(&encoded).await.unwrap();
    server_write.write_all(b"\n").await.unwrap();

    let result = response.await.unwrap().unwrap();
    assert_eq!(result["payload"].as_str().unwrap().len(), 9 * 1024 * 1024);
}

#[tokio::test]
async fn closes_every_pending_request_when_stdout_ends() {
    let (client_io, server_io) = duplex(64 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (client, _events) = RpcConnection::from_io(read, write);
    let first = tokio::spawn({
        let client = client.clone();
        async move { client.request("first", json!({})).await }
    });
    let second = tokio::spawn(async move { client.request("second", json!({})).await });
    drop(server_io);

    let first_error = tokio::time::timeout(Duration::from_secs(1), first)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    let second_error = tokio::time::timeout(Duration::from_secs(1), second)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(first_error, ClientError::Closed);
    assert_eq!(second_error, ClientError::Closed);
}

#[tokio::test]
async fn close_rejects_new_work_and_joins_owned_io_tasks() {
    let (client_io, _server_io) = duplex(64 * 1024);
    let (read, write) = tokio::io::split(client_io);
    let (client, events) = RpcConnection::from_io(read, write);

    client.close();

    assert_eq!(
        client.request("after/close", json!({})).await.unwrap_err(),
        ClientError::Closed
    );
    assert_eq!(
        client.notify("after/close", json!({})).await.unwrap_err(),
        ClientError::Closed
    );
    tokio::time::timeout(Duration::from_secs(1), client.wait_closed())
        .await
        .expect("connection-owned reader and writer tasks should terminate");
    assert_eq!(events.closed.borrow().clone(), Some(ClientError::Closed));
}

#[tokio::test]
async fn close_linearizes_with_enqueue_and_writer_shutdown_discards_the_queued_tail() {
    let (client_io, server_io) = duplex(64);
    let (read, write) = tokio::io::split(client_io);
    let (client, _events) = RpcConnection::from_io(read, write);
    let mut reader = BufReader::new(server_io);

    client
        .notify("before/close", json!({"payload": "x".repeat(1024)}))
        .await
        .unwrap();
    assert!(
        !tokio::time::timeout(Duration::from_secs(1), reader.fill_buf())
            .await
            .expect("writer should enter the current frame before enqueue and close")
            .unwrap()
            .is_empty()
    );
    client
        .notify("queued/before/close", json!({"payload": "must-not-cross"}))
        .await
        .unwrap();

    client.close();
    assert_eq!(
        client.notify("after/close", json!({})).await.unwrap_err(),
        ClientError::Closed
    );

    let mut lines = reader.lines();
    assert_eq!(read_request(&mut lines).await["method"], "before/close");
    let tail = tokio::time::timeout(Duration::from_secs(1), lines.next_line())
        .await
        .expect("writer shutdown should close the stream instead of draining its queued tail")
        .unwrap();
    assert!(tail.is_none());
}

#[tokio::test]
async fn caller_detach_discards_its_late_response_without_closing_the_connection() {
    let (client_io, server_io) = duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (observation_tx, mut observations) = tokio::sync::mpsc::channel(4);
    let (client, _events) = RpcConnection::from_io_with_observer(
        client_read,
        client_write,
        Some(RuntimeRequestObserver::new(observation_tx)),
    );
    let detached = tokio::spawn({
        let client = client.clone();
        async move { client.request("thread/read", json!({})).await }
    });
    let mut lines = BufReader::new(server_read).lines();
    let detached_request = read_request(&mut lines).await;

    detached.abort();
    assert!(detached.await.unwrap_err().is_cancelled());
    assert!(matches!(
        observations.recv().await.unwrap(),
        RuntimeRequestObservation::Started {
            sequence: 1,
            runtime_request_id: 1,
            ..
        }
    ));
    assert!(matches!(
        observations.recv().await.unwrap(),
        RuntimeRequestObservation::Terminal {
            sequence: 2,
            runtime_request_id: 1,
            result: RuntimeRequestResult::CallerDetached,
            ..
        }
    ));
    server_write
        .write_all(
            format!(
                "{{\"id\":{},\"result\":{{\"late\":true}}}}\n",
                detached_request["id"]
            )
            .as_bytes(),
        )
        .await
        .unwrap();

    let next = tokio::spawn({
        let client = client.clone();
        async move { client.request("next", json!({})).await }
    });
    let next_request = read_request(&mut lines).await;
    server_write
        .write_all(
            format!(
                "{{\"id\":{},\"result\":{{\"current\":true}}}}\n",
                next_request["id"]
            )
            .as_bytes(),
        )
        .await
        .unwrap();

    assert_eq!(next.await.unwrap().unwrap(), json!({"current": true}));
}

#[tokio::test]
async fn request_deadline_discards_late_response_without_cancelling_runtime_work() {
    let (client_io, server_io) = duplex(64 * 1024);
    let (client_read, client_write) = tokio::io::split(client_io);
    let (server_read, mut server_write) = tokio::io::split(server_io);
    let (client, _events) = RpcConnection::from_io_with_config(
        client_read,
        client_write,
        None,
        RuntimeClientConfig {
            request_timeout: Duration::from_millis(50),
            ..RuntimeClientConfig::default()
        },
    );
    let timed_out = tokio::spawn({
        let client = client.clone();
        async move { client.request("slow", json!({})).await }
    });
    let mut lines = BufReader::new(server_read).lines();
    let timed_out_request = read_request(&mut lines).await;

    assert_eq!(timed_out.await.unwrap().unwrap_err(), ClientError::Timeout);
    server_write
        .write_all(
            format!(
                "{{\"id\":{},\"result\":{{\"late\":true}}}}\n",
                timed_out_request["id"]
            )
            .as_bytes(),
        )
        .await
        .unwrap();

    let next = tokio::spawn({
        let client = client.clone();
        async move { client.request("after/timeout", json!({})).await }
    });
    let next_request = read_request(&mut lines).await;
    server_write
        .write_all(
            format!(
                "{{\"id\":{},\"result\":{{\"current\":true}}}}\n",
                next_request["id"]
            )
            .as_bytes(),
        )
        .await
        .unwrap();

    assert_eq!(next.await.unwrap().unwrap(), json!({"current": true}));
}
