use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) fn missing_document_runtime_root() -> PathBuf {
    std::env::temp_dir().join(format!(
        "catalyst-test-missing-runtime-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock follows Unix epoch")
            .as_nanos()
    ))
}
