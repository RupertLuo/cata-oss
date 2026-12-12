use std::time::Duration;

use secrecy::{ExposeSecret, SecretString};
use serde::Deserialize;
use serde_json::{Value, json};
use url::Url;

use crate::MarketDataError;
use crate::market_data_service::{QueryData, QueryResponse};

const TUSHARE_ENDPOINT: &str = "https://api.tushare.pro/";
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone, Debug)]
pub(crate) struct TushareGateway {
    endpoint: Url,
    client: reqwest::Client,
}

impl TushareGateway {
    pub(crate) fn new() -> Result<Self, MarketDataError> {
        Self::with_endpoint(TUSHARE_ENDPOINT)
    }

    pub(crate) fn with_endpoint(endpoint: &str) -> Result<Self, MarketDataError> {
        let endpoint = Url::parse(endpoint).map_err(|_| MarketDataError::Unavailable)?;
        let loopback_http = endpoint.scheme() == "http"
            && matches!(
                endpoint.host_str(),
                Some("127.0.0.1") | Some("::1") | Some("[::1]")
            );
        if endpoint.scheme() != "https" && !loopback_http {
            return Err(MarketDataError::Unavailable);
        }
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(30))
            .build()
            .map_err(|_| MarketDataError::Unavailable)?;
        Ok(Self { endpoint, client })
    }

    pub(crate) async fn query(
        &self,
        api_name: &str,
        token: &SecretString,
        params: Value,
        fields: &[String],
    ) -> Result<QueryResponse, MarketDataError> {
        let fields = fields.join(",");
        let response = self
            .client
            .post(self.endpoint.clone())
            .json(&json!({
                "api_name": api_name,
                "token": token.expose_secret(),
                "params": params,
                "fields": fields,
            }))
            .send()
            .await
            .map_err(|_| MarketDataError::Unavailable)?;
        if !response.status().is_success() {
            return Err(MarketDataError::Unavailable);
        }
        let bytes = response
            .bytes()
            .await
            .map_err(|_| MarketDataError::InvalidResponse)?;
        if bytes.len() > MAX_RESPONSE_BYTES {
            return Err(MarketDataError::InvalidResponse);
        }
        let response: TushareResponse =
            serde_json::from_slice(&bytes).map_err(|_| MarketDataError::InvalidResponse)?;
        Ok(QueryResponse {
            code: response.code,
            request_id: response.request_id,
            data: response.data.map(|data| QueryData {
                fields: data.fields,
                items: data.items,
            }),
        })
    }
}

#[derive(Debug, Deserialize)]
struct TushareResponse {
    code: i64,
    #[serde(default)]
    request_id: Option<String>,
    #[serde(default)]
    data: Option<TushareData>,
}

#[derive(Debug, Default, Deserialize)]
struct TushareData {
    #[serde(default)]
    fields: Vec<String>,
    #[serde(default)]
    items: Vec<Vec<Value>>,
}
