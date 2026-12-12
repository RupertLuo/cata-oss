use std::fs;
use std::path::Path;
use std::path::PathBuf;
use std::time::SystemTime;
use std::time::UNIX_EPOCH;

use anyhow::Context;
use anyhow::Result;
use catalyst_app_server_protocol::CATALYST_METHODS;
use catalyst_app_server_protocol::PRIVATE_PROTOCOL_VERSION;
use catalyst_app_server_protocol::export::CatalystExportKind;
use codex_app_server_protocol::client_request_methods;
use serde::Serialize;
use sha2::Digest;
use sha2::Sha256;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExportKind {
    TypeScript,
    JsonSchema,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CombinedManifest {
    codex_revision: &'static str,
    catalyst_package_version: &'static str,
    private_protocol_version: u32,
    native_methods: Vec<String>,
    catalyst_methods: Vec<String>,
    schema_digest: String,
}

pub fn export_all(destination: &Path, kind: ExportKind) -> Result<()> {
    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .with_context(|| format!("create schema parent {}", parent.display()))?;
    let name = destination
        .file_name()
        .context("schema output path must name a directory")?
        .to_string_lossy();
    let suffix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .context("system clock predates Unix epoch")?
        .as_nanos();
    let temporary = parent.join(format!(".{name}.tmp-{}-{suffix}", std::process::id()));
    let backup = parent.join(format!(".{name}.backup-{}-{suffix}", std::process::id()));

    fs::create_dir(&temporary)
        .with_context(|| format!("create temporary schema tree {}", temporary.display()))?;
    if let Err(error) = generate_tree(&temporary, kind) {
        let _ = fs::remove_dir_all(&temporary);
        return Err(error);
    }

    let had_destination = destination.exists();
    if had_destination {
        fs::rename(destination, &backup).with_context(|| {
            format!(
                "move existing schema tree {} to backup",
                destination.display()
            )
        })?;
    }
    if let Err(error) = fs::rename(&temporary, destination) {
        if had_destination {
            let _ = fs::rename(&backup, destination);
        }
        let _ = fs::remove_dir_all(&temporary);
        return Err(error)
            .with_context(|| format!("publish schema tree to {}", destination.display()));
    }
    if had_destination {
        fs::remove_dir_all(&backup)
            .with_context(|| format!("remove schema backup {}", backup.display()))?;
    }
    Ok(())
}

fn generate_tree(root: &Path, kind: ExportKind) -> Result<()> {
    let native = root.join("native");
    match kind {
        ExportKind::TypeScript => {
            codex_app_server_protocol::generate_ts(&native, None)?;
            catalyst_app_server_protocol::export::export(root, CatalystExportKind::TypeScript)?;
        }
        ExportKind::JsonSchema => {
            codex_app_server_protocol::generate_json(&native)?;
            catalyst_app_server_protocol::export::export(root, CatalystExportKind::JsonSchema)?;
        }
    }

    let mut native_methods = client_request_methods();
    native_methods.sort_unstable();
    let mut catalyst_methods = CATALYST_METHODS
        .iter()
        .map(|method| (*method).to_string())
        .collect::<Vec<_>>();
    catalyst_methods.sort_unstable();
    let schema_digest = protocol_schema_digest(&native_methods, &catalyst_methods);
    let manifest = CombinedManifest {
        codex_revision: env!("CATALYST_CODEX_REVISION"),
        catalyst_package_version: env!("CARGO_PKG_VERSION"),
        private_protocol_version: PRIVATE_PROTOCOL_VERSION,
        native_methods,
        catalyst_methods,
        schema_digest,
    };
    write_json(root.join("manifest.json"), &manifest)
}

pub(crate) fn current_protocol_schema_digest() -> String {
    let mut native_methods = client_request_methods();
    native_methods.sort_unstable();
    let mut catalyst_methods = CATALYST_METHODS
        .iter()
        .map(|method| (*method).to_string())
        .collect::<Vec<_>>();
    catalyst_methods.sort_unstable();
    protocol_schema_digest(&native_methods, &catalyst_methods)
}

fn protocol_schema_digest(native_methods: &[String], catalyst_methods: &[String]) -> String {
    let identity = serde_json::json!({
        "codexRevision": env!("CATALYST_CODEX_REVISION"),
        "catalystPackageVersion": env!("CARGO_PKG_VERSION"),
        "privateProtocolVersion": PRIVATE_PROTOCOL_VERSION,
        "nativeMethods": native_methods,
        "catalystMethods": catalyst_methods,
    });
    let bytes = serde_json::to_vec(&identity).expect("static protocol identity is serializable");
    format!("{:x}", Sha256::digest(bytes))
}

fn write_json(path: PathBuf, value: &impl Serialize) -> Result<()> {
    let mut contents = serde_json::to_vec_pretty(value).context("serialize schema manifest")?;
    contents.push(b'\n');
    fs::write(&path, contents).with_context(|| format!("write manifest {}", path.display()))
}
