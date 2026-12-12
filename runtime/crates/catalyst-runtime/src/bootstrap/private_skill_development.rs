//! Debug-only source bundle cache and development authorization assembly.
//! This module is excluded from release builds by the bootstrap module declaration.
use super::private_skill_runtime::runtime_error;
use crate::error::CatalystResult;
use crate::private_skills::{
    PrivateSkillReadiness, PrivateSkillReleaseConfig, PrivateSkillRuntime,
};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use catalyst_private_skills::{
    BundleReader, PrivateSkillProvider, PrivateSkillsExtension, PublishedSkillKey, ReleaseIdentity,
    SkillKeyAccess, SkillKeyFuture, skills_hidden_from_the_model,
};
use codex_skills_extension::{SkillProviderSource, catalog::SkillSourceKind};
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::Arc;

/// Build a private-Skill runtime directly from a plaintext source directory.
///
/// Dev-only. Packs the `skills/` tree (or reuses an on-disk cache) and serves
/// it through the exact same decrypt -> authorize -> materialize pipeline as
/// production: no signing, no release sequence, no auth-server round-trip.
/// Entitlements are granted locally for every packaged capability, so a
/// developer sees all of their own Skills without signing in. The bundle is
/// cached on disk (see [`pack_or_load_source_bundle`]) so that startup stays off
/// the slow packing path. Compiled out of release builds.
#[cfg(debug_assertions)]
pub fn build_private_skill_runtime_from_source(
    skills_dir: PathBuf,
    temp_root: PathBuf,
) -> CatalystResult<PrivateSkillRuntime> {
    use std::collections::BTreeSet;

    let (bundle, keys) = pack_or_load_source_bundle(&skills_dir)?;

    let capabilities: BTreeSet<String> = keys
        .iter()
        .map(|key| key.required_capability.clone())
        .collect();
    let key_access: Arc<dyn SkillKeyAccess> = Arc::new(DevelopmentKeyAccess { keys });

    let bundle = Arc::new(BundleReader::new(bundle).map_err(|_| runtime_error())?);
    let provider = Arc::new(
        PrivateSkillProvider::new(bundle, key_access)
            .hiding_from_the_model(skills_hidden_from_the_model()),
    );
    provider
        .initialize_entitlements(capabilities)
        .map_err(|_| runtime_error())?;
    let source = SkillProviderSource::new(
        SkillSourceKind::Custom("catalyst-private".to_string()),
        "catalyst-private",
        provider.clone(),
    );
    let extension = Arc::new(
        PrivateSkillsExtension::new(provider.clone(), temp_root).map_err(|_| runtime_error())?,
    );
    Ok(PrivateSkillRuntime {
        provider,
        source,
        extension,
        readiness: PrivateSkillReadiness::Ready {
            release_id: "development-source".to_string(),
            release_sequence: 1,
        },
    })
}

/// Pack the source Skills into a plaintext dev bundle, or reuse a cached one.
///
/// The bundle and its data keys are cached on disk next to the app-server binary
/// so a cache written by one process (e.g. the launcher prewarm) is reusable by
/// another (Electron's app-server). Packing the full skills/ tree takes many
/// seconds even optimized, which would blow the core-service handshake timeout if
/// it ran on Electron's startup path; the cache keeps that path fast.
///
/// The cache holds data keys in the clear. That is not a downgrade: it sits next
/// to the plaintext `skills/` tree it was packed from, in a debug build only.
#[cfg(debug_assertions)]
pub fn pack_or_load_source_bundle(
    skills_dir: &std::path::Path,
) -> CatalystResult<(Vec<u8>, Vec<catalyst_private_skills::PublishedSkillKey>)> {
    use catalyst_private_skills::DEV_COMPRESSION_LEVEL;
    use catalyst_private_skills::EncryptedPackageSet;
    use catalyst_private_skills::PackOptions;
    use catalyst_private_skills::PackRequest;
    use catalyst_private_skills::PackResult;
    use catalyst_private_skills::pack_skills_with_options;

    let cache_path = source_cache_path();
    if !source_is_stale(skills_dir, &cache_path)
        && let Some(cached) = read_source_cache(&cache_path)
    {
        return Ok(cached);
    }

    let PackResult { encrypted, .. } = pack_skills_with_options(
        PackRequest {
            source: skills_dir.to_path_buf(),
        },
        PackOptions {
            compression_level: DEV_COMPRESSION_LEVEL,
        },
    )
    .map_err(|error| {
        // Surface the real cause (e.g. a catalog.toml entry whose Skill folder is
        // missing) instead of the generic runtime error, so dev pack failures are
        // diagnosable from the launcher/app-server logs.
        eprintln!("Source Skill packing failed: {error:?}");
        runtime_error()
    })?;
    let EncryptedPackageSet { bundle, keys, .. } = encrypted;
    write_source_cache(&cache_path, &bundle, &keys);
    Ok((bundle, keys))
}

/// Pack the source Skills into the on-disk cache and return the package count.
/// The launcher calls this before starting Electron so packing happens outside
/// the startup handshake timeout.
#[cfg(debug_assertions)]
pub fn prewarm_source_cache(skills_dir: &std::path::Path) -> CatalystResult<usize> {
    let (_bundle, keys) = pack_or_load_source_bundle(skills_dir)?;
    Ok(keys.len())
}

#[cfg(debug_assertions)]
#[derive(serde::Serialize, serde::Deserialize)]
struct SourceBundleCache {
    bundle_base64: String,
    keys: Vec<catalyst_private_skills::PublishedSkillKey>,
}

/// Fixed cache location next to the app-server binary (target/debug), falling
/// back to the temp dir. The source directory is fixed across edits, so one
/// well-known file suffices — freshness is decided by mtime, not a content hash.
#[cfg(debug_assertions)]
fn source_cache_path() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(std::path::Path::to_path_buf))
        .unwrap_or_else(std::env::temp_dir)
        .join("catalyst-dev-skill-bundle.json")
}

/// The cache is stale if it is missing, or any source file *or directory* is
/// newer than it. Checking directory mtimes matters: deleting or renaming a
/// Skill leaves no newer file, but bumps the containing directory's mtime, so
/// directory checks are what let a deletion invalidate the cache.
#[cfg(debug_assertions)]
fn source_is_stale(skills_dir: &std::path::Path, cache_path: &std::path::Path) -> bool {
    let Ok(cache_mtime) = std::fs::metadata(cache_path).and_then(|meta| meta.modified()) else {
        return true;
    };
    let newer_than_cache = |path: &std::path::Path| {
        std::fs::metadata(path)
            .and_then(|meta| meta.modified())
            .map(|mtime| mtime > cache_mtime)
            .unwrap_or(true)
    };
    let mut stack = vec![skills_dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if newer_than_cache(&dir) {
            return true;
        }
        let Ok(read) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read.flatten() {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_dir() {
                stack.push(entry.path());
            } else if let Ok(mtime) = meta.modified()
                && mtime > cache_mtime
            {
                return true;
            }
        }
    }
    false
}

#[cfg(debug_assertions)]
fn read_source_cache(
    cache_path: &std::path::Path,
) -> Option<(Vec<u8>, Vec<catalyst_private_skills::PublishedSkillKey>)> {
    let raw = std::fs::read_to_string(cache_path).ok()?;
    let cache: SourceBundleCache = serde_json::from_str(&raw).ok()?;
    let bundle = URL_SAFE_NO_PAD.decode(cache.bundle_base64).ok()?;
    Some((bundle, cache.keys))
}

#[cfg(debug_assertions)]
fn write_source_cache(
    cache_path: &std::path::Path,
    bundle: &[u8],
    keys: &[catalyst_private_skills::PublishedSkillKey],
) {
    let cache = SourceBundleCache {
        bundle_base64: URL_SAFE_NO_PAD.encode(bundle),
        keys: keys.to_vec(),
    };
    let Ok(serialized) = serde_json::to_string(&cache) else {
        return;
    };
    if let Some(parent) = cache_path.parent()
        && let Err(error) = std::fs::create_dir_all(parent)
    {
        tracing::debug!(path = %parent.display(), error = ?error, "skill cache directory creation failed");
        return;
    }
    if let Err(error) = std::fs::write(cache_path, serialized) {
        tracing::debug!(path = %cache_path.display(), error = ?error, "skill cache write failed");
    }
}

#[cfg(debug_assertions)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DevelopmentAuthorizationFile {
    schema_version: u32,
    keys: Vec<PublishedSkillKey>,
}

/// Serves data keys straight out of a local key table, standing in for the
/// authorization service. Same lookup the service does — by release identity —
/// so an identity mismatch fails here exactly as it would in production.
#[cfg(debug_assertions)]
struct DevelopmentKeyAccess {
    keys: Vec<PublishedSkillKey>,
}

#[cfg(debug_assertions)]
impl SkillKeyAccess for DevelopmentKeyAccess {
    fn data_key(
        &self,
        release: ReleaseIdentity,
    ) -> SkillKeyFuture<'_, catalyst_private_skills::SkillDataKey> {
        Box::pin(async move {
            self.keys
                .iter()
                .find(|key| key.identity == release)
                .ok_or(catalyst_private_skills::PrivateSkillError::ReleaseKey(
                    "development data key unavailable",
                ))?
                .data_key()
        })
    }
}

#[cfg(debug_assertions)]
pub struct DevelopmentPrivateSkillAuthorization {
    key_access: Arc<dyn SkillKeyAccess>,
}

#[cfg(debug_assertions)]
impl DevelopmentPrivateSkillAuthorization {
    pub fn into_runtime_parts(
        self,
        release_root: Option<PathBuf>,
    ) -> (PrivateSkillReleaseConfig, Arc<dyn SkillKeyAccess>) {
        (
            PrivateSkillReleaseConfig::new(release_root),
            self.key_access,
        )
    }
}

#[cfg(debug_assertions)]
pub fn load_development_private_skill_authorization(
    path: &std::path::Path,
) -> CatalystResult<DevelopmentPrivateSkillAuthorization> {
    let file: DevelopmentAuthorizationFile =
        serde_json::from_slice(&std::fs::read(path).map_err(|_| runtime_error())?)
            .map_err(|_| runtime_error())?;
    if file.schema_version != 3 {
        return Err(runtime_error());
    }
    Ok(DevelopmentPrivateSkillAuthorization {
        key_access: Arc::new(DevelopmentKeyAccess { keys: file.keys }),
    })
}

#[cfg(all(test, debug_assertions))]
mod development_tests {
    use catalyst_private_skills::{PublishedSkillKey, ReleaseIdentity, SkillDataKey};

    use super::load_development_private_skill_authorization;

    /// Schema 3 dropped the signing trust root along with Skill Release signing;
    /// the file is now just the local key table.
    fn authorization_file(published: &PublishedSkillKey) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "schemaVersion": 3,
            "keys": [published]
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn development_authorization_serves_its_published_data_key() {
        let directory = tempfile::tempdir().unwrap();
        let identity = ReleaseIdentity::new("alpha", "1.0.0", b"ciphertext");
        let data_key = SkillDataKey::from_bytes([9_u8; 32]);
        let published = PublishedSkillKey::new(identity.clone(), "skill.alpha", &data_key).unwrap();
        let authorization_path = directory.path().join("development-authorization.json");
        std::fs::write(&authorization_path, authorization_file(&published)).unwrap();

        let authorization =
            load_development_private_skill_authorization(&authorization_path).unwrap();
        let opened = authorization.key_access.data_key(identity).await.unwrap();

        assert_eq!(opened.fingerprint(), data_key.fingerprint());
    }

    #[tokio::test]
    async fn development_authorization_refuses_a_release_it_does_not_hold() {
        let directory = tempfile::tempdir().unwrap();
        let published = PublishedSkillKey::new(
            ReleaseIdentity::new("alpha", "1.0.0", b"ciphertext"),
            "skill.alpha",
            &SkillDataKey::from_bytes([9_u8; 32]),
        )
        .unwrap();
        let authorization_path = directory.path().join("development-authorization.json");
        std::fs::write(&authorization_path, authorization_file(&published)).unwrap();

        let authorization =
            load_development_private_skill_authorization(&authorization_path).unwrap();
        // Same Skill and version, different ciphertext: a stale bundle must not
        // open with the current release's key.
        let other = ReleaseIdentity::new("alpha", "1.0.0", b"other-ciphertext");

        assert!(authorization.key_access.data_key(other).await.is_err());
    }
}
