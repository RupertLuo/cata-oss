use std::sync::Arc;

use catalyst_credentials::managed_credentials::ManagedCredentialCache;
use serde_json::{Map, Value, json};

use crate::dataset_catalog::resolve_api_name;
use crate::tushare_gateway::TushareGateway;
use crate::{MarketDataError, MarketDataQuery, WorkspaceSink};

/// Row and byte caps on what a single query hands back to the model.
///
/// Tushare answers universe-wide queries in full: `stock_basic` with
/// `list_status=L` and no `limit` is 5.5k rows / ~840 KB, which alone exceeds a
/// 258k-token context window. Datasets vary enormously in row width (a daily bar
/// is a fraction of a financial-statement row), so cap on both row count and
/// serialized size and stop at whichever hits first.
///
/// Deliberately below the generic per-output truncation budget in
/// `model_catalog::tool_output_truncation_limit`, so a capped payload arrives
/// intact rather than being middle-truncated into unparseable JSON by the
/// history layer.
const MAX_RESPONSE_ROWS: usize = 500;
const MAX_ROWS_PAYLOAD_BYTES: usize = 96 * 1024;

/// Above either of these a result is written to the conversation workspace as CSV
/// and the model receives a path, a schema and a short preview instead of rows.
///
/// The caps above only ever produced a *partial* answer, which made whole-universe
/// questions — how many A-shares are listed, what the market-wide average is —
/// structurally unanswerable: the model was explicitly told not to aggregate over
/// a capped result, and paging instead re-sent every earlier page on every
/// subsequent model call of the turn. A file costs one path in the context no
/// matter how many rows it holds, and `exec_command` can aggregate over all of it.
///
/// Small results stay inline: handing back a path for thirty rows of daily bars
/// would only cost the model an extra read.
const INLINE_MAX_ROWS: usize = 200;
const INLINE_MAX_BYTES: usize = 16 * 1024;

/// Query values consumed by the output policy; HTTP decoding belongs to the gateway.
pub(crate) struct QueryResponse {
    pub(crate) code: i64,
    pub(crate) request_id: Option<String>,
    pub(crate) data: Option<QueryData>,
}

#[derive(Default)]
pub(crate) struct QueryData {
    pub(crate) fields: Vec<String>,
    pub(crate) items: Vec<Vec<Value>>,
}

#[derive(Clone, Debug)]
pub(crate) struct MarketDataService {
    credentials: Arc<ManagedCredentialCache>,
    gateway: TushareGateway,
}

impl MarketDataService {
    pub(crate) fn new(credentials: Arc<ManagedCredentialCache>, gateway: TushareGateway) -> Self {
        Self {
            credentials,
            gateway,
        }
    }

    pub(crate) async fn execute(
        &self,
        query: MarketDataQuery,
        sink: Option<WorkspaceSink<'_>>,
    ) -> Result<Value, MarketDataError> {
        let api_name =
            resolve_api_name(&query.dataset).ok_or(MarketDataError::DatasetNotRegistered)?;
        if !query.params.is_object() {
            return Err(MarketDataError::InvalidParameters);
        }
        let token = self
            .credentials
            .get("tushare")
            .map_err(|_| MarketDataError::CredentialUnavailable)?
            .ok_or(MarketDataError::CredentialUnavailable)?;
        let response = self
            .gateway
            .query(api_name, &token, query.params, &query.fields)
            .await?;
        Ok(format_response(&query.dataset, api_name, response, sink).await)
    }
}

async fn format_response(
    dataset: &str,
    endpoint: &str,
    response: QueryResponse,
    sink: Option<WorkspaceSink<'_>>,
) -> Value {
    if response.code != 0 {
        let (next_action, message) = if response.code == -2001 {
            ("consider_web", "Tushare denied access to this dataset.")
        } else {
            ("retry", "Tushare could not complete the market-data query.")
        };
        return json!({
            "ok": false,
            "dataset": dataset,
            "endpoint": endpoint,
            "source": "Tushare",
            "next_action": next_action,
            "provider_code": response.code,
            "message": message,
            "request_id": response.request_id,
        });
    }
    let data = response.data.unwrap_or_default();
    let total_rows = data.items.len();
    let inline = rows_as_objects(&data.fields, &data.items, INLINE_MAX_ROWS, INLINE_MAX_BYTES);
    if inline.len() == total_rows {
        // Small enough to answer from the conversation alone.
        return json!({
            "ok": true,
            "dataset": dataset,
            "endpoint": endpoint,
            "source": "Tushare",
            "next_action": "answer",
            "request_id": response.request_id,
            "fields": data.fields,
            "total_rows": total_rows,
            "returned_rows": total_rows,
            "truncated": false,
            "rows": inline,
        });
    }

    if let Some(sink) = sink {
        match sink.write_csv(dataset, &data.fields, &data.items).await {
            Ok(relative_path) => {
                return json!({
                    "ok": true,
                    "dataset": dataset,
                    "endpoint": endpoint,
                    "source": "Tushare",
                    // Complete on disk, so aggregation is legitimate here in a way
                    // it never was for a capped inline result.
                    "next_action": "answer",
                    "request_id": response.request_id,
                    "fields": data.fields,
                    "total_rows": total_rows,
                    "path": relative_path,
                    "preview_rows": rows_as_objects(&data.fields, &data.items, PREVIEW_ROWS, usize::MAX),
                    "message": format!(
                        "All {total_rows} rows were written to `{relative_path}` as CSV, relative \
                         to the conversation working directory. Read or aggregate over that file \
                         rather than requesting the rows again; only the first \
                         {PREVIEW_ROWS} rows are shown here so you can see the schema."
                    ),
                });
            }
            Err(error) => {
                // Falling through to the capped inline answer keeps a query working
                // when the workspace is unwritable, at the cost of completeness.
                tracing::warn!(dataset, %error, "market data result could not be written to the workspace");
            }
        }
    }

    // No workspace, or the write failed. The result is still bounded by the older
    // caps, which sit above the inline thresholds, so a mid-sized result can still
    // come back complete here.
    let rows = rows_as_objects(
        &data.fields,
        &data.items,
        MAX_RESPONSE_ROWS,
        MAX_ROWS_PAYLOAD_BYTES,
    );
    let returned_rows = rows.len();
    let truncated = returned_rows < total_rows;
    let mut result = json!({
        "ok": true,
        "dataset": dataset,
        "endpoint": endpoint,
        "source": "Tushare",
        "next_action": if truncated { "paginate" } else { "answer" },
        "request_id": response.request_id,
        "fields": data.fields,
        "total_rows": total_rows,
        "returned_rows": returned_rows,
        "truncated": truncated,
        "rows": rows,
    });
    if truncated {
        // Without this the model cannot tell a capped answer from a complete one
        // and will happily aggregate over a partial universe.
        result["message"] = json!(format!(
            "Returned the first {returned_rows} of {total_rows} rows, and the full result could \
             not be written to the conversation workspace. Do not aggregate or count over this \
             partial result. Narrow the query, or page through it with `params.limit` and \
             `params.offset`."
        ));
    }
    result
}

/// How many rows travel with a materialized result so the model can see the shape
/// of the data without opening the file.
const PREVIEW_ROWS: usize = 5;

/// Projects rows into JSON objects, stopping at whichever cap binds first.
fn rows_as_objects(
    fields: &[String],
    items: &[Vec<Value>],
    max_rows: usize,
    max_bytes: usize,
) -> Vec<Value> {
    let mut rows = Vec::with_capacity(items.len().min(max_rows));
    let mut payload_bytes = 0usize;
    for item in items.iter().take(max_rows) {
        let mut row = Map::new();
        for (index, field) in fields.iter().enumerate() {
            row.insert(
                field.clone(),
                item.get(index).cloned().unwrap_or(Value::Null),
            );
        }
        let row = Value::Object(row);
        payload_bytes = payload_bytes.saturating_add(row.to_string().len());
        rows.push(row);
        if payload_bytes >= max_bytes {
            break;
        }
    }
    rows
}

#[cfg(test)]
mod tests {
    use codex_exec_server::LOCAL_FS;
    use codex_utils_absolute_path::AbsolutePathBuf;

    use super::*;

    #[tokio::test]
    async fn failed_workspace_write_returns_a_bounded_partial_result() {
        // An executable is a file, so creating its market-data child directory
        // deterministically fails without changing filesystem permissions.
        let cwd = AbsolutePathBuf::try_from(std::env::current_exe().unwrap()).unwrap();
        let response = QueryResponse {
            code: 0,
            request_id: Some("failed-write".to_string()),
            data: Some(QueryData {
                fields: vec!["ts_code".to_string()],
                items: (0..600).map(|index| vec![json!(index)]).collect(),
            }),
        };

        let output = format_response(
            "stock_basic",
            "stock_basic",
            response,
            Some(WorkspaceSink::new(LOCAL_FS.as_ref(), &cwd, "failed-write")),
        )
        .await;

        assert_eq!(output["ok"], true);
        assert_eq!(output["next_action"], "paginate");
        assert_eq!(output["total_rows"], 600);
        assert_eq!(output["returned_rows"], 500);
        assert_eq!(output["rows"].as_array().unwrap().len(), 500);
        assert_eq!(output["truncated"], true);
        assert!(output.get("path").is_none());
        assert!(
            output["message"]
                .as_str()
                .unwrap()
                .contains("Do not aggregate or count over this partial result")
        );
    }
}
