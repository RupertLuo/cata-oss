use catalyst_runtime::search::ReadRequest;
use catalyst_runtime::search::SearchBackend;
use catalyst_runtime::search::SearchQuery;
use catalyst_runtime::search::SearchRequest;
use catalyst_runtime::search::SearchResponseLength;
use catalyst_runtime::search::tavily::TAVILY_API_BASE_URL;
use catalyst_runtime::search::tavily::TavilySearchBackend;
use codex_api::HttpTransportHandle;
use codex_api::ReqwestTransport;
use codex_login::default_client::build_reqwest_client;
use codex_utils_sensitive_string::SensitiveString;
use std::time::Duration;
use url::Url;

#[tokio::test]
#[ignore = "requires an explicitly authorized live Tavily credential"]
async fn tavily_search_and_extract_contract_is_live() {
    let key = std::env::var("CATALYST_TAVILY_API_KEY")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .expect("set CATALYST_TAVILY_API_KEY before running the ignored live test");
    let credential = SensitiveString::new(key);
    let backend = TavilySearchBackend::new(
        HttpTransportHandle::from_transport(ReqwestTransport::new(build_reqwest_client())),
        TAVILY_API_BASE_URL,
        Duration::from_secs(30),
    );

    let response = backend
        .search(
            &credential,
            SearchRequest {
                queries: vec![SearchQuery {
                    q: "OpenAI official website".to_string(),
                    domains: None,
                    recency: None,
                    scope: Some("webpage".to_string()),
                }],
                response_length: SearchResponseLength::Short,
            },
        )
        .await
        .expect("authorized Tavily search should succeed");
    let first = response
        .results
        .first()
        .expect("Tavily search should return at least one result");
    assert!(!first.title.trim().is_empty());
    assert!(first.url.starts_with("https://") || first.url.starts_with("http://"));

    let filtered = backend
        .search(
            &credential,
            SearchRequest {
                queries: vec![SearchQuery {
                    q: "OpenAI official website".to_string(),
                    domains: Some(vec!["openai.com".to_string()]),
                    recency: Some(3_650),
                    scope: Some("webpage".to_string()),
                }],
                response_length: SearchResponseLength::Short,
            },
        )
        .await
        .expect("authorized Tavily filtered search should succeed");
    assert!(!filtered.results.is_empty());
    assert!(filtered.results.iter().all(|result| {
        Url::parse(&result.url)
            .ok()
            .and_then(|url| url.host_str().map(ToString::to_string))
            .is_some_and(|host| host == "openai.com" || host.ends_with(".openai.com"))
    }));

    let page = backend
        .read(
            &credential,
            ReadRequest {
                url: first.url.clone(),
            },
        )
        .await
        .expect("authorized Tavily extract should succeed");
    assert!(!page.markdown.trim().is_empty());

    let rendered = format!("{credential:?}");
    assert!(!rendered.contains(credential.expose_secret()));
    assert!(
        !rendered
            .to_ascii_lowercase()
            .contains("authorization: bearer")
    );
}
