use std::{
    os::windows::ffi::OsStrExt,
    path::{Component, Path},
};

use windows::{
    Win32::Storage::FileSystem::{FILE_ATTRIBUTE_REPARSE_POINT, GetDiskFreeSpaceExW},
    core::PCWSTR,
};

const BLOCKING_FREE_BYTES: u64 = 100 * 1024 * 1024;
const REQUIRED_INSTALL_FILES: &[&str] = &[
    "Cata.exe",
    "Cata Launcher.exe",
    "ffmpeg.dll",
    "resources/app.asar",
    "resources/catalyst/active.json",
];

pub fn startup_blocking_support_code(install_root: &Path) -> Option<&'static str> {
    let mut missing = REQUIRED_INSTALL_FILES
        .iter()
        .filter(|relative| !valid_contained_nonempty_file(install_root, Path::new(relative)))
        .map(|relative| (*relative).to_owned())
        .collect::<Vec<_>>();
    missing.extend(missing_manifest_targets(install_root));
    if !missing.is_empty() {
        Some("CAT-INSTALL-INTEGRITY-FAILED")
    } else if available_bytes(install_root).is_some_and(|bytes| bytes < BLOCKING_FREE_BYTES) {
        Some("CAT-DISK-SPACE-LOW")
    } else {
        None
    }
}

fn missing_manifest_targets(install_root: &Path) -> Vec<String> {
    let catalyst_root = install_root.join("resources/catalyst");
    if !plain_directory_tree(&catalyst_root) {
        return vec!["resources/catalyst（目录无效）".into()];
    }
    let manifest_path = catalyst_root.join("active.json");
    let Ok(metadata) = std::fs::symlink_metadata(&manifest_path) else {
        return Vec::new();
    };
    if is_reparse(&metadata)
        || !metadata.is_file()
        || metadata.len() == 0
        || metadata.len() > 1024 * 1024
    {
        return vec!["resources/catalyst/active.json（内容无效）".into()];
    }
    let Ok(encoded) = std::fs::read(&manifest_path) else {
        return vec!["resources/catalyst/active.json（无法读取）".into()];
    };
    let Ok(manifest) = serde_json::from_slice::<serde_json::Value>(&encoded) else {
        return vec!["resources/catalyst/active.json（格式无效）".into()];
    };

    if manifest
        .get("schemaVersion")
        .and_then(serde_json::Value::as_u64)
        != Some(4)
        || manifest.get("platform").and_then(serde_json::Value::as_str) != Some("windows-x64")
    {
        return vec!["resources/catalyst/active.json（schema 或平台无效）".into()];
    }
    let Some(paths) = manifest
        .get("bundled")
        .and_then(|value| value.get("paths"))
        .and_then(serde_json::Value::as_object)
    else {
        return vec!["resources/catalyst/active.json（缺少 bundled.paths）".into()];
    };

    let mut missing = Vec::new();
    for (field, label) in [
        ("core", "本地后端（catalyst-core-service.exe）"),
        ("appServer", "Agent Runtime（catalyst-app-server.exe）"),
    ] {
        let Some(relative) = paths.get(field).and_then(serde_json::Value::as_str) else {
            missing.push(format!("resources/catalyst/active.json（缺少 {field}）"));
            continue;
        };
        let relative_path = Path::new(relative);
        if relative_path.is_absolute()
            || relative_path.components().any(|component| {
                matches!(
                    component,
                    Component::ParentDir | Component::RootDir | Component::Prefix(_)
                )
            })
        {
            missing.push(format!(
                "resources/catalyst/active.json（{field} 路径无效）"
            ));
            continue;
        }
        if !valid_contained_nonempty_file(&catalyst_root, relative_path) {
            missing.push(format!("resources/catalyst/active.json 指向的 {label}"));
        }
    }
    for (relative, label) in [
        (
            "funasr/bin/catalyst-funasr.exe",
            "FunASR（catalyst-funasr.exe）",
        ),
        ("funasr/config.json", "FunASR 配置（config.json）"),
    ] {
        if !valid_contained_nonempty_file(&catalyst_root, Path::new(relative)) {
            missing.push(format!("resources/catalyst/active.json 指向的 {label}"));
        }
    }

    let Some(skills_relative) = paths
        .get("privateSkillsRelease")
        .and_then(serde_json::Value::as_str)
    else {
        missing.push("resources/catalyst/active.json（缺少 privateSkillsRelease）".into());
        return missing;
    };
    let skills_path = Path::new(skills_relative);
    if unsafe_relative(skills_path) {
        missing.push("resources/catalyst/active.json（privateSkillsRelease 路径无效）".into());
        return missing;
    }
    for artifact in ["private-skills-manifest.json", "private-skills.bundle"] {
        let relative = skills_path.join(artifact);
        if !valid_contained_nonempty_file(&catalyst_root, &relative) {
            missing.push(format!("resources/catalyst/skills/{artifact}"));
        }
    }
    missing
}

fn valid_contained_nonempty_file(root: &Path, relative: &Path) -> bool {
    if unsafe_relative(relative) || !plain_directory_tree(root) {
        return false;
    }
    let components = relative.components().collect::<Vec<_>>();
    let mut current = root.to_path_buf();
    for (index, component) in components.iter().enumerate() {
        let Component::Normal(name) = component else {
            return false;
        };
        current.push(name);
        let Ok(metadata) = std::fs::symlink_metadata(&current) else {
            return false;
        };
        if is_reparse(&metadata) {
            return false;
        }
        if index + 1 == components.len() {
            return metadata.is_file() && metadata.len() > 0;
        }
        if !metadata.is_dir() {
            return false;
        }
    }
    false
}

fn unsafe_relative(path: &Path) -> bool {
    let encoded = path.as_os_str().to_string_lossy();
    encoded.is_empty()
        || encoded.len() > 512
        || encoded.chars().any(char::is_control)
        || path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
}

fn is_reparse(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
}

fn plain_directory_tree(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let ancestors = path.ancestors().collect::<Vec<_>>();
    for ancestor in ancestors.into_iter().rev() {
        let Ok(metadata) = std::fs::symlink_metadata(ancestor) else {
            return false;
        };
        if !metadata.is_dir() || is_reparse(&metadata) {
            return false;
        }
    }
    true
}

fn available_bytes(path: &Path) -> Option<u64> {
    let encoded = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let mut available = 0_u64;
    // SAFETY: encoded is NUL-terminated and available points to writable storage.
    unsafe { GetDiskFreeSpaceExW(PCWSTR(encoded.as_ptr()), Some(&mut available), None, None) }
        .ok()
        .map(|_| available)
}
