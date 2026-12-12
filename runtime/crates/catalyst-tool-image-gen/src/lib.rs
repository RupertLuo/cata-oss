mod extension;
mod image_artifact_store;
#[cfg(test)]
mod live_tests;
mod reference_image_gateway;
pub mod seedream_client;
pub mod tool;
pub mod types;

pub use extension::CatalystImageGenerationExtension;

/// Must be neither `image_gen` (upstream reserves it: `400 Invalid Value: 'tools'`) nor
/// `image_generation` (codex's own `ToolSpec::ImageGeneration` name: core would emit the built-in
/// spec, which the Anthropic adapter cannot represent). See DEVELOPMENT.md §6.2 for the full
/// rule — the `catalyst_` prefix is what keeps both reserved sets out of reach.
pub const IMAGE_GEN_NAMESPACE: &str = "catalyst_image";
pub const IMAGEGEN_TOOL_NAME: &str = "imagegen";
pub const SEEDREAM_ENDPOINT: &str = "https://ark.cn-beijing.volces.com/api/v3/images/generations";
pub const SEEDREAM_MODEL: &str = "doubao-seedream-5-0-pro-260628";
pub const MAX_REFERENCE_IMAGES: usize = 10;
pub const MAX_REFERENCE_BYTES: usize = 30 * 1024 * 1024;
