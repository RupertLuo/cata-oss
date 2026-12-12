use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use catalyst_runtime::managed_credentials::ManagedCredentialCache;
use catalyst_runtime::market_data::{
    MarketDataError, MarketDataQuery, MarketDataTool, WorkspaceSink,
};
use codex_exec_server::LOCAL_FS;
use codex_utils_absolute_path::AbsolutePathBuf;
use secrecy::SecretString;
use serde_json::{Value, json};
use wiremock::matchers::{body_json, method, path};
use wiremock::{Mock, MockServer, ResponseTemplate};

const RUNTIME_DATASETS: &str =
    include_str!("../../catalyst-tool-market-data/src/market_data_datasets.txt");
const SKILL_DATASETS: &str =
    include_str!("../../../skills/tushare-financial-data/references/datasets.md");

#[tokio::test]
async fn query_uses_the_managed_tushare_token_without_returning_it() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/"))
        .and(body_json(json!({
            "api_name": "daily",
            "token": "managed-tushare-secret",
            "params": {"ts_code": "000001.SZ"},
            "fields": "ts_code,trade_date,close"
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "request_id": "request-1",
            "code": 0,
            "msg": null,
            "data": {
                "fields": ["ts_code", "trade_date", "close"],
                "items": [["000001.SZ", "20260713", 10.5]]
            }
        })))
        .mount(&server)
        .await;

    let credentials = Arc::new(ManagedCredentialCache::default());
    credentials
        .replace_authoritatively(BTreeMap::from([(
            "tushare".to_string(),
            SecretString::from("managed-tushare-secret"),
        )]))
        .await
        .unwrap();
    let tool = MarketDataTool::with_endpoint(credentials, &server.uri()).unwrap();

    let output = tool
        .execute(
            MarketDataQuery {
                dataset: "stock_daily".to_string(),
                params: json!({"ts_code": "000001.SZ"}),
                fields: vec!["ts_code".into(), "trade_date".into(), "close".into()],
            },
            None,
        )
        .await
        .unwrap();

    assert_eq!(output["next_action"], "answer");
    assert_eq!(output["rows"][0]["close"], 10.5);
    assert_eq!(output["source"], "Tushare");
    assert!(!output.to_string().contains("managed-tushare-secret"));
}

/// A universe-wide query must not hand the whole result set to the model.
/// `stock_basic` with `list_status=L` and no `limit` is 5.5k rows / ~840 KB,
/// which on its own overflows the context window and wedges the session.
#[tokio::test]
async fn universe_queries_are_capped_and_report_the_full_row_count() {
    let total_rows = 5_533;
    let items = (0..total_rows)
        .map(|index| json!([format!("{index:06}.SZ"), format!("name-{index}"), "主板"]))
        .collect::<Vec<_>>();
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "request_id": "request-3",
            "code": 0,
            "msg": null,
            "data": {
                "fields": ["ts_code", "name", "market"],
                "items": items
            }
        })))
        .mount(&server)
        .await;
    let credentials = Arc::new(ManagedCredentialCache::default());
    credentials
        .replace_authoritatively(BTreeMap::from([(
            "tushare".to_string(),
            SecretString::from("managed-tushare-secret"),
        )]))
        .await
        .unwrap();
    let tool = MarketDataTool::with_endpoint(credentials, &server.uri()).unwrap();

    let output = tool
        .execute(
            MarketDataQuery {
                dataset: "stock_basic".to_string(),
                params: json!({"list_status": "L"}),
                fields: vec!["ts_code".into(), "name".into(), "market".into()],
            },
            None,
        )
        .await
        .unwrap();

    assert_eq!(output["truncated"], true);
    assert_eq!(output["total_rows"], total_rows);
    assert_eq!(output["next_action"], "paginate");

    let returned = output["rows"].as_array().unwrap().len();
    assert!(returned < total_rows as usize, "expected a capped row set");
    assert_eq!(output["returned_rows"], returned);
    assert!(
        output["message"]
            .as_str()
            .unwrap()
            .contains("params.offset"),
        "a capped response must tell the model how to page"
    );

    // The point of the cap: the payload has to stay far enough under the
    // per-output truncation budget that the history layer leaves it intact,
    // rather than middle-truncating it into unparseable JSON.
    assert!(
        output.to_string().len() < 128 * 1024,
        "capped payload was {} bytes",
        output.to_string().len()
    );
}

#[tokio::test]
async fn complete_result_sets_are_not_flagged_as_truncated() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "request_id": "request-4",
            "code": 0,
            "msg": null,
            "data": {
                "fields": ["ts_code", "trade_date", "close"],
                "items": [["000001.SZ", "20260713", 10.5]]
            }
        })))
        .mount(&server)
        .await;
    let credentials = Arc::new(ManagedCredentialCache::default());
    credentials
        .replace_authoritatively(BTreeMap::from([(
            "tushare".to_string(),
            SecretString::from("managed-tushare-secret"),
        )]))
        .await
        .unwrap();
    let tool = MarketDataTool::with_endpoint(credentials, &server.uri()).unwrap();

    let output = tool
        .execute(
            MarketDataQuery {
                dataset: "stock_daily".to_string(),
                params: json!({"ts_code": "000001.SZ"}),
                fields: vec![],
            },
            None,
        )
        .await
        .unwrap();

    assert_eq!(output["truncated"], false);
    assert_eq!(output["total_rows"], 1);
    assert_eq!(output["returned_rows"], 1);
    assert_eq!(output["next_action"], "answer");
    assert!(output.get("message").is_none());
}

#[tokio::test]
async fn query_rejects_unregistered_datasets_before_network_access() {
    let credentials = Arc::new(ManagedCredentialCache::default());
    let tool = MarketDataTool::with_endpoint(credentials, "http://127.0.0.1:9").unwrap();

    let error = tool
        .execute(
            MarketDataQuery {
                dataset: "arbitrary_provider_endpoint".to_string(),
                params: json!({}),
                fields: vec![],
            },
            None,
        )
        .await
        .unwrap_err();

    assert!(matches!(error, MarketDataError::DatasetNotRegistered));
}

#[tokio::test]
async fn provider_errors_cannot_echo_the_managed_token() {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "request_id": "request-2",
            "code": -2001,
            "msg": "permission denied for managed-tushare-secret",
            "data": null
        })))
        .mount(&server)
        .await;
    let credentials = Arc::new(ManagedCredentialCache::default());
    credentials
        .replace_authoritatively(BTreeMap::from([(
            "tushare".to_string(),
            SecretString::from("managed-tushare-secret"),
        )]))
        .await
        .unwrap();
    let tool = MarketDataTool::with_endpoint(credentials, &server.uri()).unwrap();

    let output = tool
        .execute(
            MarketDataQuery {
                dataset: "stock_daily".to_string(),
                params: json!({"ts_code": "000001.SZ"}),
                fields: vec![],
            },
            None,
        )
        .await
        .unwrap();

    assert_eq!(output["next_action"], "consider_web");
    assert_eq!(output["message"], "Tushare denied access to this dataset.");
    assert!(!output.to_string().contains("managed-tushare-secret"));
}

/// Builds a mock returning `total_rows` rows of a three-column dataset.
async fn universe_server(total_rows: usize, request_id: &str) -> MockServer {
    let items = (0..total_rows)
        .map(|index| json!([format!("{index:06}.SZ"), format!("name-{index}"), "主板"]))
        .collect::<Vec<_>>();
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "request_id": request_id,
            "code": 0,
            "msg": null,
            "data": {"fields": ["ts_code", "name", "market"], "items": items}
        })))
        .mount(&server)
        .await;
    server
}

async fn managed_tool(server: &MockServer) -> MarketDataTool {
    let credentials = Arc::new(ManagedCredentialCache::default());
    credentials
        .replace_authoritatively(BTreeMap::from([(
            "tushare".to_string(),
            SecretString::from("managed-tushare-secret"),
        )]))
        .await
        .unwrap();
    MarketDataTool::with_endpoint(credentials, &server.uri()).unwrap()
}

async fn assert_dataset_maps_to(dataset: &str, api_name: &str) {
    let server = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/"))
        .and(body_json(json!({
            "api_name": api_name,
            "token": "managed-tushare-secret",
            "params": {},
            "fields": ""
        })))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "request_id": "catalog-request",
            "code": 0,
            "data": {"fields": [], "items": []}
        })))
        .mount(&server)
        .await;

    let output = managed_tool(&server)
        .await
        .execute(
            MarketDataQuery {
                dataset: dataset.to_string(),
                params: json!({}),
                fields: vec![],
            },
            None,
        )
        .await
        .unwrap();

    assert_eq!(output["next_action"], "answer");
}

#[tokio::test]
async fn exact_upstream_dataset_names_are_queryable() {
    for dataset in [
        "fund_daily",
        "index_daily",
        "moneyflow",
        "fut_trade_cal",
        "cn_cpi",
        "monetary_policy",
        "etf_sh_cons",
        "p_get",
    ] {
        assert_dataset_maps_to(dataset, dataset).await;
    }
}

#[tokio::test]
async fn compatibility_dataset_aliases_still_work() {
    assert_dataset_maps_to("stock_daily", "daily").await;
    assert_dataset_maps_to("research_reports", "research_report").await;
}

#[tokio::test]
async fn portfolio_mutation_endpoints_are_not_queryable() {
    let credentials = Arc::new(ManagedCredentialCache::default());
    let tool = MarketDataTool::with_endpoint(credentials, "http://127.0.0.1:9").unwrap();

    for dataset in ["p_save", "p_delete"] {
        let error = tool
            .execute(
                MarketDataQuery {
                    dataset: dataset.to_string(),
                    params: json!({}),
                    fields: vec![],
                },
                None,
            )
            .await
            .unwrap_err();

        assert!(matches!(error, MarketDataError::DatasetNotRegistered));
    }
}

fn documented_api_names() -> BTreeSet<&'static str> {
    SKILL_DATASETS
        .lines()
        .filter_map(|line| line.split('|').nth(2))
        .map(str::trim)
        .map(|value| value.trim_matches('`'))
        .filter(|value| {
            !value.is_empty()
                && value
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || character == '_')
        })
        .collect()
}

#[test]
fn skill_catalog_matches_the_runtime_query_registry() {
    let runtime = RUNTIME_DATASETS
        .lines()
        .map(str::trim)
        .collect::<BTreeSet<_>>();
    let documented = documented_api_names();

    assert_eq!(runtime.len(), 237);
    assert_eq!(documented, runtime);
    assert!(!documented.contains("p_save"));
    assert!(!documented.contains("p_delete"));
}

fn universe_query() -> MarketDataQuery {
    MarketDataQuery {
        dataset: "stock_basic".to_string(),
        params: json!({"list_status": "L"}),
        fields: vec!["ts_code".into(), "name".into(), "market".into()],
    }
}

/// A universe-wide result belongs in a file, not in the conversation. Capping it
/// inline was what made "how many A-shares are listed" unanswerable: the model was
/// told not to aggregate over a partial result, and paging re-sent every earlier
/// page on every later model call of the turn.
#[tokio::test]
async fn a_universe_result_is_written_to_the_workspace_in_full() {
    let total_rows = 5_533;
    let server = universe_server(total_rows, "request-file").await;
    let tool = managed_tool(&server).await;
    let workspace = tempfile::tempdir().unwrap();
    let cwd = AbsolutePathBuf::try_from(workspace.path().to_path_buf()).unwrap();

    let output = tool
        .execute(
            universe_query(),
            Some(WorkspaceSink::new(LOCAL_FS.as_ref(), &cwd, "call-1")),
        )
        .await
        .unwrap();

    // Complete on disk, so aggregating over it is legitimate.
    assert_eq!(output["next_action"], "answer");
    assert_eq!(output["total_rows"], total_rows);
    assert_eq!(output["path"], "market-data/stock_basic-call-1.csv");
    assert!(output.get("rows").is_none());
    assert_eq!(output["preview_rows"].as_array().unwrap().len(), 5);

    let csv = std::fs::read_to_string(workspace.path().join("market-data/stock_basic-call-1.csv"))
        .unwrap();
    let lines: Vec<&str> = csv.lines().collect();
    assert_eq!(lines[0], "ts_code,name,market");
    // Every row reached the file, not just the first cap-worth.
    assert_eq!(lines.len(), total_rows + 1);
    assert_eq!(lines[1], "000000.SZ,name-0,主板");
    assert_eq!(lines[total_rows], "005532.SZ,name-5532,主板");
    // The provider credential must not reach disk either.
    assert!(!csv.contains("managed-tushare-secret"));
}

/// Handing back a path for a handful of rows would only cost the model a read.
#[tokio::test]
async fn a_small_result_stays_in_the_conversation() {
    let server = universe_server(30, "request-inline").await;
    let tool = managed_tool(&server).await;
    let workspace = tempfile::tempdir().unwrap();
    let cwd = AbsolutePathBuf::try_from(workspace.path().to_path_buf()).unwrap();

    let output = tool
        .execute(
            universe_query(),
            Some(WorkspaceSink::new(LOCAL_FS.as_ref(), &cwd, "call-2")),
        )
        .await
        .unwrap();

    assert_eq!(output["next_action"], "answer");
    assert_eq!(output["returned_rows"], 30);
    assert_eq!(output["truncated"], false);
    assert!(output.get("path").is_none());
    assert!(!workspace.path().join("market-data").exists());
}

/// Both components are sanitised because the write deliberately skips the sandbox;
/// a separator or `..` surviving into the name would escape the workspace.
#[tokio::test]
async fn a_hostile_call_id_cannot_escape_the_workspace() {
    let server = universe_server(300, "request-escape").await;
    let tool = managed_tool(&server).await;
    let workspace = tempfile::tempdir().unwrap();
    let cwd = AbsolutePathBuf::try_from(workspace.path().to_path_buf()).unwrap();

    let output = tool
        .execute(
            universe_query(),
            Some(WorkspaceSink::new(
                LOCAL_FS.as_ref(),
                &cwd,
                "../../../escaped",
            )),
        )
        .await
        .unwrap();

    let path = output["path"].as_str().unwrap();
    assert_eq!(path, "market-data/stock_basic-_________escaped.csv");
    assert!(workspace.path().join(path).is_file());
}

/// Financial data carries commas and quotes inside names; unescaped, they would
/// silently shift every later column.
#[tokio::test]
async fn csv_cells_containing_separators_are_quoted() {
    let server = MockServer::start().await;
    let items = (0..300)
        .map(|index| {
            json!([
                format!("{index:06}.SZ"),
                "A, Inc. \"the\" one\nsecond line",
                Value::Null,
            ])
        })
        .collect::<Vec<_>>();
    Mock::given(method("POST"))
        .and(path("/"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "request_id": "request-escape", "code": 0, "msg": null,
            "data": {"fields": ["ts_code", "name", "market"], "items": items}
        })))
        .mount(&server)
        .await;
    let tool = managed_tool(&server).await;
    let workspace = tempfile::tempdir().unwrap();
    let cwd = AbsolutePathBuf::try_from(workspace.path().to_path_buf()).unwrap();

    let output = tool
        .execute(
            universe_query(),
            Some(WorkspaceSink::new(LOCAL_FS.as_ref(), &cwd, "call-3")),
        )
        .await
        .unwrap();

    let csv =
        std::fs::read_to_string(workspace.path().join(output["path"].as_str().unwrap())).unwrap();
    // Quoted, inner quotes doubled, and a null renders as an empty cell.
    assert!(csv.contains("\"A, Inc. \"\"the\"\" one\nsecond line\","));
    assert!(csv.contains("000000.SZ,\"A, Inc."));
    assert!(csv.ends_with("second line\",\n"));
}
