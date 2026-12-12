// Boundary: strict local API contracts and routes for PPT Pro. Runtime policy remains owned by
// core-service and cannot be selected by renderer requests.

mod chat_routes;
mod model;
mod routes;

pub use model::*;
pub(crate) use routes::{CachedPptProResponse, ppt_pro_routes};
