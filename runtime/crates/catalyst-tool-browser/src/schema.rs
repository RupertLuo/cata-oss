use serde::Deserialize;
use serde_json::Map;
use serde_json::Value;
use serde_json::json;

use crate::BrowserToolError;

pub const BROWSER_ACTIONS: [&str; 15] = [
    "bind",
    "navigate",
    "extract",
    "exec",
    "tabs",
    "screenshot",
    "cookies",
    "cdp",
    "insert-text",
    "set-file-input",
    "frames",
    "network-capture-start",
    "network-capture-read",
    "wait-download",
    "close-window",
];

#[derive(Clone, Debug, Deserialize)]
pub struct BrowserRunInput {
    pub action: String,
    #[serde(default)]
    pub session: Option<String>,
    #[serde(flatten)]
    pub fields: Map<String, Value>,
}

impl BrowserRunInput {
    pub fn into_command(mut self, default_session: &str) -> Value {
        self.fields
            .insert("action".to_string(), Value::String(self.action));
        self.fields.insert(
            "session".to_string(),
            Value::String(self.session.unwrap_or_else(|| default_session.to_string())),
        );
        Value::Object(self.fields)
    }
}

pub fn browser_run_schema() -> Value {
    json!({
        "type": "object",
        "description": "Run one command against the browser visible in the Catalyst Electron side panel. Use extract for page text and exec only for targeted JavaScript inspection or interaction.",
        "properties": {
            "action": {
                "type": "string",
                "enum": BROWSER_ACTIONS,
                "description": "Command to run. navigate opens an HTTP(S) URL; extract returns bounded text from the current page; exec evaluates JavaScript; tabs manages pages; screenshot captures pixels; insert-text types into the focused field."
            },
            "session": { "type": "string", "description": "Browser session. Defaults to catalyst-agent-browser." },
            "url": { "type": "string", "description": "HTTP(S) URL for navigate or tabs new." },
            "code": {
                "type": "string",
                "description": "JavaScript for exec, evaluated immediately in the current page. Return only structured-cloneable, JSON-compatible data. An uninvoked top-level function expression such as () => ({title: document.title}) is invoked once for compatibility; prefer a direct expression or an IIFE. Keep returned text bounded."
            },
            "op": { "type": "string", "enum": ["list", "new", "select", "close"] },
            "page": { "type": "string" },
            "index": { "type": "integer" },
            "format": { "type": "string", "enum": ["png", "jpeg", "jpg"] },
            "quality": { "type": "integer" },
            "domain": { "type": "string" },
            "cdpMethod": { "type": "string" },
            "cdpParams": { "type": "object", "additionalProperties": true },
            "text": { "type": "string", "description": "Text for insert-text." },
            "files": { "type": "array", "items": { "type": "string" } },
            "selector": { "type": "string", "description": "CSS selector for extract or set-file-input. extract defaults to body." },
            "maxChars": { "type": "integer", "minimum": 1, "maximum": 100000, "description": "Maximum text characters returned by extract. Defaults to 12000." },
            "pattern": { "type": "string" },
            "surface": { "type": "string" },
            "windowMode": { "type": "string" }
        },
        "required": ["action"],
        "additionalProperties": false
    })
}

pub fn parse_browser_run_arguments(arguments: &str) -> Result<BrowserRunInput, BrowserToolError> {
    let parsed: BrowserRunInput =
        serde_json::from_str(arguments).map_err(|_| BrowserToolError::InvalidRequest)?;
    if !BROWSER_ACTIONS.contains(&parsed.action.as_str()) {
        return Err(BrowserToolError::InvalidRequest);
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_contains_every_browser_host_action() {
        let schema = browser_run_schema();
        assert_eq!(
            schema["properties"]["action"]["enum"],
            json!(BROWSER_ACTIONS)
        );
    }

    #[test]
    fn missing_session_uses_the_callers_default_session() {
        let input =
            parse_browser_run_arguments(r#"{"action":"navigate","url":"https://example.com"}"#)
                .unwrap();
        let command = input.into_command("catalyst-agent-browser:thread-a");
        assert_eq!(command["session"], "catalyst-agent-browser:thread-a");
        assert_eq!(command["url"], "https://example.com");
    }

    #[test]
    fn explicit_session_remains_authoritative() {
        let input = parse_browser_run_arguments(
            r#"{"action":"navigate","session":"selected-channel:article:1","url":"https://example.com"}"#,
        )
        .unwrap();
        let command = input.into_command("catalyst-agent-browser:thread-a");
        assert_eq!(command["session"], "selected-channel:article:1");
    }
}
