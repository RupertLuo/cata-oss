//! Explicit completed deliverables select candidates; the host and filesystem prove their identity.
use pulldown_cmark::{CodeBlockKind, Event, Parser, Tag, TagEnd};
use std::collections::BTreeSet;
use std::sync::Arc;

pub(crate) const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
const MAX_CANDIDATES: usize = 16;

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct CaptureCandidate {
    pub path: String,
    pub expected_digest: Option<String>,
    pub max_bytes: usize,
}

/// Immutable file storage behind a trusted native completion, never a renderer request.
pub(crate) trait CompletedOutputStore: Send + Sync {
    fn capture(
        &self,
        thread_id: &str,
        turn_id: &str,
        cwd: &str,
        candidate: &CaptureCandidate,
    ) -> Result<(), String>;
}

pub(crate) struct CompletedOutputCapture {
    store: Arc<dyn CompletedOutputStore>,
}
impl CompletedOutputCapture {
    pub(crate) fn new(store: Arc<dyn CompletedOutputStore>) -> Self {
        Self { store }
    }
    pub(crate) fn capture(&self, thread_id: &str, turn_id: &str, cwd: &str, text: &str) -> usize {
        let mut failures = 0;
        for candidate in candidates(text) {
            if self
                .store
                .capture(thread_id, turn_id, cwd, &candidate)
                .is_err()
            {
                failures += 1;
            }
        }
        failures
    }
}

fn candidates(text: &str) -> Vec<CaptureCandidate> {
    if text.len() > MAX_OUTPUT_BYTES {
        return Vec::new();
    }
    let mut selected = Vec::new();
    let mut seen = BTreeSet::new();
    let mut code_fence: Option<String> = None;
    for event in Parser::new(text) {
        let batch = match event {
            Event::Start(Tag::CodeBlock(kind)) => {
                code_fence = match kind {
                    CodeBlockKind::Fenced(kind) => Some(format!("{kind}\n")),
                    CodeBlockKind::Indented => None,
                };
                None
            }
            Event::Text(text) if code_fence.is_some() => {
                if let Some(body) = code_fence.as_mut() {
                    if body.len() <= 16384 {
                        body.push_str(&text);
                    }
                }
                None
            }
            Event::End(TagEnd::CodeBlock) => code_fence
                .take()
                .and_then(|body| reference_candidates(&body)),
            Event::Start(Tag::Link { dest_url, .. }) => link_candidates(&dest_url),
            _ => None,
        };
        if let Some(batch) = batch {
            let mut batch_seen = BTreeSet::new();
            let pending: Vec<_> = batch
                .into_iter()
                .filter(|candidate| {
                    let key = (candidate.path.clone(), candidate.expected_digest.clone());
                    !seen.contains(&key) && batch_seen.insert(key)
                })
                .collect();
            // A calculation needs every declared source. Never capture just
            // the first inputs of an over-budget declaration and imply a full chain.
            if selected.len() + pending.len() > MAX_CANDIDATES {
                continue;
            }
            for candidate in pending {
                seen.insert((candidate.path.clone(), candidate.expected_digest.clone()));
                selected.push(candidate);
            }
            if selected.len() == MAX_CANDIDATES {
                break;
            }
        }
    }
    selected
}

fn link_candidates(destination: &str) -> Option<Vec<CaptureCandidate>> {
    if let Some(encoded) = destination.strip_prefix("cata-evidence:") {
        // Same versioned reference as a source card; the link does not grant file access.
        if destination.len() > 16384 {
            return None;
        }
        let json = percent_encoding::percent_decode_str(encoded)
            .decode_utf8()
            .ok()?;
        let value: serde_json::Value = serde_json::from_str(&json).ok()?;
        let title = value.get("title")?.as_str()?;
        // Match JavaScript String.length in the desktop reference contract.
        if title.encode_utf16().count() > 200 {
            return None;
        }
        return reference_candidates(&format!("cata-evidence\n{json}"));
    }
    if destination.len() <= 4096
        && destination.to_ascii_lowercase().ends_with(".pptx")
        && !destination.contains("://")
    {
        return Some(vec![CaptureCandidate {
            path: destination.to_owned(),
            expected_digest: None,
            max_bytes: 32 * 1024 * 1024,
        }]);
    }
    None
}

fn reference_candidates(body: &str) -> Option<Vec<CaptureCandidate>> {
    if body.len() > 16384 {
        return None;
    }
    let (kind, json) = body.split_once('\n')?;
    if !matches!(kind, "cata-visualization" | "cata-evidence") {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(json).ok()?;
    if value.get("version")?.as_u64()? != 1 {
        return None;
    }
    let source = if kind == "cata-evidence" {
        let source = value.get("source")?;
        if source.get("type")?.as_str()? != "artifact" {
            return None;
        }
        source
    } else {
        &value
    };
    let mut selected = vec![source_candidate(source, kind == "cata-visualization")?];
    if kind == "cata-evidence" {
        if let Some(calculation) = value.get("calculation") {
            if calculation.get("version")?.as_u64()? != 1 {
                return None;
            }
            let inputs = calculation.get("inputs")?.as_array()?;
            if inputs.is_empty() || inputs.len() > 16 {
                return None;
            }
            for input in inputs {
                // Only the declared input-source seam is traversed. Formula,
                // notes and arbitrary nested JSON never grant extra file reads.
                if !matches!(input.get("kind")?.as_str()?, "table" | "extractedNumber") {
                    return None;
                }
                let input_source = input.get("source")?;
                if input_source.get("type")?.as_str()? != "artifact" {
                    return None;
                }
                selected.push(source_candidate(input_source, false)?);
            }
        }
    }
    Some(selected)
}

fn source_candidate(source: &serde_json::Value, visualization: bool) -> Option<CaptureCandidate> {
    let path = source.get("path")?.as_str()?;
    let digest = source.get("digest")?.as_str()?;
    if path.is_empty()
        || path.encode_utf16().count() > 512
        || path.contains(['\\', ':', '\0'])
        || path.split('/').any(|part| matches!(part, "" | "." | ".."))
        || digest.len() != 64
        || !digest
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        || (visualization && !path.ends_with(".html"))
    {
        return None;
    }
    Some(CaptureCandidate {
        path: path.into(),
        expected_digest: Some(digest.into()),
        max_bytes: if visualization {
            1024 * 1024
        } else {
            32 * 1024 * 1024
        },
    })
}

#[cfg(test)]
#[path = "completed_output_capture_tests.rs"]
mod tests;
