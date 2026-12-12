use serde::Serialize;

use super::{CompanyEvent, FollowedCompany, FollowedCompanyDetail, ModuleRow};

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowedCompaniesHomeExport {
    pub companies: Vec<HomeCompany>,
    pub details: Vec<HomeCompanyDetail>,
    pub events: Vec<HomeCompanyEvent>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeCompany {
    pub unified_social_credit_code: String,
    pub name: String,
    pub status: Option<String>,
    pub followed_at_ms: i64,
}

impl From<&FollowedCompany> for HomeCompany {
    fn from(value: &FollowedCompany) -> Self {
        Self {
            unified_social_credit_code: value.unified_social_credit_code.clone(),
            name: value.name.clone(),
            status: value.status.clone(),
            followed_at_ms: value.followed_at_ms,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeCompanyDetail {
    pub unified_social_credit_code: String,
    pub module: String,
    pub result_kind: Option<String>,
    pub last_success_at_ms: Option<i64>,
    pub rows: Vec<ModuleRow>,
}

impl HomeCompanyDetail {
    pub(crate) fn from_detail(value: &FollowedCompanyDetail) -> Vec<Self> {
        value
            .modules
            .iter()
            .map(|module| Self {
                unified_social_credit_code: value.company.unified_social_credit_code.clone(),
                module: module.module.as_str().to_owned(),
                result_kind: module.result_kind.map(|kind| kind.as_str().to_owned()),
                last_success_at_ms: module.last_success_at_ms,
                rows: module.direct_rows.clone(),
            })
            .collect()
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HomeCompanyEvent {
    pub event_id: String,
    pub unified_social_credit_code: String,
    pub module: String,
    pub severity: String,
    pub change_kind: String,
    pub row_id: Option<String>,
    pub field_key: String,
    pub field_label: String,
    pub before: Option<serde_json::Value>,
    pub after: Option<serde_json::Value>,
    pub discovered_at_ms: i64,
}

impl From<&CompanyEvent> for HomeCompanyEvent {
    fn from(value: &CompanyEvent) -> Self {
        Self {
            event_id: value.event_id.clone(),
            unified_social_credit_code: value.unified_social_credit_code.clone(),
            module: value.module.as_str().to_owned(),
            severity: value.severity.as_str().to_owned(),
            change_kind: value.change_kind.as_str().to_owned(),
            row_id: value.row_id.clone(),
            field_key: value.field_key.clone(),
            field_label: value.field_label.clone(),
            before: value.before.clone(),
            after: value.after.clone(),
            discovered_at_ms: value.discovered_at_ms,
        }
    }
}
