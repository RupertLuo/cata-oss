use std::collections::BTreeSet;

use rusqlite::{TransactionBehavior, params};

use super::{FollowedCompaniesError, FollowedCompaniesStore, failure_json};
use crate::MAX_PUBLIC_TIMESTAMP_MS;
use crate::followed_companies::model::{CompanyModule, ModuleResultKind, UpdateRunState};

const LEGACY_UPDATE_MODULES: [CompanyModule; 11] = [
    CompanyModule::Overview,
    CompanyModule::Registration,
    CompanyModule::RiskOverview,
    CompanyModule::ActualController,
    CompanyModule::Shareholders,
    CompanyModule::KeyPersonnel,
    CompanyModule::OutwardInvestments,
    CompanyModule::ControlledCompanies,
    CompanyModule::ChangeRecords,
    CompanyModule::Branches,
    CompanyModule::PeerAnalysis,
];

impl FollowedCompaniesStore {
    pub(super) fn recover_interrupted_runs(&mut self) -> Result<(), FollowedCompaniesError> {
        let now_ms = super::current_time_ms()?;
        let recovered_failure = failure_json("core_restarted", now_ms)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute("DELETE FROM followed_company_staging_rows", [])?;
        transaction.execute(
            "UPDATE followed_company_update_run_modules
             SET state='interrupted', finished_at_ms=COALESCE(finished_at_ms,?1),
                 error_code='core_restarted', failure_json=?2
             WHERE state IN ('pending','running')
               AND run_id IN (
                   SELECT run_id FROM followed_company_update_runs WHERE state='running'
               )",
            params![now_ms, recovered_failure],
        )?;
        transaction.execute(
            "UPDATE followed_company_update_run_companies
             SET state='interrupted', finished_at_ms=COALESCE(finished_at_ms,?1),
                 error_code='core_restarted', failure_json=?2
             WHERE state IN ('pending','running')
               AND run_id IN (
                   SELECT run_id FROM followed_company_update_runs WHERE state='running'
               )",
            params![now_ms, recovered_failure],
        )?;
        transaction.execute(
            "UPDATE followed_company_update_runs
             SET state='interrupted', finished_at_ms=COALESCE(finished_at_ms,?1),
                 error_code='core_restarted', failure_json=?2
             WHERE state='running'",
            params![now_ms, recovered_failure],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub fn begin_followed_update_run(
        &mut self,
        run_id: &str,
        ordered_modules: &[CompanyModule],
        started_at_ms: i64,
    ) -> Result<Vec<crate::followed_companies::ConfirmedCompany>, FollowedCompaniesError> {
        let unique_modules = ordered_modules.iter().copied().collect::<BTreeSet<_>>();
        if run_id.trim().is_empty()
            || started_at_ms < 0
            || ordered_modules.is_empty()
            || unique_modules.len() != ordered_modules.len()
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let companies = {
            let mut statement = transaction.prepare(
                "SELECT unified_social_credit_code,qcc_key_no,name,status
                 FROM followed_companies
                 WHERE followed=1
                 ORDER BY followed_at_ms DESC,unified_social_credit_code",
            )?;
            statement
                .query_map([], |row| {
                    Ok(crate::followed_companies::ConfirmedCompany {
                        unified_social_credit_code: row.get(0)?,
                        qcc_key_no: row.get(1)?,
                        name: row.get(2)?,
                        status: row.get(3)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?
        };
        let total =
            i64::try_from(companies.len()).map_err(|_| FollowedCompaniesError::InvalidMutation)?;
        transaction.execute(
            "INSERT INTO followed_company_update_runs
             (run_id,state,started_at_ms,total_companies)
             VALUES (?1,'running',?2,?3)",
            params![run_id, started_at_ms, total],
        )?;
        for (position, company) in companies.iter().enumerate() {
            let position =
                i64::try_from(position).map_err(|_| FollowedCompaniesError::InvalidMutation)?;
            transaction.execute(
                "INSERT INTO followed_company_update_run_companies
                 (run_id,unified_social_credit_code,queue_position,state)
                 VALUES (?1,?2,?3,'pending')",
                params![run_id, company.unified_social_credit_code, position],
            )?;
            for module in ordered_modules {
                transaction.execute(
                    "INSERT INTO followed_company_update_run_modules
                     (run_id,unified_social_credit_code,module,state)
                     VALUES (?1,?2,?3,'pending')",
                    params![run_id, company.unified_social_credit_code, module.as_str()],
                )?;
            }
        }
        transaction.commit()?;
        Ok(companies)
    }

    pub fn begin_update_run(
        &mut self,
        run_id: &str,
        ordered_codes: &[String],
        started_at_ms: i64,
    ) -> Result<(), FollowedCompaniesError> {
        if run_id.trim().is_empty()
            || ordered_codes.iter().any(|code| code.trim().is_empty())
            || started_at_ms < 0
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let total = i64::try_from(ordered_codes.len())
            .map_err(|_| FollowedCompaniesError::InvalidMutation)?;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "INSERT INTO followed_company_update_runs
             (run_id,state,started_at_ms,total_companies)
             VALUES (?1,'running',?2,?3)",
            params![run_id, started_at_ms, total],
        )?;
        for (position, code) in ordered_codes.iter().enumerate() {
            transaction.execute(
                "INSERT INTO followed_company_update_run_companies
                 (run_id,unified_social_credit_code,queue_position,state)
                 VALUES (?1,?2,?3,'pending')",
                params![
                    run_id,
                    code,
                    i64::try_from(position).map_err(|_| FollowedCompaniesError::InvalidMutation)?,
                ],
            )?;
            for module in LEGACY_UPDATE_MODULES {
                transaction.execute(
                    "INSERT INTO followed_company_update_run_modules
                     (run_id,unified_social_credit_code,module,state)
                     VALUES (?1,?2,?3,'pending')",
                    params![run_id, code, module.as_str()],
                )?;
            }
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn begin_update_module(
        &mut self,
        run_id: &str,
        unified_social_credit_code: &str,
        module: CompanyModule,
        started_at_ms: i64,
    ) -> Result<(), FollowedCompaniesError> {
        if run_id.trim().is_empty()
            || unified_social_credit_code.trim().is_empty()
            || started_at_ms < 0
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let company_changed = transaction.execute(
            "UPDATE followed_company_update_run_companies
             SET state='running',started_at_ms=COALESCE(started_at_ms,?1)
             WHERE run_id=?2 AND unified_social_credit_code=?3
               AND state IN ('pending','running')
               AND EXISTS (
                   SELECT 1 FROM followed_company_update_runs
                   WHERE run_id=?2 AND state='running'
               )",
            params![started_at_ms, run_id, unified_social_credit_code],
        )?;
        if company_changed != 1 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let module_changed = transaction.execute(
            "UPDATE followed_company_update_run_modules
             SET state='running',started_at_ms=?4
             WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3
               AND state='pending'",
            params![
                run_id,
                unified_social_credit_code,
                module.as_str(),
                started_at_ms,
            ],
        )?;
        if module_changed != 1 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let run_changed = transaction.execute(
            "UPDATE followed_company_update_runs
             SET current_credit_code=?1,current_module=?2,error_code=NULL,failure_json=NULL
             WHERE run_id=?3 AND state='running'",
            params![unified_social_credit_code, module.as_str(), run_id],
        )?;
        if run_changed != 1 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn reset_update_module_for_user_action(
        &mut self,
        run_id: &str,
        unified_social_credit_code: &str,
        module: CompanyModule,
        error_code: &str,
        occurred_at_ms: i64,
    ) -> Result<(), FollowedCompaniesError> {
        if run_id.trim().is_empty()
            || unified_social_credit_code.trim().is_empty()
            || !valid_error_code(error_code)
            || !(0..=MAX_PUBLIC_TIMESTAMP_MS).contains(&occurred_at_ms)
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let failure = failure_json(error_code, occurred_at_ms)?;
        transaction.execute(
            "DELETE FROM followed_company_staging_rows
             WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3",
            params![run_id, unified_social_credit_code, module.as_str()],
        )?;
        let module_changed = transaction.execute(
            "UPDATE followed_company_update_run_modules
             SET state='pending',started_at_ms=NULL,finished_at_ms=NULL,result_kind=NULL,
                 staged_row_count=0,expected_total=NULL,last_page_marker=NULL,complete=0,
                 error_code=NULL,failure_json=NULL
             WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3
               AND state IN ('pending','running')
               AND EXISTS (
                   SELECT 1 FROM followed_company_update_runs
                   WHERE run_id=?1 AND state='running'
               )",
            params![run_id, unified_social_credit_code, module.as_str()],
        )?;
        let company_changed = transaction.execute(
            "UPDATE followed_company_update_run_companies
             SET state='running'
             WHERE run_id=?1 AND unified_social_credit_code=?2
               AND state IN ('pending','running')",
            params![run_id, unified_social_credit_code],
        )?;
        let run_changed = transaction.execute(
            "UPDATE followed_company_update_runs
             SET current_credit_code=?1,current_module=?2,error_code=?3,failure_json=?4
             WHERE run_id=?5 AND state='running'",
            params![
                unified_social_credit_code,
                module.as_str(),
                error_code,
                failure,
                run_id
            ],
        )?;
        if module_changed != 1 || company_changed != 1 || run_changed != 1 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn record_update_waiting_failure(
        &mut self,
        run_id: &str,
        error_code: &str,
        occurred_at_ms: i64,
    ) -> Result<(), FollowedCompaniesError> {
        if run_id.trim().is_empty()
            || !valid_error_code(error_code)
            || !(0..=MAX_PUBLIC_TIMESTAMP_MS).contains(&occurred_at_ms)
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let failure = failure_json(error_code, occurred_at_ms)?;
        let changed = self.connection.execute(
            "UPDATE followed_company_update_runs
             SET error_code=?1,failure_json=?2
             WHERE run_id=?3 AND state='running'
               AND current_credit_code IS NOT NULL AND current_module IS NOT NULL",
            params![error_code, failure, run_id],
        )?;
        if changed != 1 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn fail_update_module(
        &mut self,
        run_id: &str,
        unified_social_credit_code: &str,
        module: CompanyModule,
        result_kind: ModuleResultKind,
        error_code: &str,
        finished_at_ms: i64,
    ) -> Result<(), FollowedCompaniesError> {
        if run_id.trim().is_empty()
            || unified_social_credit_code.trim().is_empty()
            || !matches!(
                result_kind,
                ModuleResultKind::Unavailable | ModuleResultKind::Failed
            )
            || !valid_error_code(error_code)
            || finished_at_ms < 0
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let failure = failure_json(error_code, finished_at_ms)?;
        transaction.execute(
            "DELETE FROM followed_company_staging_rows
             WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3",
            params![run_id, unified_social_credit_code, module.as_str()],
        )?;
        let changed = transaction.execute(
            "UPDATE followed_company_update_run_modules
             SET state='failed',result_kind=?1,finished_at_ms=?2,staged_row_count=0,
                 expected_total=NULL,last_page_marker=NULL,complete=0,error_code=?3,
                 failure_json=?4
             WHERE run_id=?5 AND unified_social_credit_code=?6 AND module=?7
               AND state='running'
               AND EXISTS (
                   SELECT 1 FROM followed_company_update_runs
                   WHERE run_id=?5 AND state='running'
               )
               AND EXISTS (
                   SELECT 1 FROM followed_company_update_run_companies
                   WHERE run_id=?5 AND unified_social_credit_code=?6
                     AND state IN ('pending','running')
               )",
            params![
                result_kind.as_str(),
                finished_at_ms,
                error_code,
                failure,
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

    #[allow(clippy::too_many_arguments)]
    pub fn fail_active_update_module(
        &mut self,
        run_id: &str,
        unified_social_credit_code: &str,
        module: CompanyModule,
        result_kind: ModuleResultKind,
        error_code: &str,
        finished_at_ms: i64,
    ) -> Result<(), FollowedCompaniesError> {
        if run_id.trim().is_empty()
            || unified_social_credit_code.trim().is_empty()
            || !matches!(
                result_kind,
                ModuleResultKind::Unavailable | ModuleResultKind::Failed
            )
            || !valid_error_code(error_code)
            || finished_at_ms < 0
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let failure = failure_json(error_code, finished_at_ms)?;
        transaction.execute(
            "DELETE FROM followed_company_staging_rows
             WHERE run_id=?1 AND unified_social_credit_code=?2 AND module=?3",
            params![run_id, unified_social_credit_code, module.as_str()],
        )?;
        let changed = transaction.execute(
            "UPDATE followed_company_update_run_modules
             SET state='failed',result_kind=?1,finished_at_ms=?2,staged_row_count=0,
                 expected_total=NULL,last_page_marker=NULL,complete=0,error_code=?3,
                 failure_json=?4
             WHERE run_id=?5 AND unified_social_credit_code=?6 AND module=?7
               AND state IN ('pending','running')
               AND EXISTS (
                   SELECT 1 FROM followed_company_update_runs
                   WHERE run_id=?5 AND state='running'
               )
               AND EXISTS (
                   SELECT 1 FROM followed_company_update_run_companies
                   WHERE run_id=?5 AND unified_social_credit_code=?6
                     AND state IN ('pending','running')
               )",
            params![
                result_kind.as_str(),
                finished_at_ms,
                error_code,
                failure,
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

    pub fn finish_update_company(
        &mut self,
        run_id: &str,
        unified_social_credit_code: &str,
        state: UpdateRunState,
        error_code: Option<&str>,
        finished_at_ms: i64,
    ) -> Result<(), FollowedCompaniesError> {
        if run_id.trim().is_empty()
            || unified_social_credit_code.trim().is_empty()
            || !matches!(
                state,
                UpdateRunState::Succeeded
                    | UpdateRunState::Partial
                    | UpdateRunState::Failed
                    | UpdateRunState::Cancelled
                    | UpdateRunState::Interrupted
            )
            || error_code.is_some_and(|code| !valid_error_code(code))
            || matches!(
                state,
                UpdateRunState::Failed | UpdateRunState::Cancelled | UpdateRunState::Interrupted
            ) && error_code.is_none()
            || finished_at_ms < 0
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let terminal_failure = error_code
            .map(|code| failure_json(code, finished_at_ms))
            .transpose()?;
        let run_state: String = transaction.query_row(
            "SELECT state FROM followed_company_update_runs WHERE run_id=?1",
            [run_id],
            |row| row.get(0),
        )?;
        let company_state: String = transaction.query_row(
            "SELECT state FROM followed_company_update_run_companies
             WHERE run_id=?1 AND unified_social_credit_code=?2",
            params![run_id, unified_social_credit_code],
            |row| row.get(0),
        )?;
        if run_state != "running" || !matches!(company_state.as_str(), "pending" | "running") {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let modules = {
            let mut statement = transaction.prepare(
                "SELECT module,state,result_kind FROM followed_company_update_run_modules
                 WHERE run_id=?1 AND unified_social_credit_code=?2",
            )?;
            statement
                .query_map(params![run_id, unified_social_credit_code], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                    ))
                })?
                .collect::<Result<Vec<_>, _>>()?
        };
        if modules.is_empty() {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let module_succeeded = |name: &str| {
            modules
                .iter()
                .any(|(module, state, _)| module == name && state == "succeeded")
        };
        let bases_succeeded = module_succeeded("overview") && module_succeeded("registration");
        let any_failed = modules.iter().any(|(_, state, result)| {
            state == "failed" && matches!(result.as_deref(), Some("failed" | "unavailable"))
        });
        let any_base_failed = modules.iter().any(|(module, state, _)| {
            matches!(module.as_str(), "overview" | "registration") && state == "failed"
        });
        let active = modules
            .iter()
            .filter(|(_, state, _)| matches!(state.as_str(), "pending" | "running"))
            .count();
        let valid = match state {
            UpdateRunState::Succeeded => {
                error_code.is_none() && modules.iter().all(|(_, state, _)| state == "succeeded")
            }
            UpdateRunState::Partial => {
                bases_succeeded && any_failed && (active == 0 || error_code.is_some())
            }
            UpdateRunState::Failed => {
                !bases_succeeded
                    && (any_base_failed
                        || error_code == Some("company_identity_mismatch")
                        || active > 0)
            }
            UpdateRunState::Cancelled => active > 0,
            UpdateRunState::Interrupted => active > 0,
            _ => false,
        };
        if !valid {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        if matches!(
            state,
            UpdateRunState::Failed | UpdateRunState::Cancelled | UpdateRunState::Interrupted
        ) || state == UpdateRunState::Partial && active > 0
        {
            transaction.execute(
                "DELETE FROM followed_company_staging_rows
                 WHERE run_id=?1 AND unified_social_credit_code=?2",
                params![run_id, unified_social_credit_code],
            )?;
            let active_state = if state == UpdateRunState::Interrupted {
                "interrupted"
            } else {
                "cancelled"
            };
            let settled = transaction.execute(
                "UPDATE followed_company_update_run_modules
                 SET state=?1,finished_at_ms=?2,error_code=?3,failure_json=?4
                 WHERE run_id=?5 AND unified_social_credit_code=?6
                   AND state IN ('pending','running')",
                params![
                    active_state,
                    finished_at_ms,
                    error_code,
                    terminal_failure,
                    run_id,
                    unified_social_credit_code
                ],
            )?;
            if settled != active {
                return Err(FollowedCompaniesError::InvalidMutation);
            }
        }
        let changed = transaction.execute(
            "UPDATE followed_company_update_run_companies
             SET state=?1,finished_at_ms=?2,error_code=?3,failure_json=?4
             WHERE run_id=?5 AND unified_social_credit_code=?6
               AND state IN ('pending','running')
               AND EXISTS (
                   SELECT 1 FROM followed_company_update_runs
                   WHERE run_id=?5 AND state='running'
               )",
            params![
                state.as_str(),
                finished_at_ms,
                error_code,
                terminal_failure,
                run_id,
                unified_social_credit_code,
            ],
        )?;
        if changed != 1 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        if !matches!(
            state,
            UpdateRunState::Cancelled | UpdateRunState::Interrupted
        ) {
            let updated = transaction.execute(
                "UPDATE followed_company_update_runs
                 SET completed_companies=completed_companies+1
                 WHERE run_id=?1 AND state='running'",
                [run_id],
            )?;
            if updated != 1 {
                return Err(FollowedCompaniesError::InvalidMutation);
            }
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn finish_update_run(
        &mut self,
        run_id: &str,
        state: UpdateRunState,
        error_code: Option<&str>,
        finished_at_ms: i64,
    ) -> Result<(), FollowedCompaniesError> {
        if run_id.trim().is_empty()
            || !matches!(
                state,
                UpdateRunState::Succeeded
                    | UpdateRunState::Partial
                    | UpdateRunState::Failed
                    | UpdateRunState::Cancelled
                    | UpdateRunState::Interrupted
            )
            || error_code.is_some_and(|code| !valid_error_code(code))
            || matches!(
                state,
                UpdateRunState::Cancelled | UpdateRunState::Interrupted
            ) && error_code.is_none()
            || finished_at_ms < 0
        {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let terminal_failure = error_code
            .map(|code| failure_json(code, finished_at_ms))
            .transpose()?;
        let (run_state, total_companies, persisted_completed): (String, i64, i64) = transaction
            .query_row(
                "SELECT state,total_companies,completed_companies
                 FROM followed_company_update_runs WHERE run_id=?1",
                [run_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
        if run_state != "running" || total_companies < 0 || persisted_completed < 0 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let active_companies: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM followed_company_update_run_companies
             WHERE run_id=?1 AND state IN ('pending','running')",
            [run_id],
            |row| row.get(0),
        )?;
        let active_modules: i64 = transaction.query_row(
            "SELECT COUNT(*) FROM followed_company_update_run_modules
             WHERE run_id=?1 AND state IN ('pending','running')",
            [run_id],
            |row| row.get(0),
        )?;
        let terminates_active = matches!(
            state,
            UpdateRunState::Cancelled | UpdateRunState::Interrupted
        ) || state == UpdateRunState::Failed && error_code.is_some();
        if terminates_active {
            transaction.execute(
                "DELETE FROM followed_company_staging_rows WHERE run_id=?1",
                [run_id],
            )?;
            let active_state = if state == UpdateRunState::Interrupted {
                "interrupted"
            } else {
                "cancelled"
            };
            let modules_changed = transaction.execute(
                "UPDATE followed_company_update_run_modules
                 SET state=?1,finished_at_ms=?2,error_code=?3,failure_json=?4
                 WHERE run_id=?5 AND state IN ('pending','running')",
                params![
                    active_state,
                    finished_at_ms,
                    error_code,
                    terminal_failure,
                    run_id
                ],
            )?;
            let companies_changed = transaction.execute(
                "UPDATE followed_company_update_run_companies
                 SET state=?1,finished_at_ms=?2,error_code=?3,failure_json=?4
                 WHERE run_id=?5 AND state IN ('pending','running')",
                params![
                    active_state,
                    finished_at_ms,
                    error_code,
                    terminal_failure,
                    run_id
                ],
            )?;
            if modules_changed as i64 != active_modules
                || companies_changed as i64 != active_companies
            {
                return Err(FollowedCompaniesError::InvalidMutation);
            }
        } else if active_companies != 0 || active_modules != 0 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let counts: (i64, i64, i64, i64, i64, i64) = transaction.query_row(
            "SELECT COUNT(*),
                    SUM(CASE WHEN state='succeeded' THEN 1 ELSE 0 END),
                    SUM(CASE WHEN state='partial' THEN 1 ELSE 0 END),
                    SUM(CASE WHEN state='failed' THEN 1 ELSE 0 END),
                    SUM(CASE WHEN state='cancelled' THEN 1 ELSE 0 END),
                    SUM(CASE WHEN state='interrupted' THEN 1 ELSE 0 END)
             FROM followed_company_update_run_companies WHERE run_id=?1",
            [run_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get::<_, Option<i64>>(1)?.unwrap_or(0),
                    row.get::<_, Option<i64>>(2)?.unwrap_or(0),
                    row.get::<_, Option<i64>>(3)?.unwrap_or(0),
                    row.get::<_, Option<i64>>(4)?.unwrap_or(0),
                    row.get::<_, Option<i64>>(5)?.unwrap_or(0),
                ))
            },
        )?;
        let completed = counts.1 + counts.2 + counts.3;
        if counts.0 != total_companies || completed != persisted_completed {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let valid = match state {
            UpdateRunState::Succeeded => error_code.is_none() && counts.1 == total_companies,
            UpdateRunState::Partial => {
                completed == total_companies && (counts.2 > 0 || counts.1 > 0 && counts.3 > 0)
            }
            UpdateRunState::Failed if error_code.is_none() => {
                completed == total_companies && counts.3 == total_companies
            }
            UpdateRunState::Failed => true,
            UpdateRunState::Cancelled => counts.4 > 0,
            UpdateRunState::Interrupted => counts.5 > 0,
            _ => false,
        };
        if !valid {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        let changed = transaction.execute(
            "UPDATE followed_company_update_runs
             SET state=?1,finished_at_ms=?2,current_credit_code=NULL,current_module=NULL,
                 error_code=?3,failure_json=?4
             WHERE run_id=?5 AND state='running'",
            params![
                state.as_str(),
                finished_at_ms,
                error_code,
                terminal_failure,
                run_id
            ],
        )?;
        if changed != 1 {
            return Err(FollowedCompaniesError::InvalidMutation);
        }
        transaction.commit()?;
        Ok(())
    }
}

fn valid_error_code(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}
