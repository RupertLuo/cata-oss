use std::path::Path;
use std::path::PathBuf;

use base64::Engine;
use secrecy::SecretString;

use crate::seedream_client::SeedreamClient;
use crate::types::ImagegenArgs;

#[tokio::test]
#[ignore = "requires explicit Volcengine credentials and incurs provider cost"]
async fn seedream_generates_one_valid_1k_png() {
    let codex_home = PathBuf::from(
        std::env::var_os("CODEX_HOME").expect("set an isolated development CODEX_HOME"),
    );
    assert!(codex_home.is_absolute(), "CODEX_HOME must be absolute");
    let worktree_id = required_path_component("CATALYST_DEVELOPMENT_WORKTREE_ID");
    let runtime_content_id = required_path_component("CATALYST_RUNTIME_CONTENT_ID");
    let required_suffix = Path::new("codex-home")
        .join("development")
        .join(worktree_id)
        .join(runtime_content_id);
    assert!(
        codex_home.ends_with(&required_suffix),
        "CODEX_HOME must use the verified Workbench development isolation layout"
    );
    if let Some(home) = dirs::home_dir() {
        assert!(!codex_home.starts_with(home.join(".codex")));
        assert!(!codex_home.starts_with(home.join(".catalyst")));
    }

    let credential = SecretString::from(
        std::env::var("CATALYST_MANAGED_VOLCENGINE_API_KEY")
            .expect("set CATALYST_MANAGED_VOLCENGINE_API_KEY explicitly"),
    );
    let args = ImagegenArgs {
        prompt: "A small blue circle on a plain white background".to_string(),
        referenced_image_paths: None,
        num_last_images_to_include: None,
        size: "1K".to_string(),
        aspect_ratio: "1:1".to_string(),
        optimize_prompt_mode: "fast".to_string(),
    };
    let request = args.to_request(Vec::new()).expect("valid live request");
    let encoded = SeedreamClient::production()
        .expect("production client")
        .generate(&credential, &request)
        .await
        .expect("Seedream response");
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .expect("valid response base64");
    assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

    let output = codex_home.join("test-artifacts/seedream-live.png");
    std::fs::create_dir_all(output.parent().expect("artifact parent"))
        .expect("create artifact directory");
    std::fs::write(&output, bytes).expect("write live artifact");
    assert!(output.starts_with(&codex_home));
}

fn required_path_component(name: &str) -> String {
    let value = std::env::var(name).unwrap_or_else(|_| panic!("set verified {name}"));
    assert!(
        !value.is_empty()
            && value != "."
            && value != ".."
            && !value.contains('/')
            && !value.contains('\\'),
        "{name} must be one verified path component"
    );
    value
}
