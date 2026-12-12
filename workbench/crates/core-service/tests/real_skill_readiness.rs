use std::path::PathBuf;

use catalyst_codex_runtime_client::{
    ClientError, CodexRuntimeCommand, CodexRuntimeProcess, CodexRuntimeSession, SessionConfig,
    SessionError,
};
use catalyst_protocol::{
    CapabilityPackageKind, CapabilityPrewarmParams, DesktopArchitecture, DesktopPlatform,
    SkillReferenceSnapshot,
};

#[tokio::test]
#[ignore = "requires a verified Agent Runtime and encrypted private Skill Release"]
async fn real_runtime_catalogs_and_reports_readiness_for_the_expected_private_skill() {
    let app_server = PathBuf::from(std::env::var_os("CATALYST_APP_SERVER_BIN").unwrap());
    let private_skills =
        PathBuf::from(std::env::var_os("CATALYST_PRIVATE_SKILLS_RELEASE").unwrap());
    let expected_skill = std::env::var("CATALYST_EXPECT_PRIVATE_SKILL").unwrap();
    let command = CodexRuntimeCommand::new(app_server)
        .unwrap()
        .with_private_skills_release(private_skills)
        .unwrap();
    let process = CodexRuntimeProcess::spawn(command).unwrap();
    let (client, _events, guard) = process.connect().unwrap();
    let session = CodexRuntimeSession::initialize(
        client,
        SessionConfig::new(
            env!("CARGO_PKG_VERSION"),
            current_platform(),
            current_architecture(),
            vec!["nativeCodexThreads".to_string()],
        ),
    )
    .await
    .unwrap();

    let package = session
        .capability_catalog()
        .await
        .unwrap()
        .packages
        .into_iter()
        .find(|package| {
            package.id == expected_skill && package.kind == CapabilityPackageKind::Skill
        })
        .expect("expected private Skill is absent from the verified catalog");
    let expected = SkillReferenceSnapshot {
        id: package.id,
        version: package.version,
    };
    let readiness = session
        .prewarm_capabilities(CapabilityPrewarmParams {
            releases: vec![expected.clone()],
        })
        .await;
    match readiness {
        Ok(readiness) => assert!(readiness.ready.contains(&expected)),
        Err(SessionError::Transport(ClientError::Remote { diagnostic, .. }))
            if diagnostic.code.as_deref() == Some("private_skill_authorization_unavailable") => {}
        Err(error) => panic!("unexpected private Skill readiness failure: {error}"),
    }

    guard.shutdown().await.unwrap();
}

fn current_platform() -> DesktopPlatform {
    #[cfg(target_os = "windows")]
    return DesktopPlatform::Windows;
    #[cfg(target_os = "macos")]
    return DesktopPlatform::Macos;
    #[cfg(target_os = "linux")]
    return DesktopPlatform::Linux;
}

fn current_architecture() -> DesktopArchitecture {
    #[cfg(target_arch = "x86_64")]
    return DesktopArchitecture::X64;
    #[cfg(target_arch = "aarch64")]
    return DesktopArchitecture::Arm64;
}
