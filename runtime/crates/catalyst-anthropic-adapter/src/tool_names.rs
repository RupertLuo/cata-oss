use catalyst_provider_core::error::ADAPTER_TOOL_INVALID;
use catalyst_provider_core::error::CatalystError;
use catalyst_provider_core::error::CatalystResult;
use sha2::Digest;
use sha2::Sha256;
use std::collections::BTreeMap;

const MAX_TOOL_NAME_LEN: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum ToolIdentity {
    Function {
        namespace: Option<String>,
        name: String,
    },
    Custom {
        namespace: Option<String>,
        name: String,
    },
    ToolSearch,
}

impl ToolIdentity {
    fn namespace(&self) -> Option<&str> {
        match self {
            Self::Function { namespace, .. } | Self::Custom { namespace, .. } => {
                namespace.as_deref()
            }
            Self::ToolSearch => None,
        }
    }

    fn name(&self) -> &str {
        match self {
            Self::Function { name, .. } | Self::Custom { name, .. } => name,
            Self::ToolSearch => "tool_search",
        }
    }

    fn stable_key(&self) -> String {
        let kind = match self {
            Self::Function { .. } => "function",
            Self::Custom { .. } => "custom",
            Self::ToolSearch => "tool_search",
        };
        format!(
            "{kind}\n{}\n{}",
            self.namespace().unwrap_or_default(),
            self.name()
        )
    }
}

#[derive(Clone, Debug, Default)]
pub struct ToolNameCodec {
    aliases: BTreeMap<ToolIdentity, String>,
    identities: BTreeMap<String, ToolIdentity>,
}

impl ToolNameCodec {
    pub fn register(&mut self, identity: ToolIdentity) -> CatalystResult<String> {
        if let Some(alias) = self.aliases.get(&identity) {
            return Ok(alias.clone());
        }

        validate_identity(&identity)?;
        let readable = readable_alias(&identity);
        let alias = if valid_alias(&readable)
            && self
                .identities
                .get(&readable)
                .is_none_or(|registered| registered == &identity)
        {
            readable
        } else {
            hashed_alias(&identity)
        };

        if let Some(registered) = self.identities.get(&alias)
            && registered != &identity
        {
            return Err(tool_error("Tool alias collision."));
        }
        self.aliases.insert(identity.clone(), alias.clone());
        self.identities.insert(alias.clone(), identity);
        Ok(alias)
    }

    pub fn decode(&self, alias: &str) -> CatalystResult<ToolIdentity> {
        self.identities
            .get(alias)
            .cloned()
            .ok_or_else(|| tool_error("Provider returned an unknown tool name."))
    }
}

fn validate_identity(identity: &ToolIdentity) -> CatalystResult<()> {
    if identity.name().is_empty()
        || identity
            .namespace()
            .is_some_and(|namespace| namespace.is_empty())
    {
        return Err(tool_error("Tool identity contains an empty component."));
    }
    Ok(())
}

fn readable_alias(identity: &ToolIdentity) -> String {
    let name = match identity.namespace() {
        Some(namespace) => format!("{namespace}__{}", identity.name()),
        None => identity.name().to_string(),
    };
    match identity {
        ToolIdentity::Function { .. } => name,
        ToolIdentity::Custom { .. } => format!("custom__{name}"),
        ToolIdentity::ToolSearch => "tool_search".to_string(),
    }
}

fn valid_alias(alias: &str) -> bool {
    !alias.is_empty()
        && alias.len() <= MAX_TOOL_NAME_LEN
        && alias
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn hashed_alias(identity: &ToolIdentity) -> String {
    let digest = Sha256::digest(identity.stable_key().as_bytes());
    let hash = digest[..10]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let suffix = readable_alias(identity)
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '_' | '-') {
                character
            } else {
                '_'
            }
        })
        .collect::<String>();
    let prefix = format!("c_{hash}_");
    let suffix_len = MAX_TOOL_NAME_LEN - prefix.len();
    format!(
        "{prefix}{}",
        suffix.chars().take(suffix_len).collect::<String>()
    )
}

fn tool_error(message: &str) -> CatalystError {
    CatalystError::new(
        ADAPTER_TOOL_INVALID,
        message,
        Some("Start a new turn with the current tool registry.".to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn function(namespace: Option<&str>, name: &str) -> ToolIdentity {
        ToolIdentity::Function {
            namespace: namespace.map(str::to_string),
            name: name.to_string(),
        }
    }

    #[test]
    fn plain_and_namespaced_functions_round_trip() {
        let mut codec = ToolNameCodec::default();
        let plain = function(None, "exec_command");
        let namespaced = function(Some("codex_app"), "read_thread");

        assert_eq!(codec.register(plain.clone()).unwrap(), "exec_command");
        let alias = codec.register(namespaced.clone()).unwrap();
        assert_eq!(alias, "codex_app__read_thread");
        assert_eq!(codec.decode(&alias).unwrap(), namespaced);
    }

    #[test]
    fn custom_tools_remain_distinguishable() {
        let mut codec = ToolNameCodec::default();
        let custom = ToolIdentity::Custom {
            namespace: None,
            name: "code".to_string(),
        };
        let alias = codec.register(custom.clone()).unwrap();
        assert_eq!(alias, "custom__code");
        assert_eq!(codec.decode(&alias).unwrap(), custom);
    }

    #[test]
    fn invalid_and_long_names_use_stable_safe_hashes() {
        let identity = function(
            Some("namespace/with spaces"),
            "tool-name-that-is-deliberately-longer-than-the-provider-name-limit-by-a-lot",
        );
        let first = ToolNameCodec::default().register(identity.clone()).unwrap();
        let second = ToolNameCodec::default().register(identity).unwrap();

        assert_eq!(first, second);
        assert!(first.starts_with("c_"));
        assert!(valid_alias(&first));
    }

    #[test]
    fn readable_collisions_receive_a_distinct_deterministic_alias() {
        let mut codec = ToolNameCodec::default();
        let plain = function(None, "a__b");
        let namespaced = function(Some("a"), "b");
        assert_eq!(codec.register(plain.clone()).unwrap(), "a__b");
        let alias = codec.register(namespaced.clone()).unwrap();

        assert_ne!(alias, "a__b");
        assert_eq!(codec.decode("a__b").unwrap(), plain);
        assert_eq!(codec.decode(&alias).unwrap(), namespaced);
        assert_eq!(codec.register(namespaced).unwrap(), alias);
    }

    #[test]
    fn unknown_aliases_and_empty_identities_fail_closed() {
        let mut codec = ToolNameCodec::default();
        assert_eq!(
            codec.decode("missing").unwrap_err().code(),
            ADAPTER_TOOL_INVALID
        );
        assert_eq!(
            codec.register(function(None, "")).unwrap_err().code(),
            ADAPTER_TOOL_INVALID
        );
    }

    #[test]
    fn tool_search_has_a_stable_round_trip_identity() {
        let mut codec = ToolNameCodec::default();
        let alias = codec.register(ToolIdentity::ToolSearch).unwrap();
        assert_eq!(alias, "tool_search");
        assert_eq!(codec.decode(&alias).unwrap(), ToolIdentity::ToolSearch);
    }
}
