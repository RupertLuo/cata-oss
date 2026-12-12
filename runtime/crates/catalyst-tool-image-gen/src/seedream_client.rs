use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use bytes::BytesMut;
use futures::StreamExt;
use reqwest::StatusCode;
use secrecy::ExposeSecret;
use secrecy::SecretString;

use crate::SEEDREAM_ENDPOINT;
use crate::types::ImageGenerationError;
use crate::types::SeedreamRequest;
use crate::types::SeedreamResponse;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

#[derive(Clone)]
pub struct SeedreamClient {
    http: reqwest::Client,
    endpoint: url::Url,
}

impl SeedreamClient {
    pub fn production() -> Result<Self, ImageGenerationError> {
        Self::new(SEEDREAM_ENDPOINT)
    }

    fn new(endpoint: &str) -> Result<Self, ImageGenerationError> {
        Self::with_timeout(endpoint, REQUEST_TIMEOUT)
    }

    #[cfg(test)]
    pub fn for_endpoint(endpoint: &str) -> Result<Self, ImageGenerationError> {
        Self::new(endpoint)
    }

    fn with_timeout(endpoint: &str, timeout: Duration) -> Result<Self, ImageGenerationError> {
        let http = reqwest::Client::builder()
            .timeout(timeout)
            .build()
            .map_err(|_| ImageGenerationError::ServiceUnavailable)?;
        Ok(Self {
            http,
            endpoint: endpoint
                .parse()
                .map_err(|_| ImageGenerationError::ServiceUnavailable)?,
        })
    }

    pub async fn generate(
        &self,
        credential: &SecretString,
        request: &SeedreamRequest,
    ) -> Result<String, ImageGenerationError> {
        let response = self
            .http
            .post(self.endpoint.clone())
            .bearer_auth(credential.expose_secret())
            .json(request)
            .send()
            .await
            .map_err(|_| ImageGenerationError::ServiceUnavailable)?;
        map_status(response.status())?;

        let mut body = BytesMut::new();
        let mut chunks = response.bytes_stream();
        while let Some(chunk) = chunks.next().await {
            let chunk = chunk.map_err(|_| ImageGenerationError::ServiceUnavailable)?;
            extend_bounded(&mut body, &chunk)?;
        }
        decode_response(&body)
    }
}

impl std::fmt::Debug for SeedreamClient {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SeedreamClient")
            .field("endpoint", &self.endpoint)
            .finish_non_exhaustive()
    }
}

fn map_status(status: StatusCode) -> Result<(), ImageGenerationError> {
    match status {
        status if status.is_success() => Ok(()),
        StatusCode::BAD_REQUEST => Err(ImageGenerationError::InvalidRequest),
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => {
            Err(ImageGenerationError::CredentialRejected)
        }
        StatusCode::TOO_MANY_REQUESTS => Err(ImageGenerationError::RateLimited),
        status if status.is_server_error() => Err(ImageGenerationError::ServiceUnavailable),
        _ => Err(ImageGenerationError::InvalidResponse),
    }
}

fn extend_bounded(body: &mut BytesMut, chunk: &[u8]) -> Result<(), ImageGenerationError> {
    let new_length = body
        .len()
        .checked_add(chunk.len())
        .ok_or(ImageGenerationError::InvalidResponse)?;
    if new_length > MAX_RESPONSE_BYTES {
        return Err(ImageGenerationError::InvalidResponse);
    }
    body.extend_from_slice(chunk);
    Ok(())
}

fn decode_response(body: &[u8]) -> Result<String, ImageGenerationError> {
    let response: SeedreamResponse =
        serde_json::from_slice(body).map_err(|_| ImageGenerationError::InvalidResponse)?;
    if response.error.is_some() {
        return Err(ImageGenerationError::InvalidResponse);
    }
    let result = response
        .data
        .first()
        .ok_or(ImageGenerationError::InvalidResponse)?;
    if result.error.is_some() {
        return Err(ImageGenerationError::InvalidResponse);
    }
    let encoded = result
        .b64_json
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or(ImageGenerationError::InvalidResponse)?;
    let decoded = STANDARD
        .decode(encoded)
        .map_err(|_| ImageGenerationError::InvalidResponse)?;
    if !decoded.starts_with(PNG_SIGNATURE) {
        return Err(ImageGenerationError::InvalidResponse);
    }
    Ok(encoded.to_string())
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    use bytes::BytesMut;
    use secrecy::SecretString;
    use serde_json::json;
    use wiremock::Mock;
    use wiremock::MockServer;
    use wiremock::ResponseTemplate;
    use wiremock::matchers::body_json;
    use wiremock::matchers::header;
    use wiremock::matchers::method;
    use wiremock::matchers::path;

    use super::*;
    use crate::types::ImageGenerationError;
    use crate::types::ImagegenArgs;

    const CREDENTIAL_MARKER: &str = "volcengine-secret-marker";
    const BODY_MARKER: &str = "provider-response-secret-marker";
    const PNG_BYTES: &[u8] = b"\x89PNG\r\n\x1a\nfixture";

    fn request() -> SeedreamRequest {
        ImagegenArgs {
            prompt: "draw the fixture".to_string(),
            referenced_image_paths: None,
            num_last_images_to_include: None,
            size: "2K".to_string(),
            aspect_ratio: "1:1".to_string(),
            optimize_prompt_mode: "standard".to_string(),
        }
        .to_request(Vec::new())
        .unwrap()
    }

    fn valid_body() -> serde_json::Value {
        json!({
            "data": [{"b64_json": STANDARD.encode(PNG_BYTES)}]
        })
    }

    async fn client(server: &MockServer) -> SeedreamClient {
        SeedreamClient::new(&format!("{}/api/v3/images/generations", server.uri())).unwrap()
    }

    #[tokio::test]
    async fn posts_exact_fixed_fields_and_returns_validated_png_base64() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/api/v3/images/generations"))
            .and(header(
                "authorization",
                format!("Bearer {CREDENTIAL_MARKER}"),
            ))
            .and(body_json(json!({
                "model": "doubao-seedream-5-0-pro-260628",
                "prompt": "draw the fixture",
                "size": "2048x2048",
                "optimize_prompt_options": {"mode": "standard"},
                "response_format": "b64_json",
                "output_format": "png",
                "watermark": false
            })))
            .respond_with(ResponseTemplate::new(200).set_body_json(valid_body()))
            .expect(1)
            .mount(&server)
            .await;
        let client = client(&server).await;

        let encoded = client
            .generate(&SecretString::from(CREDENTIAL_MARKER), &request())
            .await
            .unwrap();

        assert_eq!(STANDARD.decode(encoded).unwrap(), PNG_BYTES);
        assert!(!format!("{client:?}").contains(CREDENTIAL_MARKER));
    }

    #[tokio::test]
    async fn http_statuses_map_to_stable_secret_safe_errors() {
        for (status, expected) in [
            (400, ImageGenerationError::InvalidRequest),
            (401, ImageGenerationError::CredentialRejected),
            (403, ImageGenerationError::CredentialRejected),
            (429, ImageGenerationError::RateLimited),
            (500, ImageGenerationError::ServiceUnavailable),
        ] {
            let server = MockServer::start().await;
            Mock::given(method("POST"))
                .respond_with(ResponseTemplate::new(status).set_body_string(BODY_MARKER))
                .mount(&server)
                .await;
            let error = client(&server)
                .await
                .generate(&SecretString::from(CREDENTIAL_MARKER), &request())
                .await
                .unwrap_err();
            assert_eq!(error, expected);
            let debug = format!("{error:?}");
            assert!(!debug.contains(CREDENTIAL_MARKER));
            assert!(!debug.contains(BODY_MARKER));
        }
    }

    #[tokio::test]
    async fn timeout_is_service_unavailable_without_request_diagnostics() {
        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .respond_with(
                ResponseTemplate::new(200)
                    .set_delay(Duration::from_millis(100))
                    .set_body_json(valid_body()),
            )
            .mount(&server)
            .await;
        let client = SeedreamClient::with_timeout(
            &format!("{}/api/v3/images/generations", server.uri()),
            Duration::from_millis(10),
        )
        .unwrap();

        let error = client
            .generate(&SecretString::from(CREDENTIAL_MARKER), &request())
            .await
            .unwrap_err();

        assert_eq!(error, ImageGenerationError::ServiceUnavailable);
        assert!(!format!("{error:?}").contains(CREDENTIAL_MARKER));
    }

    #[test]
    fn malformed_provider_results_are_rejected_without_body_details() {
        for body in [
            json!({"data": []}),
            json!({"error": {"message": BODY_MARKER}}),
            json!({"data": [{"error": {"message": BODY_MARKER}}]}),
            json!({"data": [{"b64_json": "not-base64"}]}),
            json!({"data": [{"b64_json": STANDARD.encode(b"not a png")}]}),
        ] {
            let serialized = serde_json::to_vec(&body).unwrap();
            let error = decode_response(&serialized).unwrap_err();
            assert_eq!(error, ImageGenerationError::InvalidResponse);
            assert!(!format!("{error:?}").contains(BODY_MARKER));
        }
    }

    #[test]
    fn response_body_limit_is_enforced_before_appending() {
        let mut body = BytesMut::zeroed(MAX_RESPONSE_BYTES);

        assert_eq!(
            extend_bounded(&mut body, &[0]),
            Err(ImageGenerationError::InvalidResponse)
        );
        assert_eq!(body.len(), MAX_RESPONSE_BYTES);
    }
}
