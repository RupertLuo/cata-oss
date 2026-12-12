use catalyst_desktop_core::application::ports::turn_gateway::{
    NativeTurnAttachment, NativeTurnAttachmentKind,
};
use catalyst_desktop_core::application::turn_preflight::{
    TurnInputAttachment, TurnInputAttachmentEntryKind, TurnInputAttachmentKind,
};
use std::collections::BTreeSet;
use std::path::PathBuf;

pub(super) fn normalize_attachments(
    attachments: Vec<TurnInputAttachment>,
) -> Result<
    (Vec<TurnInputAttachment>, Vec<NativeTurnAttachment>),
    catalyst_desktop_core::application::turn_preflight::TurnPreflightError,
> {
    use catalyst_desktop_core::application::turn_preflight::TurnPreflightError;

    if attachments.len() > 32 {
        return Err(TurnPreflightError::AttachmentsInvalid);
    }
    let mut canonical_paths = BTreeSet::new();
    let mut native = Vec::new();
    let mut display = Vec::with_capacity(attachments.len());
    for attachment in attachments {
        display.push(normalize_attachment(
            attachment,
            None,
            &mut canonical_paths,
            &mut native,
        )?);
    }
    Ok((display, native))
}

fn normalize_attachment(
    attachment: TurnInputAttachment,
    directory_root: Option<&std::path::Path>,
    canonical_paths: &mut BTreeSet<PathBuf>,
    native: &mut Vec<NativeTurnAttachment>,
) -> Result<
    TurnInputAttachment,
    catalyst_desktop_core::application::turn_preflight::TurnPreflightError,
> {
    use catalyst_desktop_core::application::turn_preflight::TurnPreflightError;

    let path = PathBuf::from(&attachment.path);
    if !path.is_absolute() {
        return Err(TurnPreflightError::AttachmentsInvalid);
    }
    let metadata =
        std::fs::symlink_metadata(&path).map_err(|_| TurnPreflightError::AttachmentsInvalid)?;
    if metadata.file_type().is_symlink() {
        return Err(TurnPreflightError::AttachmentsInvalid);
    }
    let canonical = path
        .canonicalize()
        .map_err(|_| TurnPreflightError::AttachmentsInvalid)?;
    if canonical.file_name().and_then(|name| name.to_str()) != Some(attachment.name.as_str())
        || !canonical_paths.insert(canonical.clone())
    {
        return Err(TurnPreflightError::AttachmentsInvalid);
    }

    match attachment.entry_kind {
        TurnInputAttachmentEntryKind::File => {
            if !metadata.is_file() || !attachment.files.is_empty() {
                return Err(TurnPreflightError::AttachmentsInvalid);
            }
            if let Some(root) = directory_root {
                let relative = canonical
                    .strip_prefix(root)
                    .map_err(|_| TurnPreflightError::AttachmentsInvalid)?;
                if relative.as_os_str().is_empty() {
                    return Err(TurnPreflightError::AttachmentsInvalid);
                }
            }
            if native.len() >= 32 {
                return Err(TurnPreflightError::AttachmentsInvalid);
            }
            native.push(
                NativeTurnAttachment::new(
                    attachment.name.clone(),
                    canonical.to_string_lossy().into_owned(),
                    match attachment.kind {
                        TurnInputAttachmentKind::File => NativeTurnAttachmentKind::File,
                        TurnInputAttachmentKind::Image => NativeTurnAttachmentKind::Image,
                    },
                )
                .map_err(|_| TurnPreflightError::AttachmentsInvalid)?,
            );
            Ok(TurnInputAttachment {
                name: attachment.name,
                path: canonical.to_string_lossy().into_owned(),
                kind: map_input_attachment_kind(attachment.kind),
                entry_kind: TurnInputAttachmentEntryKind::File,
                files: Vec::new(),
            })
        }
        TurnInputAttachmentEntryKind::Directory => {
            if !metadata.is_dir() || attachment.kind != TurnInputAttachmentKind::File {
                return Err(TurnPreflightError::AttachmentsInvalid);
            }
            // Attach the directory by path rather than flattening its files. The model receives a
            // single "Attached local directory" context line (see gateway::native_additional_context)
            // and traverses it with tools (ls/read) — matching codex's "attachment = path reference"
            // model and dropping the 32-file enumeration cap. The front end may still send `files`;
            // they are intentionally ignored here.
            let _ = directory_root;
            if native.len() >= 32 {
                return Err(TurnPreflightError::AttachmentsInvalid);
            }
            native.push(
                NativeTurnAttachment::new(
                    attachment.name.clone(),
                    canonical.to_string_lossy().into_owned(),
                    NativeTurnAttachmentKind::Directory,
                )
                .map_err(|_| TurnPreflightError::AttachmentsInvalid)?,
            );
            Ok(TurnInputAttachment {
                name: attachment.name,
                path: canonical.to_string_lossy().into_owned(),
                kind: TurnInputAttachmentKind::File,
                entry_kind: TurnInputAttachmentEntryKind::Directory,
                files: Vec::new(),
            })
        }
    }
}

fn map_input_attachment_kind(kind: TurnInputAttachmentKind) -> TurnInputAttachmentKind {
    match kind {
        TurnInputAttachmentKind::File => TurnInputAttachmentKind::File,
        TurnInputAttachmentKind::Image => TurnInputAttachmentKind::Image,
    }
}

pub(crate) struct LocalAttachmentNormalizer;
impl crate::application::turns::ports::AttachmentNormalizer for LocalAttachmentNormalizer {
    fn normalize(
        &self,
        attachments: Vec<TurnInputAttachment>,
    ) -> Result<
        (Vec<TurnInputAttachment>, Vec<NativeTurnAttachment>),
        catalyst_desktop_core::application::turn_preflight::TurnPreflightError,
    > {
        normalize_attachments(attachments)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use catalyst_desktop_core::application::turn_preflight::{
        TurnInputAttachment as TurnAttachmentSnapshot,
        TurnInputAttachmentEntryKind as TurnAttachmentEntryKindSnapshot,
        TurnInputAttachmentKind as TurnAttachmentKindSnapshot,
    };
    fn attachment(name: &str, path: impl Into<String>) -> TurnAttachmentSnapshot {
        TurnAttachmentSnapshot {
            name: name.to_string(),
            path: path.into(),
            kind: TurnAttachmentKindSnapshot::File,
            entry_kind: TurnAttachmentEntryKindSnapshot::File,
            files: Vec::new(),
        }
    }

    #[test]
    fn attachments_require_absolute_unique_regular_paths_with_matching_names() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("brief.pdf");
        std::fs::write(&path, b"brief").unwrap();
        let encoded_path = path.to_string_lossy().into_owned();

        let (_, normalized) =
            normalize_attachments(vec![attachment("brief.pdf", &encoded_path)]).unwrap();
        assert_eq!(normalized[0].name(), "brief.pdf");
        assert_eq!(
            normalized[0].path(),
            path.canonicalize().unwrap().to_string_lossy()
        );
        assert!(normalize_attachments(vec![attachment("brief.pdf", "brief.pdf")]).is_err());
        assert!(normalize_attachments(vec![attachment("wrong.pdf", &encoded_path)]).is_err());
        assert!(
            normalize_attachments(vec![
                attachment("brief.pdf", &encoded_path),
                attachment("brief.pdf", &encoded_path),
            ])
            .is_err()
        );
    }
    #[test]
    fn attachments_are_bounded_to_thirty_two_entries() {
        let descriptors = (0..33)
            .map(|index| attachment(&format!("{index}.txt"), format!("/tmp/{index}.txt")))
            .collect();
        assert!(normalize_attachments(descriptors).is_err());
    }
    #[test]
    fn directories_attach_as_a_single_path_entry_without_flattening() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("research");
        let nested = root.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        let file = nested.join("brief.md");
        std::fs::write(&file, b"brief").unwrap();
        let descriptor = TurnAttachmentSnapshot {
            name: "research".into(),
            path: root.to_string_lossy().into_owned(),
            kind: TurnAttachmentKindSnapshot::File,
            entry_kind: TurnAttachmentEntryKindSnapshot::Directory,
            files: vec![attachment("brief.md", file.to_string_lossy())],
        };

        let (display, native) = normalize_attachments(vec![descriptor]).unwrap();

        // The directory is attached by path, not flattened: one native Directory entry named after the
        // directory itself, and no expanded child files.
        assert_eq!(display.len(), 1);
        assert!(display[0].files.is_empty());
        assert_eq!(native.len(), 1);
        assert_eq!(native[0].name(), "research");
        assert_eq!(native[0].kind(), NativeTurnAttachmentKind::Directory);
    }
    #[test]
    fn directories_ignore_enumerated_files_so_stray_paths_do_not_leak() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().join("research");
        std::fs::create_dir(&root).unwrap();
        let outside = directory.path().join("outside.md");
        std::fs::write(&outside, b"outside").unwrap();
        // The front end may still enumerate files (even ones outside the directory); they are ignored.
        let descriptor = TurnAttachmentSnapshot {
            name: "research".into(),
            path: root.to_string_lossy().into_owned(),
            kind: TurnAttachmentKindSnapshot::File,
            entry_kind: TurnAttachmentEntryKindSnapshot::Directory,
            files: vec![attachment("outside.md", outside.to_string_lossy())],
        };

        let (_display, native) = normalize_attachments(vec![descriptor]).unwrap();

        // Only the directory itself is surfaced; the stray enumerated file never becomes an attachment.
        assert_eq!(native.len(), 1);
        assert_eq!(native[0].kind(), NativeTurnAttachmentKind::Directory);
    }
}
