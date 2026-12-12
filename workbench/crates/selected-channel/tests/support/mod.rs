#![allow(dead_code)]

use std::future::Future;

use axum::Router;
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

pub(crate) mod account_scoped;
pub(crate) mod followed_companies_search_fake;

pub struct MockServer {
    pub base_url: String,
    task: JoinHandle<()>,
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// A client for talking to [`spawn`]'s loopback server.
///
/// `reqwest::Client::new()` adopts a proxy on its own — on Windows it reads the system proxy
/// setting, and it does not honour that setting's `ProxyOverride` exclusions — so on a machine
/// with a proxy configured these tests hand `127.0.0.1:<ephemeral port>` requests to it and fail
/// intermittently, wherever the proxy happens to mishandle loopback. The production clients this
/// suite covers all opt out of proxy adoption; a test client that did not would be testing a
/// configuration that no longer ships.
pub fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .no_proxy()
        .build()
        .expect("a client with no proxy always builds")
}

pub async fn spawn<F, Fut>(factory: F) -> MockServer
where
    F: FnOnce(String) -> Fut,
    Fut: Future<Output = Router>,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base_url = format!("http://{}", listener.local_addr().unwrap());
    let router = factory(base_url.clone()).await;
    let task = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    MockServer { base_url, task }
}
