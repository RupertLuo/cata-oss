use std::io::Write;
use std::net::TcpListener;
use std::sync::mpsc;
use std::thread;
use std::time::Duration;

use serde_json::Value;
use serde_json::json;
use wiremock::Mock;
use wiremock::MockServer;
use wiremock::ResponseTemplate;
use wiremock::matchers::method;

use super::BrowserHostGateway;
use crate::BrowserToolConfig;
use crate::BrowserToolError;

#[path = "../../catalyst-auth-client/test-support/http_fixture.rs"]
mod http_fixture;

enum HostResponse {
    Disconnect,
    WaitForClient,
    Bytes(&'static str),
}

struct CommandServer {
    endpoint: String,
    release: Option<mpsc::Sender<()>>,
    worker: Option<thread::JoinHandle<Value>>,
}

impl CommandServer {
    fn start(response: HostResponse) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let (release, wait) = mpsc::channel();
        let worker = thread::spawn(move || {
            let (mut stream, _) = http_fixture::accept_request_connection(&listener).unwrap();
            let request = http_fixture::read_request(&mut stream).unwrap();
            assert!(request.starts_with("POST /v1/browser/commands HTTP/1.1\r\n"));
            let (_, body) = request.split_once("\r\n\r\n").unwrap();
            let command = serde_json::from_str(body).unwrap();
            match response {
                HostResponse::Disconnect => {}
                HostResponse::WaitForClient => {
                    let _ = wait.recv_timeout(Duration::from_secs(5));
                }
                HostResponse::Bytes(response) => {
                    stream.write_all(response.as_bytes()).unwrap();
                }
            }
            command
        });
        Self {
            endpoint,
            release: Some(release),
            worker: Some(worker),
        }
    }

    fn received_command(&mut self) -> Value {
        self.release.take();
        self.worker.take().unwrap().join().unwrap()
    }
}

impl Drop for CommandServer {
    fn drop(&mut self) {
        self.release.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

#[tokio::test]
async fn response_loss_after_receiving_command_has_unknown_outcome() {
    for response in [
        HostResponse::Disconnect,
        HostResponse::WaitForClient,
        HostResponse::Bytes("HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n{}"),
        HostResponse::Bytes("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\noops"),
        HostResponse::Bytes("HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nnull"),
    ] {
        let mut server = CommandServer::start(response);
        let config = BrowserToolConfig::from_values(&server.endpoint, "test-token").unwrap();
        let mut gateway = BrowserHostGateway::new(config).unwrap();
        gateway.client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(1))
            .build()
            .unwrap();
        let command = json!({"action": "click", "session": "test", "selector": "#submit"});

        let result = gateway.execute(command.clone()).await;
        let received = server.received_command();

        assert_eq!(received, command);
        assert!(matches!(result, Err(BrowserToolError::InvalidResponse)));
    }
}

#[tokio::test]
async fn connection_failure_remains_unavailable() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    drop(listener);
    let config = BrowserToolConfig::from_values(&endpoint, "test-token").unwrap();
    let gateway = BrowserHostGateway::new(config).unwrap();

    assert!(matches!(
        gateway.execute(json!({"action": "tabs"})).await,
        Err(BrowserToolError::Unavailable)
    ));
}

#[tokio::test]
async fn successful_http_responses_require_an_explicit_boolean_outcome() {
    for body in [
        json!({}),
        json!({"error": "host failed"}),
        json!({"ok": null}),
        json!({"ok": "true"}),
        json!({"ok": "false"}),
        json!({"ok": 1}),
        json!({"ok": []}),
        json!({"ok": {}}),
        json!({"content": [], "isError": true}),
    ] {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_body_json(body.clone()))
            .expect(1)
            .mount(&server)
            .await;
        let config = BrowserToolConfig::from_values(&server.uri(), "test-token").unwrap();
        let gateway = BrowserHostGateway::new(config).unwrap();

        assert!(
            matches!(
                gateway
                    .execute(json!({"action": "exec", "code": "submit()"}))
                    .await,
                Err(BrowserToolError::InvalidResponse)
            ),
            "invalid host response was accepted: {body}"
        );
    }
}

#[tokio::test]
async fn valid_outcomes_preserve_host_fields_and_http_failure_precedence() {
    for (status, body, expected) in [
        (
            200,
            json!({"ok": true, "data": null, "browserScope": {"accountEpoch": 3}}),
            json!({"ok": true, "data": null, "browserScope": {"accountEpoch": 3}}),
        ),
        (
            200,
            json!({"ok": false, "error": "rejected", "errorCode": "STALE_SCOPE"}),
            json!({"ok": false, "error": "rejected", "errorCode": "STALE_SCOPE"}),
        ),
        (
            500,
            json!({"ok": true, "error": "failed"}),
            json!({"ok": false, "error": "failed"}),
        ),
        (
            401,
            json!({"error": "Unauthorized."}),
            json!({"ok": false, "error": "Unauthorized."}),
        ),
    ] {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(status).set_body_json(body))
            .expect(1)
            .mount(&server)
            .await;
        let config = BrowserToolConfig::from_values(&server.uri(), "test-token").unwrap();
        let gateway = BrowserHostGateway::new(config).unwrap();

        assert_eq!(
            gateway.execute(json!({"action": "tabs"})).await.unwrap(),
            expected
        );
    }
}
