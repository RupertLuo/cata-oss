//! Routes for the data health panel (Phase 6).
//!
//! Exposes database status, quarantine counts, and backup location.

use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use migration_support::manifest::DatabaseState;
use serde::Serialize;

use crate::api_state::ApiState;

/// Exact schema qualified for this legacy row-purge operation. A newer store schema does not
/// automatically authorize this direct writer; requalify it with the Automation owner first.
const QUARANTINE_DOMAINS: &[(&str, &str, &str, i64)] = &[(
    "automations",
    "automations-v1.sqlite3",
    "automation_runs",
    9,
)];

pub(crate) fn data_health_routes() -> Router<ApiState> {
    Router::new()
        .route("/v1/system/data-health", get(read_data_health))
        .route(
            "/v1/system/data-health/{domain}/quarantine/purge",
            post(purge_quarantine),
        )
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DataHealthResponse {
    databases: Vec<DatabaseHealthEntry>,
    backup_location: Option<String>,
    quarantine: Vec<QuarantineEntry>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DatabaseHealthEntry {
    domain: String,
    version: i64,
    status: DatabaseState,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct QuarantineEntry {
    domain: String,
    table: String,
    count: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PurgeResponse {
    domain: String,
    deleted: u64,
}

async fn read_data_health(State(state): State<ApiState>) -> Response {
    let Some(data_root) = state.data_root() else {
        return Json(DataHealthResponse {
            databases: vec![],
            backup_location: None,
            quarantine: vec![],
        })
        .into_response();
    };

    let manifest = migration_support::manifest::read_manifest(data_root)
        .ok()
        .flatten();

    let databases = match manifest {
        Some(ref m) => m
            .databases
            .iter()
            .map(|(name, status)| DatabaseHealthEntry {
                domain: name.clone(),
                version: status.version,
                status: status.status,
                reason: status.reason.clone(),
            })
            .collect(),
        None => vec![],
    };

    let backup_location = {
        let backups = migration_support::backup::backups_root(data_root);
        if backups.exists() {
            Some(backups.to_string_lossy().into_owned())
        } else {
            None
        }
    };

    // Collect quarantine counts from known domains.
    let mut quarantine = Vec::new();
    for &(domain, db_file, table, _) in QUARANTINE_DOMAINS {
        let db_path = data_root.join(db_file);
        if !db_path.exists() {
            continue;
        }
        if let Ok(conn) = rusqlite::Connection::open_with_flags(
            &db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        ) {
            let summaries = migration_support::quarantine::count_quarantined(&conn, &[table]);
            if let Ok(entries) = summaries {
                for s in entries {
                    quarantine.push(QuarantineEntry {
                        domain: domain.to_owned(),
                        table: s.table,
                        count: s.count,
                    });
                }
            }
        }
    }

    Json(DataHealthResponse {
        databases,
        backup_location,
        quarantine,
    })
    .into_response()
}

async fn purge_quarantine(State(state): State<ApiState>, Path(domain): Path<String>) -> Response {
    let Some(data_root) = state.data_root() else {
        return (
            axum::http::StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "data_root not configured"})),
        )
            .into_response();
    };

    let entry = QUARANTINE_DOMAINS
        .iter()
        .find(|&&(d, _, _, _)| d == domain.as_str());

    let Some(&(_, db_file, table, supported_schema)) = entry else {
        return (
            axum::http::StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "unknown domain"})),
        )
            .into_response();
    };

    let db_path = data_root.join(db_file);
    let mut conn = match rusqlite::Connection::open_with_flags(
        &db_path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
    ) {
        Ok(c) => c,
        Err(_) => {
            return (
                axum::http::StatusCode::SERVICE_UNAVAILABLE,
                Json(serde_json::json!({"error": "cannot open database"})),
            )
                .into_response();
        }
    };

    let result = (|| -> Result<u64, migration_support::MigrationError> {
        let transaction =
            conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let version: i64 =
            transaction.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if version != supported_schema {
            return Err(migration_support::MigrationError::Manifest(
                "quarantine schema is not qualified for deletion".into(),
            ));
        }
        let deleted = migration_support::quarantine::purge_quarantined(&transaction, &[table])?;
        transaction.commit()?;
        Ok(deleted)
    })();
    match result {
        Ok(deleted) => Json(PurgeResponse { domain, deleted }).into_response(),
        Err(_) => (
            axum::http::StatusCode::CONFLICT,
            Json(serde_json::json!({"code": "quarantine_purge_unavailable", "message": "无法确认此数据可安全清理，请保留原数据并联系技术支持。"})),
        )
            .into_response(),
    }
}
