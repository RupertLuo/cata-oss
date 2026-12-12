use catalyst_local_api::{AuthFailure, CapabilityToken, RequestAuthenticator};
use http::{HeaderMap, HeaderValue};

fn headers(token: &str, origin: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(
        http::header::AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {token}")).unwrap(),
    );
    headers.insert(http::header::ORIGIN, HeaderValue::from_str(origin).unwrap());
    headers
}

#[test]
fn generated_token_has_256_bits_and_redacted_debug() {
    let token = CapabilityToken::generate().unwrap();
    assert_eq!(token.bootstrap_secret().len(), 43);
    assert_eq!(format!("{token:?}"), "CapabilityToken([REDACTED])");
}

#[test]
fn exact_token_and_origin_are_both_required() {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let auth = RequestAuthenticator::new(token, ["http://tauri.localhost"]);
    assert_eq!(
        auth.authorize_http(&headers(&secret, "http://tauri.localhost")),
        Ok(())
    );
    assert_eq!(
        auth.authorize_http(&headers(&secret, "http://evil.localhost")),
        Err(AuthFailure::OriginDenied)
    );
    assert_eq!(
        auth.authorize_http(&headers("wrong", "http://tauri.localhost")),
        Err(AuthFailure::Unauthorized)
    );
}

#[test]
fn websocket_can_use_a_non_echoed_auth_subprotocol() {
    let token = CapabilityToken::generate().unwrap();
    let secret = token.bootstrap_secret();
    let auth = RequestAuthenticator::new(token, ["http://tauri.localhost"]);
    let mut request = HeaderMap::new();
    request.insert(
        http::header::ORIGIN,
        HeaderValue::from_static("http://tauri.localhost"),
    );
    request.insert(
        http::header::SEC_WEBSOCKET_PROTOCOL,
        HeaderValue::from_str(&format!("catalyst-v1, catalyst-auth.{secret}")).unwrap(),
    );
    assert_eq!(auth.authorize_websocket(&request), Ok(()));
}
