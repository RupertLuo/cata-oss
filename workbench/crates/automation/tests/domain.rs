use catalyst_automation::{
    AutomationDraft, AutomationId, AutomationSchedule, ExecutionIntentId, FailurePolicy,
    OverlapPolicy, ProviderModelRef, RunId, ValidatedSchedule,
};
use chrono::{DateTime, Utc};

fn at(value: &str) -> DateTime<Utc> {
    value.parse().expect("valid RFC3339 fixture")
}

#[test]
fn public_ids_reject_noncanonical_values_during_deserialization() {
    for value in [
        r#""automation_bad""#,
        r#""automation_ABCDEF0123456789abcdef0123456789""#,
        r#""run_bad""#,
    ] {
        let accepted = if value.contains("automation") {
            serde_json::from_str::<AutomationId>(value).is_ok()
        } else {
            serde_json::from_str::<RunId>(value).is_ok()
        };
        assert!(!accepted, "NONCANONICAL_ID_ACCEPTED: {value}");
    }
    assert!(serde_json::from_str::<ExecutionIntentId>(r#""intent_bad""#).is_err());
}

fn valid_draft() -> AutomationDraft {
    AutomationDraft {
        name: "Daily brief".into(),
        workspace: r"D:\workspace".into(),
        prompt: "Prepare the daily brief.".into(),
        model: ProviderModelRef {
            provider_id: "deepseek".into(),
            model_id: "deepseek-v4".into(),
        },
        permission_profile_id: ":read-only".into(),
        private_skills: vec!["evidence-draft".into()],
        timeout_seconds: 900,
        overlap_policy: OverlapPolicy::Skip,
        max_concurrency: 1,
        failure_policy: FailurePolicy::Stop,
        schedule: AutomationSchedule::Once {
            at: at("2026-07-11T00:00:00Z"),
        },
    }
}

#[test]
fn domain_rejects_invalid_identifiers_and_providerless_models() {
    let mut draft = valid_draft();
    draft.model.provider_id = "".into();
    assert_eq!(draft.validate().unwrap_err().code(), "invalid_provider_id");

    let mut draft = valid_draft();
    draft.private_skills = vec!["../secret".into()];
    assert_eq!(
        draft.validate().unwrap_err().code(),
        "invalid_private_skill_id"
    );

    let mut draft = valid_draft();
    draft.permission_profile_id = "profile with spaces".into();
    assert_eq!(
        draft.validate().unwrap_err().code(),
        "invalid_permission_profile_id"
    );

    let mut draft = valid_draft();
    draft.permission_profile_id = ":workspace-write".into();
    assert_eq!(
        draft.validate().unwrap_err().code(),
        "invalid_permission_profile_id"
    );
}

#[test]
fn domain_enforces_prompt_timeout_and_concurrency_limits() {
    let mut draft = valid_draft();
    draft.prompt = "x".repeat(65_537);
    assert_eq!(draft.validate().unwrap_err().code(), "prompt_too_large");

    let mut draft = valid_draft();
    draft.timeout_seconds = 0;
    assert_eq!(draft.validate().unwrap_err().code(), "invalid_timeout");

    let mut draft = valid_draft();
    draft.max_concurrency = 2;
    draft.overlap_policy = OverlapPolicy::Skip;
    assert_eq!(
        draft.validate().unwrap_err().code(),
        "invalid_concurrency_policy"
    );
}

#[test]
fn strict_json_cannot_smuggle_credentials_or_unknown_policy_fields() {
    let mut value = serde_json::to_value(valid_draft()).unwrap();
    value["credentialValue"] = serde_json::json!("secret");
    assert!(serde_json::from_value::<AutomationDraft>(value).is_err());

    let mut value = serde_json::to_value(valid_draft()).unwrap();
    value["model"]["apiKey"] = serde_json::json!("secret");
    assert!(serde_json::from_value::<AutomationDraft>(value).is_err());
}

#[test]
fn schedule_requires_one_shot_future_or_exact_five_field_cron_and_iana_zone() {
    let once = ValidatedSchedule::new(AutomationSchedule::Once {
        at: at("2026-07-11T00:00:00Z"),
    })
    .unwrap();
    assert_eq!(
        once.next_after(at("2026-07-10T00:00:00Z")),
        Some(at("2026-07-11T00:00:00Z"))
    );
    assert_eq!(once.next_after(at("2026-07-11T00:00:00Z")), None);

    for expression in ["@daily", "0 0 0 * * *", "0 0 * *"] {
        let result = ValidatedSchedule::new(AutomationSchedule::Cron {
            expression: expression.into(),
            timezone: "Asia/Shanghai".into(),
        });
        assert_eq!(result.unwrap_err().code(), "invalid_cron_expression");
    }

    let result = ValidatedSchedule::new(AutomationSchedule::Cron {
        expression: "30 8 * * *".into(),
        timezone: "+08:00".into(),
    });
    assert_eq!(result.unwrap_err().code(), "invalid_timezone");
}

#[test]
fn cron_next_fire_handles_dst_gap_and_fold_deterministically() {
    let gap = ValidatedSchedule::new(AutomationSchedule::Cron {
        expression: "30 2 * * *".into(),
        timezone: "America/New_York".into(),
    })
    .unwrap();
    assert_eq!(
        gap.next_after(at("2026-03-08T06:00:00Z")),
        Some(at("2026-03-09T06:30:00Z"))
    );

    let fold = ValidatedSchedule::new(AutomationSchedule::Cron {
        expression: "30 1 * * *".into(),
        timezone: "America/New_York".into(),
    })
    .unwrap();
    let first = fold.next_after(at("2026-11-01T04:00:00Z")).unwrap();
    assert_eq!(first, at("2026-11-01T05:30:00Z"));
    // A repeated wall-clock time fires once, at the first occurrence. This prevents
    // an unattended side effect from being duplicated during the DST fold.
    assert_eq!(fold.next_after(first), Some(at("2026-11-02T06:30:00Z")));
}
