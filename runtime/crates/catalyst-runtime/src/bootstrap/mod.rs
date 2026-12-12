//! Product startup and shared service assembly.
//!
//! Host adapters consume the assembled Runtime; business services do not depend
//! on this layer to perform their normal operations.

pub mod product_runtime;

#[cfg(debug_assertions)]
pub mod private_skill_development;
pub mod private_skill_runtime;
