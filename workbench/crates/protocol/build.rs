use std::env;
use std::fs;
use std::path::PathBuf;

mod build_support;

fn main() {
    println!("cargo:rerun-if-env-changed=CATALYST_LOCAL_PROTOCOL_IDENTITY");
    let manifest_dir =
        PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("manifest directory"));
    let local_identity = env::var_os("CATALYST_LOCAL_PROTOCOL_IDENTITY");
    let lock_path = build_support::identity_source(&manifest_dir, local_identity.as_deref());
    println!("cargo:rerun-if-changed={}", lock_path.display());

    let bytes = fs::read(&lock_path).expect("read signed Runtime Release lock");
    let identity = if local_identity.is_some() {
        build_support::local_identity(&bytes).unwrap_or_else(|error| panic!("{error}"))
    } else {
        let target_os = env::var("CARGO_CFG_TARGET_OS").expect("Cargo target OS");
        let target_arch = env::var("CARGO_CFG_TARGET_ARCH").expect("Cargo target architecture");
        let platform = build_support::runtime_platform_for_target(&target_os, &target_arch)
            .unwrap_or_else(|error| panic!("{error}"));
        build_support::production_identity(&bytes, platform)
            .unwrap_or_else(|error| panic!("{error}"))
    };
    let package = identity.catalyst_package_version;
    let revision = identity.codex_revision;
    let protocol = identity.private_protocol_version;
    let digest = identity.protocol_schema_digest;

    let generated = format!(
        "const CATALYST_PACKAGE_VERSION: &str = {package:?};\n\
         const CODEX_REVISION: &str = {revision:?};\n\
         const PRIVATE_PROTOCOL_VERSION: u32 = {protocol};\n\
         const SCHEMA_DIGEST: &str = {digest:?};\n"
    );
    let output = PathBuf::from(env::var_os("OUT_DIR").expect("build output directory"))
        .join("protocol_identity.rs");
    fs::write(output, generated).expect("write generated protocol identity");
}
