//! Installation of the public Skills that ship with the Runtime.
//! Boundary: Runtime-owned installation lifecycle for shipped public Skill assets.
//!
//! Public Skills are ordinary, unencrypted Skill directories. They ride along with the Runtime as
//! an asset rather than being compiled into the App Server: they are tens of megabytes, mostly
//! media, and embedding them would put that in every binary and make editing one a reason to cut a
//! new Runtime.
//!
//! They install into `$CODEX_HOME/skills/`, which the loader already scans as a user-scope root, so
//! discovery needs no wiring of its own. That directory is not exclusively ours, so this installs
//! by name and records what it wrote: a Skill that is dropped from the product must disappear on
//! the next launch, without touching anything else that lives there.

use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::Path;
use std::path::PathBuf;

mod development_sync;

const MANIFEST_FILENAME: &str = ".catalyst-public-skills.json";
const RETIRED_MANIFEST_FILENAME: &str = ".catalyst-retired-skills.json";
const VERSION_STAMP_FILENAME: &str = ".catalyst-public-skills-version";
const SKILLS_DIR_NAME: &str = "skills";

#[derive(Debug)]
pub struct PublicSkillInstallError {
    action: &'static str,
    source: io::Error,
}

impl std::fmt::Display for PublicSkillInstallError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "failed to {}: {}", self.action, self.source)
    }
}

impl std::error::Error for PublicSkillInstallError {}

fn failed(action: &'static str) -> impl FnOnce(io::Error) -> PublicSkillInstallError {
    move |source| PublicSkillInstallError { action, source }
}

/// The directory holding the public Skill sources.
///
/// In a packaged build this is `<release root>/public-skills`, a sibling of `bin/`, mirroring the
/// managed document runtime.
///
/// A development build has no Runtime asset — the App Server runs straight out of `target/` — so
/// the packaged path resolves to a directory that does not exist and every public Skill silently
/// disappears. The dev private-Skill source is the repository's own `skills/` tree, and the public
/// tree is its sibling, so pointing at one locates the other with no extra configuration.
pub fn public_skills_source(current_exe: &Path) -> Option<PathBuf> {
    for env_key in ["CATALYST_BUILTIN_SKILLS_DIR", "CATALYST_PRIVATE_SKILLS_SOURCE"] {
        if let Some(private_source) = std::env::var_os(env_key) {
            let sibling = Path::new(&private_source)
                .parent()
                .map(|repository| repository.join("public-skills"));
            if let Some(sibling) = sibling.filter(|path| path.is_dir()) {
                return Some(sibling);
            }
        }
    }
    if let Some(packaged) = current_exe
        .parent()
        .and_then(Path::parent)
        .map(|release_root| release_root.join("public-skills"))
        .filter(|path| path.is_dir())
    {
        return Some(packaged);
    }
    let repo_public = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("public-skills");
    repo_public.is_dir().then_some(repo_public)
}

/// Install every public Skill in `source` into `$CODEX_HOME/skills`, and remove the ones this
/// installer previously wrote that are no longer shipped.
///
/// When the installed version stamp already matches `runtime_version`, the entire copy is skipped
/// (saving ~1-3 s of file I/O on every warm startup). The stamp is a separate file so that old
/// Runtime binaries that do not write it simply re-install unconditionally — safe fallback.
///
/// Returns the installed Skill names. A missing or empty `source` is not an error — a development
/// build without the Runtime asset simply has no public Skills.
pub fn install_public_skills(
    codex_home: &Path,
    source: &Path,
    runtime_version: &str,
) -> Result<Vec<String>, PublicSkillInstallError> {
    install(codex_home, source, InstallSource::Release(runtime_version))
}

/// Refresh mutable development assets even when the package version is unchanged.
pub fn refresh_development_public_skills(
    codex_home: &Path,
    source: &Path,
) -> Result<Vec<String>, PublicSkillInstallError> {
    install(codex_home, source, InstallSource::Development)
}

enum InstallSource<'a> {
    Release(&'a str),
    Development,
}

fn install(
    codex_home: &Path,
    source: &Path,
    mode: InstallSource<'_>,
) -> Result<Vec<String>, PublicSkillInstallError> {
    let destination_root = codex_home.join(SKILLS_DIR_NAME);
    let shipped = read_shipped_names(source)?;
    let previously_installed = read_manifest(&destination_root);

    // Fast path: version unchanged and no retired Skills to clean up — skip all I/O.
    if let InstallSource::Release(runtime_version) = mode
        && previously_installed == shipped
        && version_stamp_matches(&destination_root, runtime_version)
    {
        return Ok(shipped.into_iter().collect());
    }

    // Remove first: a Skill that was renamed must not leave its old copy behind, and a stale copy
    // would still be loaded because the loader scans the directory, not this manifest.
    for name in previously_installed.difference(&shipped) {
        let stale = destination_root.join(name);
        if stale.is_dir() {
            fs::remove_dir_all(&stale).map_err(failed("remove a retired public Skill"))?;
        }
    }

    if shipped.is_empty() {
        if !previously_installed.is_empty() {
            write_manifest(&destination_root, &shipped)?;
        }
        finish_install(&destination_root, mode);
        return Ok(Vec::new());
    }

    fs::create_dir_all(&destination_root).map_err(failed("create the skills directory"))?;
    for name in &shipped {
        let destination = destination_root.join(name);
        if matches!(mode, InstallSource::Development) {
            development_sync::sync_tree(&source.join(name), &destination)
                .map_err(failed("refresh a development public Skill"))?;
            continue;
        }
        // Replaced wholesale rather than merged: a file deleted from the Skill must not survive in
        // an installation that already had it.
        if destination.exists() {
            fs::remove_dir_all(&destination)
                .map_err(failed("remove a previous public Skill copy"))?;
        }
        copy_tree(&source.join(name), &destination)?;
    }
    write_manifest(&destination_root, &shipped)?;
    finish_install(&destination_root, mode);
    Ok(shipped.into_iter().collect())
}

fn finish_install(destination_root: &Path, mode: InstallSource<'_>) {
    match mode {
        InstallSource::Release(version) => write_version_stamp(destination_root, version),
        InstallSource::Development => {
            // A later release launch must not mistake the mutable copy for release assets.
            let _ = fs::remove_file(destination_root.join(VERSION_STAMP_FILENAME));
        }
    }
}

fn version_stamp_matches(destination_root: &Path, runtime_version: &str) -> bool {
    fs::read_to_string(destination_root.join(VERSION_STAMP_FILENAME))
        .map(|stamp| stamp.trim() == runtime_version)
        .unwrap_or(false)
}

fn write_version_stamp(destination_root: &Path, runtime_version: &str) {
    // Best effort: a missing stamp just means next startup re-installs.
    let _ = fs::write(
        destination_root.join(VERSION_STAMP_FILENAME),
        format!("{runtime_version}\n"),
    );
}

/// Skill directories in `source`, by name. A directory is a Skill when it holds a `SKILL.md`.
fn read_shipped_names(source: &Path) -> Result<BTreeSet<String>, PublicSkillInstallError> {
    if !source.is_dir() {
        return Ok(BTreeSet::new());
    }
    let retired = read_retired_names(source)?;
    let mut names = BTreeSet::new();
    for entry in fs::read_dir(source).map_err(failed("read the public Skill source"))? {
        let entry = entry.map_err(failed("read the public Skill source"))?;
        if !entry.path().is_dir() || !entry.path().join("SKILL.md").is_file() {
            continue;
        }
        // Skipped rather than rejected: the name becomes a path segment under CODEX_HOME, and a
        // traversal or reserved name is a packaging bug, not something to act on.
        match entry.file_name().to_str() {
            Some(name) if is_plain_directory_name(name) && !retired.contains(name) => {
                names.insert(name.to_string());
            }
            _ => continue,
        }
    }
    Ok(names)
}

fn read_retired_names(source: &Path) -> Result<BTreeSet<String>, PublicSkillInstallError> {
    let path = source.join(RETIRED_MANIFEST_FILENAME);
    let contents = match fs::read_to_string(path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(BTreeSet::new()),
        Err(error) => return Err(failed("read the retired public Skill manifest")(error)),
    };
    let names = serde_json::from_str::<Vec<String>>(&contents).map_err(|error| {
        PublicSkillInstallError {
            action: "decode the retired public Skill manifest",
            source: io::Error::new(io::ErrorKind::InvalidData, error),
        }
    })?;
    names
        .into_iter()
        .map(|name| {
            is_plain_directory_name(&name)
                .then_some(name)
                .ok_or_else(|| PublicSkillInstallError {
                    action: "validate a retired public Skill name",
                    source: io::Error::new(io::ErrorKind::InvalidData, "invalid Skill name"),
                })
        })
        .collect()
}

fn is_plain_directory_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.starts_with('.')
        && !name.contains('/')
        && !name.contains('\\')
}

fn read_manifest(destination_root: &Path) -> BTreeSet<String> {
    let path = destination_root.join(MANIFEST_FILENAME);
    let Ok(contents) = fs::read_to_string(&path) else {
        return BTreeSet::new();
    };
    serde_json::from_str::<Vec<String>>(&contents)
        .map(|names| {
            names
                .into_iter()
                .filter(|n| is_plain_directory_name(n))
                .collect()
        })
        .unwrap_or_default()
}

fn write_manifest(
    destination_root: &Path,
    names: &BTreeSet<String>,
) -> Result<(), PublicSkillInstallError> {
    fs::create_dir_all(destination_root).map_err(failed("create the skills directory"))?;
    let names = names.iter().cloned().collect::<Vec<_>>();
    let mut bytes = serde_json::to_vec_pretty(&names).map_err(|error| PublicSkillInstallError {
        action: "encode the public Skill manifest",
        source: io::Error::other(error),
    })?;
    bytes.push(b'\n');
    fs::write(destination_root.join(MANIFEST_FILENAME), bytes)
        .map_err(failed("write the public Skill manifest"))
}

fn copy_tree(source: &Path, destination: &Path) -> Result<(), PublicSkillInstallError> {
    fs::create_dir_all(destination).map_err(failed("create a public Skill directory"))?;
    for entry in fs::read_dir(source).map_err(failed("read a public Skill directory"))? {
        let entry = entry.map_err(failed("read a public Skill directory"))?;
        let file_type = entry
            .file_type()
            .map_err(failed("inspect a public Skill entry"))?;
        let target = destination.join(entry.file_name());
        if file_type.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if file_type.is_file() {
            fs::copy(entry.path(), &target).map_err(failed("copy a public Skill file"))?;
        }
        // Symlinks are skipped: the Runtime asset is built from a plain tree, so one here would
        // mean the asset was tampered with, and following it would write outside the Skill.
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write_skill(root: &Path, name: &str, body: &str) {
        let dir = root.join(name);
        fs::create_dir_all(dir.join("references")).unwrap();
        fs::write(dir.join("SKILL.md"), body).unwrap();
        fs::write(dir.join("references/notes.md"), "notes").unwrap();
    }

    #[test]
    fn installs_shipped_skills_and_retires_the_ones_that_are_gone() {
        let home = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        write_skill(source.path(), "alpha", "alpha v1");
        write_skill(source.path(), "beta", "beta v1");

        let installed = install_public_skills(home.path(), source.path(), "0.1.0").unwrap();
        assert_eq!(installed, vec!["alpha".to_string(), "beta".to_string()]);
        let skills = home.path().join("skills");
        assert_eq!(
            fs::read_to_string(skills.join("alpha/SKILL.md")).unwrap(),
            "alpha v1"
        );
        assert!(skills.join("beta/references/notes.md").is_file());

        // `beta` leaves the product. The loader scans the directory, so leaving the copy behind
        // would keep offering a Skill that no longer ships.
        fs::remove_dir_all(source.path().join("beta")).unwrap();
        let installed = install_public_skills(home.path(), source.path(), "0.2.0").unwrap();
        assert_eq!(installed, vec!["alpha".to_string()]);
        assert!(!skills.join("beta").exists());
        assert!(skills.join("alpha/SKILL.md").is_file());
    }

    #[test]
    fn retired_ppt_master_is_not_installed_and_stale_managed_copy_is_removed() {
        let home = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        write_skill(source.path(), "ppt-master", "legacy upstream skill");
        fs::write(
            source.path().join(RETIRED_MANIFEST_FILENAME),
            serde_json::to_vec(&vec!["ppt-master"]).unwrap(),
        )
        .unwrap();
        let skills = home.path().join("skills");
        fs::create_dir_all(skills.join("ppt-master")).unwrap();
        fs::write(skills.join("ppt-master/SKILL.md"), "previous managed copy").unwrap();
        fs::write(
            skills.join(MANIFEST_FILENAME),
            serde_json::to_vec(&vec!["ppt-master"]).unwrap(),
        )
        .unwrap();

        let installed = install_public_skills(home.path(), source.path(), "0.1.0").unwrap();

        assert!(installed.is_empty());
        assert!(!skills.join("ppt-master").exists());
    }

    #[test]
    fn production_ppt_master_is_retired_in_favor_of_ppt_pro() {
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../public-skills");

        let shipped = read_shipped_names(&source).unwrap();

        assert!(!shipped.contains("ppt-master"));
        assert!(read_retired_names(&source).unwrap().contains("ppt-master"));
    }

    #[test]
    fn a_deleted_file_does_not_survive_a_reinstall() {
        let home = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        write_skill(source.path(), "alpha", "alpha v1");
        install_public_skills(home.path(), source.path(), "0.1.0").unwrap();

        fs::remove_file(source.path().join("alpha/references/notes.md")).unwrap();
        fs::write(source.path().join("alpha/SKILL.md"), "alpha v2").unwrap();
        // New version forces reinstall even though the Skill set is unchanged.
        install_public_skills(home.path(), source.path(), "0.2.0").unwrap();

        let skills = home.path().join("skills");
        assert_eq!(
            fs::read_to_string(skills.join("alpha/SKILL.md")).unwrap(),
            "alpha v2"
        );
        assert!(!skills.join("alpha/references/notes.md").exists());
    }

    #[test]
    fn leaves_directories_this_installer_did_not_write_alone() {
        let home = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        write_skill(source.path(), "alpha", "alpha v1");
        let user_skill = home.path().join("skills/user-authored");
        fs::create_dir_all(&user_skill).unwrap();
        fs::write(user_skill.join("SKILL.md"), "mine").unwrap();

        install_public_skills(home.path(), source.path(), "0.1.0").unwrap();
        // Never recorded in the manifest, so never a retirement candidate.
        assert_eq!(
            fs::read_to_string(user_skill.join("SKILL.md")).unwrap(),
            "mine"
        );

        fs::remove_dir_all(source.path().join("alpha")).unwrap();
        install_public_skills(home.path(), source.path(), "0.2.0").unwrap();
        assert!(user_skill.join("SKILL.md").is_file());
    }

    #[test]
    fn a_missing_source_installs_nothing_and_is_not_an_error() {
        let home = tempfile::tempdir().unwrap();
        let installed =
            install_public_skills(home.path(), Path::new("no-such-public-skills"), "0.1.0")
                .unwrap();
        assert!(installed.is_empty());
    }

    #[test]
    fn version_stamp_skips_redundant_reinstall() {
        let home = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        write_skill(source.path(), "alpha", "alpha v1");

        install_public_skills(home.path(), source.path(), "0.1.0").unwrap();
        let skills = home.path().join("skills");

        // Tamper with the installed copy — if the stamp works, this survives (no re-copy).
        fs::write(skills.join("alpha/SKILL.md"), "tampered").unwrap();
        install_public_skills(home.path(), source.path(), "0.1.0").unwrap();
        assert_eq!(
            fs::read_to_string(skills.join("alpha/SKILL.md")).unwrap(),
            "tampered",
            "same version should skip reinstall"
        );

        // Bump version — now it must overwrite the tampered copy.
        install_public_skills(home.path(), source.path(), "0.2.0").unwrap();
        assert_eq!(
            fs::read_to_string(skills.join("alpha/SKILL.md")).unwrap(),
            "alpha v1",
            "new version should force reinstall"
        );
    }

    #[test]
    fn development_refreshes_changed_and_deleted_files_without_a_version_bump() {
        let home = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        write_skill(source.path(), "alpha", "before");
        install_public_skills(home.path(), source.path(), "0.1.0").unwrap();
        fs::write(source.path().join("alpha/SKILL.md"), "after").unwrap();
        fs::remove_file(source.path().join("alpha/references/notes.md")).unwrap();
        let user_skill = home.path().join("skills/user-authored");
        fs::create_dir_all(&user_skill).unwrap();
        fs::write(user_skill.join("SKILL.md"), "mine").unwrap();

        refresh_development_public_skills(home.path(), source.path()).unwrap();

        assert_eq!(
            fs::read_to_string(home.path().join("skills/alpha/SKILL.md")).unwrap(),
            "after"
        );
        assert!(
            !home
                .path()
                .join("skills/alpha/references/notes.md")
                .exists()
        );
        assert_eq!(
            fs::read_to_string(user_skill.join("SKILL.md")).unwrap(),
            "mine"
        );
        assert!(
            !home
                .path()
                .join("skills")
                .join(VERSION_STAMP_FILENAME)
                .exists()
        );
    }

    #[test]
    fn development_refresh_preserves_unchanged_files_but_detects_same_size_edits() {
        let home = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        write_skill(source.path(), "alpha", "before");
        refresh_development_public_skills(home.path(), source.path()).unwrap();
        let installed = home.path().join("skills/alpha/SKILL.md");
        let stamp = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(100);
        fs::File::open(&installed)
            .unwrap()
            .set_modified(stamp)
            .unwrap();
        refresh_development_public_skills(home.path(), source.path()).unwrap();
        assert_eq!(fs::metadata(&installed).unwrap().modified().unwrap(), stamp);

        let input = source.path().join("alpha/SKILL.md");
        let original_time = fs::metadata(&input).unwrap().modified().unwrap();
        fs::write(&input, "edited").unwrap();
        fs::File::open(&input)
            .unwrap()
            .set_modified(original_time)
            .unwrap();
        refresh_development_public_skills(home.path(), source.path()).unwrap();
        assert_eq!(fs::read_to_string(installed).unwrap(), "edited");
    }

    #[test]
    fn development_refresh_reconciles_type_changes_and_large_file_tails() {
        let home = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        write_skill(source.path(), "alpha", "body");
        fs::write(source.path().join("alpha/convert"), "file").unwrap();
        let large = source.path().join("alpha/large.bin");
        let mut bytes = vec![1; 64 * 1024 + 1];
        fs::write(&large, &bytes).unwrap();
        refresh_development_public_skills(home.path(), source.path()).unwrap();
        bytes[64 * 1024] = 2;
        fs::write(&large, &bytes).unwrap();
        fs::remove_dir_all(source.path().join("alpha/references")).unwrap();
        fs::write(source.path().join("alpha/references"), "now a file").unwrap();
        fs::remove_file(source.path().join("alpha/convert")).unwrap();
        fs::create_dir(source.path().join("alpha/convert")).unwrap();
        refresh_development_public_skills(home.path(), source.path()).unwrap();
        let installed = home.path().join("skills/alpha");
        assert_eq!(fs::read(installed.join("large.bin")).unwrap(), bytes);
        assert!(installed.join("convert").is_dir());
        assert_eq!(
            fs::read_to_string(installed.join("references")).unwrap(),
            "now a file"
        );
    }

    #[cfg(unix)]
    #[test]
    fn development_refresh_does_not_follow_source_or_destination_symlinks() {
        use std::os::unix::fs::symlink;
        let home = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("SKILL.md"), "outside").unwrap();
        write_skill(source.path(), "alpha", "inside");
        fs::create_dir(home.path().join("skills")).unwrap();
        symlink(outside.path(), home.path().join("skills/alpha")).unwrap();
        symlink(outside.path(), source.path().join("alpha/escape")).unwrap();
        refresh_development_public_skills(home.path(), source.path()).unwrap();
        assert_eq!(
            fs::read_to_string(outside.path().join("SKILL.md")).unwrap(),
            "outside"
        );
        assert!(!home.path().join("skills/alpha/escape").exists());
        assert!(
            !fs::symlink_metadata(home.path().join("skills/alpha"))
                .unwrap()
                .is_symlink()
        );
    }
}
