use std::path::{Component, Path, PathBuf};

use crate::application::artifact_copy_service::{
    ArtifactCopyError, ArtifactCopyResult, CopyArtifactCommand,
};
use crate::application::ports::artifact_copy::ArtifactCopyRepository;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

const PENDING_SCOPE: &str = "artifact.copy.pending";
const PENDING_RECEIPT: &str = r#"{"version":1,"phase":"pending"}"#;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct CopiedReceipt {
    version: u8,
    phase: String,
    client_request_id: String,
    artifact_id: String,
    project_id: String,
    relative_path: String,
    copied_at: i64,
}

impl CopiedReceipt {
    fn valid_for(&self, request_id: &str) -> bool {
        self.version == 2
            && self.phase == "copied"
            && self.client_request_id == request_id
            && !self.client_request_id.trim().is_empty()
            && !self.artifact_id.trim().is_empty()
            && !self.project_id.trim().is_empty()
            && !self.relative_path.is_empty()
            && !Path::new(&self.relative_path).is_absolute()
            && Path::new(&self.relative_path)
                .components()
                .all(|component| matches!(component, Component::Normal(_)))
    }

    fn result(self) -> ArtifactCopyResult {
        ArtifactCopyResult {
            artifact_id: self.artifact_id,
            project_id: self.project_id,
            relative_path: self.relative_path,
        }
    }
}

pub struct SqliteArtifactCopyRepository<'a> {
    connection: &'a Connection,
}

impl<'a> SqliteArtifactCopyRepository<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }

    fn register_receipt(&self, receipt: &CopiedReceipt) -> Result<(), ArtifactCopyError> {
        let transaction = self.connection.unchecked_transaction().map_err(storage)?;
        transaction.execute(
            "INSERT INTO artifact_copies(client_request_id, artifact_id, project_id, relative_path, copied_at) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![receipt.client_request_id, receipt.artifact_id, receipt.project_id, receipt.relative_path, receipt.copied_at],
        ).map_err(storage)?;
        transaction
            .execute(
                "DELETE FROM idempotency_keys WHERE scope = ?1 AND client_request_id = ?2",
                params![PENDING_SCOPE, receipt.client_request_id],
            )
            .map_err(storage)?;
        transaction.commit().map_err(storage)?;
        Ok(())
    }
}

impl ArtifactCopyRepository for SqliteArtifactCopyRepository<'_> {
    fn existing(&self, request_id: &str) -> Result<Option<ArtifactCopyResult>, ArtifactCopyError> {
        let existing = self.connection.query_row(
            "SELECT artifact_id, project_id, relative_path FROM artifact_copies WHERE client_request_id = ?1", [request_id],
            |row| Ok(ArtifactCopyResult { artifact_id: row.get(0)?, project_id: row.get(1)?, relative_path: row.get(2)? }),
        ).optional().map_err(storage)?;
        if existing.is_some() {
            return Ok(existing);
        }
        let pending: Option<String> = self.connection.query_row(
            "SELECT response_json FROM idempotency_keys WHERE scope = ?1 AND client_request_id = ?2",
            params![PENDING_SCOPE, request_id],
            |row| row.get(0),
        ).optional().map_err(storage)?;
        let Some(pending) = pending else {
            return Ok(None);
        };
        let receipt: CopiedReceipt =
            serde_json::from_str(&pending).map_err(|_| ArtifactCopyError::OutcomeUnknown)?;
        if !receipt.valid_for(request_id) {
            return Err(ArtifactCopyError::OutcomeUnknown);
        }
        // Only the durable acknowledgement of a successful filesystem operation
        // can finish registration. Never inspect or rewrite the destination here.
        self.register_receipt(&receipt)
            .map_err(|_| ArtifactCopyError::OutcomeUnknown)?;
        Ok(Some(receipt.result()))
    }

    fn project_root(&self, project_id: &str) -> Result<Option<PathBuf>, ArtifactCopyError> {
        self.connection
            .query_row(
                "SELECT root_path FROM projects WHERE id = ?1",
                [project_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map(|root| root.map(PathBuf::from))
            .map_err(storage)
    }

    fn artifact_digest(&self, artifact_id: &str) -> Result<Option<String>, ArtifactCopyError> {
        self.connection
            .query_row(
                "SELECT digest FROM artifacts WHERE id = ?1",
                [artifact_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(storage)
    }

    fn begin(&self, command: &CopyArtifactCommand) -> Result<(), ArtifactCopyError> {
        // Claim before filesystem writes. Only record() may promote this marker
        // to durable evidence of a successful copy.
        let inserted = self.connection.execute(
            "INSERT OR IGNORE INTO idempotency_keys(scope, client_request_id, response_json, created_at) \
             SELECT ?1, ?2, ?3, ?4 WHERE NOT EXISTS \
             (SELECT 1 FROM artifact_copies WHERE client_request_id = ?2)",
            params![PENDING_SCOPE, command.client_request_id, PENDING_RECEIPT, command.copied_at],
        ).map_err(storage)?;
        if inserted != 1 {
            return Err(ArtifactCopyError::OutcomeUnknown);
        }
        Ok(())
    }

    fn abandon(&self, request_id: &str) -> Result<(), ArtifactCopyError> {
        self.connection
            .execute(
                "DELETE FROM idempotency_keys WHERE scope = ?1 AND client_request_id = ?2",
                params![PENDING_SCOPE, request_id],
            )
            .map_err(storage)?;
        Ok(())
    }

    fn record(
        &self,
        command: &CopyArtifactCommand,
        relative_path: &str,
    ) -> Result<(), ArtifactCopyError> {
        let receipt = CopiedReceipt {
            version: 2,
            phase: "copied".to_string(),
            client_request_id: command.client_request_id.clone(),
            artifact_id: command.artifact_id.clone(),
            project_id: command.project_id.clone(),
            relative_path: relative_path.to_string(),
            copied_at: command.copied_at,
        };
        if !receipt.valid_for(&command.client_request_id) {
            return Err(ArtifactCopyError::OutcomeUnknown);
        }
        let response_json =
            serde_json::to_string(&receipt).map_err(|_| ArtifactCopyError::Storage)?;
        // Commit the filesystem success separately: a later registration failure
        // must preserve this evidence, including across a process restart.
        let updated = self
            .connection
            .execute(
                "UPDATE idempotency_keys SET response_json = ?3 \
             WHERE scope = ?1 AND client_request_id = ?2 AND response_json = ?4",
                params![
                    PENDING_SCOPE,
                    command.client_request_id,
                    response_json,
                    PENDING_RECEIPT
                ],
            )
            .map_err(storage)?;
        if updated != 1 {
            return Err(ArtifactCopyError::OutcomeUnknown);
        }
        self.register_receipt(&receipt)
    }
}

fn storage(_: rusqlite::Error) -> ArtifactCopyError {
    ArtifactCopyError::Storage
}
