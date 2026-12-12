use std::path::PathBuf;
use std::sync::{Arc, Barrier};
use std::time::{SystemTime, UNIX_EPOCH};

use catalyst_core_service::FileSettingsStore;
use catalyst_local_api::{
    ApprovalPolicyResource, SandboxModeResource, SettingsPort, SettingsUpdateRequest,
    ThemeResource, UiLanguageResource,
};

fn temp_file(label: &str) -> PathBuf {
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("clock")
        .as_nanos();
    std::env::temp_dir().join(format!(
        "catalyst-settings-{label}-{}-{nonce}.json",
        std::process::id()
    ))
}

#[tokio::test]
async fn defaults_use_full_access_and_updates_survive_reopen() {
    let path = temp_file("persist");
    let store = FileSettingsStore::open(path.clone())
        .await
        .expect("open defaults");

    let defaults = store.read().await.expect("read defaults");
    assert_eq!(defaults.revision, 1);
    assert_eq!(defaults.appearance.theme, ThemeResource::Professional);
    assert_eq!(defaults.appearance.language, UiLanguageResource::ZhCn);
    assert!(defaults.privacy.show_reasoning);
    assert_eq!(
        defaults.permissions.approval_policy,
        ApprovalPolicyResource::Never
    );
    assert_eq!(
        defaults.permissions.sandbox,
        SandboxModeResource::DangerFullAccess
    );

    let updated = store
        .update(SettingsUpdateRequest {
            expected_revision: defaults.revision,
            appearance: catalyst_local_api::AppearanceSettingsResource {
                theme: ThemeResource::Night,
                language: UiLanguageResource::EnUs,
            },
            privacy: catalyst_local_api::PrivacySettingsResource {
                show_reasoning: false,
            },
            permissions: catalyst_local_api::PermissionSettingsResource {
                approval_policy: ApprovalPolicyResource::Never,
                sandbox: SandboxModeResource::ReadOnly,
            },
            confirm_dangerous_access: false,
        })
        .await
        .expect("update");
    assert_eq!(updated.revision, 2);

    drop(store);
    let reopened = FileSettingsStore::open(path.clone()).await.expect("reopen");
    assert_eq!(reopened.read().await.expect("read reopened"), updated);

    let persisted = std::fs::read_to_string(&path).expect("persisted file");
    let persisted_json: serde_json::Value =
        serde_json::from_str(&persisted).expect("settings json");
    assert_eq!(persisted_json["schemaVersion"], 2);
    assert_eq!(persisted_json["settings"]["appearance"]["theme"], "night");
    for forbidden in [
        "password",
        "token",
        "secret",
        "privateSkill",
        "reasoningContent",
    ] {
        assert!(
            !persisted.contains(forbidden),
            "persisted forbidden marker {forbidden}"
        );
    }
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn legacy_theme_values_and_unknown_storage_migrate_without_resetting_other_settings() {
    for (legacy, expected) in [
        ("system", ThemeResource::Professional),
        ("light", ThemeResource::Professional),
        ("dark", ThemeResource::Night),
        ("future-unknown", ThemeResource::Professional),
    ] {
        let path = temp_file(&format!("legacy-{legacy}"));
        let document = serde_json::json!({
            "schemaVersion": 1,
            "settings": {
                "revision": 7,
                "appearance": { "theme": legacy, "language": "en-US" },
                "privacy": { "showReasoning": false },
                "permissions": {
                    "approvalPolicy": "never",
                    "sandbox": "readOnly"
                }
            }
        });
        std::fs::write(
            &path,
            serde_json::to_vec_pretty(&document).expect("serialize legacy"),
        )
        .expect("write legacy settings");

        let settings = FileSettingsStore::open(path.clone())
            .await
            .expect("open legacy settings")
            .read()
            .await
            .expect("read migrated settings");

        assert_eq!(settings.revision, 7);
        assert_eq!(settings.appearance.theme, expected);
        assert_eq!(settings.appearance.language, UiLanguageResource::EnUs);
        assert!(!settings.privacy.show_reasoning);
        assert_eq!(
            settings.permissions.approval_policy,
            ApprovalPolicyResource::Never
        );
        assert_eq!(settings.permissions.sandbox, SandboxModeResource::ReadOnly);
        let _ = std::fs::remove_file(path.with_extension("json.lock"));
        let _ = std::fs::remove_file(path);
    }
}

#[tokio::test]
async fn rejects_stale_revision_and_unconfirmed_full_access_elevation() {
    let path = temp_file("validation");
    let store = FileSettingsStore::open(path.clone()).await.expect("open");
    let current = store.read().await.expect("read");

    let stale = store
        .update(SettingsUpdateRequest {
            expected_revision: 0,
            appearance: current.appearance.clone(),
            privacy: current.privacy.clone(),
            permissions: current.permissions.clone(),
            confirm_dangerous_access: false,
        })
        .await
        .expect_err("stale update");
    assert_eq!(stale.code(), "settings_revision_conflict");

    let restricted = store
        .update(SettingsUpdateRequest {
            expected_revision: current.revision,
            appearance: current.appearance.clone(),
            privacy: current.privacy.clone(),
            permissions: catalyst_local_api::PermissionSettingsResource {
                approval_policy: ApprovalPolicyResource::OnRequest,
                sandbox: SandboxModeResource::WorkspaceWrite,
            },
            confirm_dangerous_access: false,
        })
        .await
        .expect("save restricted permissions");

    let dangerous = store
        .update(SettingsUpdateRequest {
            expected_revision: restricted.revision,
            appearance: restricted.appearance.clone(),
            privacy: restricted.privacy.clone(),
            permissions: catalyst_local_api::PermissionSettingsResource {
                approval_policy: ApprovalPolicyResource::Never,
                sandbox: SandboxModeResource::DangerFullAccess,
            },
            confirm_dangerous_access: false,
        })
        .await
        .expect_err("confirmation required");
    assert_eq!(dangerous.code(), "dangerous_access_confirmation_required");
    assert_eq!(store.read().await.expect("unchanged"), restricted);
    assert!(path.exists());
}

#[tokio::test]
async fn existing_full_access_allows_unrelated_updates_without_reconfirmation() {
    let path = temp_file("existing-full-access");
    let store = FileSettingsStore::open(path.clone()).await.expect("open");
    let current = store.read().await.expect("read");

    let full_access = store
        .update(SettingsUpdateRequest {
            expected_revision: current.revision,
            appearance: current.appearance.clone(),
            privacy: current.privacy.clone(),
            permissions: catalyst_local_api::PermissionSettingsResource {
                approval_policy: ApprovalPolicyResource::Never,
                sandbox: SandboxModeResource::DangerFullAccess,
            },
            confirm_dangerous_access: true,
        })
        .await
        .expect("enable full access");

    let updated = store
        .update(SettingsUpdateRequest {
            expected_revision: full_access.revision,
            appearance: catalyst_local_api::AppearanceSettingsResource {
                theme: ThemeResource::Night,
                language: full_access.appearance.language,
            },
            privacy: full_access.privacy.clone(),
            permissions: full_access.permissions.clone(),
            confirm_dangerous_access: false,
        })
        .await
        .expect("save unrelated setting while already full access");

    assert_eq!(updated.appearance.theme, ThemeResource::Night);
    assert_eq!(
        updated.permissions.sandbox,
        SandboxModeResource::DangerFullAccess
    );
    let _ = std::fs::remove_file(path.with_extension("json.lock"));
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn malformed_storage_fails_closed_without_echoing_file_content() {
    let path = temp_file("malformed");
    let marker = "DO_NOT_ECHO_PRIVATE_VALUE";
    std::fs::write(&path, format!("{{\"password\":\"{marker}\"}}"))
        .expect("write malformed settings");

    let error = FileSettingsStore::open(path.clone())
        .await
        .expect_err("malformed storage must fail");
    assert_eq!(error.code(), "settings_storage_invalid");
    assert!(!format!("{error:?}").contains(marker));
    assert!(!error.to_string().contains(marker));

    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn maximum_revision_storage_and_increment_fail_closed() {
    let max_path = temp_file("maximum-revision");
    write_stored_settings(&max_path, u64::MAX);
    let error = FileSettingsStore::open(max_path.clone())
        .await
        .expect_err("maximum revision must be invalid storage");
    assert_eq!(error.code(), "settings_storage_invalid");

    let increment_path = temp_file("maximum-revision-increment");
    write_stored_settings(&increment_path, u64::MAX - 1);
    let store = FileSettingsStore::open(increment_path.clone())
        .await
        .expect("open last incrementable revision");
    let current = store.read().await.expect("read boundary revision");
    let update = store
        .update(SettingsUpdateRequest {
            expected_revision: current.revision,
            appearance: current.appearance,
            privacy: current.privacy,
            permissions: current.permissions,
            confirm_dangerous_access: false,
        })
        .await
        .expect_err("increment to maximum revision must fail closed");
    assert_eq!(update.code(), "settings_storage_invalid");
    assert_eq!(
        FileSettingsStore::open(increment_path.clone())
            .await
            .expect("unchanged boundary storage")
            .read()
            .await
            .expect("read unchanged boundary")
            .revision,
        u64::MAX - 1,
    );

    let _ = std::fs::remove_file(max_path.with_extension("json.lock"));
    let _ = std::fs::remove_file(max_path);
    let _ = std::fs::remove_file(increment_path.with_extension("json.lock"));
    let _ = std::fs::remove_file(increment_path);
}

#[tokio::test]
async fn interrupted_replace_recovers_the_previous_valid_document() {
    let path = temp_file("recover");
    let store = FileSettingsStore::open(path.clone()).await.expect("open");
    let current = store.read().await.expect("read");
    let saved = store
        .update(SettingsUpdateRequest {
            expected_revision: current.revision,
            appearance: current.appearance,
            privacy: current.privacy,
            permissions: current.permissions,
            confirm_dangerous_access: false,
        })
        .await
        .expect("save");
    drop(store);
    let backup = path.with_extension("json.previous");
    std::fs::rename(&path, &backup).expect("simulate interrupted replace");

    let recovered = FileSettingsStore::open(path.clone())
        .await
        .expect("recover");

    assert_eq!(recovered.read().await.expect("read recovered"), saved);
    assert!(path.exists());
    assert!(!backup.exists());
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn stale_store_instance_observes_the_persisted_revision() {
    let path = temp_file("cross-process-revision");
    let first = FileSettingsStore::open(path.clone())
        .await
        .expect("first open");
    let second = FileSettingsStore::open(path.clone())
        .await
        .expect("second open");
    let first_snapshot = first.read().await.expect("first read");
    let second_snapshot = second.read().await.expect("second read");

    first
        .update(SettingsUpdateRequest {
            expected_revision: first_snapshot.revision,
            appearance: first_snapshot.appearance,
            privacy: first_snapshot.privacy,
            permissions: first_snapshot.permissions,
            confirm_dangerous_access: false,
        })
        .await
        .expect("first update");

    let error = second
        .update(SettingsUpdateRequest {
            expected_revision: second_snapshot.revision,
            appearance: second_snapshot.appearance,
            privacy: second_snapshot.privacy,
            permissions: second_snapshot.permissions,
            confirm_dangerous_access: false,
        })
        .await
        .expect_err("stale second store must conflict");

    assert_eq!(error.code(), "settings_revision_conflict");
    assert_eq!(second.read().await.expect("authoritative read").revision, 2);
    let _ = std::fs::remove_file(path);
}

#[tokio::test]
async fn completed_replacement_survives_nonfatal_backup_cleanup_failure() {
    let path = temp_file("cleanup-recovery");
    let store = FileSettingsStore::open(path.clone()).await.expect("open");
    let current = store.read().await.expect("read");
    let saved = store
        .update(SettingsUpdateRequest {
            expected_revision: current.revision,
            appearance: current.appearance,
            privacy: current.privacy,
            permissions: current.permissions,
            confirm_dangerous_access: false,
        })
        .await
        .expect("save");
    drop(store);

    let backup = path.with_extension("json.previous");
    std::fs::create_dir(&backup).expect("simulate cleanup failure");
    let reopened = FileSettingsStore::open(path.clone())
        .await
        .expect("committed settings remain readable");

    assert_eq!(reopened.read().await.expect("read reopened"), saved);
    let _ = std::fs::remove_dir(backup);
    let _ = std::fs::remove_file(path);
}

#[test]
fn concurrent_store_instances_serialize_one_revision_winner() {
    let path = temp_file("concurrent-revision");
    let first = Arc::new(
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
            .block_on(FileSettingsStore::open(path.clone()))
            .expect("first open"),
    );
    let second = Arc::new(
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
            .block_on(FileSettingsStore::open(path.clone()))
            .expect("second open"),
    );
    let barrier = Arc::new(Barrier::new(2));
    let request = SettingsUpdateRequest {
        expected_revision: 1,
        appearance: catalyst_local_api::AppearanceSettingsResource {
            theme: ThemeResource::Night,
            language: UiLanguageResource::EnUs,
        },
        privacy: catalyst_local_api::PrivacySettingsResource {
            show_reasoning: false,
        },
        permissions: catalyst_local_api::PermissionSettingsResource {
            approval_policy: ApprovalPolicyResource::Never,
            sandbox: SandboxModeResource::ReadOnly,
        },
        confirm_dangerous_access: false,
    };

    let results = std::thread::scope(|scope| {
        let run = |store: Arc<FileSettingsStore>, barrier: Arc<Barrier>| {
            let request = request.clone();
            scope.spawn(move || {
                barrier.wait();
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .expect("runtime")
                    .block_on(store.update(request))
            })
        };
        let first = run(first, Arc::clone(&barrier));
        let second = run(second, barrier);
        [
            first.join().expect("first join"),
            second.join().expect("second join"),
        ]
    });

    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    assert_eq!(
        results
            .iter()
            .filter_map(|result| result.as_ref().err())
            .map(|error| error.code())
            .collect::<Vec<_>>(),
        ["settings_revision_conflict"],
    );
    let _ = std::fs::remove_file(path.with_extension("json.lock"));
    let _ = std::fs::remove_file(path);
}

#[cfg(unix)]
#[tokio::test]
async fn persisted_settings_and_lock_are_owner_only() {
    use std::os::unix::fs::PermissionsExt;

    let path = temp_file("owner-only");
    let store = FileSettingsStore::open(path.clone()).await.expect("open");
    let current = store.read().await.expect("read");
    store
        .update(SettingsUpdateRequest {
            expected_revision: current.revision,
            appearance: current.appearance,
            privacy: current.privacy,
            permissions: current.permissions,
            confirm_dangerous_access: false,
        })
        .await
        .expect("save");

    assert_eq!(
        std::fs::metadata(&path)
            .expect("settings metadata")
            .permissions()
            .mode()
            & 0o777,
        0o600,
    );
    let lock_path = path.with_extension("json.lock");
    assert_eq!(
        std::fs::metadata(&lock_path)
            .expect("lock metadata")
            .permissions()
            .mode()
            & 0o777,
        0o600,
    );
    let _ = std::fs::remove_file(lock_path);
    let _ = std::fs::remove_file(path);
}

fn write_stored_settings(path: &PathBuf, revision: u64) {
    let document = serde_json::json!({
        "schemaVersion": 1,
        "settings": {
            "revision": revision,
            "appearance": { "theme": "system", "language": "zh-CN" },
            "privacy": { "showReasoning": true },
            "permissions": {
                "approvalPolicy": "onRequest",
                "sandbox": "workspaceWrite"
            }
        }
    });
    std::fs::write(
        path,
        serde_json::to_vec_pretty(&document).expect("serialize settings"),
    )
    .expect("write stored settings");
}
