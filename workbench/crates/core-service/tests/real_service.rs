use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use catalyst_core_service::SidecarBootstrap;
use reqwest::header::{AUTHORIZATION, ORIGIN};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[tokio::test]
#[ignore = "requires CATALYST_APP_SERVER_BIN"]
async fn real_service_exposes_only_the_authenticated_stable_boundary() {
    let app_server = PathBuf::from(std::env::var_os("CATALYST_APP_SERVER_BIN").unwrap());
    let settings_file = std::env::temp_dir().join(format!(
        "catalyst-real-service-settings-{}.json",
        std::process::id()
    ));
    let selected_channel_dir = std::env::temp_dir().join(format!(
        "catalyst-real-service-selected-channel-{}",
        std::process::id()
    ));
    let conversation_workspace_root =
        std::env::temp_dir().join(format!("catalyst-real-service-cw-{}", std::process::id()));
    let mut child = Command::new(env!("CARGO_BIN_EXE_catalyst-core-service"))
        .arg("serve")
        .arg("--app-server")
        .arg(app_server)
        .arg("--settings-file")
        .arg(&settings_file)
        .arg("--selected-channel-dir")
        .arg(&selected_channel_dir)
        .arg("--conversation-workspace-root")
        .arg(&conversation_workspace_root)
        .arg("--selected-channel-server-url")
        .arg("https://hz.wisetokenai.com/wechat-hub")
        .arg("--selected-channel-rss-server-url")
        .arg("https://hz.wisetokenai.com/rss-hub-green")
        .arg("--origin")
        .arg("http://tauri.localhost")
        .arg("--shutdown-on-stdin-eof")
        .arg("--transport")
        .arg("tcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut stdout = BufReader::new(stdout);
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(15), stdout.read_line(&mut line))
        .await
        .expect("service bootstrap timed out")
        .unwrap();
    let bootstrap: SidecarBootstrap = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(bootstrap.api_version(), "v1");
    assert!(bootstrap.address().ip().is_loopback());

    // The sidecar binds loopback, and `reqwest::Client::new()` adopts the ambient proxy — on
    // Windows from the system proxy setting, whose loopback exclusions reqwest does not honour —
    // which would hand these requests to a proxy that has no route back to an ephemeral port.
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for path in ["bootstrap", "snapshot"] {
        let response = client
            .get(format!("http://{}/v1/{path}", bootstrap.address()))
            .header(ORIGIN, "http://tauri.localhost")
            .header(
                AUTHORIZATION,
                format!("Bearer {}", bootstrap.capability_token()),
            )
            .send()
            .await
            .unwrap();
        assert!(response.status().is_success());
        let body = response.text().await.unwrap();
        assert!(body.contains("\"privateProtocolVersion\":36"));
        assert!(!body.contains(bootstrap.capability_token()));
    }

    let mut second_line = String::new();
    assert!(
        tokio::time::timeout(
            Duration::from_millis(200),
            stdout.read_line(&mut second_line)
        )
        .await
        .is_err()
    );
    drop(child.stdin.take());
    let status = tokio::time::timeout(Duration::from_secs(10), child.wait())
        .await
        .expect("service shutdown timed out")
        .unwrap();
    assert!(status.success());
    let _ = std::fs::remove_file(settings_file);
    let _ = std::fs::remove_dir_all(selected_channel_dir);
    let _ = std::fs::remove_dir_all(conversation_workspace_root);
}
