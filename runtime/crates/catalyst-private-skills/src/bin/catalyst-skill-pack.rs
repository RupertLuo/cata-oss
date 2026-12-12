use std::error::Error;
use std::fs;
use std::io::Write;
use std::path::Path;
use std::path::PathBuf;

use catalyst_private_skills::BUNDLE_FORMAT_VERSION;
use catalyst_private_skills::PackRequest;
use catalyst_private_skills::PublishedSkillKey;
use catalyst_private_skills::SkillReleaseManifest;
use catalyst_private_skills::pack_skill_release;
use catalyst_private_skills::pack_skills;
use catalyst_private_skills::parse_bundle;
use clap::Parser;
use clap::Subcommand;
use semver::Version;
use sha2::Digest;
use sha2::Sha256;

#[derive(Parser)]
#[command(
    name = "catalyst-skill-pack",
    about = "Pack and inspect Catalyst private Skill bundles",
    disable_help_subcommand = true
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Pack {
        #[arg(long)]
        source: PathBuf,
        #[arg(long)]
        bundle_out: PathBuf,
        /// Data keys for the packed releases. Secret material: publish it to the
        /// authorization service and delete it; never upload it as an asset.
        #[arg(long)]
        keys_out: PathBuf,
    },
    PackRelease {
        #[arg(long)]
        source: PathBuf,
        #[arg(long)]
        bundle_out: PathBuf,
        /// See `pack --keys-out`.
        #[arg(long)]
        keys_out: PathBuf,
        #[arg(long)]
        manifest_out: PathBuf,
        #[arg(long)]
        release_id: String,
        #[arg(long)]
        release_sequence: u64,
        #[arg(long)]
        created_at: String,
        #[arg(long)]
        minimum_app_server_version: String,
        #[arg(long)]
        maximum_app_server_version: String,
        #[arg(long)]
        minimum_private_protocol_version: u32,
        #[arg(long)]
        maximum_private_protocol_version: u32,
    },
    Inspect {
        #[arg(long)]
        bundle: PathBuf,
        #[arg(long)]
        metadata_only: bool,
    },
}

fn main() -> Result<(), Box<dyn Error>> {
    match Cli::parse().command {
        Command::Pack {
            source,
            bundle_out,
            keys_out,
        } => {
            let result = pack_skills(PackRequest { source })?;
            ensure_parent(&bundle_out)?;
            ensure_parent(&keys_out)?;
            fs::write(&bundle_out, &result.encrypted.bundle)?;
            write_keys(&keys_out, &result.encrypted.keys)?;
            println!(
                "packed {} encrypted packages",
                result.encrypted.catalog.len()
            );
        }
        Command::PackRelease {
            source,
            bundle_out,
            keys_out,
            manifest_out,
            release_id,
            release_sequence,
            created_at,
            minimum_app_server_version,
            maximum_app_server_version,
            minimum_private_protocol_version,
            maximum_private_protocol_version,
        } => {
            validate_release_metadata(
                &release_id,
                &created_at,
                &minimum_app_server_version,
                &maximum_app_server_version,
                minimum_private_protocol_version,
                maximum_private_protocol_version,
            )?;
            let result = pack_skill_release(PackRequest { source }, release_sequence)?;
            let bundle = &result.encrypted.bundle;
            let manifest = SkillReleaseManifest {
                schema_version: 2,
                release_id,
                release_sequence,
                created_at,
                bundle_format_version: BUNDLE_FORMAT_VERSION,
                bundle_length: u64::try_from(bundle.len())?,
                bundle_sha256: hex::encode(Sha256::digest(bundle)),
                package_count: result.encrypted.catalog.len(),
                minimum_app_server_version,
                maximum_app_server_version,
                minimum_private_protocol_version,
                maximum_private_protocol_version,
            };
            let mut manifest_bytes = serde_json::to_vec_pretty(&manifest)?;
            manifest_bytes.push(b'\n');

            ensure_parent(&bundle_out)?;
            ensure_parent(&keys_out)?;
            ensure_parent(&manifest_out)?;
            fs::write(&bundle_out, bundle)?;
            write_keys(&keys_out, &result.encrypted.keys)?;
            fs::write(&manifest_out, manifest_bytes)?;
            println!(
                "packed Skill Release {} sequence {} with {} encrypted packages",
                manifest.release_id, manifest.release_sequence, manifest.package_count
            );
        }
        Command::Inspect {
            bundle,
            metadata_only,
        } => {
            let bytes = fs::read(bundle)?;
            let parsed = parse_bundle(&bytes)?;
            if metadata_only {
                let metadata = parsed
                    .entries()
                    .iter()
                    .map(|entry| {
                        serde_json::json!({
                            "skill_id": entry.skill_id,
                            "version": entry.version,
                        })
                    })
                    .collect::<Vec<_>>();
                println!("{}", serde_json::to_string_pretty(&metadata)?);
            } else {
                println!("{}", serde_json::to_string_pretty(parsed.entries())?);
            }
        }
    }
    Ok(())
}

fn validate_release_metadata(
    release_id: &str,
    created_at: &str,
    minimum_app_server_version: &str,
    maximum_app_server_version: &str,
    minimum_private_protocol_version: u32,
    maximum_private_protocol_version: u32,
) -> Result<(), Box<dyn Error>> {
    if release_id.trim().is_empty() || created_at.trim().is_empty() {
        return Err("release ID and creation timestamp must not be empty".into());
    }
    let minimum = Version::parse(minimum_app_server_version)?;
    let maximum = Version::parse(maximum_app_server_version)?;
    if minimum > maximum || minimum_private_protocol_version > maximum_private_protocol_version {
        return Err("invalid Skill Release compatibility range".into());
    }
    Ok(())
}

/// Write the data keys for the packed releases.
///
/// This is the one file in the pipeline that holds usable key material, so it is
/// created owner-only and never reuses an existing file: a pre-existing path
/// could be a symlink, and a wider mode would leave the keys readable by other
/// accounts on a shared build host.
fn write_keys(path: &Path, keys: &[PublishedSkillKey]) -> Result<(), Box<dyn Error>> {
    if fs::symlink_metadata(path).is_ok() {
        fs::remove_file(path)?;
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    let mut bytes = serde_json::to_vec_pretty(keys)?;
    bytes.push(b'\n');
    file.write_all(&bytes)?;
    Ok(())
}

fn ensure_parent(path: &Path) -> std::io::Result<()> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }
    Ok(())
}
