use catalyst_desktop_core::application::file_tree_service::{
    FileEntryKind, FileTreeError, HiddenFilePolicy,
};
use catalyst_desktop_core::application::ports::workspace_watcher::WorkspaceInvalidation;
use catalyst_desktop_core::infrastructure::fs::native_file_tree::NativeFileTree;
use catalyst_desktop_core::infrastructure::fs::native_workspace_watcher::{
    EventCoalescer, NativeWorkspaceWatcher,
};
use std::fs;
use std::time::Duration;

#[test]
fn directory_pages_are_stable_sorted_and_hide_dotfiles() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join("b-dir")).unwrap();
    fs::create_dir(root.path().join("a-dir")).unwrap();
    fs::write(root.path().join("z.txt"), "z").unwrap();
    fs::write(root.path().join("a.txt"), "a").unwrap();
    fs::write(root.path().join(".secret"), "hidden").unwrap();
    let service = NativeFileTree::new(root.path(), HiddenFilePolicy::Exclude).unwrap();

    let first = service.list_directory("", 0, 2).unwrap();
    let second = service
        .list_directory("", first.next_offset.unwrap(), 2)
        .unwrap();

    assert_eq!(
        first
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>(),
        ["a-dir", "b-dir"]
    );
    assert!(
        first
            .entries
            .iter()
            .all(|entry| entry.kind == FileEntryKind::Directory)
    );
    assert_eq!(
        second
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>(),
        ["a.txt", "z.txt"]
    );
    assert_eq!(first.revision, second.revision);
    assert_eq!(second.next_offset, None);
}

#[test]
fn path_traversal_and_missing_roots_fail_closed() {
    let root = tempfile::tempdir().unwrap();
    let service = NativeFileTree::new(root.path(), HiddenFilePolicy::Include).unwrap();
    let traversal = service.list_directory("../", 0, 20);
    assert!(matches!(traversal, Err(FileTreeError::PathEscape { .. })));

    let missing = root.path().join("missing");
    assert!(matches!(
        NativeFileTree::new(&missing, HiddenFilePolicy::Include),
        Err(FileTreeError::MissingRoot { .. })
    ));
}

#[test]
fn symlink_escape_is_rejected_when_the_platform_can_create_it() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("private.txt"), "private").unwrap();
    let link = root.path().join("outside");
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_dir(outside.path(), &link).is_ok();
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(outside.path(), &link).is_ok();
    if !linked {
        return;
    }
    let service = NativeFileTree::new(root.path(), HiddenFilePolicy::Include).unwrap();
    assert!(matches!(
        service.list_directory("outside", 0, 20),
        Err(FileTreeError::PathEscape { .. })
    ));
}

#[test]
fn directory_pages_do_not_expose_symlink_entries() {
    let root = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("private.txt"), "private").unwrap();
    let link = root.path().join("outside");
    #[cfg(windows)]
    let linked = std::os::windows::fs::symlink_dir(outside.path(), &link).is_ok();
    #[cfg(unix)]
    let linked = std::os::unix::fs::symlink(outside.path(), &link).is_ok();
    if !linked {
        return;
    }

    let service = NativeFileTree::new(root.path(), HiddenFilePolicy::Include).unwrap();
    let page = service.list_directory("", 0, 20).unwrap();

    assert!(page.entries.iter().all(|entry| entry.name != "outside"));
}

#[test]
fn delete_file_removes_only_an_existing_file_inside_the_project() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir(root.path().join("folder")).unwrap();
    fs::write(root.path().join("folder/report.md"), "draft").unwrap();
    let service = NativeFileTree::new(root.path(), HiddenFilePolicy::Include).unwrap();

    assert!(service.delete_file("folder/report.md").unwrap());
    assert!(!service.delete_file("folder/report.md").unwrap());

    assert!(!root.path().join("folder/report.md").exists());
    assert!(root.path().join("folder").exists());
    assert!(matches!(
        service.delete_file("folder"),
        Err(FileTreeError::NotFile { .. })
    ));
    assert!(matches!(
        service.delete_file("../outside.txt"),
        Err(FileTreeError::PathEscape { .. })
    ));
}

#[test]
fn watcher_reports_changes_and_overflow_forces_full_rescan() {
    let root = tempfile::tempdir().unwrap();
    let mut watcher = NativeWorkspaceWatcher::watch(root.path()).unwrap();
    fs::write(root.path().join("created.txt"), "one").unwrap();
    let first = watcher
        .recv_timeout(Duration::from_secs(5))
        .expect("create invalidation");
    assert!(matches!(
        first,
        WorkspaceInvalidation::PathsChanged { revision: 1, .. }
    ));

    let mut coalescer = EventCoalescer::default();
    coalescer.record_path("a.txt".into());
    coalescer.record_path("a.txt".into());
    let changed = coalescer.flush().unwrap();
    assert!(
        matches!(changed, WorkspaceInvalidation::PathsChanged { revision: 1, ref paths } if paths.len() == 1)
    );
    coalescer.record_overflow();
    assert_eq!(
        coalescer.flush(),
        Some(WorkspaceInvalidation::FullRescan { revision: 2 })
    );
}
