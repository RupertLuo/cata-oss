use catalyst_core_service::{
    ConversationWorkspaceStore, ManagedFileEntryKind, WorkspaceFileService,
    canonical_managed_thread_root,
};

#[test]
fn managed_root_lists_sorted_pages_and_reports_changes_without_deleting_workspace() {
    let temp = tempfile::tempdir().unwrap();
    let store = ConversationWorkspaceStore::new(temp.path().join("conversation-workspaces-v1"));
    let prepared = store.prepare().unwrap();
    let cwd = prepared.cwd().to_path_buf();
    std::fs::write(cwd.join("b.txt"), b"b").unwrap();
    std::fs::write(cwd.join("a.txt"), b"a").unwrap();
    prepared.commit();

    let service = WorkspaceFileService::default();
    let first = service.list_managed("thread:one", &cwd, "", 0, 1).unwrap();
    assert_eq!(first.entries[0].relative_path, "a.txt");
    assert_eq!(first.entries[0].kind, ManagedFileEntryKind::File);
    assert_eq!(first.next_offset, Some(1));

    let baseline = service
        .read_managed_invalidations("thread:one", &cwd)
        .unwrap();
    std::fs::write(cwd.join("c.txt"), b"c").unwrap();
    let changed = service
        .read_managed_invalidations("thread:one", &cwd)
        .unwrap();
    assert!(changed.revision > baseline.revision);
    assert_eq!(changed.changed_paths, vec!["c.txt"]);
    assert!(!changed.full_rescan);
    assert!(cwd.is_dir());
}

#[test]
fn managed_root_rejects_the_store_root_siblings_and_hidden_paths() {
    let temp = tempfile::tempdir().unwrap();
    let store = ConversationWorkspaceStore::new(temp.path().join("conversation-workspaces-v1"));
    let prepared = store.prepare().unwrap();
    let cwd = prepared.cwd().to_path_buf();
    prepared.commit();
    let outside = temp.path().join("outside");
    std::fs::create_dir(&outside).unwrap();

    assert!(canonical_managed_thread_root(store.root(), &outside).is_err());
    assert!(canonical_managed_thread_root(store.root(), store.root()).is_err());
    let service = WorkspaceFileService::default();
    assert!(
        service
            .list_managed("thread:one", &cwd, "../outside", 0, 20)
            .is_err()
    );
    assert!(
        service
            .list_managed("thread:one", &cwd, ".hidden", 0, 20)
            .is_err()
    );
}

#[test]
fn committed_workspace_survives_service_drop() {
    let temp = tempfile::tempdir().unwrap();
    let store = ConversationWorkspaceStore::new(temp.path().join("conversation-workspaces-v1"));
    let prepared = store.prepare().unwrap();
    let cwd = prepared.cwd().to_path_buf();
    prepared.commit();
    {
        let service = WorkspaceFileService::default();
        service.list_managed("thread:one", &cwd, "", 0, 20).unwrap();
    }
    assert!(cwd.is_dir());
}

#[test]
fn managed_root_accepts_new_task_names_and_legacy_workspace_ids() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("conversation-workspaces-v1");
    for workspace_id in ["task-000001", "0123456789abcdef"] {
        let cwd = root.join(workspace_id).join("w");
        std::fs::create_dir_all(&cwd).unwrap();
        assert_eq!(
            canonical_managed_thread_root(&root, &cwd).unwrap(),
            std::fs::canonicalize(&cwd).unwrap(),
        );
    }
}
