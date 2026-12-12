use serde_json::Value;
use thiserror::Error;

include!(concat!(env!("OUT_DIR"), "/protocol_identity.rs"));

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ProtocolIdentity {
    pub catalyst_package_version: &'static str,
    pub codex_revision: &'static str,
    pub private_protocol_version: u32,
    pub schema_digest: &'static str,
}

impl ProtocolIdentity {
    pub const fn pinned() -> Self {
        Self {
            catalyst_package_version: CATALYST_PACKAGE_VERSION,
            codex_revision: CODEX_REVISION,
            private_protocol_version: PRIVATE_PROTOCOL_VERSION,
            schema_digest: SCHEMA_DIGEST,
        }
    }

    pub fn validate_manifest(&self, manifest: &Value) -> Result<(), ProtocolIdentityError> {
        self.require_string(
            manifest,
            "catalystPackageVersion",
            self.catalyst_package_version,
        )?;
        self.require_string(manifest, "codexRevision", self.codex_revision)?;
        self.require_u32(
            manifest,
            "privateProtocolVersion",
            self.private_protocol_version,
        )?;
        self.require_string(manifest, "schemaDigest", self.schema_digest)
    }

    fn require_string(
        &self,
        manifest: &Value,
        field: &'static str,
        expected: &str,
    ) -> Result<(), ProtocolIdentityError> {
        match manifest.get(field).and_then(Value::as_str) {
            Some(actual) if actual == expected => Ok(()),
            _ => Err(ProtocolIdentityError::Mismatch(field)),
        }
    }

    fn require_u32(
        &self,
        manifest: &Value,
        field: &'static str,
        expected: u32,
    ) -> Result<(), ProtocolIdentityError> {
        match manifest.get(field).and_then(Value::as_u64) {
            Some(actual) if actual == u64::from(expected) => Ok(()),
            _ => Err(ProtocolIdentityError::Mismatch(field)),
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, Error, PartialEq)]
pub enum ProtocolIdentityError {
    #[error("protocol manifest field {0} does not match the pinned runtime")]
    Mismatch(&'static str),
}
