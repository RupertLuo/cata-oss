use catalyst_ppt_pro::{PptConversationJob, PptOwnerContext, PptProStore};
use tempfile::tempdir;

#[tokio::test]
async fn concurrent_claims_and_restart_never_create_a_second_binding() {
    let temp = tempdir().unwrap();
    let owner = PptOwnerContext::new("account-a", "owner_a").unwrap();
    let store = PptProStore::open_for_owner(temp.path().to_owned(), owner.clone()).unwrap();
    let job = PptConversationJob {
        origin_thread_id: "origin".into(),
        origin_turn_id: "origin-turn".into(),
        request_id: "attempt-1".into(),
        fingerprint: "intake-hash".into(),
        child_thread_id: None,
    };
    let (a, b) = tokio::join!(
        store.claim_conversation_job(&job),
        store.claim_conversation_job(&job)
    );
    assert_ne!(a.unwrap(), b.unwrap());
    store
        .request_conversation_job_cancellation("origin", "attempt-1")
        .await
        .unwrap();
    assert!(
        store
            .conversation_job_cancelled("origin", "attempt-1")
            .unwrap()
    );
    store
        .bind_conversation_job("origin", "attempt-1", "child")
        .await
        .unwrap();
    drop(store);
    let reopened = PptProStore::open_for_owner(temp.path().to_owned(), owner).unwrap();
    assert!(!reopened.claim_conversation_job(&job).await.unwrap());
    assert!(
        reopened
            .conversation_job_cancelled("origin", "attempt-1")
            .unwrap()
    );
    assert_eq!(
        reopened
            .conversation_job("origin", "attempt-1")
            .unwrap()
            .unwrap()
            .child_thread_id
            .as_deref(),
        Some("child")
    );
    assert!(
        reopened
            .bind_conversation_job("origin", "attempt-1", "another-child")
            .await
            .is_err()
    );
    assert_eq!(
        reopened
            .conversation_jobs_for_turn("origin", "origin-turn")
            .unwrap()
            .len(),
        1
    );
    assert!(
        reopened
            .conversation_jobs_for_turn("origin", "other-turn")
            .unwrap()
            .is_empty()
    );
    let mut changed = job;
    changed.fingerprint = "different-intake".into();
    assert!(reopened.claim_conversation_job(&changed).await.is_err());
    assert!(
        reopened
            .conversation_job("foreign-origin", "attempt-1")
            .unwrap()
            .is_none()
    );
    let other_owner = PptProStore::open_for_owner(
        temp.path().to_owned(),
        PptOwnerContext::new("account-b", "owner_b").unwrap(),
    )
    .unwrap();
    assert!(
        other_owner
            .conversation_job("origin", "attempt-1")
            .unwrap()
            .is_none()
    );
}

#[tokio::test]
async fn cancellation_precedes_job_creation_and_survives_reopen() {
    let temp = tempdir().unwrap();
    let owner = PptOwnerContext::new("account-a", "owner_a").unwrap();
    let store = PptProStore::open_for_owner(temp.path().to_owned(), owner.clone()).unwrap();
    assert!(
        !store
            .conversation_turn_cancelled("origin", "turn-1")
            .unwrap()
    );
    store
        .request_conversation_turn_cancellation("origin", "turn-1")
        .await
        .unwrap();
    drop(store);
    let reopened = PptProStore::open_for_owner(temp.path().to_owned(), owner).unwrap();
    assert!(
        reopened
            .conversation_turn_cancelled("origin", "turn-1")
            .unwrap()
    );
    assert!(
        !reopened
            .conversation_turn_cancelled("origin", "turn-2")
            .unwrap()
    );
    assert!(
        !reopened
            .conversation_turn_cancelled("other", "turn-1")
            .unwrap()
    );
}
