use std::collections::BTreeSet;
use std::fs;
#[cfg(unix)]
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, params,
};
use sha2::{Digest, Sha256};
use thiserror::Error;

#[cfg(test)]
#[path = "legacy_workspace_registry_tests.rs"]
mod legacy_workspace_tests;

const SCHEMA_VERSION: i64 = 4;
const READ_ONLY_COMPATIBLE_SCHEMA_VERSION: i64 = 3;
const LEGACY_CLAIM_KEY: &str = "unowned-legacy-v1";
const MAX_RESOURCE_KIND_BYTES: usize = 64;
const MAX_OPAQUE_ID_BYTES: usize = 1024;
const MAX_OWNER_NAMESPACE_BYTES: usize = 128;
const MAX_INTENT_FINGERPRINT_BYTES: usize = 4096;
const OWNER_NAMESPACE_CREATE_ATTEMPTS: usize = 8;
static OPEN_LOCK: Mutex<()> = Mutex::new(());

pub const ACCOUNT_OWNER_REGISTRY_FILENAME: &str = "account-owner-registry-v1.sqlite3";

const SCHEMA: &str = "CREATE TABLE owner_namespaces (
        account_id TEXT PRIMARY KEY NOT NULL,
        owner_namespace_id TEXT UNIQUE NOT NULL,
        created_at INTEGER NOT NULL CHECK(created_at > 0),
        CHECK(length(account_id) BETWEEN 1 AND 1024),
        CHECK(length(owner_namespace_id) BETWEEN 1 AND 128),
        CHECK(instr(account_id, char(0)) = 0),
        CHECK(instr(owner_namespace_id, char(0)) = 0),
        CHECK(owner_namespace_id NOT GLOB '*[^A-Za-z0-9_-]*'),
        UNIQUE(account_id, owner_namespace_id)
    ) STRICT;
    CREATE TABLE resource_owners (
        resource_kind TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        owner_namespace_id TEXT NOT NULL,
        project_id TEXT,
        ownership_version INTEGER NOT NULL CHECK(ownership_version > 0),
        created_at INTEGER NOT NULL CHECK(created_at > 0),
        PRIMARY KEY(resource_kind, resource_id),
        FOREIGN KEY(account_id, owner_namespace_id)
            REFERENCES owner_namespaces(account_id, owner_namespace_id),
        CHECK(length(resource_kind) BETWEEN 1 AND 64),
        CHECK(length(resource_id) BETWEEN 1 AND 1024),
        CHECK(length(account_id) BETWEEN 1 AND 1024),
        CHECK(length(owner_namespace_id) BETWEEN 1 AND 128),
        CHECK(project_id IS NULL OR length(project_id) BETWEEN 1 AND 1024),
        CHECK(instr(resource_kind, char(0)) = 0),
        CHECK(instr(resource_id, char(0)) = 0),
        CHECK(instr(account_id, char(0)) = 0),
        CHECK(instr(owner_namespace_id, char(0)) = 0),
        CHECK(project_id IS NULL OR instr(project_id, char(0)) = 0)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX resource_owners_by_owner
        ON resource_owners(account_id, owner_namespace_id, project_id, resource_kind, resource_id);
    CREATE TABLE legacy_claim_receipts (
        claim_key TEXT PRIMARY KEY NOT NULL CHECK(claim_key = 'unowned-legacy-v1'),
        account_id TEXT NOT NULL,
        owner_namespace_id TEXT NOT NULL,
        resource_count INTEGER NOT NULL CHECK(resource_count >= 0),
        ownership_version INTEGER NOT NULL CHECK(ownership_version > 0),
        created_at INTEGER NOT NULL CHECK(created_at > 0),
        FOREIGN KEY(account_id, owner_namespace_id)
            REFERENCES owner_namespaces(account_id, owner_namespace_id)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE legacy_claim_policy (
        claim_key TEXT PRIMARY KEY NOT NULL CHECK(claim_key = 'unowned-legacy-v1'),
        empty_evidence_requires_explicit INTEGER NOT NULL CHECK(empty_evidence_requires_explicit = 1),
        created_at INTEGER NOT NULL CHECK(created_at > 0)
    ) STRICT, WITHOUT ROWID;
    CREATE TABLE workspace_mutation_receipts (
        request_id_hash BLOB NOT NULL,
        operation TEXT NOT NULL,
        resource_kind TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        intent_fingerprint_hash BLOB NOT NULL,
        owner_scope_key BLOB NOT NULL,
        origin_epoch INTEGER NOT NULL CHECK(origin_epoch >= 0),
        state TEXT NOT NULL CHECK(state IN ('prepared', 'committed')),
        prepared_at INTEGER NOT NULL CHECK(prepared_at > 0),
        committed_at INTEGER,
        PRIMARY KEY(resource_kind, resource_id, request_id_hash),
        CHECK(typeof(request_id_hash) = 'blob' AND length(request_id_hash) = 32),
        CHECK(typeof(intent_fingerprint_hash) = 'blob'
            AND length(intent_fingerprint_hash) = 32),
        CHECK(typeof(owner_scope_key) = 'blob' AND length(owner_scope_key) = 32),
        CHECK(operation IN ('project.open', 'project.remove', 'task.create')),
        CHECK(resource_kind IN ('runtime_project', 'runtime_task')),
        CHECK((operation IN ('project.open', 'project.remove')
                AND resource_kind = 'runtime_project')
            OR (operation = 'task.create' AND resource_kind = 'runtime_task')),
        CHECK(length(resource_id) BETWEEN 1 AND 1024),
        CHECK(instr(resource_id, char(0)) = 0),
        CHECK((state = 'prepared' AND committed_at IS NULL)
            OR (state = 'committed' AND committed_at >= prepared_at))
    ) STRICT, WITHOUT ROWID;
    CREATE UNIQUE INDEX workspace_mutation_one_prepared_per_resource
        ON workspace_mutation_receipts(resource_kind, resource_id)
        WHERE state = 'prepared';
    CREATE INDEX workspace_mutation_receipts_by_resource
        ON workspace_mutation_receipts(resource_kind, resource_id, state, committed_at);
    PRAGMA user_version = 4;";

const WORKSPACE_MUTATION_RECEIPT_SCHEMA_V4: &str = "CREATE TABLE workspace_mutation_receipts (
        request_id_hash BLOB NOT NULL,
        operation TEXT NOT NULL,
        resource_kind TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        intent_fingerprint_hash BLOB NOT NULL,
        owner_scope_key BLOB NOT NULL,
        origin_epoch INTEGER NOT NULL CHECK(origin_epoch >= 0),
        state TEXT NOT NULL CHECK(state IN ('prepared', 'committed')),
        prepared_at INTEGER NOT NULL CHECK(prepared_at > 0),
        committed_at INTEGER,
        PRIMARY KEY(resource_kind, resource_id, request_id_hash),
        CHECK(typeof(request_id_hash) = 'blob' AND length(request_id_hash) = 32),
        CHECK(typeof(intent_fingerprint_hash) = 'blob'
            AND length(intent_fingerprint_hash) = 32),
        CHECK(typeof(owner_scope_key) = 'blob' AND length(owner_scope_key) = 32),
        CHECK(operation IN ('project.open', 'project.remove', 'task.create')),
        CHECK(resource_kind IN ('runtime_project', 'runtime_task')),
        CHECK((operation IN ('project.open', 'project.remove')
                AND resource_kind = 'runtime_project')
            OR (operation = 'task.create' AND resource_kind = 'runtime_task')),
        CHECK(length(resource_id) BETWEEN 1 AND 1024),
        CHECK(instr(resource_id, char(0)) = 0),
        CHECK((state = 'prepared' AND committed_at IS NULL)
            OR (state = 'committed' AND committed_at >= prepared_at))
    ) STRICT, WITHOUT ROWID;
    CREATE UNIQUE INDEX workspace_mutation_one_prepared_per_resource
        ON workspace_mutation_receipts(resource_kind, resource_id)
        WHERE state = 'prepared';
    CREATE INDEX workspace_mutation_receipts_by_resource
        ON workspace_mutation_receipts(resource_kind, resource_id, state, committed_at);
    PRAGMA user_version = 4;";

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountOwner {
    account_id: String,
    owner_namespace_id: String,
}

impl AccountOwner {
    pub fn new(
        account_id: impl Into<String>,
        owner_namespace_id: impl Into<String>,
    ) -> Result<Self, AccountOwnerRegistryError> {
        let owner = Self {
            account_id: account_id.into(),
            owner_namespace_id: owner_namespace_id.into(),
        };
        owner.validate()?;
        Ok(owner)
    }

    pub fn account_id(&self) -> &str {
        &self.account_id
    }

    pub fn owner_namespace_id(&self) -> &str {
        &self.owner_namespace_id
    }

    fn validate(&self) -> Result<(), AccountOwnerRegistryError> {
        validate_opaque_id(&self.account_id)?;
        validate_owner_namespace_id(&self.owner_namespace_id)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OwnerScope {
    owner: AccountOwner,
    project_id: Option<String>,
}

impl OwnerScope {
    pub fn account(owner: AccountOwner) -> Self {
        Self {
            owner,
            project_id: None,
        }
    }

    pub fn project(
        owner: AccountOwner,
        project_id: impl Into<String>,
    ) -> Result<Self, AccountOwnerRegistryError> {
        let project_id = project_id.into();
        validate_opaque_id(&project_id)?;
        Ok(Self {
            owner,
            project_id: Some(project_id),
        })
    }

    pub fn owner(&self) -> &AccountOwner {
        &self.owner
    }

    pub fn project_id(&self) -> Option<&str> {
        self.project_id.as_deref()
    }

    fn validate(&self) -> Result<(), AccountOwnerRegistryError> {
        self.owner.validate()?;
        if let Some(project_id) = &self.project_id {
            validate_opaque_id(project_id)?;
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResourceOwnership {
    resource_kind: String,
    resource_id: String,
    owner: OwnerScope,
    ownership_version: u64,
    created_at: i64,
}

impl ResourceOwnership {
    pub fn new(
        resource_kind: impl Into<String>,
        resource_id: impl Into<String>,
        owner: OwnerScope,
        ownership_version: u64,
        created_at: i64,
    ) -> Result<Self, AccountOwnerRegistryError> {
        let ownership = Self {
            resource_kind: resource_kind.into(),
            resource_id: resource_id.into(),
            owner,
            ownership_version,
            created_at,
        };
        ownership.validate()?;
        Ok(ownership)
    }

    pub fn resource_kind(&self) -> &str {
        &self.resource_kind
    }

    pub fn resource_id(&self) -> &str {
        &self.resource_id
    }

    pub fn owner(&self) -> &OwnerScope {
        &self.owner
    }

    pub fn ownership_version(&self) -> u64 {
        self.ownership_version
    }

    pub fn created_at(&self) -> i64 {
        self.created_at
    }

    fn validate(&self) -> Result<(), AccountOwnerRegistryError> {
        validate_resource_kind(&self.resource_kind)?;
        validate_opaque_id(&self.resource_id)?;
        self.owner.validate()?;
        ownership_version_to_i64(self.ownership_version)?;
        if self.created_at <= 0 {
            return Err(AccountOwnerRegistryError::InvalidInput);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct LegacyResource {
    resource_kind: String,
    resource_id: String,
    project_id: Option<String>,
}

impl LegacyResource {
    pub(crate) fn account(
        resource_kind: impl Into<String>,
        resource_id: impl Into<String>,
    ) -> Result<Self, AccountOwnerRegistryError> {
        Self::new(resource_kind.into(), resource_id.into(), None)
    }

    #[cfg(test)]
    fn project(
        resource_kind: impl Into<String>,
        resource_id: impl Into<String>,
        project_id: impl Into<String>,
    ) -> Result<Self, AccountOwnerRegistryError> {
        Self::new(
            resource_kind.into(),
            resource_id.into(),
            Some(project_id.into()),
        )
    }

    fn new(
        resource_kind: String,
        resource_id: String,
        project_id: Option<String>,
    ) -> Result<Self, AccountOwnerRegistryError> {
        validate_resource_kind(&resource_kind)?;
        validate_opaque_id(&resource_id)?;
        if let Some(project_id) = &project_id {
            validate_opaque_id(project_id)?;
        }
        Ok(Self {
            resource_kind,
            resource_id,
            project_id,
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ExistingAccountEvidence {
    AccountId(String),
    Unknown,
}

impl ExistingAccountEvidence {
    pub fn account_id(account_id: impl Into<String>) -> Result<Self, AccountOwnerRegistryError> {
        let account_id = account_id.into();
        validate_opaque_id(&account_id)?;
        Ok(Self::AccountId(account_id))
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BindOutcome {
    Bound,
    AlreadyBound,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum LegacyClaimOutcome {
    Claimed {
        resource_count: usize,
        added_resource_count: usize,
    },
    AlreadyClaimed {
        resource_count: usize,
        added_resource_count: usize,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkspaceMutationOperation {
    ProjectOpen,
    ProjectRemove,
    TaskCreate,
}

impl WorkspaceMutationOperation {
    fn as_str(self) -> &'static str {
        match self {
            Self::ProjectOpen => "project.open",
            Self::ProjectRemove => "project.remove",
            Self::TaskCreate => "task.create",
        }
    }

    fn resource_kind(self) -> &'static str {
        match self {
            Self::ProjectOpen | Self::ProjectRemove => "runtime_project",
            Self::TaskCreate => "runtime_task",
        }
    }

    fn parse(value: &str) -> Result<Self, AccountOwnerRegistryError> {
        match value {
            "project.open" => Ok(Self::ProjectOpen),
            "project.remove" => Ok(Self::ProjectRemove),
            "task.create" => Ok(Self::TaskCreate),
            _ => Err(AccountOwnerRegistryError::InvalidData),
        }
    }
}

#[derive(Clone, Eq, PartialEq)]
pub struct WorkspaceMutationReceipt {
    operation: WorkspaceMutationOperation,
    resource_kind: String,
    resource_id: String,
    origin_epoch: u64,
    prepared_at: i64,
    committed_at: Option<i64>,
}

impl WorkspaceMutationReceipt {
    pub fn operation(&self) -> WorkspaceMutationOperation {
        self.operation
    }

    pub fn resource_kind(&self) -> &str {
        &self.resource_kind
    }

    pub fn resource_id(&self) -> &str {
        &self.resource_id
    }

    pub fn origin_epoch(&self) -> u64 {
        self.origin_epoch
    }

    pub fn prepared_at(&self) -> i64 {
        self.prepared_at
    }

    pub fn committed_at(&self) -> Option<i64> {
        self.committed_at
    }
}

#[derive(Clone, Eq, PartialEq)]
pub enum WorkspaceMutationBeginOutcome {
    Started(WorkspaceMutationReceipt),
    ReconcilePrepared(WorkspaceMutationReceipt),
    ReplayCommitted(WorkspaceMutationReceipt),
    FingerprintMismatch,
    ResourceInFlight,
    ForeignOwner,
}

#[derive(Clone, Eq, PartialEq)]
pub enum WorkspaceMutationCommitOutcome {
    Committed(WorkspaceMutationReceipt),
    AlreadyCommitted(WorkspaceMutationReceipt),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum WorkspaceMutationAbortOutcome {
    Aborted,
    AlreadyCommitted,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum WorkspaceMutationReceiptState {
    Prepared,
    Committed,
}

impl WorkspaceMutationReceiptState {
    fn parse(value: &str) -> Result<Self, AccountOwnerRegistryError> {
        match value {
            "prepared" => Ok(Self::Prepared),
            "committed" => Ok(Self::Committed),
            _ => Err(AccountOwnerRegistryError::InvalidData),
        }
    }
}

struct StoredWorkspaceMutationReceipt {
    receipt: WorkspaceMutationReceipt,
    request_id_hash: [u8; 32],
    intent_fingerprint_hash: [u8; 32],
    owner_scope_key: [u8; 32],
    state: WorkspaceMutationReceiptState,
}

pub struct AccountOwnerRegistry {
    path: PathBuf,
    connection: Mutex<Connection>,
    read_only: bool,
    schema_version: i64,
}

impl AccountOwnerRegistry {
    pub fn open_in_data_root(
        data_root: impl AsRef<Path>,
    ) -> Result<Self, AccountOwnerRegistryError> {
        Self::open(data_root.as_ref().join(ACCOUNT_OWNER_REGISTRY_FILENAME))
    }

    pub fn open(path: impl AsRef<Path>) -> Result<Self, AccountOwnerRegistryError> {
        let _open = lock(&OPEN_LOCK)?;
        let path = path.as_ref().to_path_buf();
        prepare_database_path(&path)?;
        // Detection preserves source data; recovery requires explicit host confirmation.
        if path.exists() {
            // Unknown extensions in a future schema are incompatibility, not corruption.
            if let Ok(version) = migration_support::envelope::read_schema_version_for_open(&path) {
                if version > SCHEMA_VERSION {
                    return Err(AccountOwnerRegistryError::SchemaTooNew(version));
                }
            }
            let data_root = path.parent().unwrap_or(&path);
            if !matches!(
                migration_support::envelope::check_integrity(data_root, &path),
                migration_support::envelope::IntegrityCheckResult::Ok
            ) {
                return Err(migration_support::MigrationError::IntegrityCheckFailed.into());
            }
        }

        let mut connection = Connection::open(&path)?;
        connection.busy_timeout(Duration::from_secs(5))?;
        connection.pragma_update(None, "foreign_keys", "ON")?;

        let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if migration_support::envelope::check_version_compatibility(SCHEMA_VERSION, version, &[])
            == migration_support::envelope::VersionCompatibility::TooNew
        {
            return Err(AccountOwnerRegistryError::SchemaTooNew(version));
        }

        // A verified backup is required before changing an existing schema.
        if version < SCHEMA_VERSION
            && (version > 0 || migration_support::envelope::has_user_schema(&connection)?)
        {
            let data_root = path.parent().unwrap_or(&path);
            migration_support::envelope::require_backup(data_root, &path)?;
        }

        if version == 0 {
            let existing_objects: i64 = connection.query_row(
                "SELECT count(*) FROM sqlite_schema
                 WHERE name NOT LIKE 'sqlite_%'",
                [],
                |row| row.get(0),
            )?;
            if existing_objects != 0 {
                return Err(AccountOwnerRegistryError::InvalidData);
            }
            let transaction =
                connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            transaction.execute_batch(SCHEMA)?;
            transaction.commit()?;
        } else if version == 1 {
            let transaction =
                connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            transaction.execute_batch(
                "CREATE TABLE legacy_claim_policy (
                    claim_key TEXT PRIMARY KEY NOT NULL CHECK(claim_key = 'unowned-legacy-v1'),
                    empty_evidence_requires_explicit INTEGER NOT NULL
                        CHECK(empty_evidence_requires_explicit = 1),
                    created_at INTEGER NOT NULL CHECK(created_at > 0)
                 ) STRICT, WITHOUT ROWID;
                 PRAGMA user_version = 2;",
            )?;
            transaction.commit()?;
        }
        if (1..=2).contains(&version) {
            let transaction =
                connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            transaction.execute_batch(
                "ALTER TABLE legacy_claim_receipts RENAME TO legacy_claim_receipts_v2;
                 CREATE TABLE legacy_claim_receipts (
                    claim_key TEXT PRIMARY KEY NOT NULL CHECK(claim_key = 'unowned-legacy-v1'),
                    account_id TEXT NOT NULL,
                    owner_namespace_id TEXT NOT NULL,
                    resource_count INTEGER NOT NULL CHECK(resource_count >= 0),
                    ownership_version INTEGER NOT NULL CHECK(ownership_version > 0),
                    created_at INTEGER NOT NULL CHECK(created_at > 0),
                    FOREIGN KEY(account_id, owner_namespace_id)
                        REFERENCES owner_namespaces(account_id, owner_namespace_id)
                 ) STRICT, WITHOUT ROWID;
                 INSERT INTO legacy_claim_receipts
                    SELECT * FROM legacy_claim_receipts_v2;
                 DROP TABLE legacy_claim_receipts_v2;
                 PRAGMA user_version = 3;",
            )?;
            transaction.commit()?;
        }
        if (1..=3).contains(&version) {
            let transaction =
                connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            transaction.execute_batch(WORKSPACE_MUTATION_RECEIPT_SCHEMA_V4)?;
            transaction.commit()?;
        }
        connection.pragma_update(None, "journal_mode", "WAL")?;
        let schema_version = validate_schema(&connection, false)?;

        // Post-migration manifest update (advisory).
        let data_root = path.parent().unwrap_or(&path);
        migration_support::envelope::try_update_manifest(
            data_root,
            "account-owner-registry",
            SCHEMA_VERSION,
            migration_support::manifest::DatabaseState::Ready,
        );

        Ok(Self {
            path,
            connection: Mutex::new(connection),
            read_only: false,
            schema_version,
        })
    }

    /// Opens an existing registry without creating the database, changing permissions, switching
    /// journal mode, or running a schema migration. This is the only registry mode allowed when
    /// Product Account authority comes from the last-known-good projection.
    pub fn open_read_only(path: impl AsRef<Path>) -> Result<Self, AccountOwnerRegistryError> {
        let _open = lock(&OPEN_LOCK)?;
        let path = path.as_ref().to_path_buf();
        validate_existing_database_path(&path)?;
        let has_coordination_sidecars = validate_sqlite_coordination_sidecars(&path)?;
        let uri = read_only_sqlite_uri(&path, !has_coordination_sidecars)?;
        let connection = Connection::open_with_flags(
            uri,
            OpenFlags::SQLITE_OPEN_READ_ONLY
                | OpenFlags::SQLITE_OPEN_NO_MUTEX
                | OpenFlags::SQLITE_OPEN_URI,
        )?;
        connection.busy_timeout(Duration::from_secs(5))?;
        let schema_version = validate_schema(&connection, true)?;
        if validate_sqlite_coordination_sidecars(&path)? != has_coordination_sidecars {
            return Err(AccountOwnerRegistryError::InvalidData);
        }
        migration_support::envelope::try_update_manifest(
            path.parent().unwrap_or(&path),
            "account-owner-registry",
            schema_version,
            migration_support::manifest::DatabaseState::ReadOnlyDegraded,
        );
        Ok(Self {
            path,
            connection: Mutex::new(connection),
            read_only: true,
            schema_version,
        })
    }

    pub fn open_read_only_in_data_root(
        data_root: impl AsRef<Path>,
    ) -> Result<Self, AccountOwnerRegistryError> {
        Self::open_read_only(data_root.as_ref().join(ACCOUNT_OWNER_REGISTRY_FILENAME))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn is_read_only(&self) -> bool {
        self.read_only
    }

    pub fn resolve_or_create_owner(
        &self,
        account_id: &str,
        created_at: i64,
    ) -> Result<AccountOwner, AccountOwnerRegistryError> {
        self.require_writable()?;
        self.resolve_or_create_owner_with(account_id, created_at, random_owner_namespace_id)
    }

    /// Resolves the immutable account -> namespace mapping used by a degraded boot. When this
    /// account owns the one-time legacy claim, the receipt must name exactly the same namespace.
    /// A receipt for another account is not authority for this account and grants it no access.
    pub fn resolve_existing_owner_for_degraded(
        &self,
        account_id: &str,
    ) -> Result<Option<AccountOwner>, AccountOwnerRegistryError> {
        validate_opaque_id(account_id)?;
        let connection = lock(&self.connection)?;
        let owner = lookup_account_owner(&connection, account_id)?;
        let Some(owner) = owner else {
            return Ok(None);
        };
        let receipt_owner = connection
            .query_row(
                "SELECT account_id, owner_namespace_id
                 FROM legacy_claim_receipts WHERE claim_key = ?1",
                [LEGACY_CLAIM_KEY],
                |row| {
                    Ok(AccountOwner::new(
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                    ))
                },
            )
            .optional()?
            .transpose()
            .map_err(|_| AccountOwnerRegistryError::InvalidData)?;
        if receipt_owner
            .as_ref()
            .is_some_and(|receipt| receipt.account_id() == account_id && receipt != &owner)
        {
            return Err(AccountOwnerRegistryError::InvalidData);
        }
        Ok(Some(owner))
    }

    pub fn legacy_claim_owner(&self) -> Result<Option<AccountOwner>, AccountOwnerRegistryError> {
        let connection = lock(&self.connection)?;
        connection
            .query_row(
                "SELECT account_id, owner_namespace_id
                 FROM legacy_claim_receipts WHERE claim_key = ?1",
                [LEGACY_CLAIM_KEY],
                |row| {
                    AccountOwner::new(row.get::<_, String>(0)?, row.get::<_, String>(1)?)
                        .map_err(|_| rusqlite::Error::InvalidQuery)
                },
            )
            .optional()
            .map_err(Into::into)
    }

    /// Only the fixed legacy receipt can authorize recovery of pre-existing workspace data.
    pub(crate) fn legacy_workspace_cutoff(
        &self,
        owner: &AccountOwner,
    ) -> Result<Option<i64>, AccountOwnerRegistryError> {
        owner.validate()?;
        lock(&self.connection)?
            .query_row(
                "SELECT created_at FROM legacy_claim_receipts
                 WHERE claim_key = ?1 AND account_id = ?2 AND owner_namespace_id = ?3",
                params![LEGACY_CLAIM_KEY, owner.account_id, owner.owner_namespace_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    /// Seals the ordinary empty-evidence claim path after startup begins signed out. The product's
    /// version-bounded single-account upgrade composition may still consume this seal exactly once.
    pub(crate) fn require_explicit_claim_for_empty_evidence(
        &self,
        created_at: i64,
    ) -> Result<(), AccountOwnerRegistryError> {
        self.require_writable()?;
        if created_at <= 0 {
            return Err(AccountOwnerRegistryError::InvalidInput);
        }
        let connection = lock(&self.connection)?;
        connection.execute(
            "INSERT OR IGNORE INTO legacy_claim_policy(
                claim_key, empty_evidence_requires_explicit, created_at
             ) VALUES (?1, 1, ?2)",
            params![LEGACY_CLAIM_KEY, created_at],
        )?;
        Ok(())
    }

    fn resolve_or_create_owner_with(
        &self,
        account_id: &str,
        created_at: i64,
        mut generate_namespace: impl FnMut() -> Result<String, AccountOwnerRegistryError>,
    ) -> Result<AccountOwner, AccountOwnerRegistryError> {
        validate_opaque_id(account_id)?;
        if created_at <= 0 {
            return Err(AccountOwnerRegistryError::InvalidInput);
        }
        let mut connection = lock(&self.connection)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some(owner) = lookup_account_owner(&transaction, account_id)? {
            transaction.commit()?;
            return Ok(owner);
        }
        for _ in 0..OWNER_NAMESPACE_CREATE_ATTEMPTS {
            let namespace_id = generate_namespace()?;
            validate_owner_namespace_id(&namespace_id)?;
            let inserted = transaction.execute(
                "INSERT OR IGNORE INTO owner_namespaces(
                    account_id, owner_namespace_id, created_at
                 ) VALUES (?1, ?2, ?3)",
                params![account_id, namespace_id, created_at],
            )?;
            if inserted == 1 {
                let owner = AccountOwner::new(account_id, namespace_id)?;
                transaction.commit()?;
                return Ok(owner);
            }
            if let Some(owner) = lookup_account_owner(&transaction, account_id)? {
                transaction.commit()?;
                return Ok(owner);
            }
        }
        Err(AccountOwnerRegistryError::OwnerNamespaceGenerationExhausted)
    }

    pub fn bind_new_resource(
        &self,
        ownership: &ResourceOwnership,
    ) -> Result<BindOutcome, AccountOwnerRegistryError> {
        self.require_writable()?;
        ownership.validate()?;
        let mut connection = lock(&self.connection)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        ensure_owner_namespace(&transaction, ownership.owner(), ownership.created_at)?;
        let outcome = bind_in_transaction(&transaction, ownership)?;
        transaction.commit()?;
        Ok(outcome)
    }

    /// Durably reserves one ProjectOpen, ProjectRemove, or TaskCreate request before its business
    /// side effect.
    ///
    /// `intent_fingerprint` must be the caller's stable, redacted intent digest. Raw account
    /// identifiers, owner namespaces, workspace roots, titles, response payloads, and other
    /// customer content are never persisted; the digest is domain-separated and hashed again.
    /// Seeing an existing prepared receipt always means that the caller must reconcile the
    /// explicit resource ID before deciding whether the business mutation needs to run.
    pub fn begin_workspace_mutation(
        &self,
        operation: WorkspaceMutationOperation,
        ownership: &ResourceOwnership,
        origin_epoch: u64,
        request_id: &str,
        intent_fingerprint: &str,
        prepared_at: i64,
    ) -> Result<WorkspaceMutationBeginOutcome, AccountOwnerRegistryError> {
        self.require_workspace_receipt_schema()?;
        self.require_writable()?;
        let input = WorkspaceMutationInput::new(
            operation,
            ownership,
            origin_epoch,
            request_id,
            intent_fingerprint,
            prepared_at,
        )?;
        let mut connection = lock(&self.connection)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if operation == WorkspaceMutationOperation::ProjectRemove {
            match lookup_in_transaction(
                &transaction,
                ownership.resource_kind(),
                ownership.resource_id(),
            )? {
                Some(existing) if existing.owner == ownership.owner => {}
                Some(_) => {
                    transaction.commit()?;
                    return Ok(WorkspaceMutationBeginOutcome::ForeignOwner);
                }
                None => return Err(AccountOwnerRegistryError::ReceiptStateConflict),
            }
        } else {
            ensure_owner_namespace(&transaction, ownership.owner(), ownership.created_at)?;
        }

        if let Some(existing) = lookup_workspace_receipt_by_request(
            &transaction,
            ownership.resource_kind(),
            ownership.resource_id(),
            &input.request_id_hash,
        )? {
            let outcome = if existing.owner_scope_key != input.owner_scope_key {
                WorkspaceMutationBeginOutcome::ForeignOwner
            } else if !existing.matches_intent(&input) {
                WorkspaceMutationBeginOutcome::FingerprintMismatch
            } else {
                match existing.state {
                    WorkspaceMutationReceiptState::Prepared => {
                        WorkspaceMutationBeginOutcome::ReconcilePrepared(existing.receipt)
                    }
                    WorkspaceMutationReceiptState::Committed => {
                        WorkspaceMutationBeginOutcome::ReplayCommitted(existing.receipt)
                    }
                }
            };
            transaction.commit()?;
            return Ok(outcome);
        }

        if let Some(existing) = lookup_prepared_workspace_receipt(
            &transaction,
            ownership.resource_kind(),
            ownership.resource_id(),
        )? {
            let outcome = if existing.owner_scope_key != input.owner_scope_key {
                WorkspaceMutationBeginOutcome::ForeignOwner
            } else {
                WorkspaceMutationBeginOutcome::ResourceInFlight
            };
            transaction.commit()?;
            return Ok(outcome);
        }

        transaction.execute(
            "INSERT INTO workspace_mutation_receipts(
                request_id_hash, operation, resource_kind, resource_id,
                intent_fingerprint_hash, owner_scope_key, origin_epoch, state,
                prepared_at, committed_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'prepared', ?8, NULL)",
            params![
                input.request_id_hash.as_slice(),
                operation.as_str(),
                ownership.resource_kind(),
                ownership.resource_id(),
                input.intent_fingerprint_hash.as_slice(),
                input.owner_scope_key.as_slice(),
                epoch_to_i64(origin_epoch)?,
                prepared_at,
            ],
        )?;
        transaction.commit()?;
        Ok(WorkspaceMutationBeginOutcome::Started(
            input.prepared_receipt(),
        ))
    }

    /// Atomically binds the explicit resource to its captured owner and marks the matching
    /// receipt committed. The caller may invoke this after an account epoch change: the receipt's
    /// hashed owner scope, rather than the current account, fixes the result to the original owner.
    pub fn commit_workspace_mutation(
        &self,
        operation: WorkspaceMutationOperation,
        ownership: &ResourceOwnership,
        request_id: &str,
        intent_fingerprint: &str,
        committed_at: i64,
    ) -> Result<WorkspaceMutationCommitOutcome, AccountOwnerRegistryError> {
        self.require_workspace_receipt_schema()?;
        self.require_writable()?;
        validate_workspace_operation_ownership(operation, ownership)?;
        validate_opaque_id(request_id)?;
        validate_intent_fingerprint(intent_fingerprint)?;
        if committed_at <= 0 {
            return Err(AccountOwnerRegistryError::InvalidInput);
        }
        let request_id_hash = workspace_digest(b"request-id", &[request_id.as_bytes()]);
        let intent_fingerprint_hash =
            workspace_intent_fingerprint(operation, ownership, intent_fingerprint);
        let owner_scope_key = workspace_owner_scope_key(ownership.owner().owner());

        let mut connection = lock(&self.connection)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = lookup_workspace_receipt_by_request(
            &transaction,
            ownership.resource_kind(),
            ownership.resource_id(),
            &request_id_hash,
        )?
        .ok_or(AccountOwnerRegistryError::ReceiptStateConflict)?;
        if existing.owner_scope_key != owner_scope_key
            || existing.intent_fingerprint_hash != intent_fingerprint_hash
            || existing.receipt.operation != operation
            || existing.receipt.resource_kind != ownership.resource_kind()
            || existing.receipt.resource_id != ownership.resource_id()
        {
            return Err(AccountOwnerRegistryError::ReceiptStateConflict);
        }

        if existing.state == WorkspaceMutationReceiptState::Committed {
            let bound = lookup_in_transaction(
                &transaction,
                ownership.resource_kind(),
                ownership.resource_id(),
            )?
            .is_some_and(|bound| bound.owner == ownership.owner);
            if !bound {
                return Err(AccountOwnerRegistryError::ReceiptStateConflict);
            }
            transaction.commit()?;
            return Ok(WorkspaceMutationCommitOutcome::AlreadyCommitted(
                existing.receipt,
            ));
        }
        if committed_at < existing.receipt.prepared_at {
            return Err(AccountOwnerRegistryError::InvalidInput);
        }

        if operation == WorkspaceMutationOperation::ProjectRemove {
            let same_owner = lookup_in_transaction(
                &transaction,
                ownership.resource_kind(),
                ownership.resource_id(),
            )?
            .is_some_and(|existing| existing.owner == ownership.owner);
            if !same_owner {
                return Err(AccountOwnerRegistryError::ReceiptStateConflict);
            }
        } else {
            ensure_owner_namespace(&transaction, ownership.owner(), ownership.created_at)?;
            match lookup_in_transaction(
                &transaction,
                ownership.resource_kind(),
                ownership.resource_id(),
            )? {
                Some(existing) if existing.owner == ownership.owner => {}
                Some(_) => return Err(AccountOwnerRegistryError::OwnershipConflict),
                None => {
                    bind_in_transaction(&transaction, ownership)?;
                }
            }
        }
        let updated = transaction.execute(
            "UPDATE workspace_mutation_receipts
             SET state = 'committed', committed_at = ?1
             WHERE resource_kind = ?2 AND resource_id = ?3
               AND request_id_hash = ?4 AND state = 'prepared'",
            params![
                committed_at,
                ownership.resource_kind(),
                ownership.resource_id(),
                request_id_hash.as_slice()
            ],
        )?;
        if updated != 1 {
            return Err(AccountOwnerRegistryError::ReceiptStateConflict);
        }
        let receipt = WorkspaceMutationReceipt {
            committed_at: Some(committed_at),
            ..existing.receipt
        };
        transaction.commit()?;
        Ok(WorkspaceMutationCommitOutcome::Committed(receipt))
    }

    /// Removes only the exact prepared receipt created by `begin_workspace_mutation`. This is
    /// used when the explicit ID is proven to name pre-existing legacy data before any new
    /// business side effect occurs. A committed receipt is never deleted by this API.
    pub fn abort_workspace_mutation_prepare(
        &self,
        operation: WorkspaceMutationOperation,
        ownership: &ResourceOwnership,
        request_id: &str,
        intent_fingerprint: &str,
    ) -> Result<WorkspaceMutationAbortOutcome, AccountOwnerRegistryError> {
        self.require_workspace_receipt_schema()?;
        self.require_writable()?;
        validate_workspace_operation_ownership(operation, ownership)?;
        validate_opaque_id(request_id)?;
        validate_intent_fingerprint(intent_fingerprint)?;
        let request_id_hash = workspace_digest(b"request-id", &[request_id.as_bytes()]);
        let intent_fingerprint_hash =
            workspace_intent_fingerprint(operation, ownership, intent_fingerprint);
        let owner_scope_key = workspace_owner_scope_key(ownership.owner().owner());

        let mut connection = lock(&self.connection)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = lookup_workspace_receipt_by_request(
            &transaction,
            ownership.resource_kind(),
            ownership.resource_id(),
            &request_id_hash,
        )?
        .ok_or(AccountOwnerRegistryError::ReceiptStateConflict)?;
        if existing.owner_scope_key != owner_scope_key
            || existing.intent_fingerprint_hash != intent_fingerprint_hash
            || existing.receipt.operation != operation
            || existing.receipt.resource_kind != ownership.resource_kind()
            || existing.receipt.resource_id != ownership.resource_id()
        {
            return Err(AccountOwnerRegistryError::ReceiptStateConflict);
        }
        if existing.state == WorkspaceMutationReceiptState::Committed {
            let bound = lookup_in_transaction(
                &transaction,
                ownership.resource_kind(),
                ownership.resource_id(),
            )?
            .is_some_and(|bound| bound.owner == ownership.owner);
            if !bound {
                return Err(AccountOwnerRegistryError::ReceiptStateConflict);
            }
            transaction.commit()?;
            return Ok(WorkspaceMutationAbortOutcome::AlreadyCommitted);
        }
        let deleted = transaction.execute(
            "DELETE FROM workspace_mutation_receipts
             WHERE resource_kind = ?1 AND resource_id = ?2
               AND request_id_hash = ?3 AND state = 'prepared'",
            params![
                ownership.resource_kind(),
                ownership.resource_id(),
                request_id_hash.as_slice()
            ],
        )?;
        if deleted != 1 {
            return Err(AccountOwnerRegistryError::ReceiptStateConflict);
        }
        transaction.commit()?;
        Ok(WorkspaceMutationAbortOutcome::Aborted)
    }

    pub fn lookup(
        &self,
        resource_kind: &str,
        resource_id: &str,
    ) -> Result<Option<ResourceOwnership>, AccountOwnerRegistryError> {
        validate_resource_kind(resource_kind)?;
        validate_opaque_id(resource_id)?;
        let connection = lock(&self.connection)?;
        connection
            .query_row(
                "SELECT account_id, owner_namespace_id, project_id, ownership_version, created_at
                 FROM resource_owners
                 WHERE resource_kind = ?1 AND resource_id = ?2",
                params![resource_kind, resource_id],
                |row| {
                    let ownership_version = row.get::<_, i64>(3)?;
                    let ownership_version = u64::try_from(ownership_version).map_err(|_| {
                        rusqlite::Error::IntegralValueOutOfRange(3, ownership_version)
                    })?;
                    Ok(ResourceOwnership {
                        resource_kind: resource_kind.to_string(),
                        resource_id: resource_id.to_string(),
                        owner: OwnerScope {
                            owner: AccountOwner {
                                account_id: row.get(0)?,
                                owner_namespace_id: row.get(1)?,
                            },
                            project_id: row.get(2)?,
                        },
                        ownership_version,
                        created_at: row.get(4)?,
                    })
                },
            )
            .optional()?
            .map(validate_loaded_ownership)
            .transpose()
    }

    pub fn verify_owner(
        &self,
        resource_kind: &str,
        resource_id: &str,
        expected_owner: &OwnerScope,
    ) -> Result<bool, AccountOwnerRegistryError> {
        expected_owner.validate()?;
        Ok(self
            .lookup(resource_kind, resource_id)?
            .is_some_and(|ownership| ownership.owner == *expected_owner))
    }

    pub fn filter_owned_resource_ids(
        &self,
        resource_kind: &str,
        resource_ids: &[String],
        expected_owner: &OwnerScope,
    ) -> Result<Vec<String>, AccountOwnerRegistryError> {
        validate_resource_kind(resource_kind)?;
        expected_owner.validate()?;
        let connection = lock(&self.connection)?;
        let mut query = connection.prepare(
            "SELECT 1 FROM resource_owners
             WHERE resource_kind = ?1
               AND resource_id = ?2
               AND account_id = ?3
               AND owner_namespace_id = ?4
               AND project_id IS ?5",
        )?;
        let mut seen = BTreeSet::new();
        let mut owned = Vec::new();
        for resource_id in resource_ids {
            validate_opaque_id(resource_id)?;
            if !seen.insert(resource_id.as_str()) {
                continue;
            }
            let matches = query
                .query_row(
                    params![
                        resource_kind,
                        resource_id,
                        expected_owner.owner.account_id,
                        expected_owner.owner.owner_namespace_id,
                        expected_owner.project_id,
                    ],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            if matches {
                owned.push(resource_id.clone());
            }
        }
        Ok(owned)
    }

    /// The caller must derive `owner` from a live Product Account status response. A last-known
    /// good projection or Renderer-supplied identity is not sufficient authority for a claim.
    #[cfg(test)]
    fn claim_legacy_once(
        &self,
        owner: &AccountOwner,
        resources: &[LegacyResource],
        evidence: &[ExistingAccountEvidence],
        ownership_version: u64,
        created_at: i64,
    ) -> Result<LegacyClaimOutcome, AccountOwnerRegistryError> {
        self.claim_legacy_once_with_qualification(
            owner,
            resources,
            evidence,
            false,
            ownership_version,
            created_at,
        )
    }

    pub(crate) fn claim_legacy_once_for_single_account_upgrade(
        &self,
        owner: &AccountOwner,
        resources: &[LegacyResource],
        evidence: &[ExistingAccountEvidence],
        ownership_version: u64,
        created_at: i64,
    ) -> Result<LegacyClaimOutcome, AccountOwnerRegistryError> {
        self.claim_legacy_once_with_qualification(
            owner,
            resources,
            evidence,
            true,
            ownership_version,
            created_at,
        )
    }

    fn claim_legacy_once_with_qualification(
        &self,
        owner: &AccountOwner,
        resources: &[LegacyResource],
        evidence: &[ExistingAccountEvidence],
        single_account_upgrade: bool,
        ownership_version: u64,
        created_at: i64,
    ) -> Result<LegacyClaimOutcome, AccountOwnerRegistryError> {
        self.require_writable()?;
        owner.validate()?;
        let ownership_version_i64 = ownership_version_to_i64(ownership_version)?;
        if created_at <= 0 {
            return Err(AccountOwnerRegistryError::InvalidInput);
        }
        let mut resource_keys = BTreeSet::new();
        for resource in resources {
            validate_resource_kind(&resource.resource_kind)?;
            validate_opaque_id(&resource.resource_id)?;
            if let Some(project_id) = &resource.project_id {
                validate_opaque_id(project_id)?;
            }
            if !resource_keys.insert((&resource.resource_kind, &resource.resource_id)) {
                return Err(AccountOwnerRegistryError::InvalidInput);
            }
        }

        let mut connection = lock(&self.connection)?;
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        if let Some((account_id, owner_namespace_id, resource_count)) = transaction
            .query_row(
                "SELECT account_id, owner_namespace_id, resource_count
                 FROM legacy_claim_receipts WHERE claim_key = ?1",
                [LEGACY_CLAIM_KEY],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()?
        {
            if account_id != owner.account_id || owner_namespace_id != owner.owner_namespace_id {
                return Err(AccountOwnerRegistryError::LegacyAlreadyClaimed);
            }
            require_evidence_matches_target(owner, evidence)?;
            ensure_owner_namespace(
                &transaction,
                &OwnerScope::account(owner.clone()),
                created_at,
            )?;
            let previous_count = usize::try_from(resource_count)
                .map_err(|_| AccountOwnerRegistryError::InvalidData)?;
            let mut added = 0_usize;
            for resource in resources {
                let scope = match &resource.project_id {
                    Some(project_id) => OwnerScope::project(owner.clone(), project_id.clone())?,
                    None => OwnerScope::account(owner.clone()),
                };
                let ownership = ResourceOwnership::new(
                    resource.resource_kind.clone(),
                    resource.resource_id.clone(),
                    scope,
                    ownership_version,
                    created_at,
                )?;
                added += usize::from(bind_legacy_in_transaction(&transaction, &ownership)?);
            }
            let resource_count = previous_count
                .checked_add(added)
                .ok_or(AccountOwnerRegistryError::InvalidData)?;
            if added > 0 {
                let resource_count_i64 = i64::try_from(resource_count)
                    .map_err(|_| AccountOwnerRegistryError::InvalidInput)?;
                transaction.execute(
                    "UPDATE legacy_claim_receipts
                     SET resource_count = ?1
                     WHERE claim_key = ?2",
                    params![resource_count_i64, LEGACY_CLAIM_KEY],
                )?;
            }
            transaction.commit()?;
            return Ok(LegacyClaimOutcome::AlreadyClaimed {
                resource_count,
                added_resource_count: added,
            });
        }

        let product_authorized_resource_claim = single_account_upgrade && !resources.is_empty();
        if evidence.is_empty()
            && !product_authorized_resource_claim
            && empty_evidence_requires_explicit_claim(&transaction)?
        {
            return Err(AccountOwnerRegistryError::ExplicitLegacyClaimRequired);
        }

        require_evidence_matches_target(owner, evidence)?;
        ensure_owner_namespace(
            &transaction,
            &OwnerScope::account(owner.clone()),
            created_at,
        )?;
        for resource in resources {
            let owner = match &resource.project_id {
                Some(project_id) => OwnerScope::project(owner.clone(), project_id.clone())?,
                None => OwnerScope::account(owner.clone()),
            };
            let ownership = ResourceOwnership::new(
                resource.resource_kind.clone(),
                resource.resource_id.clone(),
                owner,
                ownership_version,
                created_at,
            )?;
            bind_legacy_in_transaction(&transaction, &ownership)?;
        }
        let resource_count =
            i64::try_from(resources.len()).map_err(|_| AccountOwnerRegistryError::InvalidInput)?;
        transaction.execute(
            "INSERT INTO legacy_claim_receipts(
                claim_key, account_id, owner_namespace_id, resource_count,
                ownership_version, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                LEGACY_CLAIM_KEY,
                owner.account_id,
                owner.owner_namespace_id,
                resource_count,
                ownership_version_i64,
                created_at,
            ],
        )?;
        transaction.commit()?;
        Ok(LegacyClaimOutcome::Claimed {
            resource_count: resources.len(),
            added_resource_count: resources.len(),
        })
    }

    #[cfg(test)]
    fn journal_mode(&self) -> Result<String, AccountOwnerRegistryError> {
        Ok(lock(&self.connection)?.query_row("PRAGMA journal_mode", [], |row| row.get(0))?)
    }

    fn require_writable(&self) -> Result<(), AccountOwnerRegistryError> {
        if self.read_only {
            Err(AccountOwnerRegistryError::ReadOnly)
        } else {
            Ok(())
        }
    }

    fn require_workspace_receipt_schema(&self) -> Result<(), AccountOwnerRegistryError> {
        if self.schema_version == SCHEMA_VERSION {
            Ok(())
        } else {
            Err(AccountOwnerRegistryError::ReceiptSchemaUnavailable)
        }
    }
}

struct WorkspaceMutationInput {
    operation: WorkspaceMutationOperation,
    resource_kind: String,
    resource_id: String,
    origin_epoch: u64,
    prepared_at: i64,
    request_id_hash: [u8; 32],
    intent_fingerprint_hash: [u8; 32],
    owner_scope_key: [u8; 32],
}

impl WorkspaceMutationInput {
    fn new(
        operation: WorkspaceMutationOperation,
        ownership: &ResourceOwnership,
        origin_epoch: u64,
        request_id: &str,
        intent_fingerprint: &str,
        prepared_at: i64,
    ) -> Result<Self, AccountOwnerRegistryError> {
        validate_workspace_operation_ownership(operation, ownership)?;
        epoch_to_i64(origin_epoch)?;
        validate_opaque_id(request_id)?;
        validate_intent_fingerprint(intent_fingerprint)?;
        if prepared_at <= 0 {
            return Err(AccountOwnerRegistryError::InvalidInput);
        }
        Ok(Self {
            operation,
            resource_kind: ownership.resource_kind().to_string(),
            resource_id: ownership.resource_id().to_string(),
            origin_epoch,
            prepared_at,
            request_id_hash: workspace_digest(b"request-id", &[request_id.as_bytes()]),
            intent_fingerprint_hash: workspace_intent_fingerprint(
                operation,
                ownership,
                intent_fingerprint,
            ),
            owner_scope_key: workspace_owner_scope_key(ownership.owner().owner()),
        })
    }

    fn prepared_receipt(&self) -> WorkspaceMutationReceipt {
        WorkspaceMutationReceipt {
            operation: self.operation,
            resource_kind: self.resource_kind.clone(),
            resource_id: self.resource_id.clone(),
            origin_epoch: self.origin_epoch,
            prepared_at: self.prepared_at,
            committed_at: None,
        }
    }
}

impl StoredWorkspaceMutationReceipt {
    fn matches_intent(&self, input: &WorkspaceMutationInput) -> bool {
        self.request_id_hash == input.request_id_hash
            && self.intent_fingerprint_hash == input.intent_fingerprint_hash
            && self.receipt.operation == input.operation
            && self.receipt.resource_kind == input.resource_kind
            && self.receipt.resource_id == input.resource_id
    }
}

fn lookup_workspace_receipt_by_request(
    connection: &Connection,
    resource_kind: &str,
    resource_id: &str,
    request_id_hash: &[u8; 32],
) -> Result<Option<StoredWorkspaceMutationReceipt>, AccountOwnerRegistryError> {
    let row = connection
        .query_row(
            "SELECT request_id_hash, operation, resource_kind, resource_id,
                    intent_fingerprint_hash, owner_scope_key, origin_epoch, state,
                    prepared_at, committed_at
             FROM workspace_mutation_receipts
             WHERE resource_kind = ?1 AND resource_id = ?2 AND request_id_hash = ?3",
            params![resource_kind, resource_id, request_id_hash.as_slice()],
            |row| {
                Ok((
                    row.get::<_, Vec<u8>>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Vec<u8>>(4)?,
                    row.get::<_, Vec<u8>>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, i64>(8)?,
                    row.get::<_, Option<i64>>(9)?,
                ))
            },
        )
        .optional()?;
    row.map(parse_workspace_receipt_row).transpose()
}

fn lookup_prepared_workspace_receipt(
    connection: &Connection,
    resource_kind: &str,
    resource_id: &str,
) -> Result<Option<StoredWorkspaceMutationReceipt>, AccountOwnerRegistryError> {
    let row = connection
        .query_row(
            "SELECT request_id_hash, operation, resource_kind, resource_id,
                    intent_fingerprint_hash, owner_scope_key, origin_epoch, state,
                    prepared_at, committed_at
             FROM workspace_mutation_receipts
             WHERE resource_kind = ?1 AND resource_id = ?2 AND state = 'prepared'",
            params![resource_kind, resource_id],
            |row| {
                Ok((
                    row.get::<_, Vec<u8>>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Vec<u8>>(4)?,
                    row.get::<_, Vec<u8>>(5)?,
                    row.get::<_, i64>(6)?,
                    row.get::<_, String>(7)?,
                    row.get::<_, i64>(8)?,
                    row.get::<_, Option<i64>>(9)?,
                ))
            },
        )
        .optional()?;
    row.map(parse_workspace_receipt_row).transpose()
}

type WorkspaceReceiptRow = (
    Vec<u8>,
    String,
    String,
    String,
    Vec<u8>,
    Vec<u8>,
    i64,
    String,
    i64,
    Option<i64>,
);

fn parse_workspace_receipt_row(
    row: WorkspaceReceiptRow,
) -> Result<StoredWorkspaceMutationReceipt, AccountOwnerRegistryError> {
    let (
        request_id_hash,
        operation,
        resource_kind,
        resource_id,
        intent_fingerprint_hash,
        owner_scope_key,
        origin_epoch,
        state,
        prepared_at,
        committed_at,
    ) = row;
    let operation = WorkspaceMutationOperation::parse(&operation)?;
    if resource_kind != operation.resource_kind() {
        return Err(AccountOwnerRegistryError::InvalidData);
    }
    validate_opaque_id(&resource_id).map_err(|_| AccountOwnerRegistryError::InvalidData)?;
    let origin_epoch =
        u64::try_from(origin_epoch).map_err(|_| AccountOwnerRegistryError::InvalidData)?;
    let state = WorkspaceMutationReceiptState::parse(&state)?;
    if prepared_at <= 0
        || matches!(state, WorkspaceMutationReceiptState::Prepared) && committed_at.is_some()
        || matches!(state, WorkspaceMutationReceiptState::Committed)
            && committed_at.is_none_or(|value| value < prepared_at)
    {
        return Err(AccountOwnerRegistryError::InvalidData);
    }
    Ok(StoredWorkspaceMutationReceipt {
        receipt: WorkspaceMutationReceipt {
            operation,
            resource_kind,
            resource_id,
            origin_epoch,
            prepared_at,
            committed_at,
        },
        request_id_hash: fixed_digest(request_id_hash)?,
        intent_fingerprint_hash: fixed_digest(intent_fingerprint_hash)?,
        owner_scope_key: fixed_digest(owner_scope_key)?,
        state,
    })
}

fn fixed_digest(value: Vec<u8>) -> Result<[u8; 32], AccountOwnerRegistryError> {
    value
        .try_into()
        .map_err(|_| AccountOwnerRegistryError::InvalidData)
}

fn validate_workspace_operation_ownership(
    operation: WorkspaceMutationOperation,
    ownership: &ResourceOwnership,
) -> Result<(), AccountOwnerRegistryError> {
    ownership.validate()?;
    if ownership.resource_kind() != operation.resource_kind() {
        return Err(AccountOwnerRegistryError::InvalidInput);
    }
    if ownership.owner().project_id().is_some() {
        Err(AccountOwnerRegistryError::InvalidInput)
    } else {
        Ok(())
    }
}

fn validate_intent_fingerprint(value: &str) -> Result<(), AccountOwnerRegistryError> {
    if value.is_empty()
        || value.len() > MAX_INTENT_FINGERPRINT_BYTES
        || value.chars().any(char::is_control)
    {
        return Err(AccountOwnerRegistryError::InvalidInput);
    }
    Ok(())
}

fn workspace_owner_scope_key(owner: &AccountOwner) -> [u8; 32] {
    workspace_digest(b"owner-scope", &[owner.owner_namespace_id().as_bytes()])
}

fn workspace_intent_fingerprint(
    operation: WorkspaceMutationOperation,
    ownership: &ResourceOwnership,
    intent_fingerprint: &str,
) -> [u8; 32] {
    workspace_digest(
        b"intent",
        &[
            operation.as_str().as_bytes(),
            ownership.resource_kind().as_bytes(),
            ownership.resource_id().as_bytes(),
            ownership.owner().project_id().unwrap_or("").as_bytes(),
            intent_fingerprint.as_bytes(),
        ],
    )
}

fn workspace_digest(domain: &[u8], values: &[&[u8]]) -> [u8; 32] {
    let mut digest = Sha256::new();
    digest.update(b"catalyst-workspace-mutation-receipt-v1\0");
    digest.update((domain.len() as u64).to_be_bytes());
    digest.update(domain);
    for value in values {
        digest.update((value.len() as u64).to_be_bytes());
        digest.update(value);
    }
    digest.finalize().into()
}

fn epoch_to_i64(epoch: u64) -> Result<i64, AccountOwnerRegistryError> {
    i64::try_from(epoch).map_err(|_| AccountOwnerRegistryError::InvalidInput)
}

fn bind_legacy_in_transaction(
    transaction: &Transaction<'_>,
    ownership: &ResourceOwnership,
) -> Result<bool, AccountOwnerRegistryError> {
    if let Some(existing) = lookup_in_transaction(
        transaction,
        ownership.resource_kind(),
        ownership.resource_id(),
    )? {
        if existing.owner == ownership.owner {
            return Ok(false);
        }
        return Err(AccountOwnerRegistryError::OwnershipConflict);
    }
    // An unbound modern mutation belongs to its receipt/reconciliation flow, never legacy recovery.
    let has_mutation_receipt: bool = transaction.query_row(
        "SELECT EXISTS(SELECT 1 FROM workspace_mutation_receipts
         WHERE resource_kind = ?1 AND resource_id = ?2)",
        params![ownership.resource_kind, ownership.resource_id],
        |row| row.get(0),
    )?;
    if has_mutation_receipt {
        return Err(AccountOwnerRegistryError::OwnershipConflict);
    }
    transaction.execute(
        "INSERT INTO resource_owners(
            resource_kind, resource_id, account_id, owner_namespace_id, project_id,
            ownership_version, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            ownership.resource_kind,
            ownership.resource_id,
            ownership.owner.owner.account_id,
            ownership.owner.owner.owner_namespace_id,
            ownership.owner.project_id,
            ownership_version_to_i64(ownership.ownership_version)?,
            ownership.created_at,
        ],
    )?;
    Ok(true)
}

fn bind_in_transaction(
    transaction: &Transaction<'_>,
    ownership: &ResourceOwnership,
) -> Result<BindOutcome, AccountOwnerRegistryError> {
    if let Some(existing) = lookup_in_transaction(
        transaction,
        ownership.resource_kind(),
        ownership.resource_id(),
    )? {
        if existing == *ownership {
            return Ok(BindOutcome::AlreadyBound);
        }
        return Err(AccountOwnerRegistryError::OwnershipConflict);
    }
    transaction.execute(
        "INSERT INTO resource_owners(
            resource_kind, resource_id, account_id, owner_namespace_id, project_id,
            ownership_version, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            ownership.resource_kind,
            ownership.resource_id,
            ownership.owner.owner.account_id,
            ownership.owner.owner.owner_namespace_id,
            ownership.owner.project_id,
            ownership_version_to_i64(ownership.ownership_version)?,
            ownership.created_at,
        ],
    )?;
    Ok(BindOutcome::Bound)
}

fn lookup_in_transaction(
    transaction: &Transaction<'_>,
    resource_kind: &str,
    resource_id: &str,
) -> Result<Option<ResourceOwnership>, AccountOwnerRegistryError> {
    transaction
        .query_row(
            "SELECT account_id, owner_namespace_id, project_id, ownership_version, created_at
             FROM resource_owners WHERE resource_kind = ?1 AND resource_id = ?2",
            params![resource_kind, resource_id],
            |row| {
                let ownership_version = row.get::<_, i64>(3)?;
                let ownership_version = u64::try_from(ownership_version)
                    .map_err(|_| rusqlite::Error::IntegralValueOutOfRange(3, ownership_version))?;
                Ok(ResourceOwnership {
                    resource_kind: resource_kind.to_string(),
                    resource_id: resource_id.to_string(),
                    owner: OwnerScope {
                        owner: AccountOwner {
                            account_id: row.get(0)?,
                            owner_namespace_id: row.get(1)?,
                        },
                        project_id: row.get(2)?,
                    },
                    ownership_version,
                    created_at: row.get(4)?,
                })
            },
        )
        .optional()?
        .map(validate_loaded_ownership)
        .transpose()
}

fn ensure_owner_namespace(
    transaction: &Transaction<'_>,
    owner: &OwnerScope,
    created_at: i64,
) -> Result<(), AccountOwnerRegistryError> {
    owner.validate()?;
    transaction.execute(
        "INSERT OR IGNORE INTO owner_namespaces(account_id, owner_namespace_id, created_at)
         VALUES (?1, ?2, ?3)",
        params![
            owner.owner.account_id,
            owner.owner.owner_namespace_id,
            created_at,
        ],
    )?;
    let stored_namespace = transaction
        .query_row(
            "SELECT owner_namespace_id FROM owner_namespaces WHERE account_id = ?1",
            [&owner.owner.account_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    let stored_account = transaction
        .query_row(
            "SELECT account_id FROM owner_namespaces WHERE owner_namespace_id = ?1",
            [&owner.owner.owner_namespace_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if stored_namespace.as_deref() != Some(owner.owner.owner_namespace_id.as_str())
        || stored_account.as_deref() != Some(owner.owner.account_id.as_str())
    {
        return Err(AccountOwnerRegistryError::OwnerNamespaceConflict);
    }
    Ok(())
}

fn lookup_account_owner(
    connection: &Connection,
    account_id: &str,
) -> Result<Option<AccountOwner>, AccountOwnerRegistryError> {
    connection
        .query_row(
            "SELECT owner_namespace_id FROM owner_namespaces WHERE account_id = ?1",
            [account_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?
        .map(|namespace_id| {
            AccountOwner::new(account_id, namespace_id)
                .map_err(|_| AccountOwnerRegistryError::InvalidData)
        })
        .transpose()
}

fn require_evidence_matches_target(
    target: &AccountOwner,
    evidence: &[ExistingAccountEvidence],
) -> Result<(), AccountOwnerRegistryError> {
    for item in evidence {
        match item {
            ExistingAccountEvidence::AccountId(account_id) => {
                validate_opaque_id(account_id)?;
                if account_id != target.account_id() {
                    return Err(AccountOwnerRegistryError::AmbiguousAccountEvidence);
                }
            }
            ExistingAccountEvidence::Unknown => {
                return Err(AccountOwnerRegistryError::AmbiguousAccountEvidence);
            }
        }
    }
    Ok(())
}

fn validate_loaded_ownership(
    ownership: ResourceOwnership,
) -> Result<ResourceOwnership, AccountOwnerRegistryError> {
    ownership
        .validate()
        .map_err(|_| AccountOwnerRegistryError::InvalidData)?;
    Ok(ownership)
}

fn validate_schema(
    connection: &Connection,
    allow_read_only_compatible: bool,
) -> Result<i64, AccountOwnerRegistryError> {
    let version: i64 = connection.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version > SCHEMA_VERSION {
        return Err(AccountOwnerRegistryError::SchemaTooNew(version));
    }
    if version != SCHEMA_VERSION
        && !(allow_read_only_compatible && version == READ_ONLY_COMPATIBLE_SCHEMA_VERSION)
    {
        return Err(AccountOwnerRegistryError::InvalidData);
    }
    let integrity: String =
        connection.query_row("PRAGMA integrity_check(1)", [], |row| row.get(0))?;
    if integrity != "ok" {
        return Err(AccountOwnerRegistryError::InvalidData);
    }
    connection.prepare(
        "SELECT resource_kind, resource_id, account_id, owner_namespace_id,
                project_id, ownership_version, created_at
         FROM resource_owners LIMIT 0",
    )?;
    connection.prepare(
        "SELECT claim_key, account_id, owner_namespace_id, resource_count,
                ownership_version, created_at
         FROM legacy_claim_receipts LIMIT 0",
    )?;
    connection.prepare(
        "SELECT claim_key, empty_evidence_requires_explicit, created_at
         FROM legacy_claim_policy LIMIT 0",
    )?;
    if version == SCHEMA_VERSION {
        connection.prepare(
            "SELECT request_id_hash, operation, resource_kind, resource_id,
                    intent_fingerprint_hash, owner_scope_key, origin_epoch, state,
                    prepared_at, committed_at
             FROM workspace_mutation_receipts LIMIT 0",
        )?;
    }
    Ok(version)
}

fn empty_evidence_requires_explicit_claim(
    transaction: &Transaction<'_>,
) -> Result<bool, AccountOwnerRegistryError> {
    Ok(transaction
        .query_row(
            "SELECT empty_evidence_requires_explicit
             FROM legacy_claim_policy WHERE claim_key = ?1",
            [LEGACY_CLAIM_KEY],
            |row| row.get::<_, i64>(0),
        )
        .optional()?
        .is_some_and(|value| value == 1))
}

fn prepare_database_path(path: &Path) -> Result<(), AccountOwnerRegistryError> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or(AccountOwnerRegistryError::UnsafePath)?;
    fs::create_dir_all(parent)?;
    reject_symlink(path)?;
    reject_symlink(parent)?;
    if path.exists() && !path.is_file() {
        return Err(AccountOwnerRegistryError::UnsafePath);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

        if !path.exists() {
            match OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(path)
            {
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    reject_symlink(path)?;
                }
                Err(error) => return Err(error.into()),
            }
        }
        let metadata = fs::symlink_metadata(path)?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(AccountOwnerRegistryError::UnsafePath);
        }
        let mut permissions = metadata.permissions();
        permissions.set_mode(0o600);
        fs::set_permissions(path, permissions)?;
    }
    Ok(())
}

fn validate_existing_database_path(path: &Path) -> Result<(), AccountOwnerRegistryError> {
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .ok_or(AccountOwnerRegistryError::UnsafePath)?;
    let parent_metadata = fs::symlink_metadata(parent)?;
    if parent_metadata.file_type().is_symlink() || !parent_metadata.is_dir() {
        return Err(AccountOwnerRegistryError::UnsafePath);
    }
    let metadata = fs::symlink_metadata(path)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(AccountOwnerRegistryError::UnsafePath);
    }
    Ok(())
}

fn validate_sqlite_coordination_sidecars(path: &Path) -> Result<bool, AccountOwnerRegistryError> {
    let mut present = [false; 2];
    for (index, suffix) in ["-wal", "-shm"].into_iter().enumerate() {
        let mut sidecar = path.as_os_str().to_os_string();
        sidecar.push(suffix);
        match fs::symlink_metadata(PathBuf::from(sidecar)) {
            Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
                return Err(AccountOwnerRegistryError::UnsafePath);
            }
            Ok(_) => present[index] = true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    match present {
        [false, false] => Ok(false),
        [true, true] => Ok(true),
        _ => Err(AccountOwnerRegistryError::InvalidData),
    }
}

fn read_only_sqlite_uri(path: &Path, immutable: bool) -> Result<String, AccountOwnerRegistryError> {
    let value = path.to_str().ok_or(AccountOwnerRegistryError::UnsafePath)?;
    let mut uri = String::from("file:");
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b':' | b'-' | b'_' | b'.' | b'~') {
            uri.push(char::from(byte));
        } else {
            use std::fmt::Write as _;
            write!(&mut uri, "%{byte:02X}").map_err(|_| AccountOwnerRegistryError::InvalidData)?;
        }
    }
    uri.push_str("?mode=ro");
    if immutable {
        uri.push_str("&immutable=1");
    }
    Ok(uri)
}

fn reject_symlink(path: &Path) -> Result<(), AccountOwnerRegistryError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            Err(AccountOwnerRegistryError::UnsafePath)
        }
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn validate_resource_kind(value: &str) -> Result<(), AccountOwnerRegistryError> {
    if value.is_empty()
        || value.len() > MAX_RESOURCE_KIND_BYTES
        || !value.as_bytes()[0].is_ascii_lowercase()
        || !value.bytes().all(|byte| {
            byte.is_ascii_lowercase()
                || byte.is_ascii_digit()
                || matches!(byte, b'-' | b'_' | b'.' | b':')
        })
    {
        return Err(AccountOwnerRegistryError::InvalidInput);
    }
    Ok(())
}

fn validate_opaque_id(value: &str) -> Result<(), AccountOwnerRegistryError> {
    if value.is_empty()
        || value.len() > MAX_OPAQUE_ID_BYTES
        || value.trim() != value
        || value.chars().any(char::is_control)
    {
        return Err(AccountOwnerRegistryError::InvalidInput);
    }
    Ok(())
}

fn validate_owner_namespace_id(value: &str) -> Result<(), AccountOwnerRegistryError> {
    if value.is_empty()
        || value.len() > MAX_OWNER_NAMESPACE_BYTES
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(AccountOwnerRegistryError::InvalidInput);
    }
    Ok(())
}

fn random_owner_namespace_id() -> Result<String, AccountOwnerRegistryError> {
    let mut random = [0_u8; 16];
    getrandom::fill(&mut random)?;
    Ok(hex::encode(random))
}

fn ownership_version_to_i64(version: u64) -> Result<i64, AccountOwnerRegistryError> {
    if version == 0 {
        return Err(AccountOwnerRegistryError::InvalidInput);
    }
    i64::try_from(version).map_err(|_| AccountOwnerRegistryError::InvalidInput)
}

fn lock<T>(mutex: &Mutex<T>) -> Result<MutexGuard<'_, T>, AccountOwnerRegistryError> {
    mutex
        .lock()
        .map_err(|_| AccountOwnerRegistryError::LockPoisoned)
}

#[derive(Debug, Error)]
pub enum AccountOwnerRegistryError {
    #[error("pre-migration backup failed")]
    Migration(#[from] migration_support::MigrationError),
    #[error("account owner registry input is invalid")]
    InvalidInput,
    #[error("account owner registry contains invalid data")]
    InvalidData,
    #[error("account owner registry path is unsafe")]
    UnsafePath,
    #[error("account owner registry schema is newer than supported: {0}")]
    SchemaTooNew(i64),
    #[error("resource ownership is already bound differently")]
    OwnershipConflict,
    #[error("account owner namespace mapping conflicts with an existing mapping")]
    OwnerNamespaceConflict,
    #[error("could not allocate a unique account owner namespace")]
    OwnerNamespaceGenerationExhausted,
    #[error("legacy ownership has already been claimed by another account")]
    LegacyAlreadyClaimed,
    #[error("legacy account evidence is unknown or conflicting")]
    AmbiguousAccountEvidence,
    #[error("legacy resource enumeration temporarily failed")]
    LegacyResourceEnumerationFailed,
    #[error("legacy data with no account evidence requires explicit recovery")]
    ExplicitLegacyClaimRequired,
    #[error("account owner registry lock is poisoned")]
    LockPoisoned,
    #[error("account owner registry is read-only")]
    ReadOnly,
    #[error("workspace mutation receipts are unavailable in this registry schema")]
    ReceiptSchemaUnavailable,
    #[error("workspace mutation receipt state does not match the requested transition")]
    ReceiptStateConflict,
    #[error("account owner registry I/O failed")]
    Io(#[from] std::io::Error),
    #[error("account owner registry SQLite operation failed")]
    Sqlite(#[from] rusqlite::Error),
    #[error("account owner registry random identity generation failed")]
    Random(#[from] getrandom::Error),
}

#[cfg(test)]
mod tests {
    use super::*;

    const CREATED_AT: i64 = 1_723_900_000_000;

    fn owner(account_id: &str, namespace_id: &str) -> AccountOwner {
        AccountOwner::new(account_id, namespace_id).unwrap()
    }

    fn account_ownership(
        resource_kind: &str,
        resource_id: &str,
        owner: AccountOwner,
    ) -> ResourceOwnership {
        ResourceOwnership::new(
            resource_kind,
            resource_id,
            OwnerScope::account(owner),
            1,
            CREATED_AT,
        )
        .unwrap()
    }

    fn project_ownership(resource_id: &str, owner: AccountOwner) -> ResourceOwnership {
        account_ownership("runtime_project", resource_id, owner)
    }

    fn task_ownership(resource_id: &str, owner: AccountOwner) -> ResourceOwnership {
        account_ownership("runtime_task", resource_id, owner)
    }

    fn remove_v4_receipt_schema(path: &Path) {
        let connection = Connection::open(path).unwrap();
        connection
            .execute_batch(
                "DROP INDEX workspace_mutation_receipts_by_resource;
                 DROP INDEX workspace_mutation_one_prepared_per_resource;
                 DROP TABLE workspace_mutation_receipts;
                 PRAGMA user_version = 3;
                 PRAGMA journal_mode = DELETE;",
            )
            .unwrap();
    }

    #[test]
    fn prepared_workspace_mutation_reopens_and_same_owner_can_reconcile_across_epochs() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("owners.sqlite3");
        let account_a = owner("account-a", "namespace-a");
        let ownership = project_ownership("project-a", account_a.clone());
        {
            let registry = AccountOwnerRegistry::open(&path).unwrap();
            let started = registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::ProjectOpen,
                    &ownership,
                    1,
                    "request-a",
                    "intent-a",
                    CREATED_AT,
                )
                .unwrap();
            assert!(matches!(
                started,
                WorkspaceMutationBeginOutcome::Started(ref receipt)
                    if receipt.origin_epoch() == 1 && receipt.committed_at().is_none()
            ));
            assert_eq!(
                registry.lookup("runtime_project", "project-a").unwrap(),
                None
            );
        }

        let registry = AccountOwnerRegistry::open(&path).unwrap();
        let prepared = registry
            .begin_workspace_mutation(
                WorkspaceMutationOperation::ProjectOpen,
                &ownership,
                9,
                "request-a",
                "intent-a",
                CREATED_AT + 1,
            )
            .unwrap();
        assert!(matches!(
            prepared,
            WorkspaceMutationBeginOutcome::ReconcilePrepared(ref receipt)
                if receipt.origin_epoch() == 1 && receipt.prepared_at() == CREATED_AT
        ));
        let committed = registry
            .commit_workspace_mutation(
                WorkspaceMutationOperation::ProjectOpen,
                &ownership,
                "request-a",
                "intent-a",
                CREATED_AT + 2,
            )
            .unwrap();
        assert!(matches!(
            committed,
            WorkspaceMutationCommitOutcome::Committed(ref receipt)
                if receipt.committed_at() == Some(CREATED_AT + 2)
        ));
        assert!(
            registry
                .verify_owner(
                    "runtime_project",
                    "project-a",
                    &OwnerScope::account(account_a)
                )
                .unwrap()
        );
        assert!(matches!(
            registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::ProjectOpen,
                    &ownership,
                    10,
                    "request-a",
                    "intent-a",
                    CREATED_AT + 3,
                )
                .unwrap(),
            WorkspaceMutationBeginOutcome::ReplayCommitted(ref receipt)
                if receipt.origin_epoch() == 1
        ));
    }

    #[test]
    fn project_remove_receipt_reopens_replays_and_preserves_owner_for_a_new_open_lifecycle() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("owners.sqlite3");
        let account_a = owner("account-a", "namespace-a");
        let ownership = project_ownership("project-a", account_a.clone());
        {
            let registry = AccountOwnerRegistry::open(&path).unwrap();
            registry.bind_new_resource(&ownership).unwrap();
            assert!(matches!(
                registry
                    .begin_workspace_mutation(
                        WorkspaceMutationOperation::ProjectRemove,
                        &ownership,
                        1,
                        "remove-request",
                        "remove-intent",
                        CREATED_AT + 1,
                    )
                    .unwrap(),
                WorkspaceMutationBeginOutcome::Started(_)
            ));
        }

        let registry = AccountOwnerRegistry::open(&path).unwrap();
        assert!(matches!(
            registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::ProjectRemove,
                    &ownership,
                    2,
                    "remove-request",
                    "remove-intent",
                    CREATED_AT + 2,
                )
                .unwrap(),
            WorkspaceMutationBeginOutcome::ReconcilePrepared(ref receipt)
                if receipt.origin_epoch() == 1
        ));
        assert!(matches!(
            registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::ProjectRemove,
                    &project_ownership("project-a", owner("account-b", "namespace-b")),
                    1,
                    "foreign-request",
                    "remove-intent",
                    CREATED_AT + 2,
                )
                .unwrap(),
            WorkspaceMutationBeginOutcome::ForeignOwner
        ));
        assert!(matches!(
            registry.commit_workspace_mutation(
                WorkspaceMutationOperation::ProjectRemove,
                &ownership,
                "remove-request",
                "remove-intent",
                CREATED_AT + 3,
            ),
            Ok(WorkspaceMutationCommitOutcome::Committed(_))
        ));
        assert!(
            registry
                .verify_owner(
                    "runtime_project",
                    "project-a",
                    &OwnerScope::account(account_a)
                )
                .unwrap()
        );

        assert!(matches!(
            registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::ProjectOpen,
                    &ownership,
                    3,
                    "open-request",
                    "open-intent",
                    CREATED_AT + 4,
                )
                .unwrap(),
            WorkspaceMutationBeginOutcome::Started(_)
        ));
        assert!(matches!(
            registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::ProjectRemove,
                    &ownership,
                    4,
                    "remove-request",
                    "remove-intent",
                    CREATED_AT + 5,
                )
                .unwrap(),
            WorkspaceMutationBeginOutcome::ReplayCommitted(_)
        ));
        assert!(matches!(
            registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::ProjectOpen,
                    &ownership,
                    4,
                    "open-request",
                    "open-intent",
                    CREATED_AT + 5,
                )
                .unwrap(),
            WorkspaceMutationBeginOutcome::ReconcilePrepared(_)
        ));
        assert!(matches!(
            registry.commit_workspace_mutation(
                WorkspaceMutationOperation::ProjectRemove,
                &ownership,
                "remove-request",
                "remove-intent",
                CREATED_AT + 6,
            ),
            Ok(WorkspaceMutationCommitOutcome::AlreadyCommitted(_))
        ));
    }

    #[test]
    fn project_remove_requires_an_existing_account_owned_project() {
        let directory = tempfile::tempdir().unwrap();
        let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
        let ownership = project_ownership("missing-project", owner("account-a", "namespace-a"));

        assert!(matches!(
            registry.begin_workspace_mutation(
                WorkspaceMutationOperation::ProjectRemove,
                &ownership,
                1,
                "remove-request",
                "remove-intent",
                CREATED_AT,
            ),
            Err(AccountOwnerRegistryError::ReceiptStateConflict)
        ));
    }

    #[test]
    fn workspace_receipts_distinguish_fingerprint_inflight_and_foreign_owner() {
        let directory = tempfile::tempdir().unwrap();
        let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
        let account_a = owner("account-a", "namespace-a");
        let account_b = owner("account-b", "namespace-b");
        let task_a = task_ownership("task-a", account_a.clone());
        registry
            .begin_workspace_mutation(
                WorkspaceMutationOperation::TaskCreate,
                &task_a,
                1,
                "request-a",
                "intent-a",
                CREATED_AT,
            )
            .unwrap();

        assert!(matches!(
            registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::TaskCreate,
                    &task_a,
                    2,
                    "request-a",
                    "changed-intent",
                    CREATED_AT + 1,
                )
                .unwrap(),
            WorkspaceMutationBeginOutcome::FingerprintMismatch
        ));
        assert!(matches!(
            registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::TaskCreate,
                    &task_a,
                    2,
                    "request-b",
                    "intent-b",
                    CREATED_AT + 1,
                )
                .unwrap(),
            WorkspaceMutationBeginOutcome::ResourceInFlight
        ));
        let foreign = task_ownership("task-a", account_b.clone());
        assert!(matches!(
            registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::TaskCreate,
                    &foreign,
                    1,
                    "request-a",
                    "intent-a",
                    CREATED_AT + 1,
                )
                .unwrap(),
            WorkspaceMutationBeginOutcome::ForeignOwner
        ));
        assert!(matches!(
            registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::TaskCreate,
                    &foreign,
                    1,
                    "request-c",
                    "intent-c",
                    CREATED_AT + 1,
                )
                .unwrap(),
            WorkspaceMutationBeginOutcome::ForeignOwner
        ));
        assert!(
            !registry
                .verify_owner("runtime_task", "task-a", &OwnerScope::account(account_b))
                .unwrap()
        );
    }

    #[test]
    fn workspace_prepare_abort_and_commit_are_exact_and_committed_receipts_accumulate() {
        let directory = tempfile::tempdir().unwrap();
        let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
        let ownership = project_ownership("project-a", owner("account-a", "namespace-a"));
        registry
            .begin_workspace_mutation(
                WorkspaceMutationOperation::ProjectOpen,
                &ownership,
                1,
                "legacy-collision",
                "legacy-intent",
                CREATED_AT,
            )
            .unwrap();
        assert_eq!(
            registry
                .abort_workspace_mutation_prepare(
                    WorkspaceMutationOperation::ProjectOpen,
                    &ownership,
                    "legacy-collision",
                    "legacy-intent",
                )
                .unwrap(),
            WorkspaceMutationAbortOutcome::Aborted
        );

        for (offset, request_id) in [(1, "request-a"), (3, "request-b")] {
            assert!(matches!(
                registry
                    .begin_workspace_mutation(
                        WorkspaceMutationOperation::ProjectOpen,
                        &ownership,
                        offset as u64,
                        request_id,
                        request_id,
                        CREATED_AT + offset,
                    )
                    .unwrap(),
                WorkspaceMutationBeginOutcome::Started(_)
            ));
            assert!(matches!(
                registry
                    .commit_workspace_mutation(
                        WorkspaceMutationOperation::ProjectOpen,
                        &ownership,
                        request_id,
                        request_id,
                        CREATED_AT + offset + 1,
                    )
                    .unwrap(),
                WorkspaceMutationCommitOutcome::Committed(_)
            ));
        }
        assert!(matches!(
            registry
                .commit_workspace_mutation(
                    WorkspaceMutationOperation::ProjectOpen,
                    &ownership,
                    "request-b",
                    "request-b",
                    CREATED_AT + 9,
                )
                .unwrap(),
            WorkspaceMutationCommitOutcome::AlreadyCommitted(_)
        ));
        assert!(matches!(
            registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::ProjectOpen,
                    &project_ownership("project-b", owner("account-a", "namespace-a")),
                    5,
                    "request-a",
                    "request-a",
                    CREATED_AT + 10,
                )
                .unwrap(),
            WorkspaceMutationBeginOutcome::Started(_)
        ));
        assert_eq!(
            lock(&registry.connection)
                .unwrap()
                .query_row(
                    "SELECT count(*) FROM workspace_mutation_receipts
                     WHERE resource_kind = 'runtime_project'
                       AND resource_id = 'project-a'
                       AND state = 'committed'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            2
        );
    }

    #[test]
    fn owner_bind_conflict_rolls_receipt_commit_back_to_prepared() {
        let directory = tempfile::tempdir().unwrap();
        let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
        let ownership_a = project_ownership("project-a", owner("account-a", "namespace-a"));
        registry
            .begin_workspace_mutation(
                WorkspaceMutationOperation::ProjectOpen,
                &ownership_a,
                1,
                "request-a",
                "intent-a",
                CREATED_AT,
            )
            .unwrap();
        registry
            .bind_new_resource(&project_ownership(
                "project-a",
                owner("account-b", "namespace-b"),
            ))
            .unwrap();
        assert!(matches!(
            registry.commit_workspace_mutation(
                WorkspaceMutationOperation::ProjectOpen,
                &ownership_a,
                "request-a",
                "intent-a",
                CREATED_AT + 1,
            ),
            Err(AccountOwnerRegistryError::OwnershipConflict)
        ));
        assert!(matches!(
            registry
                .begin_workspace_mutation(
                    WorkspaceMutationOperation::ProjectOpen,
                    &ownership_a,
                    2,
                    "request-a",
                    "intent-a",
                    CREATED_AT + 2,
                )
                .unwrap(),
            WorkspaceMutationBeginOutcome::ReconcilePrepared(_)
        ));
    }

    #[test]
    fn v3_migrates_additively_and_read_only_v3_blocks_only_receipts() {
        let directory = tempfile::tempdir().unwrap();
        let writable_path = directory.path().join("writable.sqlite3");
        let account_a = owner("account-a", "namespace-a");
        {
            let registry = AccountOwnerRegistry::open(&writable_path).unwrap();
            registry
                .bind_new_resource(&account_ownership("thread", "thread-a", account_a.clone()))
                .unwrap();
        }
        remove_v4_receipt_schema(&writable_path);
        let migrated = AccountOwnerRegistry::open(&writable_path).unwrap();
        assert!(
            migrated
                .verify_owner(
                    "thread",
                    "thread-a",
                    &OwnerScope::account(account_a.clone())
                )
                .unwrap()
        );
        assert_eq!(migrated.schema_version, 4);
        drop(migrated);

        let read_only_path = directory.path().join("read-only.sqlite3");
        fs::copy(&writable_path, &read_only_path).unwrap();
        remove_v4_receipt_schema(&read_only_path);
        let read_only = AccountOwnerRegistry::open_read_only(&read_only_path).unwrap();
        assert!(
            read_only
                .verify_owner(
                    "thread",
                    "thread-a",
                    &OwnerScope::account(account_a.clone())
                )
                .unwrap()
        );
        assert!(matches!(
            read_only.begin_workspace_mutation(
                WorkspaceMutationOperation::ProjectOpen,
                &project_ownership("project-a", account_a),
                1,
                "request-a",
                "intent-a",
                CREATED_AT,
            ),
            Err(AccountOwnerRegistryError::ReceiptSchemaUnavailable)
        ));
    }

    #[test]
    fn receipt_rows_store_only_fixed_digests_not_raw_request_or_owner_values() {
        let directory = tempfile::tempdir().unwrap();
        let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
        let ownership = project_ownership(
            "project-safe-id",
            owner(
                "raw-account-must-not-enter-receipt",
                "raw-namespace-must-not-enter-receipt",
            ),
        );
        registry
            .begin_workspace_mutation(
                WorkspaceMutationOperation::ProjectOpen,
                &ownership,
                1,
                "raw-request-must-not-enter-receipt",
                "safe-opaque-intent-token",
                CREATED_AT,
            )
            .unwrap();
        let connection = lock(&registry.connection).unwrap();
        let stored = connection
            .query_row(
                "SELECT typeof(request_id_hash), length(request_id_hash),
                        typeof(intent_fingerprint_hash), length(intent_fingerprint_hash),
                        typeof(owner_scope_key), length(owner_scope_key),
                        operation, resource_kind, resource_id
                 FROM workspace_mutation_receipts",
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, i64>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, i64>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, String>(8)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            stored,
            (
                "blob".into(),
                32,
                "blob".into(),
                32,
                "blob".into(),
                32,
                "project.open".into(),
                "runtime_project".into(),
                "project-safe-id".into(),
            )
        );
        let columns = connection
            .prepare("PRAGMA table_info(workspace_mutation_receipts)")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert!(!columns.iter().any(|column| {
            matches!(
                column.as_str(),
                "request_id" | "account_id" | "owner_namespace_id" | "root" | "title" | "response"
            )
        }));
    }

    #[test]
    fn binds_looks_up_verifies_and_filters_without_cross_account_visibility() {
        let directory = tempfile::tempdir().unwrap();
        let registry =
            AccountOwnerRegistry::open(directory.path().join("account-owner-registry-v1.sqlite3"))
                .unwrap();
        let account_a = owner("account-a", "namespace-a");
        let account_b = owner("account-b", "namespace-b");
        let thread_a = account_ownership("thread", "thread-a", account_a.clone());
        let thread_b = account_ownership("thread", "thread-b", account_b.clone());

        assert_eq!(
            registry.bind_new_resource(&thread_a).unwrap(),
            BindOutcome::Bound
        );
        assert_eq!(
            registry.bind_new_resource(&thread_a).unwrap(),
            BindOutcome::AlreadyBound
        );
        registry.bind_new_resource(&thread_b).unwrap();

        assert_eq!(
            registry.lookup("thread", "thread-a").unwrap(),
            Some(thread_a)
        );
        assert!(
            registry
                .verify_owner(
                    "thread",
                    "thread-a",
                    &OwnerScope::account(account_a.clone())
                )
                .unwrap()
        );
        assert!(
            !registry
                .verify_owner("thread", "thread-a", &OwnerScope::account(account_b))
                .unwrap()
        );
        assert_eq!(
            registry
                .filter_owned_resource_ids(
                    "thread",
                    &[
                        "thread-b".to_string(),
                        "thread-a".to_string(),
                        "unknown".to_string(),
                        "thread-a".to_string(),
                    ],
                    &OwnerScope::account(account_a),
                )
                .unwrap(),
            vec!["thread-a"]
        );
        assert_eq!(registry.journal_mode().unwrap(), "wal");
    }

    #[test]
    fn rejects_rebinding_and_namespace_drift() {
        let directory = tempfile::tempdir().unwrap();
        let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
        registry
            .bind_new_resource(&account_ownership(
                "thread",
                "thread-a",
                owner("account-a", "namespace-a"),
            ))
            .unwrap();

        let rebound = account_ownership("thread", "thread-a", owner("account-b", "namespace-b"));
        assert!(matches!(
            registry.bind_new_resource(&rebound),
            Err(AccountOwnerRegistryError::OwnershipConflict)
        ));

        let drifted_namespace =
            account_ownership("thread", "thread-c", owner("account-a", "namespace-other"));
        assert!(matches!(
            registry.bind_new_resource(&drifted_namespace),
            Err(AccountOwnerRegistryError::OwnerNamespaceConflict)
        ));
        assert_eq!(registry.lookup("thread", "thread-c").unwrap(), None);
    }

    #[test]
    fn resolves_a_stable_random_owner_namespace_across_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("owners.sqlite3");
        let registry = AccountOwnerRegistry::open(&path).unwrap();

        let first = registry
            .resolve_or_create_owner("account-a", CREATED_AT)
            .unwrap();
        assert_eq!(first.owner_namespace_id().len(), 32);
        assert_ne!(first.owner_namespace_id(), first.account_id());
        drop(registry);

        let reopened = AccountOwnerRegistry::open(path).unwrap();
        let second = reopened
            .resolve_or_create_owner("account-a", CREATED_AT + 1)
            .unwrap();
        assert_eq!(second, first);
    }

    #[test]
    fn retries_a_generated_namespace_collision_without_changing_existing_owner() {
        let directory = tempfile::tempdir().unwrap();
        let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
        let collision = "0".repeat(32);
        let replacement = "1".repeat(32);
        registry
            .bind_new_resource(&account_ownership(
                "thread",
                "thread-b",
                owner("account-b", &collision),
            ))
            .unwrap();
        let mut candidates = [collision.clone(), replacement.clone()].into_iter();

        let resolved = registry
            .resolve_or_create_owner_with("account-a", CREATED_AT, || {
                Ok(candidates.next().unwrap())
            })
            .unwrap();

        assert_eq!(resolved.owner_namespace_id(), replacement);
        assert_eq!(
            registry
                .lookup("thread", "thread-b")
                .unwrap()
                .unwrap()
                .owner()
                .owner()
                .owner_namespace_id(),
            collision
        );
    }

    #[test]
    fn legacy_claim_fixes_one_owner_and_allows_same_owner_incremental_backfill() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("owners.sqlite3");
        let registry = AccountOwnerRegistry::open(&path).unwrap();
        let account_a = owner("account-a", "namespace-a");
        let resources = vec![
            LegacyResource::account("thread", "legacy-thread").unwrap(),
            LegacyResource::project("automation", "legacy-job", "project-a").unwrap(),
        ];
        let evidence = Vec::new();

        assert_eq!(
            registry
                .claim_legacy_once(&account_a, &resources, &evidence, 1, CREATED_AT)
                .unwrap(),
            LegacyClaimOutcome::Claimed {
                resource_count: 2,
                added_resource_count: 2,
            }
        );
        assert!(
            registry
                .verify_owner(
                    "automation",
                    "legacy-job",
                    &OwnerScope::project(account_a.clone(), "project-a").unwrap(),
                )
                .unwrap()
        );
        assert_eq!(
            registry
                .claim_legacy_once(
                    &account_a,
                    &[LegacyResource::account("thread", "not-added-later").unwrap()],
                    &evidence,
                    1,
                    CREATED_AT,
                )
                .unwrap(),
            LegacyClaimOutcome::AlreadyClaimed {
                resource_count: 3,
                added_resource_count: 1,
            }
        );
        assert!(
            registry
                .verify_owner(
                    "thread",
                    "not-added-later",
                    &OwnerScope::account(account_a.clone()),
                )
                .unwrap()
        );

        drop(registry);
        let reopened = AccountOwnerRegistry::open(path).unwrap();
        assert_eq!(
            reopened
                .claim_legacy_once(&account_a, &resources, &evidence, 1, CREATED_AT)
                .unwrap(),
            LegacyClaimOutcome::AlreadyClaimed {
                resource_count: 3,
                added_resource_count: 0,
            }
        );
    }

    #[test]
    fn incremental_legacy_backfill_rejects_other_owner_and_rolls_back_conflicts() {
        let directory = tempfile::tempdir().unwrap();
        let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
        let account_a = owner("account-a", "namespace-a");
        let account_b = owner("account-b", "namespace-b");
        registry
            .claim_legacy_once(
                &account_a,
                &[LegacyResource::account("thread", "legacy-thread").unwrap()],
                &[],
                1,
                CREATED_AT,
            )
            .unwrap();

        assert!(matches!(
            registry.claim_legacy_once(
                &account_b,
                &[LegacyResource::account("automation", "legacy-automation-b").unwrap()],
                &[],
                1,
                CREATED_AT,
            ),
            Err(AccountOwnerRegistryError::LegacyAlreadyClaimed)
        ));
        assert_eq!(
            registry
                .lookup("automation", "legacy-automation-b")
                .unwrap(),
            None
        );
        registry
            .bind_new_resource(&account_ownership("thread", "new-thread-b", account_b))
            .unwrap();
        assert_eq!(
            registry
                .claim_legacy_once(
                    &account_a,
                    &[LegacyResource::account("automation", "legacy-automation-a").unwrap()],
                    &[],
                    1,
                    CREATED_AT,
                )
                .unwrap(),
            LegacyClaimOutcome::AlreadyClaimed {
                resource_count: 2,
                added_resource_count: 1,
            }
        );

        registry
            .bind_new_resource(
                &ResourceOwnership::new(
                    "automation",
                    "foreign-conflict",
                    OwnerScope::project(account_a.clone(), "project-a").unwrap(),
                    1,
                    CREATED_AT,
                )
                .unwrap(),
            )
            .unwrap();
        assert!(matches!(
            registry.claim_legacy_once(
                &account_a,
                &[
                    LegacyResource::account("automation", "would-be-added").unwrap(),
                    LegacyResource::account("automation", "foreign-conflict").unwrap(),
                ],
                &[],
                1,
                CREATED_AT,
            ),
            Err(AccountOwnerRegistryError::OwnershipConflict)
        ));
        assert_eq!(
            registry.lookup("automation", "would-be-added").unwrap(),
            None
        );
    }

    #[test]
    fn product_authorized_single_account_upgrade_bypasses_seal_and_fixes_owner_across_reopen() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("owners.sqlite3");
        let registry = AccountOwnerRegistry::open(&path).unwrap();
        let account_a = owner("account-a", "namespace-a");
        let account_b = owner("account-b", "namespace-b");
        let resources = vec![LegacyResource::account("thread", "legacy-thread").unwrap()];
        registry
            .require_explicit_claim_for_empty_evidence(CREATED_AT)
            .unwrap();

        assert!(matches!(
            registry.claim_legacy_once(&account_a, &resources, &[], 1, CREATED_AT),
            Err(AccountOwnerRegistryError::ExplicitLegacyClaimRequired)
        ));
        assert_eq!(registry.lookup("thread", "legacy-thread").unwrap(), None);

        assert_eq!(
            registry
                .claim_legacy_once_for_single_account_upgrade(
                    &account_a,
                    &resources,
                    &[],
                    1,
                    CREATED_AT,
                )
                .unwrap(),
            LegacyClaimOutcome::Claimed {
                resource_count: 1,
                added_resource_count: 1,
            }
        );
        drop(registry);

        let registry = AccountOwnerRegistry::open(path).unwrap();
        assert_eq!(
            registry.legacy_claim_owner().unwrap(),
            Some(account_a.clone())
        );
        assert_eq!(
            registry
                .claim_legacy_once(
                    &account_a,
                    &[LegacyResource::account("project", "legacy-project").unwrap()],
                    &[],
                    1,
                    CREATED_AT,
                )
                .unwrap(),
            LegacyClaimOutcome::AlreadyClaimed {
                resource_count: 2,
                added_resource_count: 1,
            }
        );
        assert!(matches!(
            registry.claim_legacy_once(
                &account_b,
                &[LegacyResource::account("task", "foreign-task").unwrap()],
                &[],
                1,
                CREATED_AT,
            ),
            Err(AccountOwnerRegistryError::LegacyAlreadyClaimed)
        ));
        assert_eq!(registry.lookup("task", "foreign-task").unwrap(), None);
    }

    #[test]
    fn inherited_active_upgrade_without_a_seal_can_fix_owner_before_domain_backfill() {
        let directory = tempfile::tempdir().unwrap();
        let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
        let account_a = owner("account-a", "namespace-a");

        assert_eq!(
            registry
                .claim_legacy_once_for_single_account_upgrade(&account_a, &[], &[], 1, CREATED_AT,)
                .unwrap(),
            LegacyClaimOutcome::Claimed {
                resource_count: 0,
                added_resource_count: 0,
            }
        );
        assert_eq!(registry.legacy_claim_owner().unwrap(), Some(account_a));
    }

    #[test]
    fn sealed_fresh_install_rejects_zero_resource_product_claim_without_a_receipt() {
        let directory = tempfile::tempdir().unwrap();
        let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
        let account_a = owner("account-a", "namespace-a");
        registry
            .require_explicit_claim_for_empty_evidence(CREATED_AT)
            .unwrap();

        assert!(matches!(
            registry.claim_legacy_once_for_single_account_upgrade(
                &account_a,
                &[],
                &[],
                1,
                CREATED_AT,
            ),
            Err(AccountOwnerRegistryError::ExplicitLegacyClaimRequired)
        ));
        assert_eq!(registry.legacy_claim_owner().unwrap(), None);

        assert_eq!(
            registry
                .claim_legacy_once_for_single_account_upgrade(
                    &account_a,
                    &[],
                    &[ExistingAccountEvidence::account_id("account-a").unwrap()],
                    1,
                    CREATED_AT,
                )
                .unwrap(),
            LegacyClaimOutcome::Claimed {
                resource_count: 0,
                added_resource_count: 0,
            }
        );
    }

    #[test]
    fn legacy_claim_rejects_multiple_or_unknown_account_evidence_without_writes() {
        let directory = tempfile::tempdir().unwrap();
        let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
        let account_a = owner("account-a", "namespace-a");
        let resources = vec![LegacyResource::account("thread", "legacy-thread").unwrap()];
        let conflicting = vec![
            ExistingAccountEvidence::account_id("account-a").unwrap(),
            ExistingAccountEvidence::account_id("account-b").unwrap(),
        ];

        assert!(matches!(
            registry.claim_legacy_once(&account_a, &resources, &conflicting, 1, CREATED_AT),
            Err(AccountOwnerRegistryError::AmbiguousAccountEvidence)
        ));
        assert_eq!(registry.lookup("thread", "legacy-thread").unwrap(), None);
        assert!(matches!(
            registry.claim_legacy_once(
                &account_a,
                &resources,
                &[ExistingAccountEvidence::Unknown],
                1,
                CREATED_AT,
            ),
            Err(AccountOwnerRegistryError::AmbiguousAccountEvidence)
        ));
        assert_eq!(registry.lookup("thread", "legacy-thread").unwrap(), None);
    }

    #[test]
    fn legacy_claim_rolls_back_every_resource_when_one_conflicts() {
        let directory = tempfile::tempdir().unwrap();
        let registry = AccountOwnerRegistry::open(directory.path().join("owners.sqlite3")).unwrap();
        let account_a = owner("account-a", "namespace-a");
        registry
            .bind_new_resource(&account_ownership(
                "thread",
                "already-owned",
                account_a.clone(),
            ))
            .unwrap();
        let resources = vec![
            LegacyResource::account("thread", "would-be-new").unwrap(),
            LegacyResource::project("thread", "already-owned", "different-scope").unwrap(),
        ];

        assert!(matches!(
            registry.claim_legacy_once(
                &account_a,
                &resources,
                &[ExistingAccountEvidence::account_id("account-a").unwrap()],
                1,
                CREATED_AT,
            ),
            Err(AccountOwnerRegistryError::OwnershipConflict)
        ));
        assert_eq!(registry.lookup("thread", "would-be-new").unwrap(), None);
    }

    #[test]
    fn fails_closed_when_database_schema_exceeds_the_read_only_window() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("owners.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE future_data(value TEXT NOT NULL) STRICT;
                 INSERT INTO future_data(value) VALUES ('preserve-me');
                 PRAGMA user_version = 7;",
            )
            .unwrap();
        drop(connection);

        assert!(matches!(
            AccountOwnerRegistry::open(&path),
            Err(AccountOwnerRegistryError::SchemaTooNew(7))
        ));
        let connection = Connection::open(path).unwrap();
        assert_eq!(
            connection
                .query_row("SELECT value FROM future_data", [], |row| row
                    .get::<_, String>(0))
                .unwrap(),
            "preserve-me"
        );
        assert_eq!(
            connection
                .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                .unwrap(),
            7
        );
    }

    #[test]
    fn does_not_adopt_an_existing_unversioned_database() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("owners.sqlite3");
        let connection = Connection::open(&path).unwrap();
        connection
            .execute_batch(
                "CREATE TABLE unrelated_data(value TEXT NOT NULL) STRICT;
                 INSERT INTO unrelated_data(value) VALUES ('preserve-me');",
            )
            .unwrap();
        drop(connection);

        assert!(matches!(
            AccountOwnerRegistry::open(&path),
            Err(AccountOwnerRegistryError::InvalidData)
        ));
        let connection = Connection::open(path).unwrap();
        assert_eq!(
            connection
                .query_row("SELECT value FROM unrelated_data", [], |row| row
                    .get::<_, String>(0))
                .unwrap(),
            "preserve-me"
        );
        assert_eq!(
            connection
                .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn read_only_open_preserves_database_and_sidecars_and_rejects_mutation() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("owners.sqlite3");
        let account_a = owner("account-a", "namespace-a");
        {
            let registry = AccountOwnerRegistry::open(&path).unwrap();
            registry
                .claim_legacy_once(
                    &account_a,
                    &[LegacyResource::account("thread", "thread-a").unwrap()],
                    &[ExistingAccountEvidence::account_id("account-a").unwrap()],
                    1,
                    CREATED_AT,
                )
                .unwrap();
        }
        let bytes_before = fs::read(&path).unwrap();
        let before = fs::metadata(&path).unwrap().modified().unwrap();
        let wal = path.with_extension("sqlite3-wal");
        let shm = path.with_extension("sqlite3-shm");
        let wal_before = wal.exists();
        let shm_before = shm.exists();

        let registry = AccountOwnerRegistry::open_read_only(&path).unwrap();
        assert_eq!(
            registry
                .resolve_existing_owner_for_degraded("account-a")
                .unwrap(),
            Some(account_a.clone())
        );
        assert!(
            registry
                .verify_owner(
                    "thread",
                    "thread-a",
                    &OwnerScope::account(account_a.clone())
                )
                .unwrap()
        );
        assert!(matches!(
            registry.bind_new_resource(&account_ownership("thread", "thread-b", account_a)),
            Err(AccountOwnerRegistryError::ReadOnly)
        ));
        drop(registry);

        assert_eq!(fs::read(&path).unwrap(), bytes_before);
        assert_eq!(fs::metadata(&path).unwrap().modified().unwrap(), before);
        assert_eq!(wal.exists(), wal_before);
        assert_eq!(shm.exists(), shm_before);
    }

    #[test]
    fn read_only_open_reads_committed_owner_evidence_from_a_live_wal() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("owners.sqlite3");
        let account_a = owner("account-a", "namespace-a");
        let writer = AccountOwnerRegistry::open(&path).unwrap();
        writer
            .claim_legacy_once(
                &account_a,
                &[LegacyResource::account("thread", "thread-a").unwrap()],
                &[ExistingAccountEvidence::account_id("account-a").unwrap()],
                1,
                CREATED_AT,
            )
            .unwrap();

        let wal = path.with_extension("sqlite3-wal");
        let shm = path.with_extension("sqlite3-shm");
        assert!(wal.exists());
        assert!(shm.exists());
        let database_before = fs::read(&path).unwrap();
        let wal_before = fs::read(&wal).unwrap();

        let reader = AccountOwnerRegistry::open_read_only(&path).unwrap();
        assert_eq!(
            reader
                .resolve_existing_owner_for_degraded("account-a")
                .unwrap(),
            Some(account_a)
        );
        assert_eq!(fs::read(&path).unwrap(), database_before);
        assert_eq!(fs::read(&wal).unwrap(), wal_before);
        assert!(shm.exists());
    }

    #[test]
    fn degraded_account_b_keeps_its_namespace_but_cannot_see_account_a_legacy_data() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("owners.sqlite3");
        let account_a = owner("account-a", "namespace-a");
        let account_b = owner("account-b", "namespace-b");
        {
            let registry = AccountOwnerRegistry::open(&path).unwrap();
            registry
                .bind_new_resource(&account_ownership("thread", "thread-b", account_b.clone()))
                .unwrap();
            registry
                .claim_legacy_once(
                    &account_a,
                    &[LegacyResource::account("thread", "legacy-thread-a").unwrap()],
                    &[ExistingAccountEvidence::account_id("account-a").unwrap()],
                    1,
                    CREATED_AT,
                )
                .unwrap();
        }

        let registry = AccountOwnerRegistry::open_read_only(&path).unwrap();
        assert_eq!(
            registry
                .resolve_existing_owner_for_degraded("account-b")
                .unwrap(),
            Some(account_b.clone())
        );
        assert_eq!(
            registry
                .filter_owned_resource_ids(
                    "thread",
                    &["legacy-thread-a".into(), "thread-b".into()],
                    &OwnerScope::account(account_b),
                )
                .unwrap(),
            vec!["thread-b"]
        );
    }

    #[test]
    fn read_only_open_fails_closed_for_missing_corrupt_and_newer_schema() {
        let directory = tempfile::tempdir().unwrap();
        let missing = directory.path().join("missing.sqlite3");
        assert!(AccountOwnerRegistry::open_read_only(&missing).is_err());
        assert!(!missing.exists());

        let corrupt = directory.path().join("corrupt.sqlite3");
        fs::write(&corrupt, b"not sqlite").unwrap();
        assert!(AccountOwnerRegistry::open_read_only(&corrupt).is_err());

        let future = directory.path().join("future.sqlite3");
        let connection = Connection::open(&future).unwrap();
        connection.pragma_update(None, "user_version", 5).unwrap();
        drop(connection);
        assert!(matches!(
            AccountOwnerRegistry::open_read_only(&future),
            Err(AccountOwnerRegistryError::SchemaTooNew(5))
        ));
    }

    #[test]
    fn read_only_open_rejects_uncheckpointed_coordination_sidecars() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("owners.sqlite3");
        drop(AccountOwnerRegistry::open(&path).unwrap());
        let mut wal = path.as_os_str().to_os_string();
        wal.push("-wal");
        let wal = PathBuf::from(wal);
        fs::write(&wal, b"uncheckpointed-owner-evidence").unwrap();

        assert!(matches!(
            AccountOwnerRegistry::open_read_only(&path),
            Err(AccountOwnerRegistryError::InvalidData)
        ));
        assert_eq!(fs::read(wal).unwrap(), b"uncheckpointed-owner-evidence");
    }

    #[cfg(unix)]
    #[test]
    fn read_only_open_rejects_a_symlink_without_touching_its_target() {
        use std::os::unix::fs::symlink;

        let directory = tempfile::tempdir().unwrap();
        let target = directory.path().join("target.sqlite3");
        drop(AccountOwnerRegistry::open(&target).unwrap());
        let before = fs::metadata(&target).unwrap().modified().unwrap();
        let link = directory.path().join("link.sqlite3");
        symlink(&target, &link).unwrap();

        assert!(matches!(
            AccountOwnerRegistry::open_read_only(&link),
            Err(AccountOwnerRegistryError::UnsafePath)
        ));
        assert_eq!(fs::metadata(&target).unwrap().modified().unwrap(), before);
    }

    #[test]
    fn rejects_untrusted_identifier_shapes_before_storage() {
        assert!(matches!(
            AccountOwner::new(" account-a", "namespace-a"),
            Err(AccountOwnerRegistryError::InvalidInput)
        ));
        assert!(matches!(
            AccountOwner::new("account-a", "../namespace-a"),
            Err(AccountOwnerRegistryError::InvalidInput)
        ));
        assert!(matches!(
            LegacyResource::account("Thread", "thread-a"),
            Err(AccountOwnerRegistryError::InvalidInput)
        ));
        assert!(matches!(
            ResourceOwnership::new(
                "thread",
                "thread-a\0suffix",
                OwnerScope::account(owner("account-a", "namespace-a")),
                1,
                CREATED_AT,
            ),
            Err(AccountOwnerRegistryError::InvalidInput)
        ));
    }
}
