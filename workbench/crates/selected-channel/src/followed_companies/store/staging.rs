use std::collections::BTreeSet;

use rusqlite::{OptionalExtension, TransactionBehavior, params};
use sha2::{Digest, Sha256};

use super::{FollowedCompaniesError, FollowedCompaniesStore, failure_json};
use crate::followed_companies::canonical_order::canonicalize_module_rows;
use crate::followed_companies::diff::{atomic_changes, event_id, semantic_hash};
use crate::followed_companies::model::{
    CompanyModule, ModuleResultKind, ModuleRow, StructuredField,
};

impl FollowedCompaniesStore {
    pub fn stage_rows(
        &mut self,
        run_id: &str,
        unified_social_credit_code: &str,
        module: CompanyModule,
        start_position: usize,
        rows: &[ModuleRow],
    ) -> Result<(), FollowedCompaniesError> {
        if run_id.trim().is_empty()
            || unified_social_credit_code.trim().is_empty()
            || rows.iter().any(|row| row.row_id.trim().is_empty())
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        for (index, row) in rows.iter().enumerate() {
            let position = start_position
                .checked_add(index)
                .and_then(|value| i64::try_from(value).ok())
                .ok_or(FollowedCompaniesError::InvalidMutation)?;
            let fields_json = serde_json::to_string(&row.fields)
                .map_err(|_| FollowedCompaniesError::InvalidMutation)?;
            let content_hash = hex::encode(Sha256::digest(fields_json.as_bytes()));
            transaction.execute(
                "INSERT INTO followed_company_staging_rows
                 (run_id,unified_social_credit_code,module,row_id,position,fields_json,content_hash)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![
                    run_id,
                    unified_social_credit_code,
                    module.as_str(),
                    row.row_id,
                    position,
                    fields_json,
                    content_hash,
                ],
            )?;
        }
        let changed = transaction.execute(
            "UPDATE followed_company_update_run_modules
             SET staged_row_count=(
                 SELECT COUNT(*) FROM followed_company_staging_rows
                 WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3
             )
             WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3
               AND state='running' AND complete=0",
            params![run_id, unified_social_credit_code, module.as_str()],
        )?;
        if changed == 0 {
            return Err(FollowedCompaniesError::NotFound);
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn finalize_staging(
        &mut self,
        run_id: &str,
        unified_social_credit_code: &str,
        module: CompanyModule,
        expected_total: usize,
        terminal_page_marker: &str,
    ) -> Result<(), FollowedCompaniesError> {
        if run_id.trim().is_empty()
            || unified_social_credit_code.trim().is_empty()
            || terminal_page_marker.trim().is_empty()
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let expected_total =
            i64::try_from(expected_total).map_err(|_| FollowedCompaniesError::InvalidMutation)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actual_total: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM followed_company_staging_rows
             WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3",
            params![run_id, unified_social_credit_code, module.as_str()],
            |row| row.get(0),
        )?;
        if actual_total != expected_total {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let changed = transaction.execute(
            "UPDATE followed_company_update_run_modules
             SET expected_total=?1,last_page_marker=?2,complete=1
             WHERE run_id=?3 AND unified_social_credit_code=?4 AND module=?5
               AND state='running' AND complete=0 AND result_kind IS NULL",
            params![
                expected_total,
                terminal_page_marker,
                run_id,
                unified_social_credit_code,
                module.as_str(),
            ],
        )?;
        if changed != 1 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn abort_staging(
        &mut self,
        run_id: &str,
        unified_social_credit_code: &str,
        module: CompanyModule,
    ) -> Result<(), FollowedCompaniesError> {
        if run_id.trim().is_empty() || unified_social_credit_code.trim().is_empty() {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let finished_at_ms = super::current_time_ms()?;
        let failure = failure_json("staging_aborted", finished_at_ms)?;
        transaction.execute(
            "DELETE FROM followed_company_staging_rows
             WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3",
            params![run_id, unified_social_credit_code, module.as_str()],
        )?;
        let changed = transaction.execute(
            "UPDATE followed_company_update_run_modules
             SET state='failed',result_kind='failed',staged_row_count=0,
                 expected_total=NULL,last_page_marker=NULL,complete=0,
                 error_code='staging_aborted',finished_at_ms=?1,failure_json=?2
             WHERE run_id=?3 AND unified_social_credit_code=?4 AND module=?5
               AND state='running'",
            params![
                finished_at_ms,
                failure,
                run_id,
                unified_social_credit_code,
                module.as_str()
            ],
        )?;
        if changed != 1 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn commit_direct_module(
        &mut self,
        run_id: &str,
        unified_social_credit_code: &str,
        module: CompanyModule,
        schema_version: i64,
        result_kind: ModuleResultKind,
        finished_at_ms: i64,
    ) -> Result<usize, FollowedCompaniesError> {
        if !is_direct_module(module) {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        self.commit_module(
            run_id,
            unified_social_credit_code,
            module,
            schema_version,
            result_kind,
            finished_at_ms,
            CommitShape::Direct,
        )
    }

    pub fn commit_row_module(
        &mut self,
        run_id: &str,
        unified_social_credit_code: &str,
        module: CompanyModule,
        schema_version: i64,
        result_kind: ModuleResultKind,
        finished_at_ms: i64,
    ) -> Result<usize, FollowedCompaniesError> {
        if is_direct_module(module) {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        self.commit_module(
            run_id,
            unified_social_credit_code,
            module,
            schema_version,
            result_kind,
            finished_at_ms,
            CommitShape::Rows,
        )
    }

    pub fn commit_identity_modules(
        &mut self,
        run_id: &str,
        unified_social_credit_code: &str,
        schema_version: i64,
        finished_at_ms: i64,
    ) -> Result<usize, FollowedCompaniesError> {
        if run_id.trim().is_empty()
            || unified_social_credit_code.trim().is_empty()
            || schema_version <= 0
            || finished_at_ms < 0
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let overview_changes = Self::commit_module_in_transaction(
            &transaction,
            run_id,
            unified_social_credit_code,
            CompanyModule::Overview,
            schema_version,
            ModuleResultKind::Ready,
            finished_at_ms,
            CommitShape::Direct,
        )?;
        let registration_changes = Self::commit_module_in_transaction(
            &transaction,
            run_id,
            unified_social_credit_code,
            CompanyModule::Registration,
            schema_version,
            ModuleResultKind::Ready,
            finished_at_ms,
            CommitShape::Direct,
        )?;
        transaction.commit()?;
        overview_changes
            .checked_add(registration_changes)
            .ok_or(FollowedCompaniesError::InvalidMutation)
    }

    #[allow(clippy::too_many_arguments)]
    fn commit_module(
        &mut self,
        run_id: &str,
        unified_social_credit_code: &str,
        module: CompanyModule,
        schema_version: i64,
        result_kind: ModuleResultKind,
        finished_at_ms: i64,
        shape: CommitShape,
    ) -> Result<usize, FollowedCompaniesError> {
        if run_id.trim().is_empty()
            || unified_social_credit_code.trim().is_empty()
            || schema_version <= 0
            || finished_at_ms < 0
            || !matches!(
                result_kind,
                ModuleResultKind::Ready | ModuleResultKind::Empty
            )
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let changes = Self::commit_module_in_transaction(
            &transaction,
            run_id,
            unified_social_credit_code,
            module,
            schema_version,
            result_kind,
            finished_at_ms,
            shape,
        )?;
        transaction.commit()?;
        Ok(changes)
    }

    #[allow(clippy::too_many_arguments)]
    fn commit_module_in_transaction(
        transaction: &rusqlite::Transaction<'_>,
        run_id: &str,
        unified_social_credit_code: &str,
        module: CompanyModule,
        schema_version: i64,
        result_kind: ModuleResultKind,
        finished_at_ms: i64,
        shape: CommitShape,
    ) -> Result<usize, FollowedCompaniesError> {
        let module_state = transaction
            .query_row(
                "SELECT state,staged_row_count,expected_total,last_page_marker,complete
                 FROM followed_company_update_run_modules
                 WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3",
                params![run_id, unified_social_credit_code, module.as_str()],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, i64>(4)?,
                    ))
                },
            )
            .optional()?
            .ok_or(FollowedCompaniesError::NotFound)?;
        let staged = read_staged_rows(transaction, run_id, unified_social_credit_code, module)?;
        validate_commit(&module_state, &staged, result_kind, shape)?;
        validate_rows(&staged, FollowedCompaniesError::InvalidMutation)?;

        let prior_snapshot = transaction
            .query_row(
                "SELECT schema_version,content_hash FROM followed_company_snapshots
                 WHERE unified_social_credit_code=?1 AND module=?2",
                params![unified_social_credit_code, module.as_str()],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        let new_rows = canonical_rows(
            module,
            shape,
            staged
                .iter()
                .map(|stored| stored.row.clone())
                .collect::<Vec<_>>(),
        );
        let new_hash = semantic_hash(module, &new_rows);
        let changes = if prior_snapshot
            .as_ref()
            .is_some_and(|(version, old_hash)| *version == schema_version && old_hash != &new_hash)
        {
            let old_rows = canonical_rows(
                module,
                shape,
                read_current_rows(transaction, unified_social_credit_code, module)?,
            );
            validate_rows(&old_rows, FollowedCompaniesError::InvalidStoredValue)?;
            atomic_changes(module, &old_rows, &new_rows)
        } else {
            Vec::new()
        };

        for (sequence, change) in changes.iter().enumerate() {
            let sequence =
                u64::try_from(sequence).map_err(|_| FollowedCompaniesError::InvalidMutation)?;
            transaction.execute(
                "INSERT INTO followed_company_events
                 (event_id,run_id,unified_social_credit_code,module,schema_version,severity,
                  change_kind,row_id,field_key,field_label,before_json,after_json,discovered_at_ms)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
                params![
                    event_id(
                        run_id,
                        unified_social_credit_code,
                        module,
                        schema_version,
                        sequence,
                        change,
                    ),
                    run_id,
                    unified_social_credit_code,
                    module.as_str(),
                    schema_version,
                    change.severity.as_str(),
                    change.change_kind.as_str(),
                    change.row_id,
                    change.field_key,
                    change.field_label,
                    optional_json(&change.before)?,
                    optional_json(&change.after)?,
                    finished_at_ms,
                ],
            )?;
        }

        transaction.execute(
            "DELETE FROM followed_company_rows
             WHERE unified_social_credit_code=?1 AND module=?2",
            params![unified_social_credit_code, module.as_str()],
        )?;
        for (position, row) in new_rows.iter().enumerate() {
            let fields_json = serde_json::to_string(&row.fields)
                .map_err(|_| FollowedCompaniesError::InvalidMutation)?;
            let content_hash = hex::encode(Sha256::digest(fields_json.as_bytes()));
            transaction.execute(
                "INSERT INTO followed_company_rows
                 (unified_social_credit_code,module,row_id,position,fields_json,content_hash)
                 VALUES (?1,?2,?3,?4,?5,?6)",
                params![
                    unified_social_credit_code,
                    module.as_str(),
                    row.row_id,
                    i64::try_from(position).map_err(|_| FollowedCompaniesError::InvalidMutation)?,
                    fields_json,
                    content_hash,
                ],
            )?;
        }
        let payload_json = serde_json::to_string(&new_rows)
            .map_err(|_| FollowedCompaniesError::InvalidMutation)?;
        transaction.execute(
            "INSERT INTO followed_company_snapshots
             (unified_social_credit_code,module,schema_version,result_kind,payload_json,
              content_hash,last_success_run_id,last_success_at_ms)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
             ON CONFLICT(unified_social_credit_code,module) DO UPDATE SET
                schema_version=excluded.schema_version,
                result_kind=excluded.result_kind,
                payload_json=excluded.payload_json,
                content_hash=excluded.content_hash,
                last_success_run_id=excluded.last_success_run_id,
                last_success_at_ms=excluded.last_success_at_ms",
            params![
                unified_social_credit_code,
                module.as_str(),
                schema_version,
                result_kind.as_str(),
                payload_json,
                new_hash,
                run_id,
                finished_at_ms,
            ],
        )?;
        let updated = transaction.execute(
            "UPDATE followed_company_update_run_modules
             SET state='succeeded',result_kind=?1,finished_at_ms=?2,complete=1,
                 error_code=NULL,failure_json=NULL
             WHERE run_id=?3 AND unified_social_credit_code=?4 AND module=?5
               AND state='running' AND complete=1",
            params![
                result_kind.as_str(),
                finished_at_ms,
                run_id,
                unified_social_credit_code,
                module.as_str(),
            ],
        )?;
        if updated != 1 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        transaction.execute(
            "DELETE FROM followed_company_staging_rows
             WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3",
            params![run_id, unified_social_credit_code, module.as_str()],
        )?;
        Ok(changes.len())
    }
}

#[derive(Clone, Copy)]
enum CommitShape {
    Direct,
    Rows,
}

struct StoredRow {
    row: ModuleRow,
}

fn read_staged_rows(
    transaction: &rusqlite::Transaction<'_>,
    run_id: &str,
    code: &str,
    module: CompanyModule,
) -> Result<Vec<StoredRow>, FollowedCompaniesError> {
    let mut statement = transaction.prepare(
        "SELECT row_id,fields_json FROM followed_company_staging_rows
         WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3 ORDER BY row_id",
    )?;
    let stored = statement
        .query_map(params![run_id, code, module.as_str()], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    stored
        .into_iter()
        .map(|(row_id, fields_json)| {
            let fields = serde_json::from_str::<Vec<StructuredField>>(&fields_json)
                .map_err(|_| FollowedCompaniesError::InvalidStoredValue)?;
            Ok(StoredRow {
                row: ModuleRow { row_id, fields },
            })
        })
        .collect()
}

fn read_current_rows(
    transaction: &rusqlite::Transaction<'_>,
    code: &str,
    module: CompanyModule,
) -> Result<Vec<ModuleRow>, FollowedCompaniesError> {
    let mut statement = transaction.prepare(
        "SELECT row_id,fields_json FROM followed_company_rows
         WHERE unified_social_credit_code=?1 AND module=?2 ORDER BY row_id",
    )?;
    let stored = statement
        .query_map(params![code, module.as_str()], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    stored
        .into_iter()
        .map(|(row_id, fields_json)| {
            let fields = serde_json::from_str::<Vec<StructuredField>>(&fields_json)
                .map_err(|_| FollowedCompaniesError::InvalidStoredValue)?;
            Ok(ModuleRow { row_id, fields })
        })
        .collect()
}

fn validate_commit(
    module_state: &(String, i64, Option<i64>, Option<String>, i64),
    staged: &[StoredRow],
    result_kind: ModuleResultKind,
    shape: CommitShape,
) -> Result<(), FollowedCompaniesError> {
    let count = i64::try_from(staged.len()).map_err(|_| FollowedCompaniesError::InvalidMutation)?;
    let valid_count = match (result_kind, shape) {
        (ModuleResultKind::Ready, CommitShape::Direct) => count == 1,
        (ModuleResultKind::Ready, CommitShape::Rows) => count > 0,
        (ModuleResultKind::Empty, _) => count == 0,
        _ => false,
    };
    if module_state.0 != "running"
        || module_state.4 != 1
        || module_state.1 != count
        || module_state.2 != Some(count)
        || module_state
            .3
            .as_deref()
            .is_none_or(|marker| marker.trim().is_empty())
        || !valid_count
    {
        return Err(FollowedCompaniesError::InvalidMutation);
    }
    Ok(())
}

fn canonical_rows(
    module: CompanyModule,
    shape: CommitShape,
    mut rows: Vec<ModuleRow>,
) -> Vec<ModuleRow> {
    if matches!(shape, CommitShape::Direct)
        && let Some(row) = rows.first_mut()
    {
        row.row_id = format!("direct:{}", module.as_str());
    }
    canonicalize_module_rows(module, &mut rows);
    rows
}

fn validate_rows(
    rows: &[impl RowFields],
    error: FollowedCompaniesError,
) -> Result<(), FollowedCompaniesError> {
    for row in rows {
        let module_row = row.module_row();
        if module_row.row_id.trim().is_empty() {
            return Err(error);
        }
        let mut keys = BTreeSet::new();
        if module_row
            .fields
            .iter()
            .any(|field| field.key.trim().is_empty() || !keys.insert(field.key.as_str()))
        {
            return Err(error);
        }
    }
    Ok(())
}

trait RowFields {
    fn module_row(&self) -> &ModuleRow;
}

impl RowFields for StoredRow {
    fn module_row(&self) -> &ModuleRow {
        &self.row
    }
}

impl RowFields for ModuleRow {
    fn module_row(&self) -> &ModuleRow {
        self
    }
}

fn optional_json(
    value: &Option<serde_json::Value>,
) -> Result<Option<String>, FollowedCompaniesError> {
    value
        .as_ref()
        .map(|value| {
            serde_json::to_string(value).map_err(|_| FollowedCompaniesError::InvalidMutation)
        })
        .transpose()
}

fn is_direct_module(module: CompanyModule) -> bool {
    matches!(
        module,
        CompanyModule::Overview
            | CompanyModule::Registration
            | CompanyModule::RiskOverview
            | CompanyModule::ActualController
            | CompanyModule::PeerAnalysis
    )
}
