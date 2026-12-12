use super::*;
use crate::application::artifacts::ports::ArtifactSessionProvider;
use crate::infrastructure::artifacts::{
    completed_output_store::NativeCompletedOutputStore,
    workspace_artifact_repository::WorkspaceArtifactRepository,
};
use crate::infrastructure::sqlite::SharedDatabase;
use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
use codex_extension_api::{TurnAbortInput, TurnInputEnvironment};
use codex_protocol::protocol::{ErrorEvent, TurnAbortReason};
use sha2::{Digest, Sha256};
use std::{fs, marker::PhantomData, sync::Mutex};

fn reference(path: &str, bytes: &[u8]) -> String {
    format!(
        "```cata-visualization\n{}\n```",
        serde_json::json!({ "version": 1, "path": path, "digest": format!("{:x}", Sha256::digest(bytes)), "title": "Synthetic" })
    )
}

#[tokio::test]
async fn native_completed_output_snapshots_are_scoped_immutable_and_skip_failed_or_aborted_turns() {
    let temp = tempfile::tempdir().unwrap();
    let cwd = fs::canonicalize(temp.path())
        .unwrap()
        .join("native-workspace");
    fs::create_dir_all(cwd.join("charts")).unwrap();
    let database: SharedDatabase = Arc::new(Mutex::new(
        WorkspaceDatabase::open(temp.path().join("workspace.sqlite3")).unwrap(),
    ));
    let root = temp.path().join("artifacts");
    let extension =
        crate::bootstrap::artifacts::build_artifact_capture(database.clone(), root.clone());
    let repository = WorkspaceArtifactRepository::new(database, root);
    let session = ExtensionData::new("session");
    let thread = ExtensionData::new("native-thread");
    let first = b"<!doctype html><h1>Version 1</h1>";
    fs::write(cwd.join("charts/result.html"), first).unwrap();
    let text = reference("charts/result.html", first);
    let run = |id: &str| ExtensionData::new(id);
    let turn = run("native-turn");
    let environment = || TurnInputEnvironment {
        environment_id: "local".into(),
        cwd: codex_utils_path_uri::PathUri::from_host_native_path(&cwd).unwrap(),
        is_primary: true,
        _lifetime: PhantomData,
    };
    let contribution = extension
        .contribute(
            TurnInputContext {
                turn_id: "native-turn".into(),
                user_input: vec![],
                environments: vec![environment()],
            },
            None,
            &session,
            &thread,
            &turn,
        )
        .await;
    assert!(contribution.is_empty());
    for _ in 0..2 {
        extension
            .on_turn_stop(TurnStopInput {
                last_agent_message: Some(&text),
                error: None,
                session_store: &session,
                thread_store: &thread,
                turn_store: &turn,
            })
            .await;
    }
    let first_snapshot = {
        let access = repository.open().unwrap();
        let artifacts = access.list().unwrap();
        assert_eq!(artifacts.len(), 1);
        assert_eq!(
            (
                &*artifacts[0].provenance.thread_id,
                &*artifacts[0].provenance.turn_id,
                &*artifacts[0].source_relative_path
            ),
            ("native-thread", "native-turn", "charts/result.html")
        );
        assert_eq!(
            access
                .content(&artifacts[0].id, 1024)
                .unwrap()
                .unwrap()
                .bytes,
            first
        );
        artifacts[0].clone()
    };
    let second = b"<!doctype html><h1>Version 2</h1>";
    fs::write(cwd.join("charts/result.html"), second).unwrap();
    let next_text = reference("charts/result.html", second);
    extension
        .on_turn_stop(TurnStopInput {
            last_agent_message: Some(&next_text),
            error: None,
            session_store: &session,
            thread_store: &thread,
            turn_store: &turn,
        })
        .await;
    assert_eq!(repository.open().unwrap().list().unwrap().len(), 1);
    let next = run("next-turn");
    next.insert(NativeTurnDirectory(cwd.to_string_lossy().into()));
    let error = ErrorEvent {
        message: "Synthetic failed generation".into(),
        codex_error_info: None,
        misalignment: None,
    };
    extension
        .on_turn_stop(TurnStopInput {
            last_agent_message: Some(&next_text),
            error: Some(&error),
            session_store: &session,
            thread_store: &thread,
            turn_store: &next,
        })
        .await;
    extension
        .on_turn_abort(TurnAbortInput {
            reason: TurnAbortReason::Interrupted,
            session_store: &session,
            thread_store: &thread,
            turn_store: &next,
        })
        .await;
    assert_eq!(repository.open().unwrap().list().unwrap().len(), 1);
    extension
        .on_turn_stop(TurnStopInput {
            last_agent_message: Some(&next_text),
            error: None,
            session_store: &session,
            thread_store: &thread,
            turn_store: &next,
        })
        .await;
    let access = repository.open().unwrap();
    assert_eq!(access.list().unwrap().len(), 2);
    assert_eq!(
        access
            .content(&first_snapshot.id, 1024)
            .unwrap()
            .unwrap()
            .bytes,
        first
    );
}

#[test]
fn completed_files_refuse_escape_symlink_hash_mismatch_and_size_overflow() {
    use crate::application::artifacts::completed_output_capture::{
        CaptureCandidate, CompletedOutputStore,
    };
    let temp = tempfile::tempdir().unwrap();
    let cwd = fs::canonicalize(temp.path()).unwrap().join("workspace");
    fs::create_dir_all(&cwd).unwrap();
    fs::write(cwd.join("result.html"), b"abcd").unwrap();
    fs::write(temp.path().join("outside.html"), b"abcd").unwrap();
    let database = Arc::new(Mutex::new(
        WorkspaceDatabase::open(temp.path().join("workspace.sqlite3")).unwrap(),
    ));
    let store = NativeCompletedOutputStore::new(database.clone(), temp.path().join("artifacts"));
    for candidate in [
        CaptureCandidate {
            path: "../outside.html".into(),
            expected_digest: None,
            max_bytes: 100,
        },
        CaptureCandidate {
            path: temp.path().join("outside.html").to_string_lossy().into(),
            expected_digest: None,
            max_bytes: 100,
        },
        CaptureCandidate {
            path: "result.html".into(),
            expected_digest: Some("a".repeat(64)),
            max_bytes: 100,
        },
        CaptureCandidate {
            path: "result.html".into(),
            expected_digest: None,
            max_bytes: 3,
        },
    ] {
        assert!(
            store
                .capture("native-thread", "turn", cwd.to_str().unwrap(), &candidate)
                .is_err()
        );
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(temp.path(), cwd.join("linked")).unwrap();
        let candidate = CaptureCandidate {
            path: "linked/outside.html".into(),
            expected_digest: None,
            max_bytes: 100,
        };
        assert!(
            store
                .capture("native-thread", "turn", cwd.to_str().unwrap(), &candidate)
                .is_err()
        );
        std::os::unix::fs::symlink(cwd.join("result.html"), cwd.join("linked.html")).unwrap();
        assert!(
            store
                .capture(
                    "native-thread",
                    "turn",
                    cwd.to_str().unwrap(),
                    &CaptureCandidate {
                        path: "linked.html".into(),
                        ..candidate
                    }
                )
                .is_err()
        );
    }
    let repo = WorkspaceArtifactRepository::new(database, temp.path().join("artifacts"));
    assert!(repo.open().unwrap().list().unwrap().is_empty());
}

#[tokio::test]
async fn completed_ppt_link_and_evidence_reference_reach_the_existing_artifact_catalog() {
    let temp = tempfile::tempdir().unwrap();
    let cwd = fs::canonicalize(temp.path())
        .unwrap()
        .join("native-workspace");
    fs::create_dir_all(cwd.join("sources")).unwrap();
    // PPTX package validity belongs to the Workbench delivery preflight, not snapshot selection.
    fs::write(cwd.join("deck.pptx"), b"synthetic deck bytes").unwrap();
    let csv = b"period,revenue\n2025,100\n";
    fs::write(cwd.join("sources/data.csv"), csv).unwrap();
    let text = format!(
        "[Deck](<{}>)\n```cata-evidence\n{}\n```",
        cwd.join("deck.pptx").display(),
        serde_json::json!({
            "version": 1, "title": "Revenue", "source": { "type": "artifact", "path": "sources/data.csv", "digest": format!("{:x}", Sha256::digest(csv)), "table": {"row":2} }
        })
    );
    let database = Arc::new(Mutex::new(
        WorkspaceDatabase::open(temp.path().join("workspace.sqlite3")).unwrap(),
    ));
    let root = temp.path().join("artifacts");
    let extension =
        crate::bootstrap::artifacts::build_artifact_capture(database.clone(), root.clone());
    let repository = WorkspaceArtifactRepository::new(database, root);
    let session = ExtensionData::new("session");
    let thread = ExtensionData::new("ppt-child");
    let turn = ExtensionData::new("native-turn");
    // Completion without host-resolved cwd cannot capture a model-supplied absolute path.
    extension
        .on_turn_stop(TurnStopInput {
            last_agent_message: Some(&text),
            error: None,
            session_store: &session,
            thread_store: &thread,
            turn_store: &turn,
        })
        .await;
    assert!(repository.open().unwrap().list().unwrap().is_empty());
    turn.insert(NativeTurnDirectory(cwd.to_string_lossy().into()));
    extension
        .on_turn_stop(TurnStopInput {
            last_agent_message: Some(&text),
            error: None,
            session_store: &session,
            thread_store: &thread,
            turn_store: &turn,
        })
        .await;
    let access = repository.open().unwrap();
    let mut snapshots = access.list().unwrap();
    snapshots.sort_by(|left, right| left.source_relative_path.cmp(&right.source_relative_path));
    assert_eq!(snapshots.len(), 2);
    assert_eq!(
        snapshots
            .iter()
            .map(|item| (
                &*item.source_relative_path,
                &*item.provenance.thread_id,
                &*item.provenance.turn_id
            ))
            .collect::<Vec<_>>(),
        vec![
            ("deck.pptx", "ppt-child", "native-turn"),
            ("sources/data.csv", "ppt-child", "native-turn")
        ]
    );
    assert_eq!(
        access
            .content(&snapshots[0].id, 1024)
            .unwrap()
            .unwrap()
            .bytes,
        b"synthetic deck bytes"
    );
    assert_eq!(
        access
            .content(&snapshots[1].id, 1024)
            .unwrap()
            .unwrap()
            .bytes,
        csv
    );
}

#[tokio::test]
async fn inline_calculation_captures_its_secondary_input_as_an_immutable_scoped_snapshot() {
    let temp = tempfile::tempdir().unwrap();
    let cwd = fs::canonicalize(temp.path())
        .unwrap()
        .join("native-workspace");
    fs::create_dir_all(cwd.join("sources")).unwrap();
    let observed = b"group,count\nA,10\nB,20\n";
    let population = b"group,count\nA,40\nB,60\n";
    fs::write(cwd.join("sources/observed.csv"), observed).unwrap();
    fs::write(cwd.join("sources/population.csv"), population).unwrap();
    let source = |path: &str, bytes: &[u8]| {
        serde_json::json!({
            "type": "artifact", "path": path, "digest": format!("{:x}", Sha256::digest(bytes))
        })
    };
    let main_source = source("sources/observed.csv", observed);
    let secondary_source = source("sources/population.csv", population);
    let range = serde_json::json!({"startRow": 2, "endRow": 3, "startColumn": 2, "endColumn": 2});
    let reference = serde_json::json!({
        "version": 1, "title": "Combined coverage", "source": main_source,
        "calculation": {
            "version": 1,
            "inputs": [
                {"id": "observed", "label": "Observed count", "kind": "table", "source": main_source, "ranges": [range], "reduce": "sum"},
                {"id": "population", "label": "Population count", "kind": "table", "source": secondary_source, "ranges": [range], "reduce": "sum"}
            ],
            "steps": [{"id": "coverage", "op": "divide", "args": ["observed", "population"]}],
            "result": {"ref": "coverage", "format": "percent", "digits": 1, "expected": "30.0%"}
        }
    });
    // The secondary file is mentioned only inside the inline calculation, never in a standalone link.
    let encoded: String = serde_json::to_vec(&reference)
        .unwrap()
        .iter()
        .map(|byte| format!("%{byte:02X}"))
        .collect();
    let text = format!("Coverage is [30.0%](cata-evidence:{encoded}).");
    let database = Arc::new(Mutex::new(
        WorkspaceDatabase::open(temp.path().join("workspace.sqlite3")).unwrap(),
    ));
    let root = temp.path().join("artifacts");
    let extension =
        crate::bootstrap::artifacts::build_artifact_capture(database.clone(), root.clone());
    let repository = WorkspaceArtifactRepository::new(database, root);
    let session = ExtensionData::new("session");
    let thread = ExtensionData::new("calculation-thread");
    let turn = ExtensionData::new("calculation-turn");
    turn.insert(NativeTurnDirectory(cwd.to_string_lossy().into()));
    extension
        .on_turn_stop(TurnStopInput {
            last_agent_message: Some(&text),
            error: None,
            session_store: &session,
            thread_store: &thread,
            turn_store: &turn,
        })
        .await;
    fs::write(
        cwd.join("sources/population.csv"),
        b"group,count\nA,0\nB,0\n",
    )
    .unwrap();
    let access = repository.open().unwrap();
    let mut snapshots = access.list().unwrap();
    snapshots.sort_by(|left, right| left.source_relative_path.cmp(&right.source_relative_path));
    assert_eq!(snapshots.len(), 2);
    for snapshot in &snapshots {
        assert_eq!(snapshot.provenance.thread_id, "calculation-thread");
        assert_eq!(snapshot.provenance.turn_id, "calculation-turn");
    }
    assert_eq!(snapshots[0].source_relative_path, "sources/observed.csv");
    assert_eq!(snapshots[1].source_relative_path, "sources/population.csv");
    assert_eq!(
        access
            .content(&snapshots[0].id, 1024)
            .unwrap()
            .unwrap()
            .bytes,
        observed
    );
    assert_eq!(
        access
            .content(&snapshots[1].id, 1024)
            .unwrap()
            .unwrap()
            .bytes,
        population
    );
}
