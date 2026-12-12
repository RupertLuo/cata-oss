//! Re-exports from [`catalyst_package_catalog`].
//!
//! The canonical definitions live in the standalone `catalyst-package-catalog`
//! crate (no SQLite dependency). This module re-exports them so existing
//! consumers that import via `catalyst_desktop_core::domain::capabilities::*`
//! continue to work without change.

pub use catalyst_package_catalog::{
    PackageCatalog, PackageCatalogError, PackageDescriptor, PackageExposure, PackageKind,
};
