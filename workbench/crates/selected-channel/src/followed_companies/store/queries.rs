use std::collections::HashMap;

use rusqlite::{OptionalExtension, params};

use super::{FollowedCompaniesError, FollowedCompaniesStore};
use crate::followed_companies::canonical_order::canonicalize_module_rows;
use crate::followed_companies::model::{
    ChangeKind, CompanyEvent, CompanyModule, CompanyModuleDetail, CompanyQuery, EventQuery,
    EventSeverity, FollowedCompaniesOverview, FollowedCompany, FollowedCompanyDetail,
    ModuleResultKind, ModuleRow, ModuleRunState, Page, PageQuery, StructuredField, UpdateRunState,
};

impl FollowedCompaniesStore {
    pub fn overview(&self) -> Result<FollowedCompaniesOverview, FollowedCompaniesError> {
        let followed_company_count = count_to_usize(self.connection.query_row(
            "SELECT COUNT(*) FROM followed_companies WHERE followed=1",
            [],
            |row| row.get(0),
        )?)?;
        let latest_run_id = self
            .connection
            .query_row(
                "SELECT run_id FROM followed_company_update_runs
                 ORDER BY started_at_ms DESC,run_id DESC LIMIT 1",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let (latest_run_event_count, attention_event_count) = match latest_run_id.as_deref() {
            Some(run_id) => {
                let (event_count, attention_count) = self.connection.query_row(
                    "SELECT COUNT(*),
                            COALESCE(SUM(CASE WHEN severity='attention' THEN 1 ELSE 0 END),0)
                     FROM followed_company_events WHERE run_id=?1",
                    [run_id],
                    |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
                )?;
                (
                    count_to_usize(event_count)?,
                    count_to_usize(attention_count)?,
                )
            }
            None => (0, 0),
        };
        let needs_attention_company_count = count_to_usize(self.connection.query_row(
            "SELECT COUNT(*) FROM followed_companies c
             WHERE c.followed=1 AND (
                NOT EXISTS (
                    SELECT 1 FROM followed_company_snapshots s
                    WHERE s.unified_social_credit_code=c.unified_social_credit_code
                      AND s.module IN ('overview','registration')
                    GROUP BY s.unified_social_credit_code HAVING COUNT(DISTINCT s.module)=2
                ) OR COALESCE((
                    SELECT rc.state FROM followed_company_update_run_companies rc
                    JOIN followed_company_update_runs r ON r.run_id=rc.run_id
                    WHERE rc.unified_social_credit_code=c.unified_social_credit_code
                    ORDER BY r.started_at_ms DESC,r.run_id DESC LIMIT 1
                ),'missing')<>'succeeded'
             )",
            [],
            |row| row.get(0),
        )?)?;
        let last_update_at_ms = self.connection.query_row(
            "SELECT MAX(finished_at_ms) FROM followed_company_update_runs",
            [],
            |row| row.get(0),
        )?;
        Ok(FollowedCompaniesOverview {
            followed_company_count,
            latest_run_event_count,
            attention_event_count,
            needs_attention_company_count,
            last_update_at_ms,
        })
    }

    pub fn company_detail(
        &self,
        unified_social_credit_code: &str,
    ) -> Result<FollowedCompanyDetail, FollowedCompaniesError> {
        if unified_social_credit_code.trim().is_empty() {
            return Err(FollowedCompaniesError::InvalidQuery);
        }
        let company = self
            .connection
            .query_row(
                "SELECT unified_social_credit_code,name,status,followed,followed_at_ms,
                        unfollowed_at_ms,created_at_ms,updated_at_ms
                 FROM followed_companies WHERE unified_social_credit_code=?1",
                [unified_social_credit_code],
                map_company,
            )
            .optional()?
            .ok_or(FollowedCompaniesError::NotFound)?;
        let latest_run = self
            .connection
            .query_row(
                "SELECT rc.run_id,rc.state,rc.error_code,rc.finished_at_ms,rc.failure_json
                 FROM followed_company_update_run_companies rc
                 JOIN followed_company_update_runs r ON r.run_id=rc.run_id
                 WHERE rc.unified_social_credit_code=?1
                 ORDER BY r.started_at_ms DESC,r.run_id DESC LIMIT 1",
                [unified_social_credit_code],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<i64>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                    ))
                },
            )
            .optional()?;
        let (
            latest_run_id,
            latest_update_state,
            latest_update_error_code,
            latest_update_finished_at_ms,
            latest_update_failure,
        ) = match latest_run {
            Some((run_id, state, error_code, finished_at_ms, failure_json)) => (
                Some(run_id),
                Some(
                    UpdateRunState::from_storage(&state)
                        .ok_or(FollowedCompaniesError::InvalidStoredValue)?,
                ),
                error_code,
                finished_at_ms,
                failure_json
                    .as_deref()
                    .map(super::decode_failure_json)
                    .transpose()?,
            ),
            None => (None, None, None, None, None),
        };
        let mut modules =
            self.load_company_module_states(unified_social_credit_code, latest_run_id.as_deref())?;
        let mut direct_rows = self.load_direct_module_rows(unified_social_credit_code)?;
        for module in &mut modules {
            module.direct_rows = direct_rows.remove(&module.module).unwrap_or_default();
        }
        Ok(FollowedCompanyDetail {
            company,
            latest_update_state,
            latest_update_error_code,
            latest_update_finished_at_ms,
            latest_update_failure,
            modules,
        })
    }

    fn load_company_module_states(
        &self,
        unified_social_credit_code: &str,
        latest_run_id: Option<&str>,
    ) -> Result<Vec<CompanyModuleDetail>, FollowedCompaniesError> {
        let mut statement = self.connection.prepare(
            "WITH module_order(module,position) AS (VALUES
                ('overview',0),('registration',1),('risk_overview',2),
                ('actual_controller',3),('peer_analysis',4),('shareholders',5),
                ('key_personnel',6),('outward_investments',7),('controlled_companies',8),
                ('change_records',9),('branches',10)
             )
             SELECT m.module,s.result_kind,s.last_success_at_ms,
                    rm.state,rm.result_kind,rm.finished_at_ms,rm.error_code,rm.failure_json
             FROM module_order m
             LEFT JOIN followed_company_snapshots s
               ON s.unified_social_credit_code=?1 AND s.module=m.module
             LEFT JOIN followed_company_update_run_modules rm
               ON rm.run_id=?2 AND rm.unified_social_credit_code=?1 AND rm.module=m.module
             ORDER BY m.position",
        )?;
        let stored = statement
            .query_map(params![unified_social_credit_code, latest_run_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<i64>>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<i64>>(5)?,
                    row.get::<_, Option<String>>(6)?,
                    row.get::<_, Option<String>>(7)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        stored
            .into_iter()
            .map(
                |(
                    module,
                    result_kind,
                    last_success_at_ms,
                    latest_run_state,
                    latest_run_result_kind,
                    latest_run_finished_at_ms,
                    latest_run_error_code,
                    latest_run_failure_json,
                )| {
                    Ok(CompanyModuleDetail {
                        module: CompanyModule::from_storage(&module)
                            .ok_or(FollowedCompaniesError::InvalidStoredValue)?,
                        result_kind: parse_result_kind(result_kind)?,
                        last_success_at_ms,
                        latest_run_state: latest_run_state
                            .map(|state| {
                                ModuleRunState::from_storage(&state)
                                    .ok_or(FollowedCompaniesError::InvalidStoredValue)
                            })
                            .transpose()?,
                        latest_run_result_kind: parse_result_kind(latest_run_result_kind)?,
                        latest_run_finished_at_ms,
                        latest_run_error_code,
                        latest_run_failure: latest_run_failure_json
                            .as_deref()
                            .map(super::decode_failure_json)
                            .transpose()?,
                        direct_rows: Vec::new(),
                    })
                },
            )
            .collect()
    }

    fn load_direct_module_rows(
        &self,
        unified_social_credit_code: &str,
    ) -> Result<HashMap<CompanyModule, Vec<ModuleRow>>, FollowedCompaniesError> {
        let mut statement = self.connection.prepare(
            "SELECT module,row_id,fields_json FROM followed_company_rows
             WHERE unified_social_credit_code=?1
               AND module IN ('overview','registration','risk_overview',
                              'actual_controller','peer_analysis')
             ORDER BY module,position,row_id",
        )?;
        let stored = statement
            .query_map([unified_social_credit_code], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut grouped = HashMap::<CompanyModule, Vec<ModuleRow>>::new();
        for (module, row_id, fields_json) in stored {
            let module = CompanyModule::from_storage(&module)
                .ok_or(FollowedCompaniesError::InvalidStoredValue)?;
            let fields = serde_json::from_str::<Vec<StructuredField>>(&fields_json)
                .map_err(|_| FollowedCompaniesError::InvalidStoredValue)?;
            grouped
                .entry(module)
                .or_default()
                .push(ModuleRow { row_id, fields });
        }
        Ok(grouped)
    }

    pub fn list_companies(
        &self,
        query: CompanyQuery,
    ) -> Result<Page<FollowedCompany>, FollowedCompaniesError> {
        let (limit, offset) = pagination(query.offset, query.limit)?;
        let followed = query.followed.map(i64::from);
        let total: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM followed_companies WHERE (?1 IS NULL OR followed=?1)",
            [followed],
            |row| row.get(0),
        )?;
        let mut statement = self.connection.prepare(
            "SELECT unified_social_credit_code,name,status,followed,followed_at_ms,
                    unfollowed_at_ms,created_at_ms,updated_at_ms
             FROM followed_companies
             WHERE (?1 IS NULL OR followed=?1)
             ORDER BY followed_at_ms DESC, unified_social_credit_code
             LIMIT ?2 OFFSET ?3",
        )?;
        let data = statement
            .query_map(params![followed, limit, offset], map_company)?
            .collect::<Result<Vec<_>, _>>()?;
        page(data, query.offset, query.limit, total)
    }

    pub fn list_module_rows(
        &self,
        unified_social_credit_code: &str,
        module: CompanyModule,
        query: PageQuery,
    ) -> Result<Page<ModuleRow>, FollowedCompaniesError> {
        if unified_social_credit_code.trim().is_empty() {
            return Err(FollowedCompaniesError::InvalidQuery);
        }
        pagination(query.offset, query.limit)?;
        let total: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM followed_company_rows
             WHERE unified_social_credit_code=?1 AND module=?2",
            params![unified_social_credit_code, module.as_str()],
            |row| row.get(0),
        )?;
        let mut statement = self.connection.prepare(
            "SELECT row_id,fields_json FROM followed_company_rows
             WHERE unified_social_credit_code=?1 AND module=?2
             ORDER BY position,row_id",
        )?;
        let rows = statement
            .query_map(
                params![unified_social_credit_code, module.as_str()],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )?
            .collect::<Result<Vec<_>, _>>()?;
        let mut data = rows
            .into_iter()
            .map(|(row_id, fields_json)| {
                let fields = serde_json::from_str::<Vec<StructuredField>>(&fields_json)
                    .map_err(|_| FollowedCompaniesError::InvalidStoredValue)?;
                Ok(ModuleRow { row_id, fields })
            })
            .collect::<Result<Vec<_>, FollowedCompaniesError>>()?;
        canonicalize_module_rows(module, &mut data);
        let start = query.offset.min(data.len());
        let end = start.saturating_add(query.limit).min(data.len());
        let data = data.drain(start..end).collect();
        page(data, query.offset, query.limit, total)
    }

    pub fn list_events(
        &self,
        query: EventQuery,
    ) -> Result<Page<CompanyEvent>, FollowedCompaniesError> {
        if query
            .unified_social_credit_code
            .as_deref()
            .is_some_and(|code| code.trim().is_empty())
        {
            return Err(FollowedCompaniesError::InvalidQuery);
        }
        let (limit, offset) = pagination(query.offset, query.limit)?;
        let module = query.module.map(CompanyModule::as_str);
        let code = query.unified_social_credit_code.as_deref();
        let total: i64 = self.connection.query_row(
            "SELECT COUNT(*) FROM followed_company_events
             WHERE (?1 IS NULL OR unified_social_credit_code=?1)
               AND (?2 IS NULL OR module=?2)",
            params![code, module],
            |row| row.get(0),
        )?;
        let mut statement = self.connection.prepare(
            "SELECT event_id,run_id,unified_social_credit_code,module,schema_version,severity,
                    change_kind,row_id,field_key,field_label,before_json,after_json,discovered_at_ms
             FROM followed_company_events
             WHERE (?1 IS NULL OR unified_social_credit_code=?1)
               AND (?2 IS NULL OR module=?2)
             ORDER BY discovered_at_ms DESC,event_id DESC LIMIT ?3 OFFSET ?4",
        )?;
        let stored = statement
            .query_map(params![code, module, limit, offset], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                    row.get::<_, String>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, Option<String>>(7)?,
                    row.get::<_, String>(8)?,
                    row.get::<_, String>(9)?,
                    row.get::<_, Option<String>>(10)?,
                    row.get::<_, Option<String>>(11)?,
                    row.get::<_, i64>(12)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let data = stored
            .into_iter()
            .map(
                |(
                    event_id,
                    run_id,
                    unified_social_credit_code,
                    module,
                    schema_version,
                    severity,
                    change_kind,
                    row_id,
                    field_key,
                    field_label,
                    before_json,
                    after_json,
                    discovered_at_ms,
                )| {
                    Ok(CompanyEvent {
                        event_id,
                        run_id,
                        unified_social_credit_code,
                        module: CompanyModule::from_storage(&module)
                            .ok_or(FollowedCompaniesError::InvalidStoredValue)?,
                        schema_version,
                        severity: EventSeverity::from_storage(&severity)
                            .ok_or(FollowedCompaniesError::InvalidStoredValue)?,
                        change_kind: ChangeKind::from_storage(&change_kind)
                            .ok_or(FollowedCompaniesError::InvalidStoredValue)?,
                        row_id,
                        field_key,
                        field_label,
                        before: parse_optional_json(before_json)?,
                        after: parse_optional_json(after_json)?,
                        discovered_at_ms,
                    })
                },
            )
            .collect::<Result<Vec<_>, FollowedCompaniesError>>()?;
        page(data, query.offset, query.limit, total)
    }
}

fn map_company(row: &rusqlite::Row<'_>) -> rusqlite::Result<FollowedCompany> {
    Ok(FollowedCompany {
        unified_social_credit_code: row.get(0)?,
        name: row.get(1)?,
        status: row.get(2)?,
        followed: stored_bool(row.get(3)?)?,
        followed_at_ms: row.get(4)?,
        unfollowed_at_ms: row.get(5)?,
        created_at_ms: row.get(6)?,
        updated_at_ms: row.get(7)?,
    })
}

fn parse_result_kind(
    value: Option<String>,
) -> Result<Option<ModuleResultKind>, FollowedCompaniesError> {
    value
        .map(|value| {
            ModuleResultKind::from_storage(&value).ok_or(FollowedCompaniesError::InvalidStoredValue)
        })
        .transpose()
}

fn count_to_usize(value: i64) -> Result<usize, FollowedCompaniesError> {
    usize::try_from(value).map_err(|_| FollowedCompaniesError::InvalidStoredValue)
}

fn pagination(offset: usize, limit: usize) -> Result<(i64, i64), FollowedCompaniesError> {
    if !(1..=200).contains(&limit) {
        return Err(FollowedCompaniesError::InvalidQuery);
    }
    Ok((
        i64::try_from(limit).map_err(|_| FollowedCompaniesError::InvalidQuery)?,
        i64::try_from(offset).map_err(|_| FollowedCompaniesError::InvalidQuery)?,
    ))
}

fn page<T>(
    data: Vec<T>,
    offset: usize,
    limit: usize,
    total: i64,
) -> Result<Page<T>, FollowedCompaniesError> {
    let total = usize::try_from(total).map_err(|_| FollowedCompaniesError::InvalidStoredValue)?;
    let next_offset = offset
        .checked_add(data.len())
        .filter(|next| *next < total && data.len() == limit);
    Ok(Page {
        data,
        next_offset,
        total,
    })
}

fn stored_bool(value: i64) -> rusqlite::Result<bool> {
    match value {
        0 => Ok(false),
        1 => Ok(true),
        _ => Err(rusqlite::Error::IntegralValueOutOfRange(3, value)),
    }
}

fn parse_optional_json(
    value: Option<String>,
) -> Result<Option<serde_json::Value>, FollowedCompaniesError> {
    value
        .map(|value| {
            serde_json::from_str(&value).map_err(|_| FollowedCompaniesError::InvalidStoredValue)
        })
        .transpose()
}
