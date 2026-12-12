use std::future::Future;
use std::net::{Ipv4Addr, SocketAddr};

use crate::{ApiState, build_router};

pub struct LoopbackServer {
    listener: tokio::net::TcpListener,
    router: axum::Router,
}

impl LoopbackServer {
    pub async fn bind(state: ApiState) -> std::io::Result<Self> {
        let listener = tokio::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        Ok(Self {
            listener,
            router: build_router(state),
        })
    }

    pub fn addr(&self) -> SocketAddr {
        self.listener
            .local_addr()
            .expect("bound listener has an address")
    }

    pub async fn serve_until<F>(self, shutdown: F) -> std::io::Result<()>
    where
        F: Future<Output = ()> + Send + 'static,
    {
        axum::serve(self.listener, self.router)
            .with_graceful_shutdown(shutdown)
            .await
    }
}
