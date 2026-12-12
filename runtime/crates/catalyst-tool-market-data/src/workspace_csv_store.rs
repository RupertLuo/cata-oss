use codex_exec_server::{CreateDirectoryOptions, ExecutorFileSystem, WriteFileOptions};
use codex_utils_absolute_path::AbsolutePathBuf;
use codex_utils_path_uri::PathUri;
use serde_json::Value;

/// Subdirectory of the conversation workspace that holds materialized results.
const WORKSPACE_SUBDIRECTORY: &str = "market-data";

/// The conversation workspace a large result is written into.
///
/// Borrowed from the turn's first environment, so the file lands beside
/// whatever else the conversation is working on and `exec_command` can reach it
/// without any further plumbing.
pub struct WorkspaceSink<'a> {
    file_system: &'a dyn ExecutorFileSystem,
    cwd: &'a AbsolutePathBuf,
    /// Uniquifies the filename within a thread. Sourced from the tool call rather
    /// than the provider so nothing outside this process picks the path.
    call_id: &'a str,
}

impl<'a> WorkspaceSink<'a> {
    pub fn new(
        file_system: &'a dyn ExecutorFileSystem,
        cwd: &'a AbsolutePathBuf,
        call_id: &'a str,
    ) -> Self {
        Self {
            file_system,
            cwd,
            call_id,
        }
    }
}

/// Reduces a path component to `[A-Za-z0-9_-]`, mirroring how Core names image
/// artifacts.
///
/// Load-bearing: the write below deliberately bypasses the sandbox, so a component
/// carrying `..` or a separator would escape the workspace. Sanitising here makes
/// traversal impossible by construction rather than relying on a later check.
fn sanitize_component(value: &str) -> String {
    let sanitized: String = value
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() {
        "unnamed".to_string()
    } else {
        sanitized
    }
}

/// Renders one cell. JSON strings go out verbatim; everything else uses its JSON
/// form, so a null becomes empty rather than the text `null`.
fn csv_cell(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    }
}

/// RFC 4180 quoting: a cell holding a comma, quote or newline is wrapped and its
/// quotes doubled.
fn csv_escape(cell: &str) -> String {
    if cell.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", cell.replace('"', "\"\""))
    } else {
        cell.to_string()
    }
}

fn to_csv(fields: &[String], items: &[Vec<Value>]) -> String {
    let mut csv = String::new();
    let header: Vec<String> = fields.iter().map(|field| csv_escape(field)).collect();
    csv.push_str(&header.join(","));
    csv.push('\n');
    for item in items {
        let row: Vec<String> = (0..fields.len())
            .map(|index| csv_escape(&csv_cell(item.get(index))))
            .collect();
        csv.push_str(&row.join(","));
        csv.push('\n');
    }
    csv
}

impl WorkspaceSink<'_> {
    /// Writes the complete result as CSV and returns its path relative to the
    /// conversation working directory.
    ///
    /// The write intentionally passes no sandbox context, which routes it to the
    /// unsandboxed filesystem: this is tool-produced data landing in the conversation's
    /// own workspace, not the agent editing a user's files, and it has to succeed even
    /// under a read-only permission profile. Both path components are sanitised, so the
    /// target cannot leave `market-data/` no matter what the provider or the model sent.
    pub(crate) async fn write_csv(
        &self,
        dataset: &str,
        fields: &[String],
        items: &[Vec<Value>],
    ) -> std::io::Result<String> {
        let file_name = format!(
            "{}-{}.csv",
            sanitize_component(dataset),
            sanitize_component(self.call_id)
        );
        let directory = self.cwd.join(WORKSPACE_SUBDIRECTORY);
        let path = directory.join(&file_name);
        self.file_system
            .create_directory(
                &PathUri::from_abs_path(&directory),
                CreateDirectoryOptions {
                    recursive: true,
                    follow_symlinks: true,
                },
                None,
            )
            .await?;
        self.file_system
            .write_file(
                &PathUri::from_abs_path(&path),
                to_csv(fields, items).into_bytes(),
                WriteFileOptions::default(),
                None,
            )
            .await?;
        Ok(format!("{WORKSPACE_SUBDIRECTORY}/{file_name}"))
    }
}
