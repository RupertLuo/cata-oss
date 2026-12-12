use catalyst_release_runtime::{
    RuntimePlatform, RuntimeReleaseLock, SkillReleaseLock, prepare_runtime,
};

#[tokio::test]
#[ignore = "downloads the private GitHub Runtime and Skill releases"]
async fn prepares_the_pinned_real_release() {
    let runtime: RuntimeReleaseLock =
        serde_json::from_str(include_str!("../../../runtime/runtime-release.lock.json")).unwrap();
    let skills: SkillReleaseLock =
        serde_json::from_str(include_str!("../../../runtime/skill-release.lock.json")).unwrap();
    let cache = tempfile::tempdir().unwrap();

    let platform = RuntimePlatform::current().unwrap();
    let prepared = prepare_runtime(&runtime, &skills, platform, cache.path())
        .await
        .unwrap();

    assert!(prepared.app_server.is_file());
    assert!(prepared.private_skills_release.is_dir());
    let identity = runtime.platform(platform).unwrap();
    assert_eq!(prepared.codex_revision, identity.codex_revision);
    assert_eq!(
        prepared.protocol_schema_digest,
        identity.protocol_schema_digest
    );
    assert_eq!(prepared.skill_release_sequence, skills.release_sequence);
}
