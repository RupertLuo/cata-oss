use super::*;

#[cfg(test)]
pub(super) fn workspace_paths_match(left: &str, right: &str) -> bool {
    matches!(
        (project_root_identity(left), project_root_identity(right)),
        (Some(left), Some(right)) if left == right
    )
}

pub(super) fn canonical_mcp_project_directory(
    root: PathBuf,
    relative_path: String,
) -> Result<String, ()> {
    if !root.is_absolute() {
        return Err(());
    }
    let root_metadata = std::fs::symlink_metadata(&root).map_err(|_| ())?;
    if !root_metadata.is_dir() || metadata_is_reparse_or_symlink(&root_metadata) {
        return Err(());
    }
    let canonical_root = std::fs::canonicalize(&root).map_err(|_| ())?;
    let mut candidate = root;
    for component in Path::new(&relative_path).components() {
        match component {
            Component::CurDir => continue,
            Component::Normal(name) => candidate.push(name),
            _ => return Err(()),
        }
        let metadata = std::fs::symlink_metadata(&candidate).map_err(|_| ())?;
        if metadata_is_hidden(&metadata, &candidate) || metadata_is_reparse_or_symlink(&metadata) {
            return Err(());
        }
    }
    let metadata = std::fs::metadata(&candidate).map_err(|_| ())?;
    if !metadata.is_dir() {
        return Err(());
    }
    let canonical_target = std::fs::canonicalize(candidate).map_err(|_| ())?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err(());
    }
    Ok(canonical_target.to_string_lossy().into_owned())
}

pub(super) async fn reverse_match_mcp_project_reference(
    recipe: McpStdioRecipe,
    resolved_project_path: Option<String>,
    projects: Vec<ProjectSnapshot>,
) -> Option<Option<McpProjectReferenceResource>> {
    if !recipe.requires_project() {
        return resolved_project_path.is_none().then_some(None);
    }
    let candidate = resolved_project_path?;
    tokio::task::spawn_blocking(move || {
        reverse_match_mcp_project_reference_blocking(candidate, projects)
    })
    .await
    .ok()
    .flatten()
    .map(Some)
}

pub(super) fn reverse_match_mcp_project_reference_blocking(
    candidate: String,
    projects: Vec<ProjectSnapshot>,
) -> Option<McpProjectReferenceResource> {
    let candidate_path = PathBuf::from(candidate);
    let candidate_metadata = std::fs::symlink_metadata(&candidate_path).ok()?;
    if !candidate_metadata.is_dir() || metadata_is_reparse_or_symlink(&candidate_metadata) {
        return None;
    }
    let canonical_candidate = std::fs::canonicalize(&candidate_path).ok()?;
    projects
        .into_iter()
        .filter_map(|project| {
            let root = PathBuf::from(project.root);
            let canonical_root = std::fs::canonicalize(&root).ok()?;
            let relative = canonical_candidate.strip_prefix(&canonical_root).ok()?;
            let relative_path = if relative.as_os_str().is_empty() {
                ".".to_string()
            } else {
                relative
                    .components()
                    .map(|component| match component {
                        Component::Normal(name) => Some(name.to_string_lossy().into_owned()),
                        _ => None,
                    })
                    .collect::<Option<Vec<_>>>()?
                    .join("/")
            };
            let resolved = canonical_mcp_project_directory(root, relative_path.clone()).ok()?;
            if std::fs::canonicalize(resolved).ok()? != canonical_candidate {
                return None;
            }
            Some((
                canonical_root.components().count(),
                McpProjectReferenceResource {
                    project_id: project.id,
                    relative_path,
                },
            ))
        })
        .max_by_key(|(depth, _)| *depth)
        .map(|(_, reference)| reference)
}

pub(super) fn metadata_is_reparse_or_symlink(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    false
}

pub(super) fn metadata_is_hidden(metadata: &std::fs::Metadata, path: &Path) -> bool {
    if path
        .file_name()
        .is_some_and(|name| name.to_string_lossy().starts_with('.'))
    {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
        metadata.file_attributes() & FILE_ATTRIBUTE_HIDDEN != 0
    }
    #[cfg(not(windows))]
    {
        let _ = metadata;
        false
    }
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
pub(super) fn authoritative_project_root(
    projects: &[ProjectSnapshot],
    requested_project_id: &str,
) -> Result<String, ApiCommandError> {
    let mut roots = BTreeMap::<String, &str>::new();
    let mut requested_root = None;
    for project in projects {
        let identity = project_root_identity(&project.root).ok_or_else(invalid_search_result)?;
        if roots.insert(identity, project.id.as_str()).is_some() {
            return Err(project_root_ambiguous());
        }
        if project.id == requested_project_id
            && requested_root.replace(project.root.clone()).is_some()
        {
            return Err(project_root_ambiguous());
        }
    }
    requested_root.ok_or_else(project_not_found)
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
pub(super) fn authorize_project_thread_root(
    projects: &[ProjectSnapshot],
    cwd: &Path,
) -> Result<PathBuf, ApiCommandError> {
    let canonical_cwd = std::fs::canonicalize(cwd).map_err(|_| project_root_unavailable())?;
    if !canonical_cwd.is_dir() {
        return Err(project_root_unavailable());
    }
    let mut matching_roots = 0_u8;
    for project in projects {
        let Ok(project_root) = std::fs::canonicalize(&project.root) else {
            continue;
        };
        if project_root == canonical_cwd {
            matching_roots = matching_roots.saturating_add(1);
        }
    }
    match matching_roots {
        1 => Ok(canonical_cwd),
        0 => Err(project_root_unavailable()),
        _ => Err(project_root_ambiguous()),
    }
}

pub(super) fn project_root_identity(root: &str) -> Option<String> {
    if root.is_empty() || root.contains('\0') || !Path::new(root).is_absolute() {
        return None;
    }
    let mut prefix = String::new();
    let mut saw_root = false;
    let mut segments = Vec::new();
    for component in Path::new(root).components() {
        match component {
            Component::Prefix(value) => {
                if !prefix.is_empty() || saw_root || !segments.is_empty() {
                    return None;
                }
                prefix = platform_prefix_identity(value)?;
            }
            Component::RootDir => saw_root = true,
            Component::CurDir => {}
            Component::ParentDir => {
                segments.pop()?;
            }
            Component::Normal(value) => {
                let value = value.to_str()?;
                match value {
                    "." => {}
                    ".." => {
                        segments.pop()?;
                    }
                    value => segments.push(platform_root_component(value)),
                }
            }
        }
    }
    if !saw_root {
        return None;
    }
    let mut identity = prefix;
    identity.push('\0');
    for segment in segments {
        identity.push_str(&segment);
        identity.push('\0');
    }
    Some(identity)
}

pub(super) fn platform_root_component(value: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        windows_filesystem_case_identity(value)
    }
    #[cfg(not(target_os = "windows"))]
    {
        value.to_string()
    }
}

#[cfg(target_os = "windows")]
pub(super) fn windows_filesystem_case_identity(value: &str) -> String {
    value
        .chars()
        .map(|character| {
            let mut uppercase = character.to_uppercase();
            let first = uppercase.next().unwrap_or(character);
            if uppercase.next().is_none() {
                first
            } else {
                character
            }
        })
        .collect()
}

pub(super) fn platform_prefix_identity(value: std::path::PrefixComponent<'_>) -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        use std::path::Prefix;

        match value.kind() {
            Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => {
                Some(format!("disk:{}", char::from(drive.to_ascii_uppercase())))
            }
            Prefix::UNC(server, share) | Prefix::VerbatimUNC(server, share) => Some(format!(
                "unc\0{}\0{}",
                platform_root_component(server.to_str()?),
                platform_root_component(share.to_str()?)
            )),
            Prefix::DeviceNS(device) => Some(format!(
                "device\0{}",
                platform_root_component(device.to_str()?)
            )),
            Prefix::Verbatim(prefix) => Some(format!(
                "verbatim\0{}",
                platform_root_component(prefix.to_str()?)
            )),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Some(platform_root_component(value.as_os_str().to_str()?))
    }
}

pub(super) fn project_relative_search_path(root: &str, path: &str) -> Option<String> {
    let path = Path::new(path);
    let relative = if path.is_absolute() {
        path.strip_prefix(Path::new(root)).ok()?
    } else {
        path
    };
    let mut segments = Vec::new();
    for component in relative.components() {
        let Component::Normal(segment) = component else {
            return None;
        };
        let segment = segment.to_str()?;
        if segment.is_empty() || segment.starts_with('.') || segment.contains(['/', '\\', '\0']) {
            return None;
        }
        segments.push(segment);
    }
    let relative = segments.join("/");
    valid_relative_path(&relative, false).then_some(relative)
}

pub(super) fn file_name_indices(
    relative_path: &str,
    indices: Option<Vec<usize>>,
) -> Option<Vec<usize>> {
    let indices = indices?;
    let file_name = relative_path.rsplit('/').next().unwrap_or_default();
    let start = relative_path
        .chars()
        .count()
        .saturating_sub(file_name.chars().count());
    let converted = indices
        .into_iter()
        .filter_map(|index| index.checked_sub(start))
        .filter(|index| *index < file_name.chars().count())
        .collect::<Vec<_>>();
    (!converted.is_empty()).then_some(converted)
}

pub(super) fn valid_relative_path(value: &str, allow_empty: bool) -> bool {
    if value.is_empty() {
        return allow_empty;
    }
    if value.len() > 4096
        || value.starts_with('/')
        || value.ends_with('/')
        || value.contains(['\\', '\0'])
        || value.as_bytes().get(1) == Some(&b':')
    {
        return false;
    }
    value.split('/').all(|segment| {
        !segment.is_empty() && segment != "." && segment != ".." && !segment.starts_with('.')
    })
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
pub(super) fn validate_id(value: &str) -> Result<(), ApiCommandError> {
    if value.is_empty() || value.len() > 256 || value.contains(['/', '\\', '\0']) {
        Err(invalid_request("invalid resource identifier"))
    } else {
        Ok(())
    }
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
pub(super) fn validate_turn_attachments(
    attachments: &[catalyst_local_api::TurnAttachmentResource],
) -> Result<(), ApiCommandError> {
    if attachments.len() > 32 {
        return Err(invalid_request("too many turn attachments"));
    }
    let mut unique = BTreeSet::new();
    let mut leaf_count = 0_usize;
    for attachment in attachments {
        validate_turn_attachment(attachment, &mut unique, &mut leaf_count)?;
    }
    Ok(())
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
pub(super) fn validate_turn_attachment<'a>(
    attachment: &'a catalyst_local_api::TurnAttachmentResource,
    unique: &mut BTreeSet<&'a str>,
    leaf_count: &mut usize,
) -> Result<(), ApiCommandError> {
    let path = Path::new(&attachment.path);
    if attachment.name.is_empty()
        || attachment.name.len() > 255
        || attachment.name.contains(['/', '\\', '\0'])
        || attachment.path.len() > 32_768
        || !path.is_absolute()
        || path.file_name().and_then(|name| name.to_str()) != Some(attachment.name.as_str())
        || !unique.insert(attachment.path.as_str())
    {
        return Err(invalid_request("invalid turn attachment"));
    }
    match attachment.entry_kind {
        catalyst_local_api::TurnAttachmentEntryKindResource::File => {
            if !attachment.files.is_empty() {
                return Err(invalid_request("invalid turn attachment"));
            }
            *leaf_count += 1;
            if *leaf_count > 32 {
                return Err(invalid_request("too many turn attachment files"));
            }
        }
        catalyst_local_api::TurnAttachmentEntryKindResource::Directory => {
            if attachment.kind != catalyst_local_api::TurnAttachmentKindResource::File {
                return Err(invalid_request("invalid turn attachment directory"));
            }
            for file in &attachment.files {
                if file.entry_kind != catalyst_local_api::TurnAttachmentEntryKindResource::File {
                    return Err(invalid_request("nested turn attachment directory"));
                }
                validate_turn_attachment(file, unique, leaf_count)?;
            }
        }
    }
    Ok(())
}

#[allow(
    clippy::result_large_err,
    reason = "the Local API contract mandates an owned ApiCommandError"
)]
pub(super) fn canonical_thread_project_root(root: String) -> Result<String, ApiCommandError> {
    let canonical = std::fs::canonicalize(root).map_err(|_| project_root_unavailable())?;
    if !canonical.is_dir() {
        return Err(project_root_unavailable());
    }
    Ok(canonical.to_string_lossy().into_owned())
}

#[cfg(all(test, windows))]
mod mcp_project_directory_tests {
    use super::canonical_mcp_project_directory;

    #[test]
    fn rejects_windows_hidden_directory_attribute() {
        let root = tempfile::tempdir().unwrap();
        let hidden = root.path().join("hidden");
        std::fs::create_dir(&hidden).unwrap();
        let status = std::process::Command::new("attrib")
            .arg("+H")
            .arg(&hidden)
            .status()
            .unwrap();
        assert!(status.success());
        assert!(
            canonical_mcp_project_directory(root.path().to_path_buf(), "hidden".into(),).is_err()
        );
        let _ = std::process::Command::new("attrib")
            .arg("-H")
            .arg(&hidden)
            .status();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_protocol::ProjectSnapshot;

    #[test]
    fn search_authority_rejects_unknown_projects_and_paths_outside_the_root() {
        let projects = vec![ProjectSnapshot {
            id: "project-1".into(),
            name: "Alpha".into(),
            root: if cfg!(windows) {
                "D:\\work\\alpha".into()
            } else {
                "/work/alpha".into()
            },
            created_at: 1,
            updated_at: 2,
        }];
        let error = authoritative_project_root(&projects, "project-other").unwrap_err();
        assert_eq!(error.code, "project_not_found");
        assert_eq!(
            project_relative_search_path(projects[0].root.as_str(), "src/lib.rs"),
            Some("src/lib.rs".to_string())
        );
        assert_eq!(
            project_relative_search_path(projects[0].root.as_str(), "../secret.rs"),
            None
        );
        if cfg!(windows) {
            assert_eq!(
                project_relative_search_path("D:\\work\\alpha", "D:\\work\\other\\secret.rs"),
                None
            );
        } else {
            assert_eq!(
                project_relative_search_path("/work/alpha", "/work/other/secret.rs"),
                None
            );
        }
    }

    #[test]
    fn search_authority_rejects_lexically_aliased_duplicate_roots() {
        let canonical = if cfg!(windows) {
            "D:\\work\\alpha"
        } else {
            "/work/alpha"
        };
        let aliases = if cfg!(windows) {
            vec![
                "d:/work/alpha/",
                "D:\\work\\alpha\\.",
                "D:\\work\\alpha\\child\\..",
                "\\\\?\\D:\\work\\alpha",
                "\\\\?\\D:\\work\\alpha\\child\\..",
            ]
        } else {
            vec!["/work/alpha/", "/work/alpha/.", "/work/alpha/child/.."]
        };
        for alias in aliases {
            let projects = vec![
                ProjectSnapshot {
                    id: "project-1".into(),
                    name: "Alpha".into(),
                    root: canonical.into(),
                    created_at: 1,
                    updated_at: 2,
                },
                ProjectSnapshot {
                    id: "project-2".into(),
                    name: "Alias".into(),
                    root: alias.into(),
                    created_at: 3,
                    updated_at: 4,
                },
            ];
            let error = authoritative_project_root(&projects, "project-1").unwrap_err();
            assert_eq!(error.code, "project_root_ambiguous", "alias: {alias}");
        }
    }

    #[test]
    fn automation_workspace_matches_the_authoritative_project_root_identity() {
        if cfg!(windows) {
            assert!(workspace_paths_match(
                "\\\\?\\D:\\work\\alpha",
                "d:/WORK/alpha/",
            ));
            assert!(!workspace_paths_match(
                "\\\\?\\D:\\work\\alpha",
                "D:\\work\\other",
            ));
        } else {
            assert!(workspace_paths_match("/work/alpha/", "/work/alpha"));
            assert!(!workspace_paths_match("/work/alpha", "/work/other"));
        }
    }

    #[test]
    fn search_authority_rejects_roots_that_lexically_escape_their_prefix() {
        let escaped = if cfg!(windows) {
            "D:\\..\\secret"
        } else {
            "/../secret"
        };
        let projects = vec![ProjectSnapshot {
            id: "project-1".into(),
            name: "Escaped".into(),
            root: escaped.into(),
            created_at: 1,
            updated_at: 2,
        }];
        let error = authoritative_project_root(&projects, "project-1").unwrap_err();
        assert_eq!(error.code, "runtime_response_invalid");
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_root_identity_uses_simple_case_without_kelvin_compatibility_folding() {
        assert_eq!(
            project_root_identity("D:\\work\\K"),
            project_root_identity("d:\\WORK\\k")
        );
        assert_ne!(
            project_root_identity("D:\\work\\K"),
            project_root_identity("d:\\WORK\\K")
        );
        assert_eq!(
            project_root_identity("\\\\Server\\Share\\K"),
            project_root_identity("\\\\server\\share\\k")
        );
        assert_ne!(
            project_root_identity("\\\\Server\\Share\\K"),
            project_root_identity("\\\\server\\share\\K")
        );
    }
}
