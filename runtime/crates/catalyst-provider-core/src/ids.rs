use crate::error::CatalystError;
use crate::error::CatalystResult;
use crate::error::REGISTRY_INVALID;
use std::fmt;

fn valid_component(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.first().is_some_and(u8::is_ascii_lowercase)
        && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
        && bytes.iter().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
        })
}

fn invalid_id(kind: &str) -> CatalystError {
    CatalystError::new(
        REGISTRY_INVALID,
        format!("Invalid {kind} identifier."),
        Some("Use lowercase ASCII letters, digits, '.', '_', and '-'.".to_string()),
    )
}

macro_rules! component_id {
    ($name:ident, $kind:literal) => {
        #[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub struct $name(String);

        impl $name {
            pub fn new(value: impl Into<String>) -> CatalystResult<Self> {
                let value = value.into();
                if !valid_component(&value) {
                    return Err(invalid_id($kind));
                }
                Ok(Self(value))
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl fmt::Display for $name {
            fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str(&self.0)
            }
        }
    };
}

component_id!(ProviderId, "provider");
component_id!(AdapterId, "adapter");
component_id!(DirectResponsesPolicyId, "direct responses policy");

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ProductModelId(String);

impl ProductModelId {
    pub fn new(value: impl Into<String>) -> CatalystResult<Self> {
        let value = value.into();
        let Some((provider, model)) = value.split_once('/') else {
            return Err(invalid_id("product model"));
        };
        if model.contains('/') || !valid_component(provider) || !valid_component(model) {
            return Err(invalid_id("product model"));
        }
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn provider_namespace(&self) -> &str {
        self.0
            .split_once('/')
            .expect("validated product model ID has one namespace separator")
            .0
    }
}

impl fmt::Display for ProductModelId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn component_ids_reject_invalid_values() {
        for invalid in ["", "Has Space", "UPPER", "/slash", "ends/"] {
            assert!(ProviderId::new(invalid).is_err());
            assert!(AdapterId::new(invalid).is_err());
            assert!(DirectResponsesPolicyId::new(invalid).is_err());
        }
        assert_eq!(ProviderId::new("deepseek").unwrap().as_str(), "deepseek");
    }

    #[test]
    fn product_model_id_requires_one_provider_namespace() {
        for invalid in [
            "",
            "deepseek",
            "/model",
            "deepseek/",
            "deepseek/model/extra",
        ] {
            assert!(ProductModelId::new(invalid).is_err());
        }
        let id = ProductModelId::new("deepseek/deepseek-chat").unwrap();
        assert_eq!(id.provider_namespace(), "deepseek");
    }
}
