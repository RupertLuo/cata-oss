use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::fs;
use std::ops::Deref;
use std::path::Path;
use std::path::PathBuf;

use catalyst_package_catalog::{PackageDescriptor, PackageKind};
use rand_core::OsRng;
use zeroize::Zeroizing;

use crate::BundleEntry;
use crate::BundlePackageKind;
use crate::PackageCatalogFile;
use crate::PrivateSkillError;
use crate::PrivateSkillManifest;
use crate::PublicSkillMetadata;
use crate::PublishedSkillKey;
use crate::ReleaseIdentity;
use crate::build_skill_archive;
use crate::bundle_format::encode_bundle;
use crate::encrypt_skill;
use crate::release_scoped_version;
use crate::skill_payload_aad;

pub struct PackRequest {
    pub source: PathBuf,
}

#[derive(Clone, Debug)]
pub struct EncryptedPackageSet {
    pub catalog: Vec<BundleEntry>,
    pub releases: Vec<ReleaseIdentity>,
    pub bundle: Vec<u8>,
    /// Data keys for every packed release, to be published to the authorization
    /// service. Secret material — see [`PublishedSkillKey`].
    pub keys: Vec<PublishedSkillKey>,
}

#[derive(Clone, Debug)]
pub struct PackResult {
    pub encrypted: EncryptedPackageSet,
}

impl Deref for PackResult {
    type Target = EncryptedPackageSet;

    fn deref(&self) -> &Self::Target {
        &self.encrypted
    }
}

/// Tuning knobs for packing that do not affect the packed identity, only its
/// encoding cost. Defaults to the release-quality settings.
#[derive(Clone, Copy, Debug)]
pub struct PackOptions {
    pub compression_level: i32,
}

impl Default for PackOptions {
    fn default() -> Self {
        Self {
            compression_level: crate::RELEASE_COMPRESSION_LEVEL,
        }
    }
}

pub fn pack_skills(request: PackRequest) -> Result<PackResult, PrivateSkillError> {
    pack_packages(request, None, PackOptions::default())
}

pub fn pack_skills_with_options(
    request: PackRequest,
    options: PackOptions,
) -> Result<PackResult, PrivateSkillError> {
    pack_packages(request, None, options)
}

pub fn pack_skill_release(
    request: PackRequest,
    release_sequence: u64,
) -> Result<PackResult, PrivateSkillError> {
    if release_sequence == 0 {
        return Err(PrivateSkillError::Manifest(
            "release sequence must be greater than zero".to_string(),
        ));
    }
    pack_packages(request, Some(release_sequence), PackOptions::default())
}

fn pack_packages(
    request: PackRequest,
    release_sequence: Option<u64>,
    options: PackOptions,
) -> Result<PackResult, PrivateSkillError> {
    let mut sources = load_package_sources(&request.source)?;
    sources.sort_by(|left, right| left.identity().cmp(&right.identity()));

    let mut skill_ids = BTreeSet::new();
    for source in &sources {
        if !skill_ids.insert(source.id()) {
            return Err(PrivateSkillError::Manifest(format!(
                "duplicate Skill ID `{}`",
                source.id()
            )));
        }
    }
    validate_dependency_graph(&sources)?;

    let mut payload_bytes = Vec::new();
    let mut catalog = Vec::with_capacity(sources.len());
    let mut releases = Vec::with_capacity(sources.len());
    let mut keys = Vec::with_capacity(sources.len());
    let mut rng = OsRng;
    for source in sources {
        let (archive, public, package_kind, skill_id, version, required_capability, dependencies) = {
            let SourcePackage {
                root,
                public,
                body,
                mut manifest,
                kind,
            } = source;
            if let Some(sequence) = release_sequence {
                manifest.version = release_scoped_version(&manifest.version, sequence)?;
            }
            let archive =
                build_skill_archive(&root, body.as_str(), &manifest, options.compression_level)?;
            let dependencies = manifest.dependencies.clone();
            (
                archive,
                public,
                kind,
                manifest.skill_id,
                manifest.version,
                manifest.required_capability,
                dependencies,
            )
        };
        let archive = Zeroizing::new(archive);
        let aad = skill_payload_aad(
            package_kind,
            &public,
            &skill_id,
            &version,
            &required_capability,
            &dependencies,
        )?;
        let encrypted = encrypt_skill(&archive, &aad, &mut rng)?;
        let identity = ReleaseIdentity::new(&skill_id, &version, &encrypted.payload.ciphertext);
        let published =
            PublishedSkillKey::new(identity.clone(), &required_capability, &encrypted.key)?;
        let offset = u64::try_from(payload_bytes.len())
            .map_err(|_| PrivateSkillError::Bundle("bundle payload is too large".to_string()))?;
        let length = u64::try_from(encrypted.payload.ciphertext.len())
            .map_err(|_| PrivateSkillError::Bundle("encrypted payload is too large".to_string()))?;
        payload_bytes.extend_from_slice(&encrypted.payload.ciphertext);
        catalog.push(BundleEntry {
            package_kind,
            public,
            skill_id,
            version,
            required_capability,
            dependencies,
            offset,
            length,
            nonce: encrypted.payload.nonce,
            ciphertext_sha256: identity.ciphertext_sha256.clone(),
        });
        releases.push(identity);
        keys.push(published);
    }
    let bundle = encode_bundle(&catalog, &payload_bytes)?;
    Ok(PackResult {
        encrypted: EncryptedPackageSet {
            catalog,
            releases,
            bundle,
            keys,
        },
    })
}

struct SourcePackage {
    root: PathBuf,
    public: PublicSkillMetadata,
    body: Zeroizing<String>,
    manifest: PrivateSkillManifest,
    kind: BundlePackageKind,
}

impl SourcePackage {
    fn id(&self) -> &str {
        &self.manifest.skill_id
    }

    fn version(&self) -> &str {
        &self.manifest.version
    }

    fn identity(&self) -> (&str, &str) {
        (self.id(), self.version())
    }
}

fn validate_dependency_graph(sources: &[SourcePackage]) -> Result<(), PrivateSkillError> {
    let skills = sources
        .iter()
        .map(|source| {
            (
                source.manifest.skill_id.as_str(),
                &source.manifest.dependencies,
            )
        })
        .collect::<BTreeMap<_, _>>();

    for (skill_id, dependencies) in &skills {
        for dependency in *dependencies {
            if !skills.contains_key(dependency.as_str()) {
                return Err(PrivateSkillError::Manifest(format!(
                    "Skill `{skill_id}` dependency `{dependency}` is missing"
                )));
            }
        }
    }

    reject_dependency_cycles(&skills)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum DependencyColor {
    Unvisited,
    Visiting,
    Visited,
}

fn reject_dependency_cycles(
    skills: &BTreeMap<&str, &BTreeSet<String>>,
) -> Result<(), PrivateSkillError> {
    struct VisitFrame<'a> {
        skill_id: &'a str,
        dependencies: std::collections::btree_set::Iter<'a, String>,
    }

    let mut colors = skills
        .keys()
        .map(|skill_id| (*skill_id, DependencyColor::Unvisited))
        .collect::<BTreeMap<_, _>>();
    let mut stack = Vec::<VisitFrame<'_>>::new();
    for root_skill_id in skills.keys().copied() {
        if colors.get(root_skill_id) != Some(&DependencyColor::Unvisited) {
            continue;
        }
        colors.insert(root_skill_id, DependencyColor::Visiting);
        stack.push(VisitFrame {
            skill_id: root_skill_id,
            dependencies: skills
                .get(root_skill_id)
                .expect("dependency graph node must exist")
                .iter(),
        });

        while !stack.is_empty() {
            let dependency = stack
                .last_mut()
                .and_then(|frame| frame.dependencies.next())
                .map(String::as_str);
            let Some(dependency) = dependency else {
                let completed = stack.pop().expect("DFS stack must not be empty");
                colors.insert(completed.skill_id, DependencyColor::Visited);
                continue;
            };

            match colors
                .get(dependency)
                .copied()
                .expect("dependency graph node must exist")
            {
                DependencyColor::Visited => {}
                DependencyColor::Unvisited => {
                    colors.insert(dependency, DependencyColor::Visiting);
                    stack.push(VisitFrame {
                        skill_id: dependency,
                        dependencies: skills
                            .get(dependency)
                            .expect("dependency graph node must exist")
                            .iter(),
                    });
                }
                DependencyColor::Visiting => {
                    let cycle_start = stack
                        .iter()
                        .position(|frame| frame.skill_id == dependency)
                        .expect("visiting Skill must be present in DFS stack");
                    let mut cycle = stack[cycle_start..]
                        .iter()
                        .map(|frame| frame.skill_id)
                        .collect::<Vec<_>>();
                    cycle.push(dependency);
                    return Err(PrivateSkillError::Manifest(format!(
                        "Skill dependency cycle: {}",
                        cycle.join(" -> ")
                    )));
                }
            }
        }
    }
    Ok(())
}

fn load_package_sources(source_root: &Path) -> Result<Vec<SourcePackage>, PrivateSkillError> {
    let catalog_path = source_root.join("catalog.toml");
    if !catalog_path.is_file() {
        return load_uncataloged_sources(source_root);
    }
    let contents = fs::read_to_string(&catalog_path).map_err(|source| {
        PrivateSkillError::io("read package catalog", catalog_path.clone(), source)
    })?;
    let catalog = PackageCatalogFile::load(source_root, &contents)?;
    catalog
        .iter()
        .map(|package| load_private_package(source_root.join(&package.path), package))
        .collect()
}

fn load_private_package(
    root: PathBuf,
    package: &PackageDescriptor,
) -> Result<SourcePackage, PrivateSkillError> {
    match package.kind {
        PackageKind::Skill | PackageKind::InternalSkill => {
            let (public, body) = read_skill_document(&root)?;
            if public.name != package.id {
                return Err(PrivateSkillError::Manifest(format!(
                    "public name `{}` must match package ID `{}`",
                    public.name, package.id
                )));
            }
            let manifest = PrivateSkillManifest::load(&root)?;
            if manifest.skill_id != package.id {
                return Err(PrivateSkillError::Manifest(format!(
                    "private Skill ID `{}` must match package ID `{}`",
                    manifest.skill_id, package.id
                )));
            }
            let kind = match package.kind {
                PackageKind::Skill => BundlePackageKind::Skill,
                PackageKind::InternalSkill => BundlePackageKind::InternalSkill,
            };
            Ok(SourcePackage {
                root,
                public,
                body: Zeroizing::new(body),
                manifest,
                kind,
            })
        }
    }
}

fn read_skill_document(root: &Path) -> Result<(PublicSkillMetadata, String), PrivateSkillError> {
    let skill_md_path = root.join("SKILL.md");
    let skill_md = Zeroizing::new(fs::read_to_string(&skill_md_path).map_err(|source| {
        PrivateSkillError::io("read private package source", skill_md_path, source)
    })?);
    PublicSkillMetadata::parse(skill_md.as_str())
}

/// Pack every Skill directory under `source_root` when the tree carries no
/// `catalog.toml`. Used by tests and ad-hoc source trees; the shipped tree
/// always has a catalog and takes the descriptor-driven path above.
fn load_uncataloged_sources(source_root: &Path) -> Result<Vec<SourcePackage>, PrivateSkillError> {
    let mut directories = Vec::new();
    for entry in fs::read_dir(source_root).map_err(|source| {
        PrivateSkillError::io(
            "read private Skills source directory",
            source_root.to_path_buf(),
            source,
        )
    })? {
        let entry = entry.map_err(|source| {
            PrivateSkillError::io(
                "read private Skills source entry",
                source_root.to_path_buf(),
                source,
            )
        })?;
        let metadata = fs::symlink_metadata(entry.path()).map_err(|source| {
            PrivateSkillError::io("inspect private Skill source", entry.path(), source)
        })?;
        if metadata.file_type().is_symlink() {
            return Err(PrivateSkillError::InvalidPath {
                path: entry.file_name().to_string_lossy().into_owned(),
                reason: "symbolic links are not allowed",
            });
        }
        if metadata.is_dir() {
            directories.push(entry.path());
        }
    }
    directories.sort();

    let mut sources = Vec::with_capacity(directories.len());
    for root in directories {
        let (public, body) = read_skill_document(&root)?;
        let manifest = PrivateSkillManifest::load(&root)?;
        if public.name != manifest.skill_id {
            return Err(PrivateSkillError::Manifest(format!(
                "public name `{}` must match Skill ID `{}`",
                public.name, manifest.skill_id
            )));
        }
        sources.push(SourcePackage {
            root,
            public,
            body: Zeroizing::new(body),
            manifest,
            kind: BundlePackageKind::Skill,
        });
    }
    Ok(sources)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_a_deep_acyclic_dependency_chain_without_call_stack_growth() {
        const SKILL_COUNT: usize = 50_000;

        let skill_ids = (0..SKILL_COUNT)
            .map(|index| format!("skill-{index:05}"))
            .collect::<Vec<_>>();
        let dependency_sets = (0..SKILL_COUNT)
            .map(|index| {
                skill_ids
                    .get(index + 1)
                    .cloned()
                    .into_iter()
                    .collect::<BTreeSet<_>>()
            })
            .collect::<Vec<_>>();
        let skills = skill_ids
            .iter()
            .zip(&dependency_sets)
            .map(|(skill_id, dependencies)| (skill_id.as_str(), dependencies))
            .collect::<BTreeMap<_, _>>();

        reject_dependency_cycles(&skills).unwrap();
    }
}
