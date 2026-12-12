use std::sync::Arc;

mod model;
mod port;
mod routes;

pub use model::*;
pub use port::*;

#[derive(Clone, Default)]
pub struct MeetingApi {
    port: Option<Arc<dyn MeetingPort>>,
}

impl MeetingApi {
    pub fn new(port: Option<Arc<dyn MeetingPort>>) -> Self {
        Self { port }
    }

    pub(crate) fn port(&self) -> Option<Arc<dyn MeetingPort>> {
        self.port.clone()
    }
}

pub(crate) use routes::routes;
