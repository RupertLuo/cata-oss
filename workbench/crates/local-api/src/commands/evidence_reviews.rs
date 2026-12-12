use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceReviewWrite {
    pub digest: String,
    pub expected_revision: u64,
    pub reviewed: bool,
}

#[derive(Clone, Debug)]
pub enum EvidenceReviewOperation {
    Read,
    Write {
        request_id: String,
        expected_revision: u64,
        reviewed: bool,
    },
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvidenceReviewResource {
    pub artifact_id: String,
    pub digest: String,
    pub revision: u64,
    pub reviewed: bool,
    pub updated_at: Option<i64>,
}
