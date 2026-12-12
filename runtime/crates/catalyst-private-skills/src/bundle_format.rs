use std::collections::BTreeSet;

use serde::Deserialize;
use serde::Serialize;
use sha2::Digest;
use sha2::Sha256;

use crate::EncryptedPayload;
use crate::PrivateSkillError;
use crate::PublicSkillMetadata;
use crate::crypto::PAYLOAD_ALGORITHM;

pub const BUNDLE_MAGIC: &[u8; 8] = b"CATSKL01";
/// Format 5 carries the simplified package-kind contract and keeps the format 4
/// removal of per-entry `release_key_id`: data keys are no longer sealed
/// to a release HPKE key, they are published straight to the authorization
/// service, so there is no release key to pin an entry to.
pub const BUNDLE_FORMAT_VERSION: u32 = 5;
const HEADER_LEN: usize = 8 + 4 + 8;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum BundlePackageKind {
    Skill,
    InternalSkill,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct BundleEntry {
    pub package_kind: BundlePackageKind,
    pub public: PublicSkillMetadata,
    pub skill_id: String,
    pub version: String,
    pub required_capability: String,
    pub dependencies: BTreeSet<String>,
    pub offset: u64,
    pub length: u64,
    pub nonce: [u8; 24],
    pub ciphertext_sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ReleaseIdentity {
    pub skill_id: String,
    pub version: String,
    pub ciphertext_sha256: String,
}

impl ReleaseIdentity {
    pub fn new(skill_id: impl Into<String>, version: impl Into<String>, ciphertext: &[u8]) -> Self {
        Self {
            skill_id: skill_id.into(),
            version: version.into(),
            ciphertext_sha256: ciphertext_digest(ciphertext),
        }
    }
}

#[derive(Clone, Debug)]
pub struct ParsedBundle {
    entries: Vec<BundleEntry>,
    payload: Vec<u8>,
}

impl ParsedBundle {
    pub fn entries(&self) -> &[BundleEntry] {
        &self.entries
    }

    pub fn encrypted_payload(
        &self,
        entry: &BundleEntry,
    ) -> Result<EncryptedPayload, PrivateSkillError> {
        if !self.entries.contains(entry) {
            return Err(PrivateSkillError::Bundle(
                "entry does not belong to this bundle".to_string(),
            ));
        }
        let start = usize::try_from(entry.offset)
            .map_err(|_| PrivateSkillError::Bundle("entry offset is too large".to_string()))?;
        let length = usize::try_from(entry.length)
            .map_err(|_| PrivateSkillError::Bundle("entry length is too large".to_string()))?;
        let end = start
            .checked_add(length)
            .ok_or_else(|| PrivateSkillError::Bundle("entry range overflow".to_string()))?;
        let ciphertext = self
            .payload
            .get(start..end)
            .ok_or_else(|| PrivateSkillError::Bundle("entry range is out of bounds".to_string()))?
            .to_vec();
        if ciphertext_digest(&ciphertext) != entry.ciphertext_sha256 {
            return Err(PrivateSkillError::Bundle(
                "entry ciphertext digest mismatch".to_string(),
            ));
        }
        Ok(EncryptedPayload {
            algorithm: PAYLOAD_ALGORITHM.to_string(),
            nonce: entry.nonce,
            ciphertext,
        })
    }
}

pub fn skill_payload_aad(
    package_kind: BundlePackageKind,
    public: &PublicSkillMetadata,
    skill_id: &str,
    version: &str,
    required_capability: &str,
    dependencies: &BTreeSet<String>,
) -> Result<Vec<u8>, PrivateSkillError> {
    #[derive(Serialize)]
    struct Binding<'a> {
        domain: &'static str,
        bundle_format_version: u32,
        package_kind: BundlePackageKind,
        public: &'a PublicSkillMetadata,
        skill_id: &'a str,
        version: &'a str,
        required_capability: &'a str,
        dependencies: &'a BTreeSet<String>,
    }

    serde_json::to_vec(&Binding {
        domain: "catalyst-private-package-payload-v4",
        bundle_format_version: BUNDLE_FORMAT_VERSION,
        package_kind,
        public,
        skill_id,
        version,
        required_capability,
        dependencies,
    })
    .map_err(|error| PrivateSkillError::Bundle(error.to_string()))
}

pub(crate) fn encode_bundle(
    entries: &[BundleEntry],
    payload: &[u8],
) -> Result<Vec<u8>, PrivateSkillError> {
    validate_entries(entries, payload)?;
    let index = serde_json::to_vec(entries)
        .map_err(|error| PrivateSkillError::Bundle(error.to_string()))?;
    let index_len = u64::try_from(index.len())
        .map_err(|_| PrivateSkillError::Bundle("bundle index is too large".to_string()))?;
    let capacity = HEADER_LEN
        .checked_add(index.len())
        .and_then(|value| value.checked_add(payload.len()))
        .ok_or_else(|| PrivateSkillError::Bundle("bundle size overflow".to_string()))?;
    let mut bundle = Vec::with_capacity(capacity);
    bundle.extend_from_slice(BUNDLE_MAGIC);
    bundle.extend_from_slice(&BUNDLE_FORMAT_VERSION.to_le_bytes());
    bundle.extend_from_slice(&index_len.to_le_bytes());
    bundle.extend_from_slice(&index);
    bundle.extend_from_slice(payload);
    Ok(bundle)
}

pub fn parse_bundle(bundle: &[u8]) -> Result<ParsedBundle, PrivateSkillError> {
    if bundle.len() < HEADER_LEN || &bundle[..8] != BUNDLE_MAGIC {
        return Err(PrivateSkillError::Bundle(
            "missing or invalid bundle header".to_string(),
        ));
    }
    let version = u32::from_le_bytes(bundle[8..12].try_into().expect("fixed header range"));
    if version != BUNDLE_FORMAT_VERSION {
        return Err(PrivateSkillError::Bundle(format!(
            "unsupported bundle format version {version}"
        )));
    }
    let index_len = u64::from_le_bytes(bundle[12..20].try_into().expect("fixed header range"));
    let index_len = usize::try_from(index_len)
        .map_err(|_| PrivateSkillError::Bundle("bundle index is too large".to_string()))?;
    let index_end = HEADER_LEN
        .checked_add(index_len)
        .ok_or_else(|| PrivateSkillError::Bundle("bundle index range overflow".to_string()))?;
    let index = bundle
        .get(HEADER_LEN..index_end)
        .ok_or_else(|| PrivateSkillError::Bundle("truncated bundle index".to_string()))?;
    let entries: Vec<BundleEntry> = serde_json::from_slice(index)
        .map_err(|error| PrivateSkillError::Bundle(error.to_string()))?;
    let canonical = serde_json::to_vec(&entries)
        .map_err(|error| PrivateSkillError::Bundle(error.to_string()))?;
    if canonical != index {
        return Err(PrivateSkillError::Bundle(
            "bundle index is not canonical JSON".to_string(),
        ));
    }
    let payload = bundle[index_end..].to_vec();
    validate_entries(&entries, &payload)?;
    Ok(ParsedBundle { entries, payload })
}

fn validate_entries(entries: &[BundleEntry], payload: &[u8]) -> Result<(), PrivateSkillError> {
    let mut identities = BTreeSet::new();
    let mut skill_ids = BTreeSet::new();
    let mut expected_offset = 0_u64;
    let mut previous_sort_key: Option<(&str, &str)> = None;
    for entry in entries {
        if entry.offset != expected_offset {
            return Err(PrivateSkillError::Bundle(
                "bundle payload offsets must be contiguous".to_string(),
            ));
        }
        expected_offset = expected_offset.checked_add(entry.length).ok_or_else(|| {
            PrivateSkillError::Bundle("bundle payload range overflow".to_string())
        })?;
        if let Some(previous) = previous_sort_key
            && previous >= (entry.skill_id.as_str(), entry.version.as_str())
        {
            return Err(PrivateSkillError::Bundle(
                "bundle entries must be uniquely sorted by release identity".to_string(),
            ));
        }
        previous_sort_key = Some((&entry.skill_id, &entry.version));
        if !skill_ids.insert(entry.skill_id.as_str())
            || !identities.insert((entry.skill_id.as_str(), entry.version.as_str()))
        {
            return Err(PrivateSkillError::Bundle(
                "duplicate private Skill release".to_string(),
            ));
        }
        let start = usize::try_from(entry.offset)
            .map_err(|_| PrivateSkillError::Bundle("entry offset is too large".to_string()))?;
        let length = usize::try_from(entry.length)
            .map_err(|_| PrivateSkillError::Bundle("entry length is too large".to_string()))?;
        let end = start
            .checked_add(length)
            .ok_or_else(|| PrivateSkillError::Bundle("entry range overflow".to_string()))?;
        let ciphertext = payload
            .get(start..end)
            .ok_or_else(|| PrivateSkillError::Bundle("entry range is out of bounds".to_string()))?;
        if ciphertext_digest(ciphertext) != entry.ciphertext_sha256 {
            return Err(PrivateSkillError::Bundle(
                "entry ciphertext digest mismatch".to_string(),
            ));
        }
    }
    let expected_length = usize::try_from(expected_offset)
        .map_err(|_| PrivateSkillError::Bundle("bundle payload is too large".to_string()))?;
    if expected_length != payload.len() {
        return Err(PrivateSkillError::Bundle(
            "bundle contains unindexed payload bytes".to_string(),
        ));
    }
    Ok(())
}

fn ciphertext_digest(ciphertext: &[u8]) -> String {
    hex::encode(Sha256::digest(ciphertext))
}
