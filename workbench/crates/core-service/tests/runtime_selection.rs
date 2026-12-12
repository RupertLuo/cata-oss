use std::path::PathBuf;

use catalyst_core_service::{RuntimeSelectionError, select_runtime};

#[test]
fn local_runtime_overrides_must_be_supplied_as_a_complete_set() {
    let error = select_runtime(
        Some(PathBuf::from("app-server")),
        None,
        None,
        PathBuf::from("runtime-lock.json"),
        PathBuf::from("skill-lock.json"),
        PathBuf::from("cache"),
    )
    .unwrap_err();
    assert_eq!(error, RuntimeSelectionError::IncompleteLocalOverride);
}
