use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrokerReport {
    pub id: String,
    pub title: String,
    pub report_date: Option<String>,
    pub institution: Option<String>,
    pub author: Option<String>,
    pub report_type: Option<String>,
    pub ts_code: Option<String>,
    pub security_name: Option<String>,
    pub industry_name: Option<String>,
    pub size_bytes: u64,
    pub content_version: String,
    pub read_at_ms: Option<i64>,
    pub last_read_at_ms: Option<i64>,
    pub download: BrokerReportDownload,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub enum BrokerReportDownload {
    #[default]
    NotDownloaded,
    Current {
        downloaded_at_ms: i64,
        size_bytes: u64,
    },
    Outdated {
        content_version: String,
        downloaded_at_ms: i64,
        size_bytes: u64,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum BrokerReportPageSource {
    Cloud,
    LocalHistory,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrokerReportPage {
    pub data: Vec<BrokerReport>,
    pub next_cursor: Option<String>,
    pub source: BrokerReportPageSource,
}
