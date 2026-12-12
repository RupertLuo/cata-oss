mod dataset_catalog;
mod market_data_service;
mod tool;
mod tushare_gateway;
mod workspace_csv_store;

use serde::Deserialize;
use serde_json::{Value, json};

pub use tool::{MarketDataExtension, MarketDataTool};
pub use workspace_csv_store::WorkspaceSink;

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MarketDataQuery {
    pub dataset: String,
    #[serde(default = "empty_object")]
    pub params: Value,
    #[serde(default)]
    pub fields: Vec<String>,
}

fn empty_object() -> Value {
    json!({})
}

#[derive(Clone, Debug, thiserror::Error)]
pub enum MarketDataError {
    #[error(
        "The requested market-data dataset is not registered. Use a registered dataset before retrying; do not repeat the same dataset unchanged."
    )]
    DatasetNotRegistered,
    #[error(
        "The market-data tool input is invalid. Check the tool input schema and correct the arguments before retrying; do not repeat the same input unchanged."
    )]
    InvalidParameters,
    #[error(
        "The managed Tushare credential is unavailable. Ask the user to sign in again before retrying. Do not retry automatically while the credential remains unavailable."
    )]
    CredentialUnavailable,
    #[error("The Tushare market-data service is unavailable.")]
    Unavailable,
    #[error("The Tushare market-data service returned an invalid response.")]
    InvalidResponse,
}
