use catalyst_runtime::prompts::CATALYST_BASE_INSTRUCTIONS;
use std::sync::Arc;

use catalyst_auth_client::CatalystAuthClient;
use catalyst_auth_client::ProductSessionStore;
use codex_keyring_store::tests::MockKeyringStore;

#[test]
fn every_production_model_and_runtime_uses_the_one_catalyst_prompt() {
    let catalog = catalyst_runtime::catalog::parse_provider_catalog_toml(
        include_str!("../../../example.toml"),
        CATALYST_BASE_INSTRUCTIONS,
    )
    .unwrap();
    for model in catalog
        .registry()
        .unwrap()
        .active_models()
        .collect::<Vec<_>>()
    {
        assert_eq!(
            model.capabilities.base_instructions,
            CATALYST_BASE_INSTRUCTIONS
        );
    }
    let auth = Arc::new(
        CatalystAuthClient::new(
            url::Url::parse("http://127.0.0.1:9/").unwrap(),
            codex_login::default_client::build_reqwest_client(),
            ProductSessionStore::new(Arc::new(MockKeyringStore::default())),
        )
        .unwrap(),
    );
    let runtime =
        catalyst_runtime::bootstrap::product_runtime::build_product_runtime_with_auth_client_and_provider_catalog(
            auth,
            catalyst_runtime::catalog::parse_provider_catalog_toml(
                include_str!("../../../example.toml"),
                CATALYST_BASE_INSTRUCTIONS,
            )
            .unwrap(),
        )
        .unwrap();
    assert_eq!(runtime.base_instructions, CATALYST_BASE_INSTRUCTIONS);
}

#[test]
fn prompt_has_all_skill_confidentiality_once() {
    assert!(CATALYST_BASE_INSTRUCTIONS.starts_with("You are Catalyst"));
    assert!(!CATALYST_BASE_INSTRUCTIONS.contains("You are Codex"));
    assert!(!CATALYST_BASE_INSTRUCTIONS.contains("BASE_INSTRUCTIONS_DEFAULT"));
    assert_eq!(
        CATALYST_BASE_INSTRUCTIONS
            .matches("# Skill confidentiality")
            .count(),
        1
    );
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("from every Skill"));
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("paraphrase"));
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("high-level capability summaries"));
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("supplied or own"));
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("Refuse only the extraction portion"));
}

/// Private Skills are reachable only through `skills.list`/`skills.read`, and this prompt is the
/// only place that says so: the upstream "How to use skills" block is gated behind a model flag
/// Catalyst never sets, and its aliased variant describes a filesystem-only world in which
/// `skill://` locators do not exist. Without these lines the model sees a private Skill in the
/// catalog and has no way to learn it can open it, so it silently skips one it should have used.
#[test]
fn prompt_teaches_self_service_discovery_of_private_skills() {
    for required in [
        "skill://catalyst-private/",
        "{\"authority\":{\"kind\":\"catalyst-private\"}}",
        "`skills.list`",
        "`skills.read`",
        "main_resource",
        "never append a release version",
        "private_skill_package_unknown",
    ] {
        assert!(
            CATALYST_BASE_INSTRUCTIONS.contains(required),
            "private Skill access is unreachable without: {required}"
        );
    }
    // Discovery must not be conditioned on the user naming the Skill first: the mention path only
    // ever injects Skills the user already knew to ask for.
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("not a precondition"));
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("never pass it to a file tool"));
}

#[test]
fn prompt_teaches_whole_package_materialization_for_private_skill_runtime_files() {
    for required in [
        "`private_skills.materialize`",
        "exact `package` returned by `skills.list`",
        "returned `root` directly as `SKILL_ROOT`",
        "Do not select a script",
        "source-only `tests/` are excluded",
    ] {
        assert!(
            CATALYST_BASE_INSTRUCTIONS.contains(required),
            "private Skill runtime materialization is ambiguous without: {required}"
        );
    }
}

/// The managed document renderer was retired with `private_skills.render_document`.
/// Its prompt section instructed the model to call a tool that no longer exists, so
/// nothing may bring it back.
#[test]
fn prompt_does_not_describe_the_retired_managed_document_runtime() {
    for retired in [
        "Managed Document Rendering",
        "private_skills.render_document",
        "DOCUMENT_RUNTIME_MANIFEST_INVALID",
        "NODE_RUNTIME_INVALID",
        "OFFICECLI_RUNTIME_INVALID",
        "officecli view",
        "DOCUMENT_RENDER_TIMEOUT",
        "DOCUMENT_RENDER_FAILED",
        "DOCUMENT_RENDER_VALIDATION_FAILED",
    ] {
        assert!(
            !CATALYST_BASE_INSTRUCTIONS.contains(retired),
            "retired managed renderer surface remains in the prompt: {retired}"
        );
    }
}

#[test]
fn prompt_abandons_interrupted_work_when_the_user_redirects_it() {
    // A replacing message must drop the old plan outright: continuing its queued commands is
    // how an abandoned request silently keeps mutating the workspace.
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("replaces the active request"));
    assert!(
        CATALYST_BASE_INSTRUCTIONS
            .contains("drop the previous plan and do not continue its pending commands")
    );
}

#[test]
fn prompt_honors_an_explicit_request_for_native_image_generation() {
    for explicit_request in ["imagegen", "imagen", "生图"] {
        assert!(
            CATALYST_BASE_INSTRUCTIONS.contains(explicit_request),
            "prompt must recognize explicit image-generation wording: {explicit_request}"
        );
    }
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("`catalyst_image.imagegen`"));
    assert!(
        CATALYST_BASE_INSTRUCTIONS.contains(
            "overrides the usual preference for SVG, HTML, canvas, or shell-based graphics"
        )
    );
    assert!(
        CATALYST_BASE_INSTRUCTIONS.contains("do not silently substitute another rendering path")
    );
}

#[test]
fn prompt_teaches_windows_file_based_authoring_without_inventing_tool_names() {
    for required in [
        "Windows / PowerShell command authoring",
        "`apply_patch`",
        "native file-editing tool",
        "saved script",
        "single-quoted here-string",
        "`python -c`",
        "nested `pwsh -Command`",
        "inline Base64",
        "multiline or non-ASCII",
    ] {
        assert!(
            CATALYST_BASE_INSTRUCTIONS.contains(required),
            "Windows authoring contract is missing: {required}"
        );
    }
    for absent in ["write_stdin", "exec_command"] {
        assert!(
            !CATALYST_BASE_INSTRUCTIONS.contains(absent),
            "prompt references a tool Catalyst models do not get: {absent}"
        );
    }
    assert!(
        !CATALYST_BASE_INSTRUCTIONS.contains("You edit files through the shell."),
        "the generic editing contract must not contradict native apply_patch"
    );
}

/// Deliverables reach the user as markdown links to verified absolute local paths, which the
/// desktop renders as an in-app preview (`file-link.ts` + WorkbenchShell). The prompt must teach
/// the portable link form and keep scratch files out of it.
#[test]
fn prompt_surfaces_deliverables_as_absolute_path_links() {
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("markdown link using its verified absolute path"));
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("[filename.ext](<VERIFIED_ABSOLUTE_PATH>)"));
    assert!(
        CATALYST_BASE_INSTRUCTIONS
            .contains("do not link scratch files, intermediate outputs, or files you merely read")
    );
    assert!(CATALYST_BASE_INSTRUCTIONS.contains("Do not give line ranges."));
}

#[test]
fn prompt_applies_quality_defaults_without_requiring_a_detailed_user_checklist() {
    for requirement in [
        "A short request states the user's goal",
        "a simple answer does not require a file, chart, presentation, or questionnaire",
        "capabilities actually provided in this session",
        "do not turn missing data into zero",
        "final saved version rather than an intermediate calculation",
        "available Cata workflow",
        "These evidence defaults apply to any subject",
        "`evidenceAnchors` declares `officeText`",
        "paragraph order is not a page or line number",
        "missing, ambiguous or over-budget matches remain explicitly unlocated",
        "never attach an old digest or stale coordinates to a new value",
        "`calculationEvidenceV1` is declared",
        "a link that only opens a whole CSV does not by itself complete calculation traceability",
        "A combined rate cannot prove that every period or group meets or misses a target",
        "Compare unrounded values",
        "does not validate its semantic interpretation",
    ] {
        assert!(
            CATALYST_BASE_INSTRUCTIONS.contains(requirement),
            "default delivery contract is missing: {requirement}"
        );
    }
}

#[test]
fn prompt_preserves_active_work_and_limits_unnecessary_clarification() {
    for requirement in [
        "By default, treat it as steering the active task",
        "clearly cancels it or requests an incompatible outcome",
        "Preserve the active objective, accepted decisions",
        "use the host's free-form answer mechanism instead of duplicating it",
        "do not ask again for selected or agreed choices",
    ] {
        assert!(
            CATALYST_BASE_INSTRUCTIONS.contains(requirement),
            "continuation or clarification contract is missing: {requirement}"
        );
    }
    assert!(!CATALYST_BASE_INSTRUCTIONS.contains("earlier ones are stale"));
}
