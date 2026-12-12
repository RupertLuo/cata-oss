// Responsibility (core): ephemeral IPv4 loopback binding, real WebSocket live/replay delivery,
// replay-gap resync and socket Close; journal state transitions remain in events.rs.
// Fixture owner: this file's with_server, a fresh listener/state per case; bounded scenario and
// server futures join, with shutdown signaled before propagating scenario panic/timeout.
// Trigger: loopback/WS lifecycle, replay framing or this shared server fixture.
// Minimum: cargo test --locked -p catalyst-local-api --test server <case> -- --exact
// Use a full case name per 320; omit filter only for shared fixture/target-wide changes.
// Does not prove remote reachability, every framework-owned upgrade task, or real Desktop IPC.

use catalyst_local_api::{
    AccountSnapshot, ApiState, BootstrapSnapshot, CapabilityToken, EventJournal, LoopbackServer,
    ProductSnapshot, ProductState, RequestAuthenticator, RuntimeSnapshot,
};
use std::future::Future;
use std::net::SocketAddr;
use std::panic::AssertUnwindSafe;
use std::time::Duration;

use futures_util::{FutureExt, StreamExt};
use http::HeaderValue;
use tokio::sync::oneshot;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::Message;

const SCENARIO_TIMEOUT: Duration = Duration::from_secs(5);

async fn with_server<F, Fut>(state: ApiState, scenario: F)
where
    F: FnOnce(SocketAddr) -> Fut,
    Fut: Future<Output = ()>,
{
    let server = LoopbackServer::bind(state).await.unwrap();
    let address = server.addr();
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    let serve = server.serve_until(async move {
        let _ = shutdown_rx.await;
    });
    let run = async move {
        let result = AssertUnwindSafe(tokio::time::timeout(SCENARIO_TIMEOUT, async move {
            scenario(address).await;
        }))
        .catch_unwind()
        .await;
        let _ = shutdown_tx.send(());
        result
    };
    // Both futures belong to this fixture: a failed assertion drops the client
    // sockets, requests shutdown, and finishes or cancels the server before panic.
    let (server_result, scenario_result) =
        tokio::join!(tokio::time::timeout(SCENARIO_TIMEOUT * 2, serve), run);
    match scenario_result {
        Err(panic) => std::panic::resume_unwind(panic),
        Ok(result) => result.expect("WebSocket scenario must finish within its deadline"),
    }
    server_result
        .expect("loopback server must stop after its clients close")
        .expect("loopback server must shut down successfully");
}

fn test_state(capacity: usize) -> (ApiState, String, EventJournal) {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let journal = EventJournal::new("service-1", capacity);
    let state = ApiState::new(
        RequestAuthenticator::new(token, ["http://tauri.localhost"]),
        BootstrapSnapshot::new("service-1", ProductState::Ready, 36),
        ProductSnapshot::new(
            1,
            ProductState::Ready,
            AccountSnapshot::active(),
            RuntimeSnapshot::ready(36),
        ),
        journal.clone(),
    );
    (state, secret, journal)
}

fn websocket_request(address: std::net::SocketAddr, after: u64, secret: &str) -> http::Request<()> {
    let mut request = format!("ws://{address}/v1/events?after={after}")
        .into_client_request()
        .unwrap();
    request.headers_mut().insert(
        http::header::ORIGIN,
        HeaderValue::from_static("http://tauri.localhost"),
    );
    request.headers_mut().insert(
        http::header::AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {secret}")).unwrap(),
    );
    request
}

async fn json_message(
    socket: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
) -> serde_json::Value {
    let message = socket.next().await.unwrap().unwrap();
    serde_json::from_slice(&message.into_data()).unwrap()
}

#[tokio::test]
async fn server_binds_only_an_ephemeral_ipv4_loopback_address() {
    let (state, _secret, _journal) = test_state(8);
    let server = LoopbackServer::bind(state).await.unwrap();
    assert!(server.addr().ip().is_ipv4());
    assert!(server.addr().ip().is_loopback());
    assert_ne!(server.addr().port(), 0);
}

#[tokio::test]
async fn websocket_streams_live_events_and_replays_from_sequence() {
    let (state, secret, journal) = test_state(8);
    with_server(state, |address| async move {
        let (mut socket, _) = connect_async(websocket_request(address, 0, &secret))
            .await
            .unwrap();
        journal.publish(1, "runtime.ready", serde_json::json!({}));
        journal.publish(2, "account.updated", serde_json::json!({}));
        assert_eq!(json_message(&mut socket).await["sequence"], 1);
        assert_eq!(json_message(&mut socket).await["sequence"], 2);
        socket.close(None).await.unwrap();

        let (mut replay, _) = connect_async(websocket_request(address, 1, &secret))
            .await
            .unwrap();
        assert_eq!(json_message(&mut replay).await["sequence"], 2);
        replay.close(None).await.unwrap();
    })
    .await;
}

#[tokio::test]
async fn websocket_requires_resync_when_replay_falls_out_of_the_ring() {
    let (state, secret, journal) = test_state(1);
    journal.publish(1, "first", serde_json::json!({}));
    journal.publish(2, "second", serde_json::json!({}));
    with_server(state, |address| async move {
        let (mut socket, _) = connect_async(websocket_request(address, 0, &secret))
            .await
            .unwrap();
        assert_eq!(
            json_message(&mut socket).await,
            serde_json::json!({"kind": "resyncRequired", "latest": 2})
        );
        assert!(matches!(
            socket.next().await.unwrap().unwrap(),
            Message::Close(_)
        ));
    })
    .await;
}
