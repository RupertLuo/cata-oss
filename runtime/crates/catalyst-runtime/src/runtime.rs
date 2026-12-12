//! Compatibility facade for existing Runtime consumers.
//!
//! New assembly code imports [`crate::bootstrap::product_runtime`]. Credential
//! coordination and Private Skill session behavior belong to their own modules.
//! Keep this module limited to explicit re-exports so the old API stays stable.

pub use crate::bootstrap::product_runtime::{
    ProductRuntime, build_product_runtime, build_product_runtime_with_auth_client,
    build_product_runtime_with_auth_client_and_document_runtime,
    build_product_runtime_with_auth_client_and_provider_catalog,
    build_product_runtime_with_auth_client_document_runtime_and_private_skills,
    build_product_runtime_with_private_skills,
};
#[cfg(debug_assertions)]
pub use crate::bootstrap::product_runtime::{
    build_product_runtime_with_development_private_skills,
    build_product_runtime_with_source_private_skills,
};
pub use crate::credential_coordination::{
    ManagedCredentialCoordinator, ensure_managed_credentials, managed_credentials_are_fresh,
    sync_managed_credentials,
};
pub use crate::private_skill_session::{ensure_private_skill_session, private_skill_arm_debug};
