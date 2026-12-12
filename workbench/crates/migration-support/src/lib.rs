//! Unified migration support for SQLite databases.
//!
//! This crate provides:
//! - A [`ManagedStore`] trait for declaring schema metadata
//! - Pre-migration backup via SQLite backup API ([`backup`])
//! - A schema manifest for tracking database states ([`manifest`])
//! - Backup rotation/cleanup ([`backup::cleanup_old_backups`])
//! - Non-failing envelope helpers ([`envelope`]) for easy integration
//! - A startup escape hatch ([`escape`]) that quarantines unopenable data instead of blocking boot
//!
//! Business migration logic is **not** replaced—only wrapped with safety infrastructure.

pub mod backup;
pub mod envelope;
pub mod escape;
pub mod manifest;
pub mod quarantine;

mod types;
pub use types::*;
