//! Signed Catalyst Runtime and private Skill Release installation.

mod desktop_component_install;
mod desktop_components;
mod dev_update;
mod installer;
mod manifest;
mod production_stage;

pub use desktop_component_install::{
    DesktopRuntimeInstallError, DesktopRuntimeInstallRequest, DesktopRuntimeProgress,
    DesktopRuntimeResolution, install_desktop_runtime_with_progress,
};
pub use desktop_components::{
    DesktopComponentName, DesktopRuntimeComponent, DesktopRuntimeLock, DesktopRuntimeLockError,
    DesktopRuntimePlatform, DesktopRuntimeSelection, desktop_component_set_id,
    desktop_component_set_id_v2, load_desktop_runtime_lock,
};
pub use dev_update::{
    DevPreparedRuntime, DevUpdateError, DevUpdateProgress, DevUpdateRequest, prepare_dev_runtime,
    resolve_active_dev_runtime, validate_dev_trust_locks,
};
pub use installer::{
    PreparedRuntime, ReleaseInstallError, prepare_runtime, read_bounded_regular_nofollow,
};
pub use manifest::{
    AssetLock, RuntimePlatform, RuntimePlatformAssets, RuntimeReleaseLock, SkillReleaseLock,
};
pub use production_stage::{
    ProductionStage, ProductionStageError, ProductionStageManifest, ProductionStageProgress,
    ProductionStageRequest, stage_production_runtime, stage_production_runtime_with_progress,
};
