mod support;

use std::sync::Arc;

use catalyst_selected_channel::followed_companies::{
    CandidateSelection, CompanyQuery, CompanyUpdateState, FollowRequest, FollowedCompaniesService,
    FollowedCompaniesServiceError, FollowedCompaniesStore, QccOperationGate,
};
use rusqlite::Connection;

use support::followed_companies_search_fake::{FakeQcc, FixedRuntime, candidate};

#[tokio::test]
async fn search_never_follows_without_confirmed_temporary_candidate() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let browser = FakeQcc::with_search(
        "腾讯",
        vec![
            candidate("key-1", "腾讯科技（深圳）有限公司", "9144030071526726XG"),
            candidate(
                "key-2",
                "深圳市腾讯计算机系统有限公司",
                "91440300708461136T",
            ),
        ],
    );
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(browser.clone()),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );

    let result = service.search(vec!["腾讯".into()]).await.unwrap();

    assert_eq!(result.groups[0].candidates.len(), 2);
    assert_eq!(browser.open_calls(), 0);
    assert!(
        service
            .list_companies(CompanyQuery::default())
            .unwrap()
            .data
            .is_empty()
    );
    let followed = service
        .confirm(FollowRequest {
            search_session_id: result.search_session_id,
            selections: vec![CandidateSelection {
                query_id: result.groups[0].query_id.clone(),
                candidate_id: result.groups[0].candidates[1].candidate_id.clone(),
            }],
        })
        .await
        .unwrap();
    assert_eq!(browser.open_calls(), 1);
    assert_eq!(followed[0].unified_social_credit_code, "91440300708461136T");
}

#[tokio::test]
async fn search_returns_a_candidate_without_a_credit_code_and_validates_it_on_confirmation() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let browser =
        FakeQcc::with_search("境外候选", vec![candidate("key-1", "境外候选有限公司", "")]);
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(browser.clone()),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );

    let result = service.search(vec!["境外候选".into()]).await.unwrap();

    assert_eq!(result.groups[0].candidates.len(), 1);
    assert_eq!(
        result.groups[0].candidates[0].unified_social_credit_code,
        None
    );
    assert_eq!(browser.open_calls(), 0);
    assert_eq!(
        service
            .confirm(FollowRequest {
                search_session_id: result.search_session_id,
                selections: vec![CandidateSelection {
                    query_id: result.groups[0].query_id.clone(),
                    candidate_id: result.groups[0].candidates[0].candidate_id.clone(),
                }],
            })
            .await
            .unwrap_err(),
        FollowedCompaniesServiceError::BrowserUnavailable
    );
    assert_eq!(browser.open_calls(), 1);
    assert!(
        service
            .list_companies(CompanyQuery::default())
            .unwrap()
            .data
            .is_empty()
    );
}

#[tokio::test]
async fn confirmation_rejects_a_detail_identity_that_differs_from_the_search_result() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let mut mismatched = candidate("key-1", "示例企业有限公司", "91310000677833266F");
    mismatched.1.unified_social_credit_code = "91440300708461136T".to_owned();
    let browser = FakeQcc::with_search("示例企业", vec![mismatched]);
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(browser),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );
    let result = service.search(vec!["示例企业".into()]).await.unwrap();

    assert_eq!(
        service
            .confirm(FollowRequest {
                search_session_id: result.search_session_id,
                selections: vec![CandidateSelection {
                    query_id: result.groups[0].query_id.clone(),
                    candidate_id: result.groups[0].candidates[0].candidate_id.clone(),
                }],
            })
            .await
            .unwrap_err(),
        FollowedCompaniesServiceError::BrowserUnavailable
    );
    assert!(
        service
            .list_companies(CompanyQuery::default())
            .unwrap()
            .data
            .is_empty()
    );
}

#[tokio::test]
async fn batch_limits_duplicate_queries_and_skips_are_deterministic() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let browser = FakeQcc::with_search(
        "腾讯",
        vec![candidate(
            "key-1",
            "腾讯科技（深圳）有限公司",
            "9144030071526726XG",
        )],
    );
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(browser.clone()),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );

    let result = service.search(vec![" 腾讯 ".into(); 200]).await.unwrap();

    assert_eq!(result.groups.len(), 200);
    assert!(
        result
            .groups
            .iter()
            .all(|group| group.query_id == result.groups[0].query_id
                && group.candidates == result.groups[0].candidates)
    );
    assert_eq!(browser.search_calls(), vec!["腾讯"]);
    assert_eq!(browser.open_calls(), 0);
    let skipped = service
        .confirm(FollowRequest {
            search_session_id: result.search_session_id.clone(),
            selections: Vec::new(),
        })
        .await
        .unwrap();
    assert!(skipped.is_empty());
    assert!(
        service
            .list_companies(CompanyQuery::default())
            .unwrap()
            .data
            .is_empty()
    );
    assert_eq!(
        service
            .confirm(FollowRequest {
                search_session_id: result.search_session_id,
                selections: Vec::new(),
            })
            .await
            .unwrap_err(),
        FollowedCompaniesServiceError::CandidateExpired
    );

    assert_eq!(
        service.search(vec!["企业".into(); 201]).await.unwrap_err(),
        FollowedCompaniesServiceError::InvalidInput
    );
    assert_eq!(
        service.search(vec!["企".repeat(101)]).await.unwrap_err(),
        FollowedCompaniesServiceError::InvalidInput
    );
    assert_eq!(
        service.search(vec!["企\0业".into()]).await.unwrap_err(),
        FollowedCompaniesServiceError::InvalidInput
    );
}

#[tokio::test]
async fn confirmation_rejects_expired_cross_session_and_duplicate_selections_without_writes() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let browser = FakeQcc::with_search(
        "腾讯",
        vec![
            candidate("key-1", "腾讯科技（深圳）有限公司", "9144030071526726XG"),
            candidate(
                "key-2",
                "深圳市腾讯计算机系统有限公司",
                "91440300708461136T",
            ),
        ],
    );
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(browser),
        QccOperationGate::new(runtime.clone()),
        runtime.clone(),
    );
    let first = service.search(vec!["腾讯".into()]).await.unwrap();
    let second = service.search(vec!["腾讯".into()]).await.unwrap();

    let cross_session = FollowRequest {
        search_session_id: first.search_session_id.clone(),
        selections: vec![CandidateSelection {
            query_id: first.groups[0].query_id.clone(),
            candidate_id: second.groups[0].candidates[0].candidate_id.clone(),
        }],
    };
    assert_eq!(
        service.confirm(cross_session).await.unwrap_err(),
        FollowedCompaniesServiceError::InvalidCandidateSelection
    );
    let duplicate_query = FollowRequest {
        search_session_id: first.search_session_id.clone(),
        selections: first.groups[0]
            .candidates
            .iter()
            .map(|candidate| CandidateSelection {
                query_id: first.groups[0].query_id.clone(),
                candidate_id: candidate.candidate_id.clone(),
            })
            .collect(),
    };
    assert_eq!(
        service.confirm(duplicate_query).await.unwrap_err(),
        FollowedCompaniesServiceError::InvalidCandidateSelection
    );
    assert!(
        service
            .list_companies(CompanyQuery::default())
            .unwrap()
            .data
            .is_empty()
    );

    runtime.advance(15 * 60 * 1_000);
    assert_eq!(
        service
            .confirm(FollowRequest {
                search_session_id: first.search_session_id,
                selections: vec![CandidateSelection {
                    query_id: first.groups[0].query_id.clone(),
                    candidate_id: first.groups[0].candidates[0].candidate_id.clone(),
                }],
            })
            .await
            .unwrap_err(),
        FollowedCompaniesServiceError::CandidateExpired
    );
    assert!(
        service
            .list_companies(CompanyQuery::default())
            .unwrap()
            .data
            .is_empty()
    );
}

#[tokio::test]
async fn repeated_follow_is_idempotent_and_unfollowed_company_is_restored_with_new_key() {
    let root = tempfile::tempdir().unwrap();
    let database_path = root.path().join("followed-companies-v1.sqlite3");
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let original = FakeQcc::with_search(
        "腾讯",
        vec![candidate(
            "old-key",
            "腾讯科技（深圳）有限公司",
            "9144030071526726XG",
        )],
    );
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(original),
        QccOperationGate::new(runtime.clone()),
        runtime.clone(),
    );
    let result = service.search(vec!["腾讯".into()]).await.unwrap();
    let selection = CandidateSelection {
        query_id: result.groups[0].query_id.clone(),
        candidate_id: result.groups[0].candidates[0].candidate_id.clone(),
    };
    let followed = service
        .confirm(FollowRequest {
            search_session_id: result.search_session_id,
            selections: vec![selection],
        })
        .await
        .unwrap();
    assert_eq!(followed[0].update_state, CompanyUpdateState::NotUpdated);
    assert!(!format!("{followed:?}").contains("old-key"));
    service.unfollow("9144030071526726XG").unwrap();

    let restored = FakeQcc::with_search(
        "腾讯",
        vec![candidate(
            "new-key",
            "腾讯科技（深圳）有限公司",
            "9144030071526726XG",
        )],
    );
    let restored_service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(restored),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );
    let result = restored_service.search(vec!["腾讯".into()]).await.unwrap();
    restored_service
        .confirm(FollowRequest {
            search_session_id: result.search_session_id,
            selections: vec![CandidateSelection {
                query_id: result.groups[0].query_id.clone(),
                candidate_id: result.groups[0].candidates[0].candidate_id.clone(),
            }],
        })
        .await
        .unwrap();

    let companies = restored_service
        .list_companies(CompanyQuery::default())
        .unwrap();
    assert_eq!(companies.total, 1);
    assert!(companies.data[0].followed);
    let key: String = Connection::open(database_path)
        .unwrap()
        .query_row(
            "SELECT qcc_key_no FROM followed_companies WHERE unified_social_credit_code=?1",
            ["9144030071526726XG"],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(key, "new-key");
}

#[tokio::test]
async fn all_unconsumed_sessions_remain_confirmable_for_the_full_fifteen_minutes() {
    let root = tempfile::tempdir().unwrap();
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let browser = FakeQcc::with_search(
        "腾讯",
        vec![candidate(
            "key-1",
            "腾讯科技（深圳）有限公司",
            "9144030071526726XG",
        )],
    );
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(browser),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );
    let first = service.search(vec!["腾讯".into()]).await.unwrap();
    for _ in 1..9 {
        service.search(vec!["腾讯".into()]).await.unwrap();
    }

    let followed = service
        .confirm(FollowRequest {
            search_session_id: first.search_session_id,
            selections: vec![CandidateSelection {
                query_id: first.groups[0].query_id.clone(),
                candidate_id: first.groups[0].candidates[0].candidate_id.clone(),
            }],
        })
        .await
        .unwrap();

    assert_eq!(followed.len(), 1);
    assert_eq!(followed[0].unified_social_credit_code, "9144030071526726XG");
}

#[tokio::test]
async fn failed_batch_confirmation_keeps_the_session_for_an_atomic_retry() {
    let root = tempfile::tempdir().unwrap();
    let database_path = root.path().join("followed-companies-v1.sqlite3");
    let runtime = Arc::new(FixedRuntime::new(1_000));
    let browser = FakeQcc::with_searches([
        (
            "腾讯",
            vec![candidate(
                "tencent-key",
                "腾讯科技（深圳）有限公司",
                "9144030071526726XG",
            )],
        ),
        (
            "京东",
            vec![candidate(
                "jd-key",
                "北京京东世纪贸易有限公司",
                "911103026605015136",
            )],
        ),
    ]);
    let service = FollowedCompaniesService::new(
        FollowedCompaniesStore::open(root.path()).unwrap(),
        Arc::new(browser),
        QccOperationGate::new(runtime.clone()),
        runtime,
    );
    let result = service
        .search(vec!["腾讯".into(), "京东".into()])
        .await
        .unwrap();
    let request = FollowRequest {
        search_session_id: result.search_session_id,
        selections: result
            .groups
            .iter()
            .map(|group| CandidateSelection {
                query_id: group.query_id.clone(),
                candidate_id: group.candidates[0].candidate_id.clone(),
            })
            .collect(),
    };
    let connection = Connection::open(&database_path).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER reject_jd_confirmation
             BEFORE INSERT ON followed_companies
             WHEN NEW.unified_social_credit_code='911103026605015136'
             BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END;",
        )
        .unwrap();
    drop(connection);

    assert_eq!(
        service.confirm(request.clone()).await.unwrap_err(),
        FollowedCompaniesServiceError::Storage
    );
    assert!(
        service
            .list_companies(CompanyQuery {
                followed: None,
                ..CompanyQuery::default()
            })
            .unwrap()
            .data
            .is_empty()
    );

    Connection::open(&database_path)
        .unwrap()
        .execute_batch("DROP TRIGGER reject_jd_confirmation")
        .unwrap();
    let followed = service.confirm(request).await.unwrap();
    assert_eq!(followed.len(), 2);
    assert_eq!(
        service
            .list_companies(CompanyQuery::default())
            .unwrap()
            .total,
        2
    );
}
