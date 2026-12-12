use std::collections::BTreeSet;
use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use catalyst_private_skills::{
    BUNDLE_FORMAT_VERSION, BUNDLE_MAGIC, BundleEntry, BundleReader, PackRequest,
    PrivateSkillCacheClearReason, PrivateSkillCacheConfig, PrivateSkillError, PrivateSkillProvider,
    PublishedSkillKey, ReleaseIdentity, SkillDataKey, SkillKeyAccess, SkillKeyFuture, pack_skills,
};
use codex_skills_extension::SkillProvider;
use codex_skills_extension::catalog::{
    SkillAuthority, SkillPackageId, SkillResourceId, SkillSourceKind,
};
use codex_skills_extension::provider::{SkillListQuery, SkillReadRequest, SkillSearchRequest};

#[tokio::test]
async fn stable_catalog_and_reads_cross_turn_and_thread_boundaries() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "Alpha secret body");
    fixture.add_skill("beta", &[], "Beta secret body");
    let (provider, key_requests) = fixture.provider("stable-session");
    provider
        .initialize_entitlements(BTreeSet::from([
            "skill.alpha".to_string(),
            "skill.beta".to_string(),
        ]))
        .unwrap();

    let turn_a = provider.list(list_query("turn-a")).await.unwrap();
    let turn_b = provider.list(list_query("turn-b")).await.unwrap();
    assert_eq!(turn_a.entries, turn_b.entries);
    assert_eq!(
        turn_a
            .entries
            .iter()
            .map(|entry| entry.id.0.as_str())
            .collect::<Vec<_>>(),
        ["private/alpha", "private/beta"]
    );
    assert_eq!(
        turn_a.entries[0].main_prompt,
        SkillResourceId::new("skill://catalyst-private/alpha/SKILL.md")
    );
    assert_eq!(
        turn_a.entries[1].main_prompt,
        SkillResourceId::new("skill://catalyst-private/beta/SKILL.md")
    );

    for alpha in [&turn_a.entries[0], &turn_b.entries[0]] {
        let result = provider.read(read_request(alpha)).await.unwrap();
        assert!(result.contents.contains("Alpha secret body"));
    }
    assert_eq!(key_requests.load(Ordering::SeqCst), 1);

    let beta = turn_b.entries[1].clone();
    provider.read(read_request(&beta)).await.unwrap();
    assert_eq!(key_requests.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn uninitialized_snapshot_exposes_no_catalog() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "secret");
    let (provider, _) = fixture.provider("uninitialized");
    let error = provider.list(list_query("turn-a")).await.unwrap_err();
    assert_eq!(
        error.code.as_deref(),
        Some("private_skill_authorization_unavailable")
    );
}

#[test]
fn entitlements_can_only_be_initialized_once_within_each_open_epoch() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "secret");
    let (provider, _) = fixture.provider("initialize-once");
    provider
        .initialize_entitlements(BTreeSet::from(["skill.alpha".to_string()]))
        .unwrap();
    let second = provider
        .initialize_entitlements(BTreeSet::new())
        .unwrap_err();
    assert_eq!(
        second.code.as_deref(),
        Some("private_skill_session_already_initialized")
    );
    provider
        .clear_session(PrivateSkillCacheClearReason::Logout)
        .unwrap();
    assert_eq!(provider.entitlement_snapshot(), None);
    provider.initialize_entitlements(BTreeSet::new()).unwrap();
    assert_eq!(provider.entitlement_snapshot(), Some(BTreeSet::new()));
}

#[test]
fn clear_before_initialization_allows_the_first_verified_open() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "secret");
    let (provider, _) = fixture.provider("clear-before-initialize");

    provider
        .clear_session(PrivateSkillCacheClearReason::Logout)
        .unwrap();

    provider
        .initialize_entitlements(BTreeSet::from(["skill.alpha".to_string()]))
        .unwrap();
    assert_eq!(
        provider.entitlement_snapshot(),
        Some(BTreeSet::from(["skill.alpha".to_string()]))
    );
}

#[tokio::test]
async fn read_rejects_unentitled_unknown_legacy_and_invalid_handles_before_key_delivery() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "secret");
    fixture.add_skill("beta", &[], "secret");
    let (provider, key_requests) = fixture.provider("coded-errors");
    provider
        .initialize_entitlements(BTreeSet::from(["skill.alpha".to_string()]))
        .unwrap();

    for (package, code) in [
        ("private/beta", "private_skill_not_entitled"),
        ("private/missing", "private_skill_package_unknown"),
        ("private/turn-a/alpha/1.0.0", "private_skill_handle_legacy"),
        ("private/alpha/extra", "private_skill_package_unknown"),
        ("private/alpha:bad", "private_skill_package_unknown"),
        ("private/..", "private_skill_package_unknown"),
    ] {
        let error = provider
            .read(raw_read_request(
                package,
                "skill://catalyst-private/alpha/1.0.0/SKILL.md",
            ))
            .await
            .unwrap_err();
        assert_eq!(error.code.as_deref(), Some(code), "{package}");
        assert_eq!(key_requests.load(Ordering::SeqCst), 0, "{package}");
    }

    let error = provider
        .read(raw_read_request(
            "private/alpha/1.0.0",
            "skill://catalyst-private/alpha/SKILL.md",
        ))
        .await
        .unwrap_err();
    assert_eq!(error.code.as_deref(), Some("private_skill_package_unknown"));
    assert!(error.to_string().contains("never append a release version"));
}

#[tokio::test]
async fn parent_is_disabled_and_unreadable_when_dependency_is_unentitled() {
    let fixture = Fixture::new();
    fixture.add_skill("child", &[], "child secret");
    fixture.add_skill("parent", &["child"], "parent secret");
    let (provider, key_requests) = fixture.provider("dependency-entitlement");
    provider
        .initialize_entitlements(BTreeSet::from(["skill.parent".to_string()]))
        .unwrap();

    let catalog = provider.list(list_query("turn-a")).await.unwrap();
    let parent = catalog
        .entries
        .iter()
        .find(|entry| entry.name == "parent")
        .unwrap();
    assert!(!parent.enabled);
    assert_eq!(parent.package_dependencies.len(), 1);
    assert_eq!(parent.package_dependencies[0].package.0, "private/child");
    let error = provider.read(read_request(parent)).await.unwrap_err();
    assert_eq!(
        error.code.as_deref(),
        Some("private_skill_dependency_unavailable")
    );
    assert_eq!(key_requests.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn recursive_dependency_closure_is_available_with_shared_leaf_entitlement() {
    let fixture = Fixture::new();
    fixture.add_skill("a", &["b"], "a shared leaf secret");
    fixture.add_skill("b", &["leaf"], "b shared leaf secret");
    fixture.add_skill("leaf", &[], "leaf secret");
    fixture.add_skill("sibling", &["leaf"], "sibling shared leaf secret");
    let (provider, key_requests) = fixture.provider("recursive-dependencies-available");
    provider
        .initialize_entitlements(BTreeSet::from([
            "skill.a".to_string(),
            "skill.b".to_string(),
            "skill.leaf".to_string(),
            "skill.sibling".to_string(),
        ]))
        .unwrap();

    let catalog = provider.list(list_query("turn-a")).await.unwrap();
    assert!(catalog.entries.iter().all(|entry| entry.enabled));
    let a = catalog
        .entries
        .iter()
        .find(|entry| entry.name == "a")
        .unwrap();
    assert!(
        provider
            .read(read_request(a))
            .await
            .unwrap()
            .contents
            .contains("shared leaf secret")
    );
    assert!(
        !provider
            .search(search_request(a, "shared"))
            .await
            .unwrap()
            .matches
            .is_empty()
    );
    let releases = ["a", "b", "leaf", "sibling"].map(|skill_id| release(&provider, skill_id));
    assert_eq!(
        provider.authorize_releases(&releases).await.unwrap(),
        releases
    );
    assert_eq!(
        provider
            .prewarm_releases(&[releases[1].clone(), releases[3].clone()])
            .await
            .unwrap(),
        [releases[1].clone(), releases[3].clone()]
    );
    assert!(
        provider
            .read_release_main_prompt(&releases[0])
            .await
            .unwrap()
            .contains("shared leaf secret")
    );
    assert_eq!(key_requests.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn missing_leaf_closes_every_recursive_dependency_entry_and_operation() {
    let fixture = Fixture::new();
    fixture.add_skill("a", &["b"], "a secret");
    fixture.add_skill("b", &["leaf"], "b secret");
    fixture.add_skill("leaf", &[], "leaf secret");
    fixture.add_skill("sibling", &["leaf"], "sibling secret");
    let (provider, key_requests) = fixture.provider("recursive-dependencies-missing-leaf");
    provider
        .initialize_entitlements(BTreeSet::from([
            "skill.a".to_string(),
            "skill.b".to_string(),
            "skill.sibling".to_string(),
        ]))
        .unwrap();

    let catalog = provider.list(list_query("turn-a")).await.unwrap();
    assert_eq!(
        catalog
            .entries
            .iter()
            .map(|entry| (entry.name.as_str(), entry.enabled))
            .collect::<Vec<_>>(),
        [("a", false), ("b", false), ("sibling", false)]
    );
    for entry in &catalog.entries {
        for error in [
            provider.read(read_request(entry)).await.unwrap_err(),
            provider
                .search(search_request(entry, "secret"))
                .await
                .unwrap_err(),
        ] {
            assert_eq!(
                error.code.as_deref(),
                Some("private_skill_dependency_unavailable"),
                "{}",
                entry.name
            );
        }
    }

    let releases = ["a", "b", "sibling"].map(|skill_id| release(&provider, skill_id));
    assert!(
        provider
            .authorize_releases(&releases)
            .await
            .unwrap()
            .is_empty()
    );
    for release in &releases {
        for error in [
            provider
                .prewarm_releases(std::slice::from_ref(release))
                .await
                .unwrap_err(),
            provider
                .read_release_main_prompt(release)
                .await
                .unwrap_err(),
        ] {
            assert_eq!(
                error.code.as_deref(),
                Some("private_skill_dependency_unavailable")
            );
        }
    }
    assert_eq!(key_requests.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn logout_clears_entitlements_keys_and_packages() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "secret");
    let (provider, key_requests) = fixture.provider("logout-clear");
    provider
        .initialize_entitlements(BTreeSet::from(["skill.alpha".to_string()]))
        .unwrap();
    let alpha = provider.list(list_query("turn-a")).await.unwrap().entries[0].clone();
    provider.read(read_request(&alpha)).await.unwrap();
    assert_eq!(key_requests.load(Ordering::SeqCst), 1);

    provider
        .clear_session(PrivateSkillCacheClearReason::Logout)
        .unwrap();
    assert_eq!(provider.entitlement_snapshot(), None);
    assert_eq!(provider.cache_stats().key_entries, 0);
    assert_eq!(provider.cache_stats().package_entries, 0);
    let error = provider.read(read_request(&alpha)).await.unwrap_err();
    assert_eq!(
        error.code.as_deref(),
        Some("private_skill_authorization_unavailable")
    );
    assert_eq!(key_requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn logout_during_key_delivery_fails_closed_without_repopulating_cache() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "secret");
    let packed = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap();
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let key_requests = Arc::new(AtomicUsize::new(0));
    let provider = Arc::new(PrivateSkillProvider::new(
        Arc::new(BundleReader::new(packed.encrypted.bundle).unwrap()),
        Arc::new(BlockingKeyAccess {
            keys: packed.encrypted.keys,
            started: Arc::clone(&started),
            release: Arc::clone(&release),
            key_requests,
        }),
    ));
    provider
        .initialize_entitlements(BTreeSet::from(["skill.alpha".to_string()]))
        .unwrap();
    let alpha = provider.list(list_query("turn-a")).await.unwrap().entries[0].clone();
    let mut reads = Vec::new();
    for _ in 0..10 {
        let read_provider = Arc::clone(&provider);
        let alpha = alpha.clone();
        reads.push(tokio::spawn(async move {
            read_provider.read(read_request(&alpha)).await
        }));
    }
    started.notified().await;
    wait_for_package_misses(&provider, 10).await;

    let logout_provider = Arc::clone(&provider);
    let logout = std::thread::spawn(move || {
        logout_provider.clear_session(PrivateSkillCacheClearReason::Logout)
    });
    wait_for_closed_admission(&provider).await;
    release.notify_one();

    for read in reads {
        let error = read.await.unwrap().unwrap_err();
        assert_eq!(
            error.code.as_deref(),
            Some("private_skill_authorization_unavailable")
        );
    }
    logout.join().unwrap().unwrap();
    assert_eq!(provider.cache_stats().key_entries, 0);
    assert_eq!(provider.cache_stats().package_entries, 0);
    assert_eq!(provider.cache_stats().package_bytes, 0);
}

#[tokio::test]
async fn logout_waits_for_a_model_read_to_release_its_key_and_package_lease() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "secret");
    let packed = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap();
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let provider = Arc::new(PrivateSkillProvider::new(
        Arc::new(BundleReader::new(packed.encrypted.bundle).unwrap()),
        Arc::new(BlockingKeyAccess {
            keys: packed.encrypted.keys,
            started: Arc::clone(&started),
            release: Arc::clone(&release),
            key_requests: Arc::new(AtomicUsize::new(0)),
        }),
    ));
    provider
        .initialize_entitlements(BTreeSet::from(["skill.alpha".to_string()]))
        .unwrap();
    let alpha = provider.list(list_query("turn-a")).await.unwrap().entries[0].clone();
    let read_provider = Arc::clone(&provider);
    let read = tokio::spawn(async move { read_provider.read(read_request(&alpha)).await });
    started.notified().await;

    let (logout_returned_tx, logout_returned_rx) = std::sync::mpsc::channel();
    let logout_provider = Arc::clone(&provider);
    let logout = std::thread::spawn(move || {
        let result = logout_provider.clear_session(PrivateSkillCacheClearReason::Logout);
        logout_returned_tx.send(()).unwrap();
        result
    });
    wait_for_closed_admission(&provider).await;
    assert!(
        logout_returned_rx
            .recv_timeout(std::time::Duration::from_millis(100))
            .is_err(),
        "logout returned while the model read still owned decrypted state"
    );

    release.notify_one();
    let error = read.await.unwrap().unwrap_err();
    assert_eq!(
        error.code.as_deref(),
        Some("private_skill_authorization_unavailable")
    );
    logout_returned_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .expect("logout returns after the model read releases its operation lease");
    logout.join().unwrap().unwrap();
}

#[tokio::test]
async fn malformed_or_cross_package_resources_are_rejected_before_key_delivery() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "secret");
    let (provider, key_requests) = fixture.provider("resource-validation");
    provider
        .initialize_entitlements(BTreeSet::from(["skill.alpha".to_string()]))
        .unwrap();

    for resource in [
        "../beta/SKILL.md",
        "references//guide.md",
        "skill://partner-private/alpha/1.0.0/SKILL.md",
        "skill://catalyst-private/beta/1.0.0/SKILL.md",
        "skill://catalyst-private/alpha/2.0.0/SKILL.md",
        "catalyst-skill.toml",
    ] {
        let error = provider
            .read(raw_read_request("private/alpha", resource))
            .await
            .unwrap_err();
        assert_eq!(
            error.code.as_deref(),
            Some("private_skill_resource_unknown"),
            "{resource}"
        );
        assert_eq!(key_requests.load(Ordering::SeqCst), 0, "{resource}");
    }
}

#[tokio::test]
async fn versionless_resource_uri_resolves_within_the_selected_package() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "secret");
    let (provider, key_requests) = fixture.provider("versionless-resource");
    provider
        .initialize_entitlements(BTreeSet::from(["skill.alpha".to_string()]))
        .unwrap();

    let result = provider
        .read(raw_read_request(
            "private/alpha",
            "skill://catalyst-private/alpha/SKILL.md",
        ))
        .await
        .unwrap();

    assert!(result.contents.contains("secret"));
    assert_eq!(key_requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn concurrent_cross_context_reads_are_singleflight() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "secret");
    let packed = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap();
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let key_requests = Arc::new(AtomicUsize::new(0));
    let provider = Arc::new(PrivateSkillProvider::new(
        Arc::new(BundleReader::new(packed.encrypted.bundle).unwrap()),
        Arc::new(BlockingKeyAccess {
            keys: packed.encrypted.keys,
            started: Arc::clone(&started),
            release: Arc::clone(&release),
            key_requests: Arc::clone(&key_requests),
        }),
    ));
    provider
        .initialize_entitlements(BTreeSet::from(["skill.alpha".to_string()]))
        .unwrap();
    let turn_a = provider.list(list_query("turn-a")).await.unwrap().entries[0].clone();
    let turn_b = provider.list(list_query("turn-b")).await.unwrap().entries[0].clone();

    let mut reads = Vec::new();
    for index in 0..20 {
        let provider = Arc::clone(&provider);
        let entry = if index % 2 == 0 {
            turn_a.clone()
        } else {
            turn_b.clone()
        };
        reads.push(tokio::spawn(async move {
            provider.read(read_request(&entry)).await
        }));
    }
    started.notified().await;
    wait_for_package_misses(&provider, 20).await;
    release.notify_one();
    for read in reads {
        assert!(read.await.unwrap().unwrap().contents.contains("secret"));
    }
    assert_eq!(key_requests.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn bounded_cache_evicts_deterministic_lru_and_enforces_byte_limit() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "alpha secret");
    fixture.add_skill("beta", &[], "beta secret");
    fixture.add_skill("gamma", &[], "gamma secret");
    let (provider, key_requests) = fixture.provider_with_config(
        "bounded-lru",
        PrivateSkillCacheConfig {
            max_keys: 3,
            max_packages: 2,
            max_package_bytes: 1024 * 1024,
        },
    );
    provider
        .initialize_entitlements(BTreeSet::from([
            "skill.alpha".to_string(),
            "skill.beta".to_string(),
            "skill.gamma".to_string(),
        ]))
        .unwrap();
    let catalog = provider.list(list_query("turn-a")).await.unwrap();
    let alpha = catalog
        .entries
        .iter()
        .find(|entry| entry.name == "alpha")
        .unwrap();
    let beta = catalog
        .entries
        .iter()
        .find(|entry| entry.name == "beta")
        .unwrap();
    let gamma = catalog
        .entries
        .iter()
        .find(|entry| entry.name == "gamma")
        .unwrap();
    for entry in [alpha, beta, alpha, gamma] {
        provider.read(read_request(entry)).await.unwrap();
    }
    let stats = provider.cache_stats();
    assert_eq!(key_requests.load(Ordering::SeqCst), 3);
    assert_eq!(stats.key_entries, 3);
    assert_eq!(stats.package_entries, 2);
    assert_eq!(stats.package_fills, 3);
    provider.read(read_request(alpha)).await.unwrap();
    assert_eq!(provider.cache_stats().package_fills, 3);
    provider.read(read_request(beta)).await.unwrap();
    assert_eq!(provider.cache_stats().package_fills, 4);
    assert_eq!(key_requests.load(Ordering::SeqCst), 3);

    let (byte_limited, byte_key_requests) = fixture.provider_with_config(
        "byte-limit",
        PrivateSkillCacheConfig {
            max_keys: 8,
            max_packages: 8,
            max_package_bytes: 1,
        },
    );
    byte_limited
        .initialize_entitlements(BTreeSet::from([
            "skill.alpha".to_string(),
            "skill.beta".to_string(),
            "skill.gamma".to_string(),
        ]))
        .unwrap();
    let alpha = byte_limited
        .list(list_query("turn-a"))
        .await
        .unwrap()
        .entries[0]
        .clone();
    for _ in 0..2 {
        byte_limited.read(read_request(&alpha)).await.unwrap();
    }
    let stats = byte_limited.cache_stats();
    assert_eq!(byte_key_requests.load(Ordering::SeqCst), 1);
    assert_eq!(stats.package_entries, 0);
    assert_eq!(stats.package_bytes, 0);
    assert_eq!(stats.package_fills, 2);
}

#[tokio::test]
async fn concurrent_entitlement_initialization_has_exactly_one_immutable_winner() {
    let fixture = Fixture::new();
    fixture.add_skill("alpha", &[], "secret");
    let (provider, _) = fixture.provider("concurrent-initialize");
    let provider = Arc::new(provider);
    let barrier = Arc::new(tokio::sync::Barrier::new(8));
    let mut attempts = Vec::new();
    for index in 0..8 {
        let provider = Arc::clone(&provider);
        let barrier = Arc::clone(&barrier);
        attempts.push(tokio::spawn(async move {
            let entitlements = BTreeSet::from([format!("skill.winner-{index}")]);
            barrier.wait().await;
            let result = provider.initialize_entitlements(entitlements.clone());
            (entitlements, result)
        }));
    }
    let mut winner = None;
    for attempt in attempts {
        let (entitlements, result) = attempt.await.unwrap();
        match result {
            Ok(()) => assert!(winner.replace(entitlements).is_none()),
            Err(error) => assert_eq!(
                error.code.as_deref(),
                Some("private_skill_session_already_initialized")
            ),
        }
    }
    assert_eq!(provider.entitlement_snapshot(), winner);
}

#[tokio::test]
async fn missing_bundle_dependency_disables_parent_and_rejects_direct_read() {
    let fixture = Fixture::new();
    fixture.add_skill("a-parent", &["z-child"], "parent secret");
    fixture.add_skill("z-child", &[], "child secret");
    let packed = pack_skills(PackRequest {
        source: fixture.root().to_path_buf(),
    })
    .unwrap();
    let bundle = remove_last_bundle_entry(&packed.encrypted.bundle, "z-child");
    let key_requests = Arc::new(AtomicUsize::new(0));
    let provider = PrivateSkillProvider::new(
        Arc::new(BundleReader::new(bundle).unwrap()),
        Arc::new(FakeKeyAccess {
            keys: packed.encrypted.keys,
            key_requests: Arc::clone(&key_requests),
        }),
    );
    provider
        .initialize_entitlements(BTreeSet::from([
            "skill.a-parent".to_string(),
            "skill.z-child".to_string(),
        ]))
        .unwrap();
    let parent = provider.list(list_query("turn-a")).await.unwrap().entries[0].clone();
    assert_eq!(parent.id.0, "private/a-parent");
    assert!(!parent.enabled);
    let error = provider.read(read_request(&parent)).await.unwrap_err();
    assert_eq!(
        error.code.as_deref(),
        Some("private_skill_dependency_unavailable")
    );
    assert_eq!(key_requests.load(Ordering::SeqCst), 0);
}

async fn wait_for_package_misses(provider: &PrivateSkillProvider, expected_misses: u64) {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        loop {
            if provider.cache_stats().package_misses == expected_misses {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("all package fill owner/waiters recorded their initial cache miss");
}

async fn wait_for_closed_admission(provider: &PrivateSkillProvider) {
    tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while provider.entitlement_snapshot().is_some() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("logout closes operation admission");
}

fn list_query(turn_id: &str) -> SkillListQuery {
    SkillListQuery {
        turn_id: turn_id.to_string(),
        executor_roots: Vec::new(),
        resolved_executor_roots: Vec::new(),
        host_snapshot: None,
        include_host_skills: false,
        include_bundled_skills: false,
        include_orchestrator_skills: false,
        mcp_resources: None,
        executor_capability_discovery: None,
    }
}

// Fixtures own their identifiers and carry no borrowed sandbox or host context.
fn read_request(
    entry: &codex_skills_extension::catalog::SkillCatalogEntry,
) -> SkillReadRequest<'static> {
    SkillReadRequest {
        _lifetime: std::marker::PhantomData,
        authority: entry.authority.clone(),
        package: entry.id.clone(),
        resource: entry.main_prompt.clone(),
        resolved_executor_roots: Vec::new(),
        sandbox: None,
        host_snapshot: None,
        mcp_resources: None,
    }
}

fn search_request(
    entry: &codex_skills_extension::catalog::SkillCatalogEntry,
    query: &str,
) -> SkillSearchRequest {
    SkillSearchRequest {
        authority: entry.authority.clone(),
        package: entry.id.clone(),
        query: query.to_string(),
    }
}

fn release(provider: &PrivateSkillProvider, skill_id: &str) -> ReleaseIdentity {
    provider
        .release_catalog()
        .into_iter()
        .find(|release| release.identity.skill_id == skill_id)
        .unwrap()
        .identity
}

fn raw_read_request(package: &str, resource: &str) -> SkillReadRequest<'static> {
    SkillReadRequest {
        _lifetime: std::marker::PhantomData,
        authority: SkillAuthority::new(
            SkillSourceKind::Custom("catalyst-private".to_string()),
            "catalyst-private",
        ),
        package: SkillPackageId(package.to_string()),
        resource: SkillResourceId::new(resource),
        resolved_executor_roots: Vec::new(),
        sandbox: None,
        host_snapshot: None,
        mcp_resources: None,
    }
}

struct FakeKeyAccess {
    keys: Vec<PublishedSkillKey>,
    key_requests: Arc<AtomicUsize>,
}

struct BlockingKeyAccess {
    keys: Vec<PublishedSkillKey>,
    started: Arc<tokio::sync::Notify>,
    release: Arc<tokio::sync::Notify>,
    key_requests: Arc<AtomicUsize>,
}

impl SkillKeyAccess for BlockingKeyAccess {
    fn data_key(&self, identity: ReleaseIdentity) -> SkillKeyFuture<'_, SkillDataKey> {
        self.key_requests.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            self.started.notify_one();
            self.release.notified().await;
            self.keys
                .iter()
                .find(|key| key.identity == identity)
                .ok_or(PrivateSkillError::ReleaseKey("fixture release not found"))?
                .data_key()
        })
    }
}

impl SkillKeyAccess for FakeKeyAccess {
    fn data_key(&self, release: ReleaseIdentity) -> SkillKeyFuture<'_, SkillDataKey> {
        self.key_requests.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            self.keys
                .iter()
                .find(|key| key.identity == release)
                .ok_or(PrivateSkillError::ReleaseKey("fixture release not found"))?
                .data_key()
        })
    }
}

struct Fixture {
    root: tempfile::TempDir,
}

impl Fixture {
    fn new() -> Self {
        Self {
            root: tempfile::tempdir().unwrap(),
        }
    }

    fn root(&self) -> &Path {
        self.root.path()
    }

    fn add_skill(&self, name: &str, dependencies: &[&str], body: &str) {
        let root = self.root().join(name);
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: {name} description\n---\n\n{body}\n"),
        )
        .unwrap();
        let dependencies = dependencies
            .iter()
            .map(|dependency| format!("\"{dependency}\""))
            .collect::<Vec<_>>()
            .join(", ");
        fs::write(
            root.join("catalyst-skill.toml"),
            format!(
                "schema_version = 2\nskill_id = \"{name}\"\nversion = \"1.0.0\"\nrequired_capability = \"skill.{name}\"\ndependencies = [{dependencies}]\n"
            ),
        )
        .unwrap();
    }

    fn provider(&self, key_id: &str) -> (PrivateSkillProvider, Arc<AtomicUsize>) {
        self.provider_with_config(key_id, PrivateSkillCacheConfig::default())
    }

    fn provider_with_config(
        &self,
        _key_id: &str,
        config: PrivateSkillCacheConfig,
    ) -> (PrivateSkillProvider, Arc<AtomicUsize>) {
        let packed = pack_skills(PackRequest {
            source: self.root().to_path_buf(),
        })
        .unwrap();
        let key_requests = Arc::new(AtomicUsize::new(0));
        let provider = PrivateSkillProvider::with_cache_config(
            Arc::new(BundleReader::new(packed.encrypted.bundle).unwrap()),
            Arc::new(FakeKeyAccess {
                keys: packed.encrypted.keys,
                key_requests: Arc::clone(&key_requests),
            }),
            config,
        );
        (provider, key_requests)
    }
}

fn remove_last_bundle_entry(bundle: &[u8], skill_id: &str) -> Vec<u8> {
    let index_len = u64::from_le_bytes(bundle[12..20].try_into().unwrap()) as usize;
    let payload_start = 20 + index_len;
    let mut entries: Vec<BundleEntry> = serde_json::from_slice(&bundle[20..payload_start]).unwrap();
    let removed = entries.pop().unwrap();
    assert_eq!(removed.skill_id, skill_id);
    assert_eq!(
        removed.offset + removed.length,
        (bundle.len() - payload_start) as u64
    );
    let retained_payload_len = removed.offset as usize;
    let index = serde_json::to_vec(&entries).unwrap();
    let mut output = Vec::new();
    output.extend_from_slice(BUNDLE_MAGIC);
    output.extend_from_slice(&BUNDLE_FORMAT_VERSION.to_le_bytes());
    output.extend_from_slice(&(index.len() as u64).to_le_bytes());
    output.extend_from_slice(&index);
    output.extend_from_slice(&bundle[payload_start..payload_start + retained_payload_len]);
    output
}
