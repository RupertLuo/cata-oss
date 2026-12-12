//! Real MCP producer JSON must deserialize and validate in the Rust Local API consumer.
use std::{path::Path, process::Command};

use catalyst_local_api::ppt_pro::{PptProChatAction, PptProChatRequest};

#[test]
fn managed_mcp_serialization_matches_ppt_pro_dto_and_intake() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let output =
        Command::new(std::env::var_os("CATALYST_TEST_NODE_PATH").unwrap_or_else(|| "node".into()))
            .arg(root.join("apps/desktop/electron/fixtures/ppt-pro-wire-contract.mjs"))
            .output()
            .expect("Node is required to exercise the actual MCP serializer");
    assert!(
        output.status.success(),
        "MCP serializer failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let requests: Vec<PptProChatRequest> = serde_json::from_slice(&output.stdout)
        .expect("MCP-produced JSON must decode with the real strict Local API DTO");
    assert_eq!(requests.len(), 2);
    assert!(matches!(
        requests[0].operation,
        PptProChatAction::ListTemplates
    ));
    assert!(
        matches!(&requests[1].operation, PptProChatAction::PrepareTemplate { template_id } if template_id == "personal-contract-template")
    );
    for request in requests {
        assert_eq!(request.thread_id, "contract-origin");
        assert_eq!(request.turn_id, "contract-turn");
        assert_eq!(request.item_id, "contract-item");
    }
}
