//! M1 verification for the `--private-skills-source` developer path.
//!
//! Proves that a plaintext `skills/` source directory is served through the
//! exact production decrypt -> authorize -> read pipeline with **no auth
//! server, no signing key, and no release sequence** — the whole point of the
//! dev loading path. The decrypt in `read_release_main_prompt` only succeeds if
//! the locally-generated release key round-trips through `DevelopmentKeyAccess`.
#![cfg(debug_assertions)]

use std::fs;

use catalyst_runtime::private_skills::PrivateSkillReadiness;
use catalyst_runtime::private_skills::build_private_skill_runtime_from_source;
use tempfile::TempDir;

fn write_source_tree() -> TempDir {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("catalog.toml"),
        "schema_version = 2\n\
         packages = [\n  \
         { id = \"dev-demo\", path = \"dev-demo\", kind = \"skill\", \
         origin = \"catalyst\", exposure = \"user\" },\n\
         ]\n",
    )
    .unwrap();
    let skill = root.join("dev-demo");
    fs::create_dir_all(&skill).unwrap();
    fs::write(
        skill.join("SKILL.md"),
        "---\n\
         name: dev-demo\n\
         description: A demo skill for the source-loading dev path.\n\
         ---\n\n\
         DEV_DEMO_BODY_MARKER\n",
    )
    .unwrap();
    fs::write(
        skill.join("catalyst-skill.toml"),
        "schema_version = 2\n\
         skill_id = \"dev-demo\"\n\
         version = \"1.0.0\"\n\
         required_capability = \"skill.dev-demo\"\n\n\
         [runtime]\n\
         files = []\n",
    )
    .unwrap();
    dir
}

// Manual diagnostic: packs the entire real skills/ tree. Slow, so opt in with
// `cargo test -p catalyst-runtime --test private_skills_source -- --ignored --nocapture`.
#[test]
#[ignore = "slow: packs the full repo skills tree, run on demand"]
fn diagnostic_packs_the_real_repo_skills_tree() {
    use catalyst_private_skills::PackRequest;
    use catalyst_private_skills::pack_skills;

    let skills = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("skills");
    match pack_skills(PackRequest {
        source: skills.clone(),
    }) {
        Ok(result) => {
            eprintln!("PACK OK: {} packages", result.encrypted.catalog.len());
        }
        Err(error) => panic!("PACK FAILED for {}: {error:?}", skills.display()),
    }
}

#[tokio::test]
async fn source_path_serves_and_decrypts_a_skill_without_auth_server() {
    let source = write_source_tree();

    let runtime =
        build_private_skill_runtime_from_source(source.path().to_path_buf(), std::env::temp_dir())
            .expect("source runtime builds from a plaintext skills directory");

    // Ready without any signed release directory, sequence bump, or server call.
    assert_eq!(
        runtime.readiness,
        PrivateSkillReadiness::Ready {
            release_id: "development-source".to_string(),
            release_sequence: 1,
        }
    );

    // Entitlements are armed locally for the packaged capability — no /verify.
    let entitlements = runtime
        .provider
        .entitlement_snapshot()
        .expect("entitlements are armed at build time");
    assert!(
        entitlements.contains("skill.dev-demo"),
        "expected skill.dev-demo to be granted, got {entitlements:?}"
    );

    // The skill is in the catalog...
    let catalog = runtime.provider.release_catalog();
    let entry = catalog
        .iter()
        .find(|meta| meta.identity.skill_id == "dev-demo")
        .expect("dev-demo is present in the release catalog");

    // ...and its body decrypts through DevelopmentKeyAccess (no auth server),
    // which is only possible because this process both sealed and opened the key.
    let prompt = runtime
        .provider
        .read_release_main_prompt(&entry.identity)
        .await
        .expect("main prompt decrypts locally without an auth server");
    assert!(
        prompt.contains("DEV_DEMO_BODY_MARKER"),
        "decrypted prompt should contain the source body, got: {prompt}"
    );
}
