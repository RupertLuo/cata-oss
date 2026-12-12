use std::path::PathBuf;

use super::{FollowedCompaniesServiceError, FollowedCompanyDetail};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompanyConversationSql {
    pub company_name: String,
    pub unified_social_credit_code: String,
    pub database_path: PathBuf,
    pub sql: String,
}

pub(super) fn company_conversation_sql(
    detail: FollowedCompanyDetail,
    database_path: PathBuf,
) -> Result<CompanyConversationSql, FollowedCompaniesServiceError> {
    if !detail.company.followed {
        return Err(FollowedCompaniesServiceError::NotFound);
    }
    let credit_code = detail.company.unified_social_credit_code;
    if !valid_credit_code(&credit_code) {
        return Err(FollowedCompaniesServiceError::InvalidInput);
    }
    Ok(CompanyConversationSql {
        company_name: detail.company.name,
        unified_social_credit_code: credit_code.clone(),
        database_path,
        sql: render_sql(&credit_code),
    })
}

pub(super) fn valid_credit_code(value: &str) -> bool {
    value.len() == 18
        && value
            .bytes()
            .all(|byte| b"0123456789ABCDEFGHJKLMNPQRTUWXY".contains(&byte))
}

fn render_sql(credit_code: &str) -> String {
    format!(
        r#"PRAGMA query_only = ON;
WITH target(unified_social_credit_code) AS (
  VALUES ('{credit_code}')
)
SELECT 'company' AS record_type,
       c.unified_social_credit_code,
       NULL AS module,
       c.name AS record_label,
       json_object(
         'status', c.status,
         'followed', c.followed,
         'followedAtMs', c.followed_at_ms,
         'updatedAtMs', c.updated_at_ms
       ) AS record_json
FROM followed_companies AS c
JOIN target AS t USING (unified_social_credit_code)
UNION ALL
SELECT 'snapshot',
       s.unified_social_credit_code,
       s.module,
       s.result_kind,
       json_object(
         'schemaVersion', s.schema_version,
         'payload', json(s.payload_json),
         'lastSuccessAtMs', s.last_success_at_ms
       )
FROM followed_company_snapshots AS s
JOIN target AS t USING (unified_social_credit_code)
UNION ALL
SELECT 'row',
       r.unified_social_credit_code,
       r.module,
       r.row_id,
       json_object(
         'position', r.position,
         'fields', json(r.fields_json)
       )
FROM followed_company_rows AS r
JOIN target AS t USING (unified_social_credit_code)
UNION ALL
SELECT 'event',
       e.unified_social_credit_code,
       e.module,
       e.event_id,
       json_object(
         'severity', e.severity,
         'changeKind', e.change_kind,
         'rowId', e.row_id,
         'fieldKey', e.field_key,
         'fieldLabel', e.field_label,
         'before', CASE WHEN e.before_json IS NULL THEN NULL ELSE json(e.before_json) END,
         'after', CASE WHEN e.after_json IS NULL THEN NULL ELSE json(e.after_json) END,
         'discoveredAtMs', e.discovered_at_ms
       )
FROM followed_company_events AS e
JOIN target AS t USING (unified_social_credit_code)
ORDER BY record_type, module, record_label;
"#
    )
}
