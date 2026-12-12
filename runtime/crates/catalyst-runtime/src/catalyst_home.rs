use std::ffi::OsStr;
use std::fs;
use std::path::Path;
use std::path::PathBuf;

pub fn prepare_default_codex_home(
    codex_home: Option<&OsStr>,
    user_home: Option<&Path>,
) -> std::io::Result<Option<PathBuf>> {
    if codex_home.is_some_and(|value| !value.is_empty()) {
        return Ok(None);
    }

    let user_home = user_home.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "Could not find the user home directory for Catalyst.",
        )
    })?;
    let catalyst_home = user_home.join(".catalyst");
    fs::create_dir_all(&catalyst_home)?;
    Ok(Some(catalyst_home))
}

pub fn initialize_codex_home() -> std::io::Result<()> {
    let configured = std::env::var_os("CODEX_HOME");
    if let Some(catalyst_home) =
        prepare_default_codex_home(configured.as_deref(), dirs::home_dir().as_deref())?
    {
        // SAFETY: callers must invoke this at process startup, before creating
        // an async runtime or any worker thread.
        unsafe { std::env::set_var("CODEX_HOME", catalyst_home) };
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::ffi::OsStr;

    use tempfile::TempDir;

    use super::prepare_default_codex_home;

    #[test]
    fn missing_codex_home_uses_and_creates_dot_catalyst() {
        let user_home = TempDir::new().expect("temporary user home");

        let selected = prepare_default_codex_home(None, Some(user_home.path()))
            .expect("default CODEX_HOME should be prepared")
            .expect("missing CODEX_HOME should select a default");

        assert_eq!(selected, user_home.path().join(".catalyst"));
        assert!(selected.is_dir());
    }

    #[test]
    fn explicit_codex_home_is_preserved() {
        let user_home = TempDir::new().expect("temporary user home");
        let explicit = OsStr::new("/tmp/user-selected-codex-home");

        let selected = prepare_default_codex_home(Some(explicit), Some(user_home.path()))
            .expect("explicit CODEX_HOME should be accepted");

        assert_eq!(selected, None);
        assert!(!user_home.path().join(".catalyst").exists());
    }
}
