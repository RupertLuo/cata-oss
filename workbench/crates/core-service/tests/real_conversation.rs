use std::path::PathBuf;

#[tokio::test]
#[ignore = "requires CATALYST_APP_SERVER_BIN, production account, provider, and private Skill bundle"]
async fn real_runtime_discovers_private_skill_and_completes_a_projected_turn() {
    let executable = PathBuf::from(std::env::var_os("CATALYST_APP_SERVER_BIN").unwrap());
    let expected_skill = std::env::var("CATALYST_EXPECT_PRIVATE_SKILL").unwrap();
    let report = catalyst_core_service::run_conversation_smoke(executable, expected_skill)
        .await
        .unwrap();
    assert!(report.expected_skill_visible());
    assert!(report.expected_skill_selected());
    assert!(report.agent_confirmed());
    assert!(report.reasoning_observed());
}
