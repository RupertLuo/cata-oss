use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};

use catalyst_local_api::{
    AppearanceSettingsResource, PermissionSettingsResource, PrivacySettingsResource,
    SandboxModeResource, SettingsPort, SettingsPortError, SettingsPortFuture, SettingsResource,
    SettingsUpdateRequest, ThemeResource, UiLanguageResource,
};
use serde::{Deserialize, Serialize};

const LEGACY_SETTINGS_SCHEMA_VERSION: u32 = 1;
const SETTINGS_SCHEMA_VERSION: u32 = 2;

pub struct FileSettingsStore {
    path: PathBuf,
    lock_path: PathBuf,
    current: Mutex<SettingsResource>,
}

impl fmt::Debug for FileSettingsStore {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("FileSettingsStore")
            .field("path", &"[REDACTED]")
            .finish()
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StoredSettings {
    schema_version: u32,
    settings: SettingsResource,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReadableStoredSettings {
    schema_version: u32,
    settings: ReadableSettings,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReadableSettings {
    revision: u64,
    appearance: ReadableAppearanceSettings,
    privacy: PrivacySettingsResource,
    permissions: PermissionSettingsResource,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReadableAppearanceSettings {
    theme: String,
    language: UiLanguageResource,
}

impl FileSettingsStore {
    pub async fn open(path: PathBuf) -> Result<Self, SettingsPortError> {
        let lock_path = path.with_extension("json.lock");
        let current = with_storage_lock(&path, &lock_path, || {
            recover_interrupted_replace(&path)?;
            read_or_default(&path)
        })?;
        Ok(Self {
            path,
            lock_path,
            current: Mutex::new(current),
        })
    }
}

fn recover_interrupted_replace(path: &Path) -> Result<(), SettingsPortError> {
    let backup = path.with_extension("json.previous");
    if !path.exists() && backup.exists() {
        fs::rename(&backup, path).map_err(|_| SettingsPortError::unavailable())?;
        sync_parent_directory(path);
    } else if path.exists() && backup.exists() {
        // The new document is already the committed value. Cleanup cannot turn
        // that successful commit back into an error or split memory from disk.
        let _ = fs::remove_file(&backup);
        sync_parent_directory(path);
    }
    // Recovery has already selected the authoritative document. Permission
    // hardening is best effort here so stale backup cleanup cannot hide it.
    let _ = restrict_file_permissions(path);
    Ok(())
}

impl SettingsPort for FileSettingsStore {
    fn read(&self) -> SettingsPortFuture<'_, SettingsResource> {
        Box::pin(async move {
            let authoritative = with_storage_lock(&self.path, &self.lock_path, || {
                recover_interrupted_replace(&self.path)?;
                read_or_default(&self.path)
            })?;
            *lock(&self.current) = authoritative.clone();
            Ok(authoritative)
        })
    }

    fn update(&self, request: SettingsUpdateRequest) -> SettingsPortFuture<'_, SettingsResource> {
        Box::pin(async move {
            let next = with_storage_lock(&self.path, &self.lock_path, || {
                recover_interrupted_replace(&self.path)?;
                let authoritative = read_or_default(&self.path)?;
                if request.expected_revision != authoritative.revision {
                    return Err(SettingsPortError::revision_conflict());
                }
                if request.permissions.sandbox == SandboxModeResource::DangerFullAccess
                    && authoritative.permissions.sandbox != SandboxModeResource::DangerFullAccess
                    && !request.confirm_dangerous_access
                {
                    return Err(SettingsPortError::dangerous_access_confirmation_required());
                }
                let revision = authoritative
                    .revision
                    .checked_add(1)
                    .filter(|revision| *revision < u64::MAX)
                    .ok_or_else(SettingsPortError::invalid_storage)?;
                let next = SettingsResource {
                    revision,
                    appearance: request.appearance,
                    privacy: request.privacy,
                    permissions: request.permissions,
                };
                persist_settings(&self.path, &next)?;
                Ok(next)
            })?;
            *lock(&self.current) = next.clone();
            Ok(next)
        })
    }
}

fn read_or_default(path: &Path) -> Result<SettingsResource, SettingsPortError> {
    if path.exists() {
        read_settings(path)
    } else {
        Ok(SettingsResource::default())
    }
}

fn with_storage_lock<T>(
    path: &Path,
    lock_path: &Path,
    operation: impl FnOnce() -> Result<T, SettingsPortError>,
) -> Result<T, SettingsPortError> {
    let parent = path
        .parent()
        .ok_or_else(SettingsPortError::invalid_storage)?;
    fs::create_dir_all(parent).map_err(|_| SettingsPortError::unavailable())?;
    let mut options = OpenOptions::new();
    options.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let lock_file = options
        .open(lock_path)
        .map_err(|_| SettingsPortError::unavailable())?;
    restrict_open_file_permissions(&lock_file)?;
    lock_file
        .lock()
        .map_err(|_| SettingsPortError::unavailable())?;
    operation()
}

fn read_settings(path: &Path) -> Result<SettingsResource, SettingsPortError> {
    let bytes = fs::read(path).map_err(|_| SettingsPortError::invalid_storage())?;
    let stored: ReadableStoredSettings =
        serde_json::from_slice(&bytes).map_err(|_| SettingsPortError::invalid_storage())?;
    if !matches!(
        stored.schema_version,
        LEGACY_SETTINGS_SCHEMA_VERSION | SETTINGS_SCHEMA_VERSION
    ) || stored.settings.revision == 0
        || stored.settings.revision == u64::MAX
    {
        return Err(SettingsPortError::invalid_storage());
    }
    Ok(SettingsResource {
        revision: stored.settings.revision,
        appearance: AppearanceSettingsResource {
            theme: normalize_stored_theme(&stored.settings.appearance.theme),
            language: stored.settings.appearance.language,
        },
        privacy: stored.settings.privacy,
        permissions: stored.settings.permissions,
    })
}

fn normalize_stored_theme(theme: &str) -> ThemeResource {
    match theme {
        "professional" | "system" | "light" => ThemeResource::Professional,
        "warm" => ThemeResource::Warm,
        "clear" => ThemeResource::Clear,
        "night" | "dark" => ThemeResource::Night,
        _ => ThemeResource::Professional,
    }
}

fn persist_settings(path: &Path, settings: &SettingsResource) -> Result<(), SettingsPortError> {
    let parent = path
        .parent()
        .ok_or_else(SettingsPortError::invalid_storage)?;
    fs::create_dir_all(parent).map_err(|_| SettingsPortError::unavailable())?;
    let backup = path.with_extension("json.previous");
    let document = StoredSettings {
        schema_version: SETTINGS_SCHEMA_VERSION,
        settings: settings.clone(),
    };
    let bytes =
        serde_json::to_vec_pretty(&document).map_err(|_| SettingsPortError::invalid_storage())?;
    let mut temporary = tempfile::Builder::new()
        .prefix(".catalyst-settings-")
        .suffix(".tmp")
        .tempfile_in(parent)
        .map_err(|_| SettingsPortError::unavailable())?;
    restrict_open_file_permissions(temporary.as_file())?;
    temporary
        .write_all(&bytes)
        .and_then(|()| temporary.as_file().sync_all())
        .map_err(|_| SettingsPortError::unavailable())?;
    let temporary = temporary.into_temp_path();

    let had_current = path.exists();
    if backup.exists() {
        fs::remove_file(&backup).map_err(|_| SettingsPortError::unavailable())?;
    }
    if had_current {
        fs::rename(path, &backup).map_err(|_| SettingsPortError::unavailable())?;
    }
    if fs::rename(&temporary, path).is_err() {
        if had_current {
            let _ = fs::rename(&backup, path);
        }
        return Err(SettingsPortError::unavailable());
    }
    // The temporary file was already owner-only before the commit. Do not
    // convert a completed rename into an error during redundant hardening.
    let _ = restrict_file_permissions(path);
    sync_parent_directory(path);
    if had_current {
        let _ = fs::remove_file(&backup);
        sync_parent_directory(path);
    }
    Ok(())
}

#[cfg(unix)]
fn restrict_open_file_permissions(file: &File) -> Result<(), SettingsPortError> {
    use std::os::unix::fs::PermissionsExt;
    file.set_permissions(fs::Permissions::from_mode(0o600))
        .map_err(|_| SettingsPortError::unavailable())
}

#[cfg(not(unix))]
fn restrict_open_file_permissions(_file: &File) -> Result<(), SettingsPortError> {
    Ok(())
}

#[cfg(unix)]
fn restrict_file_permissions(path: &Path) -> Result<(), SettingsPortError> {
    use std::os::unix::fs::PermissionsExt;
    if path.exists() {
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|_| SettingsPortError::unavailable())?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn restrict_file_permissions(_path: &Path) -> Result<(), SettingsPortError> {
    Ok(())
}

#[cfg(unix)]
fn sync_parent_directory(path: &Path) {
    if let Some(parent) = path.parent()
        && let Ok(directory) = File::open(parent)
    {
        let _ = directory.sync_all();
    }
}

#[cfg(not(unix))]
fn sync_parent_directory(_path: &Path) {}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}
