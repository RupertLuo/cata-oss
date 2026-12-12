use std::sync::Arc;

use catalyst_selected_channel::followed_companies::{
    ConfirmedCompany, FollowedCompaniesRuntime, FollowedCompaniesRuntimeError,
    FollowedCompaniesService, FollowedCompaniesServiceError, FollowedCompaniesStore,
    QccCompanyIdentity, QccCompanySearchPort, QccLoginState, QccOperationGate, QccSearchCandidate,
    QccServiceFuture, WorkflowError,
};

const CREDIT_CODE: &str = "91310000677833266F";

#[test]
fn conversation_sql_uses_the_existing_canonical_database_and_fixed_read_only_query() {
    let root = tempfile::tempdir().unwrap();
    let (service, expected_database) = service(root.path());

    let reference = service.conversation_sql(CREDIT_CODE).unwrap();

    assert_eq!(reference.company_name, "示例科技有限公司");
    assert_eq!(reference.unified_social_credit_code, CREDIT_CODE);
    assert_eq!(reference.database_path, expected_database);
    assert!(reference.database_path.is_absolute());
    assert!(reference.database_path.is_file());
    assert!(reference.sql.starts_with("PRAGMA query_only = ON;\n"));
    assert!(
        reference
            .sql
            .contains("WITH target(unified_social_credit_code) AS")
    );
    assert!(reference.sql.contains(CREDIT_CODE));
    assert!(reference.sql.contains("FROM followed_companies"));
    assert!(reference.sql.contains("FROM followed_company_snapshots"));
    assert!(reference.sql.contains("FROM followed_company_rows"));
    assert!(reference.sql.contains("FROM followed_company_events"));
    rusqlite::Connection::open(&reference.database_path)
        .unwrap()
        .execute_batch(&reference.sql)
        .unwrap();
}

#[test]
fn conversation_sql_rejects_invalid_and_unknown_company_codes() {
    let root = tempfile::tempdir().unwrap();
    let (service, _) = service(root.path());

    assert_eq!(
        service
            .conversation_sql("invalid'; DROP TABLE followed_companies; --")
            .unwrap_err(),
        FollowedCompaniesServiceError::InvalidInput
    );
    assert_eq!(
        service.conversation_sql("91110000710928467L").unwrap_err(),
        FollowedCompaniesServiceError::NotFound
    );
}

fn service(root: &std::path::Path) -> (FollowedCompaniesService, std::path::PathBuf) {
    let mut store = FollowedCompaniesStore::open(root).unwrap();
    store
        .follow(
            ConfirmedCompany {
                unified_social_credit_code: CREDIT_CODE.to_owned(),
                name: "示例科技有限公司".to_owned(),
                qcc_key_no: "qcc-example".to_owned(),
                status: Some("存续".to_owned()),
            },
            100,
        )
        .unwrap();
    let database = std::fs::canonicalize(store.database_path()).unwrap();
    let runtime: Arc<dyn FollowedCompaniesRuntime> = Arc::new(FixedRuntime);
    let gate = QccOperationGate::new(Arc::clone(&runtime));
    (
        FollowedCompaniesService::new(store, Arc::new(OfflineQcc), gate, runtime),
        database,
    )
}

struct FixedRuntime;

impl FollowedCompaniesRuntime for FixedRuntime {
    fn now_ms(&self) -> Result<i64, FollowedCompaniesRuntimeError> {
        Ok(1_000)
    }

    fn next_id(&self, prefix: &str) -> Result<String, FollowedCompaniesRuntimeError> {
        Ok(format!("{prefix}-1"))
    }
}

struct OfflineQcc;

impl QccCompanySearchPort for OfflineQcc {
    fn check_login(self: Arc<Self>) -> QccServiceFuture<QccLoginState> {
        Box::pin(async { Err(WorkflowError::BrowserCommandFailed) })
    }

    fn prepare_login(self: Arc<Self>) -> QccServiceFuture<QccLoginState> {
        Box::pin(async { Err(WorkflowError::BrowserCommandFailed) })
    }

    fn search(self: Arc<Self>, _query: String) -> QccServiceFuture<Vec<QccSearchCandidate>> {
        Box::pin(async { Err(WorkflowError::BrowserCommandFailed) })
    }

    fn open_company(
        self: Arc<Self>,
        _candidate: QccSearchCandidate,
    ) -> QccServiceFuture<QccCompanyIdentity> {
        Box::pin(async { Err(WorkflowError::BrowserCommandFailed) })
    }
}
