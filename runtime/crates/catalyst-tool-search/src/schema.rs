use crate::types::SearchCapabilities;
use crate::types::SearchError;
use crate::types::WebRunArguments;
use serde_json::Map;
use serde_json::Value;
use serde_json::json;

pub fn web_run_schema(capabilities: &SearchCapabilities) -> Result<Value, SearchError> {
    let mut query_properties = Map::from_iter([(
        "q".to_string(),
        json!({
            "type": "string",
            "description": "Search query."
        }),
    )]);
    if capabilities.supports_domains {
        query_properties.insert(
            "domains".to_string(),
            json!({
                "type": "array",
                "description": "Optional domains to include.",
                "items": { "type": "string" }
            }),
        );
    }
    if capabilities.supports_recency {
        query_properties.insert(
            "recency".to_string(),
            json!({
                "type": "integer",
                "description": "Optional maximum age in days."
            }),
        );
    }
    if !capabilities.scopes.is_empty() {
        query_properties.insert(
            "scope".to_string(),
            json!({
                "type": "string",
                "description": "Backend search scope.",
                "enum": capabilities.scopes
            }),
        );
    }

    let query_item = json!({
        "type": "object",
        "properties": query_properties,
        "required": ["q"],
        "additionalProperties": false
    });
    let open_item = json!({
        "type": "object",
        "properties": {
            "ref_id": {
                "type": "string",
                "description": "Reference id returned by search_query or an HTTP(S) URL."
            }
        },
        "required": ["ref_id"],
        "additionalProperties": false
    });
    let find_item = json!({
        "type": "object",
        "properties": {
            "ref_id": {
                "type": "string",
                "description": "Reference id or HTTP(S) URL of an opened page."
            },
            "pattern": {
                "type": "string",
                "description": "Text pattern to find in the opened page."
            }
        },
        "required": ["ref_id", "pattern"],
        "additionalProperties": false
    });
    let schema = json!({
        "type": "object",
        "properties": {
            "search_query": {
                "type": "array",
                "description": "Search the web with one or more queries.",
                "items": query_item
            },
            "open": {
                "type": "array",
                "description": "Open pages by reference id or URL.",
                "items": open_item
            },
            "find": {
                "type": "array",
                "description": "Find text patterns in opened pages.",
                "items": find_item
            },
            "response_length": {
                "type": "string",
                "description": "Desired result detail.",
                "enum": ["short", "medium", "long"]
            }
        },
        "additionalProperties": false
    });

    codex_extension_api::parse_tool_input_schema_without_compaction(&schema).map_err(|_| {
        SearchError::invalid_registry("The active search backend produced an invalid tool schema.")
    })?;
    Ok(schema)
}

pub fn parse_web_run_arguments(
    arguments: &str,
    capabilities: &SearchCapabilities,
) -> Result<WebRunArguments, SearchError> {
    let parsed: WebRunArguments = serde_json::from_str(arguments)
        .map_err(|_| SearchError::invalid_request("Invalid catalyst_web.run arguments."))?;
    let operation_count = [
        parsed.search_query.as_ref().map(Vec::len).unwrap_or(0),
        parsed.open.as_ref().map(Vec::len).unwrap_or(0),
        parsed.find.as_ref().map(Vec::len).unwrap_or(0),
    ]
    .into_iter()
    .sum::<usize>();
    if operation_count == 0 {
        return Err(SearchError::invalid_request(
            "At least one search_query, open, or find operation is required.",
        ));
    }
    if operation_count > capabilities.max_queries {
        return Err(SearchError::invalid_request(
            "Too many catalyst_web.run operations were requested.",
        ));
    }
    for query in parsed.search_query.iter().flatten() {
        if query.q.trim().is_empty() {
            return Err(SearchError::invalid_request(
                "Search queries cannot be empty.",
            ));
        }
        if query.domains.is_some() && !capabilities.supports_domains {
            return Err(SearchError::invalid_request(
                "The active search backend does not support domain filters.",
            ));
        }
        if query.recency.is_some() && !capabilities.supports_recency {
            return Err(SearchError::invalid_request(
                "The active search backend does not support recency filters.",
            ));
        }
        if let Some(scope) = &query.scope
            && !capabilities.scopes.iter().any(|allowed| allowed == scope)
        {
            return Err(SearchError::invalid_request(
                "The requested search scope is not supported.",
            ));
        }
    }
    for operation in parsed.open.iter().flatten() {
        if operation.ref_id.trim().is_empty() {
            return Err(SearchError::invalid_request(
                "Open references cannot be empty.",
            ));
        }
    }
    for operation in parsed.find.iter().flatten() {
        if operation.ref_id.trim().is_empty() || operation.pattern.trim().is_empty() {
            return Err(SearchError::invalid_request(
                "Find references and patterns cannot be empty.",
            ));
        }
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::SearchCapabilities;

    fn properties(schema: &serde_json::Value) -> &serde_json::Map<String, serde_json::Value> {
        schema["properties"].as_object().unwrap()
    }

    #[test]
    fn baseline_schema_exposes_the_stable_web_run_operations() {
        let schema = web_run_schema(&SearchCapabilities::default()).unwrap();
        let properties = properties(&schema);

        for name in ["search_query", "open", "find", "response_length"] {
            assert!(properties.contains_key(name), "missing {name} in {schema}");
        }
        assert_eq!(schema["additionalProperties"], false);
    }

    #[test]
    fn schema_adapts_query_fields_to_backend_capabilities() {
        let capabilities = SearchCapabilities {
            supports_domains: false,
            supports_recency: false,
            scopes: vec!["webpage".to_string(), "paper".to_string()],
            ..SearchCapabilities::default()
        };

        let schema = web_run_schema(&capabilities).unwrap();
        let query_properties = schema["properties"]["search_query"]["items"]["properties"]
            .as_object()
            .unwrap();

        assert!(!query_properties.contains_key("domains"));
        assert!(!query_properties.contains_key("recency"));
        assert_eq!(
            query_properties["scope"]["enum"],
            serde_json::json!(["webpage", "paper"])
        );
    }

    #[test]
    fn schema_includes_supported_domain_and_recency_filters() {
        let capabilities = SearchCapabilities {
            supports_domains: true,
            supports_recency: true,
            ..SearchCapabilities::default()
        };

        let schema = web_run_schema(&capabilities).unwrap();
        let query_properties = schema["properties"]["search_query"]["items"]["properties"]
            .as_object()
            .unwrap();

        assert!(query_properties.contains_key("domains"));
        assert!(query_properties.contains_key("recency"));
        assert!(!query_properties.contains_key("scope"));
    }

    #[test]
    fn runtime_parser_rejects_fields_the_backend_did_not_advertise() {
        let capabilities = SearchCapabilities::default();

        for arguments in [
            r#"{"search_query":[{"q":"query","domains":["example.com"]}]}"#,
            r#"{"search_query":[{"q":"query","recency":7}]}"#,
            r#"{"search_query":[{"q":"query","scope":"paper"}]}"#,
            r#"{"unknown":[]}"#,
        ] {
            assert_eq!(
                parse_web_run_arguments(arguments, &capabilities)
                    .unwrap_err()
                    .code(),
                "SEARCH_REQUEST_INVALID"
            );
        }
    }
}
