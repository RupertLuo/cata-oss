use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

fn main() {
    let codex_path = Path::new("../../../codex");
    let revision_file = codex_path.join("CODEX_REVISION");
    let revision = if let Ok(contents) = fs::read_to_string(&revision_file) {
        println!("cargo:rerun-if-changed={}", revision_file.display());
        contents.trim().to_string()
    } else {
        let output = Command::new("git")
            .args([
                "-C",
                codex_path.to_str().expect("UTF-8 Codex path"),
                "rev-parse",
                "HEAD",
            ])
            .output()
            .unwrap_or_else(|error| panic!("read sibling Codex revision: {error}"));
        assert!(
            output.status.success(),
            "read sibling Codex revision: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
        for path in git_dependency_paths(codex_path) {
            println!("cargo:rerun-if-changed={}", path.display());
        }
        String::from_utf8(output.stdout)
            .expect("Codex revision is UTF-8")
            .trim()
            .to_string()
    };
    assert!(
        revision.len() == 40 && revision.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "sibling Codex revision is not a full commit ID: {revision}"
    );

    println!("cargo:rustc-env=CATALYST_CODEX_REVISION={revision}");
}

fn git_dependency_paths(repository: &Path) -> Vec<PathBuf> {
    let mut paths = vec![git_head_path(repository)];
    let symbolic_ref = Command::new("git")
        .args(["-C"])
        .arg(repository)
        .args(["symbolic-ref", "-q", "HEAD"])
        .output();
    let Ok(symbolic_ref) = symbolic_ref else {
        return paths;
    };
    if !symbolic_ref.status.success() {
        return paths;
    }
    let reference = String::from_utf8_lossy(&symbolic_ref.stdout);
    let reference = reference.trim();
    let ref_path = Command::new("git")
        .args(["-C"])
        .arg(repository)
        .args(["rev-parse", "--git-path", reference])
        .output();
    let Ok(ref_path) = ref_path else {
        return paths;
    };
    if !ref_path.status.success() {
        return paths;
    }
    let ref_path = PathBuf::from(String::from_utf8_lossy(&ref_path.stdout).trim());
    paths.push(if ref_path.is_absolute() {
        ref_path
    } else {
        repository.join(ref_path)
    });
    paths
}

fn git_head_path(repository: &Path) -> PathBuf {
    let dot_git = repository.join(".git");
    let Ok(contents) = fs::read_to_string(&dot_git) else {
        return dot_git.join("HEAD");
    };
    let Some(git_dir) = contents.trim().strip_prefix("gitdir: ") else {
        return dot_git.join("HEAD");
    };
    let git_dir = Path::new(git_dir);
    if git_dir.is_absolute() {
        git_dir.join("HEAD")
    } else {
        repository.join(git_dir).join("HEAD")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process;

    #[test]
    fn git_dependency_paths_include_the_symbolic_head_ref() {
        let repository = std::env::temp_dir().join(format!(
            "catalyst-app-server-build-script-{}",
            process::id()
        ));
        let _ = fs::remove_dir_all(&repository);
        fs::create_dir_all(&repository).expect("create temporary repository");
        let status = Command::new("git")
            .args(["init", "--initial-branch=main"])
            .arg(&repository)
            .status()
            .expect("initialize temporary repository");
        assert!(status.success());

        let paths = git_dependency_paths(&repository);

        assert!(paths.contains(&repository.join(".git/HEAD")));
        assert!(paths.contains(&repository.join(".git/refs/heads/main")));

        fs::remove_dir_all(repository).expect("remove temporary repository");
    }
}
