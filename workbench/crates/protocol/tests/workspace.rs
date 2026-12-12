use catalyst_protocol::{
    FileInvalidationReadResponse, FileListParams, FileListResponse, FuzzyFileSearchParams,
    FuzzyFileSearchResponse, PlacementListParams, PlacementMoveParams, PlacementSnapshot,
    PlacementTargetSnapshot, ProjectListResponse, ProjectOpenParams, ProjectRemoveParams,
    ProjectSnapshot, TaskArchiveParams, TaskArchiveStrategy, TaskCreateParams, TaskListParams,
    TaskMoveParams, TaskRenameParams,
};
use serde_json::json;

#[test]
fn workspace_snapshots_keep_the_pinned_wire_shape() {
    let projects: ProjectListResponse = serde_json::from_value(json!({
        "projects": [{
            "id": "project-1",
            "name": "Alpha",
            "root": "D:\\work\\alpha",
            "createdAt": 10,
            "updatedAt": 11
        }]
    }))
    .unwrap();
    assert_eq!(projects.projects[0].name, "Alpha");

    let placement: PlacementSnapshot = serde_json::from_value(json!({
        "threadId": "thread-1",
        "target": {"type": "task", "projectId": "project-1", "taskId": "task-1"},
        "revision": 7,
        "updatedAt": 12
    }))
    .unwrap();
    assert_eq!(placement.revision, 7);
}

#[test]
fn file_and_search_contracts_are_exact() {
    assert_eq!(
        serde_json::to_value(FileListParams {
            project_id: "project-1".into(),
            relative_directory: "src".into(),
            offset: 20,
            limit: 50,
        })
        .unwrap(),
        json!({"projectId":"project-1","relativeDirectory":"src","offset":20,"limit":50})
    );
    let files: FileListResponse = serde_json::from_value(json!({
        "entries":[{"relativePath":"src/lib.rs","name":"lib.rs","kind":"file","size":9,"modifiedAt":10}],
        "newEntries":["src/lib.rs"],"nextOffset":null,"revision":"rev-1"
    })).unwrap();
    assert_eq!(files.entries[0].relative_path, "src/lib.rs");
    let invalidations: FileInvalidationReadResponse = serde_json::from_value(json!({
        "revision":2,"changedPaths":["src/lib.rs"],"fullRescan":false
    }))
    .unwrap();
    assert_eq!(invalidations.revision, 2);
    assert_eq!(
        serde_json::to_value(FuzzyFileSearchParams {
            query: "lib".into(),
            roots: vec!["D:\\project".into()],
            cancellation_token: None,
        })
        .unwrap(),
        json!({"query":"lib","roots":["D:\\project"],"cancellationToken":null})
    );
    let search: FuzzyFileSearchResponse = serde_json::from_value(json!({"files":[{
        "root":"D:\\project","path":"D:\\project\\src\\lib.rs","match_type":"file",
        "file_name":"lib.rs","score":1.0,"indices":[0,1,2]
    }]}))
    .unwrap();
    assert_eq!(search.files.len(), 1);
    assert!(
        serde_json::from_value::<FileListResponse>(json!({
            "entries":[],"newEntries":[],"nextOffset":null,"revision":"x","nativeRoot":"D:\\secret"
        }))
        .is_err()
    );
    assert!(
        serde_json::from_value::<FuzzyFileSearchResponse>(json!({
            "files":[],"raw":"upstream"
        }))
        .is_err()
    );
}

#[test]
fn workspace_mutations_serialize_camel_case_requests() {
    assert_eq!(
        serde_json::to_value(ProjectOpenParams {
            id: "project-1".into(),
            name: "Alpha".into(),
            root: "D:\\work\\alpha".into(),
            client_request_id: "request-1".into(),
        })
        .unwrap(),
        json!({
            "id": "project-1",
            "name": "Alpha",
            "root": "D:\\work\\alpha",
            "clientRequestId": "request-1"
        })
    );
    assert_eq!(
        serde_json::to_value(ProjectRemoveParams {
            project_id: "project-1".into(),
            client_request_id: "request-2".into(),
        })
        .unwrap(),
        json!({"projectId": "project-1", "clientRequestId": "request-2"})
    );
    assert_eq!(
        serde_json::to_value(TaskCreateParams {
            id: "task-1".into(),
            project_id: "project-1".into(),
            parent_task_id: None,
            title: "Research".into(),
            client_request_id: "request-3".into(),
        })
        .unwrap(),
        json!({
            "id": "task-1",
            "projectId": "project-1",
            "parentTaskId": null,
            "title": "Research",
            "clientRequestId": "request-3"
        })
    );
    assert_eq!(
        serde_json::to_value(TaskRenameParams {
            task_id: "task-1".into(),
            title: "Renamed".into(),
        })
        .unwrap(),
        json!({"taskId": "task-1", "title": "Renamed"})
    );
    assert_eq!(
        serde_json::to_value(TaskMoveParams {
            task_id: "task-1".into(),
            parent_task_id: Some("parent-1".into()),
        })
        .unwrap(),
        json!({"taskId": "task-1", "parentTaskId": "parent-1"})
    );
    assert_eq!(
        serde_json::to_value(TaskArchiveParams {
            task_id: "task-1".into(),
            strategy: Some(TaskArchiveStrategy::ArchiveSubtree),
        })
        .unwrap(),
        json!({"taskId": "task-1", "strategy": "archiveSubtree"})
    );
}

#[test]
fn placement_targets_keep_catalyst_wire_shape() {
    assert_eq!(
        serde_json::to_value(PlacementMoveParams {
            thread_id: "thread-1".into(),
            target: PlacementTargetSnapshot::Task {
                project_id: "project-1".into(),
                task_id: "task-1".into(),
            },
            expected_revision: 7,
        })
        .unwrap(),
        json!({
            "threadId": "thread-1",
            "target": {"type": "task", "projectId": "project-1", "taskId": "task-1"},
            "expectedRevision": 7
        })
    );
    assert_eq!(
        serde_json::to_value(PlacementTargetSnapshot::Temporary).unwrap(),
        json!({"type": "temporary"})
    );
    assert_eq!(
        serde_json::to_value(PlacementTargetSnapshot::ProjectRoot {
            project_id: "project-1".into(),
        })
        .unwrap(),
        json!({"type": "projectRoot", "projectId": "project-1"})
    );
}

#[test]
fn workspace_queries_serialize_and_unknown_fields_are_rejected() {
    assert_eq!(
        serde_json::to_value(TaskListParams {
            project_id: "project-1".into()
        })
        .unwrap(),
        json!({"projectId": "project-1"})
    );
    assert_eq!(
        serde_json::to_value(PlacementListParams {
            thread_ids: vec!["thread-1".into(), "thread-2".into()],
        })
        .unwrap(),
        json!({"threadIds": ["thread-1", "thread-2"]})
    );
    assert!(
        serde_json::from_value::<ProjectSnapshot>(json!({
            "id": "project-1",
            "name": "Alpha",
            "root": "D:\\work\\alpha",
            "createdAt": 10,
            "updatedAt": 11,
            "unexpected": true
        }))
        .is_err()
    );
}
