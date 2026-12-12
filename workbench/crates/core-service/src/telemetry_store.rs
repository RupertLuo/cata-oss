use crate::telemetry::{
    MAX_QUEUE_BYTES, ProductTelemetryEvent, QUEUE_RECLAIM_BYTES, TelemetryBucket, bucket_start_utc,
    validate_event,
};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum TelemetryStoreError {
    #[error("sqlite: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid telemetry")]
    Invalid,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct WireBucket {
    pub bucket_id: String,
    #[serde(skip)]
    pub client_version: String,
    #[serde(skip)]
    pub platform: String,
    #[serde(rename = "from")]
    pub from_utc: String,
    #[serde(rename = "to")]
    pub to_utc: String,
    pub module: String,
    pub action: String,
    pub success_count: u64,
    pub failure_count: u64,
    pub unknown_count: u64,
    pub total_duration_ms: u64,
    pub duration_count: u64,
}
pub struct TelemetryStore {
    connection: Mutex<Connection>,
    path: PathBuf,
}
fn id() -> Result<String, TelemetryStoreError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| TelemetryStoreError::Invalid)?;
    Ok(hex::encode(bytes))
}
impl TelemetryStore {
    pub fn open(path: impl AsRef<Path>) -> Result<Self, TelemetryStoreError> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        for p in [
            path.clone(),
            PathBuf::from(format!("{}-wal", path.display())),
            PathBuf::from(format!("{}-shm", path.display())),
        ] {
            if std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink()) {
                return Err(TelemetryStoreError::Invalid);
            }
        }
        let c = Connection::open(&path)?;
        let version: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version > 2 {
            return Err(TelemetryStoreError::Invalid);
        }
        c.busy_timeout(std::time::Duration::from_millis(100))?;
        c.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS product_buckets(id TEXT PRIMARY KEY,binding TEXT NOT NULL,start TEXT NOT NULL,end TEXT NOT NULL,module TEXT NOT NULL,action TEXT NOT NULL,success INTEGER NOT NULL,failure INTEGER NOT NULL,unknown INTEGER NOT NULL,duration INTEGER NOT NULL,duration_count INTEGER NOT NULL,state TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,version TEXT NOT NULL,platform TEXT NOT NULL); CREATE INDEX IF NOT EXISTS product_bucket_ready ON product_buckets(binding,state,next_at); CREATE TABLE IF NOT EXISTS product_seen(id TEXT PRIMARY KEY,at INTEGER NOT NULL); PRAGMA user_version=2; UPDATE product_buckets SET state='pending' WHERE state='uploading';")?;
        Ok(Self {
            connection: Mutex::new(c),
            path,
        })
    }
    pub fn record(
        &self,
        binding: &str,
        event: &ProductTelemetryEvent,
    ) -> Result<(), TelemetryStoreError> {
        if binding.is_empty() || !validate_event(event) {
            return Err(TelemetryStoreError::Invalid);
        }
        self.reclaim()?;
        if self.physical_size() > MAX_QUEUE_BYTES {
            return Ok(());
        }
        let start = bucket_start_utc(&event.occurred_at).ok_or(TelemetryStoreError::Invalid)?;
        let at = chrono::DateTime::parse_from_rfc3339(&start)
            .map_err(|_| TelemetryStoreError::Invalid)?
            .timestamp();
        let now = chrono::Utc::now().timestamp();
        if at > now + 300 || at < now - 90 * 86400 {
            return Ok(());
        }
        let end = chrono::DateTime::from_timestamp(at + 600, 0)
            .ok_or(TelemetryStoreError::Invalid)?
            .to_rfc3339();
        let mut c = self
            .connection
            .lock()
            .map_err(|_| TelemetryStoreError::Invalid)?;
        let tx = c.transaction()?;
        let seen = hex::encode(Sha256::digest(
            format!("{binding}\0{}", event.event_id).as_bytes(),
        ));
        if tx.execute(
            "INSERT OR IGNORE INTO product_seen VALUES(?1,?2)",
            params![seen, now],
        )? == 0
        {
            return Ok(());
        }
        let existing=tx.query_row("SELECT id FROM product_buckets WHERE binding=?1 AND start=?2 AND module=?3 AND action=?4 AND state='open' AND version=?5 AND platform=?6 LIMIT 1",params![binding,start,event.module,event.action,client_version(),platform()],|r|r.get::<_,String>(0));
        let success = i64::from(event.success == Some(true));
        let failure = i64::from(event.success == Some(false));
        let unknown = i64::from(event.success.is_none());
        let duration = i64::try_from(event.duration_ms.unwrap_or_default().min(86_400_000))
            .map_err(|_| TelemetryStoreError::Invalid)?;
        match existing {
            Ok(existing) => {
                tx.execute("UPDATE product_buckets SET success=success+?2,failure=failure+?3,unknown=unknown+?4,duration=duration+?5,duration_count=duration_count+?6 WHERE id=?1",params![existing,success,failure,unknown,duration,i64::from(event.duration_ms.is_some())])?;
            }
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                tx.execute("INSERT INTO product_buckets(id,binding,start,end,module,action,success,failure,unknown,duration,duration_count,state,version,platform) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'open',?12,?13)",params![id()?,binding,start,end,event.module,event.action,success,failure,unknown,duration,i64::from(event.duration_ms.is_some()),client_version(),platform()])?;
            }
            Err(e) => return Err(e.into()),
        }
        tx.commit()?;
        Ok(())
    }
    pub fn enqueue(
        &self,
        bucket_id: &str,
        binding: &str,
        b: &TelemetryBucket,
        _now: i64,
    ) -> Result<bool, TelemetryStoreError> {
        if bucket_id.is_empty() || binding.is_empty() {
            return Err(TelemetryStoreError::Invalid);
        }
        let c = self
            .connection
            .lock()
            .map_err(|_| TelemetryStoreError::Invalid)?;
        Ok(c.execute("INSERT OR IGNORE INTO product_buckets(id,binding,start,end,module,action,success,failure,unknown,duration,duration_count,state,version,platform) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,'pending',?12,?13)",params![bucket_id,binding,b.bucket_start,b.bucket_end,b.module,b.action,i64::try_from(b.success_count).map_err(|_|TelemetryStoreError::Invalid)?,i64::try_from(b.failure_count).map_err(|_|TelemetryStoreError::Invalid)?,i64::try_from(b.unknown_count).map_err(|_|TelemetryStoreError::Invalid)?,i64::try_from(b.total_duration_ms).map_err(|_|TelemetryStoreError::Invalid)?,i64::try_from(b.duration_count).map_err(|_|TelemetryStoreError::Invalid)?,client_version(),platform()])?==1)
    }
    pub fn claim(
        &self,
        binding: &str,
        now: i64,
        limit: u32,
    ) -> Result<Vec<WireBucket>, TelemetryStoreError> {
        if binding.is_empty() {
            return Err(TelemetryStoreError::Invalid);
        }
        let mut c = self
            .connection
            .lock()
            .map_err(|_| TelemetryStoreError::Invalid)?;
        let tx = c.transaction()?;
        tx.execute(
            "UPDATE product_buckets SET state='pending' WHERE state='open' AND unixepoch(end)<=?1",
            [now],
        )?;
        let mut stmt=tx.prepare("SELECT id,start,end,module,action,success,failure,unknown,duration,duration_count,version,platform FROM product_buckets WHERE binding=?1 AND state IN ('pending','failed') AND next_at<=?2 ORDER BY rowid LIMIT ?3")?;
        let rows = stmt
            .query_map(params![binding, now, limit.min(100)], |r| {
                Ok(WireBucket {
                    bucket_id: r.get(0)?,
                    from_utc: r.get(1)?,
                    to_utc: r.get(2)?,
                    module: r.get(3)?,
                    action: r.get(4)?,
                    success_count: r.get::<_, i64>(5)?.max(0) as u64,
                    failure_count: r.get::<_, i64>(6)?.max(0) as u64,
                    unknown_count: r.get::<_, i64>(7)?.max(0) as u64,
                    total_duration_ms: r.get::<_, i64>(8)?.max(0) as u64,
                    duration_count: r.get::<_, i64>(9)?.max(0) as u64,
                    client_version: r.get(10)?,
                    platform: r.get(11)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        let mut selected: Vec<WireBucket> = Vec::new();
        let mut size = 512;
        for row in rows {
            if selected.first().is_some_and(|first| {
                first.client_version != row.client_version || first.platform != row.platform
            }) {
                break;
            }
            size += serde_json::to_vec(&row)
                .map_err(|_| TelemetryStoreError::Invalid)?
                .len()
                + 1;
            if size > 100 * 1024 {
                break;
            }
            tx.execute(
                "UPDATE product_buckets SET state='uploading' WHERE id=?1",
                [&row.bucket_id],
            )?;
            selected.push(row);
        }
        tx.commit()?;
        Ok(selected)
    }
    pub fn finish(&self, ids: &[String], rejected: &[String]) -> Result<(), TelemetryStoreError> {
        let mut c = self
            .connection
            .lock()
            .map_err(|_| TelemetryStoreError::Invalid)?;
        let tx = c.transaction()?;
        for id in ids {
            tx.execute(
                "DELETE FROM product_buckets WHERE id=?1 AND state='uploading'",
                [id],
            )?;
        }
        for id in rejected {
            tx.execute(
                "UPDATE product_buckets SET state='quarantined' WHERE id=?1 AND state='uploading'",
                [id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn retry(&self, ids: &[String], now: i64) -> Result<(), TelemetryStoreError> {
        let mut c = self
            .connection
            .lock()
            .map_err(|_| TelemetryStoreError::Invalid)?;
        let tx = c.transaction()?;
        for id in ids {
            tx.execute("UPDATE product_buckets SET state=CASE WHEN attempts>=9 THEN 'quarantined' ELSE 'failed' END,next_at=?2+CASE attempts WHEN 0 THEN 60 WHEN 1 THEN 300 WHEN 2 THEN 900 ELSE 3600 END,attempts=attempts+1 WHERE id=?1 AND state='uploading'",params![id,now])?;
        }
        tx.commit()?;
        Ok(())
    }
    pub fn clear(&self, binding: &str) -> Result<(), TelemetryStoreError> {
        self.connection
            .lock()
            .map_err(|_| TelemetryStoreError::Invalid)?
            .execute("DELETE FROM product_buckets WHERE binding=?1", [binding])?;
        Ok(())
    }
    pub fn pending_count(&self) -> Result<u64, TelemetryStoreError> {
        Ok(self
            .connection
            .lock()
            .map_err(|_| TelemetryStoreError::Invalid)?
            .query_row(
                "SELECT COUNT(*) FROM product_buckets WHERE state IN ('open','pending','failed')",
                [],
                |r| r.get::<_, i64>(0),
            )?
            .max(0) as u64)
    }
    pub fn reclaim(&self) -> Result<(), TelemetryStoreError> {
        let c = self
            .connection
            .lock()
            .map_err(|_| TelemetryStoreError::Invalid)?;
        c.execute("DELETE FROM product_seen WHERE rowid IN (SELECT rowid FROM product_seen ORDER BY at DESC LIMIT -1 OFFSET 20000)",[])?;
        c.execute("DELETE FROM product_buckets WHERE rowid IN (SELECT rowid FROM product_buckets WHERE state!='uploading' ORDER BY rowid DESC LIMIT -1 OFFSET 20000)",[])?;
        if self.physical_size() > MAX_QUEUE_BYTES {
            c.execute("DELETE FROM product_buckets WHERE state='quarantined'", [])?;
            c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
            if self.physical_size() > QUEUE_RECLAIM_BYTES {
                c.execute("DELETE FROM product_buckets WHERE rowid IN (SELECT rowid FROM product_buckets WHERE state!='uploading' ORDER BY rowid LIMIT 10000)",[])?;
                c.execute("DELETE FROM product_seen WHERE rowid IN (SELECT rowid FROM product_seen ORDER BY at LIMIT 10000)",[])?;
                c.execute_batch(
                    "PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);",
                )?;
            }
        }
        Ok(())
    }
    fn physical_size(&self) -> u64 {
        ["", "-wal", "-shm"]
            .iter()
            .map(|s| {
                std::fs::metadata(format!("{}{s}", self.path.display()))
                    .map(|m| m.len())
                    .unwrap_or(0)
            })
            .sum()
    }
}

pub(crate) fn client_version() -> String {
    std::env::var("CATALYST_DESKTOP_VERSION")
        .ok()
        .filter(|v| semver::Version::parse(v).is_ok())
        .unwrap_or_else(|| env!("CARGO_PKG_VERSION").into())
}
fn platform() -> String {
    format!(
        "{}-{}",
        match std::env::consts::OS {
            "macos" => "darwin",
            other => other,
        },
        match std::env::consts::ARCH {
            "aarch64" => "arm64",
            "x86_64" => "x64",
            other => other,
        }
    )
}

#[cfg(test)]
mod tests {
    // Core outbox proof. Owns temporary directories and synthetic events; never opens user data.
    // Run: cargo test --locked -p catalyst-core-service --lib telemetry_store::tests
    use super::*;
    fn event(id: &str, success: Option<bool>) -> ProductTelemetryEvent {
        ProductTelemetryEvent {
            event_id: id.into(),
            module: "meeting".into(),
            action: "opened".into(),
            occurred_at: chrono::Utc::now().to_rfc3339(),
            success,
            duration_ms: None,
            error_code: None,
        }
    }
    #[test]
    fn aggregates_deduplicates_and_seals_immutable_incremental_buckets() {
        let dir = tempfile::tempdir().unwrap();
        let store = TelemetryStore::open(dir.path().join("t.sqlite")).unwrap();
        let a = event("one", Some(true));
        store.record("alice", &a).unwrap();
        store.record("alice", &a).unwrap();
        store.record("alice", &event("two", None)).unwrap();
        let now = chrono::Utc::now().timestamp() + 601;
        let rows = store.claim("alice", now, 100).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].success_count, 1);
        assert_eq!(rows[0].unknown_count, 1);
        assert_eq!(rows[0].failure_count, 0);
        assert_eq!(rows[0].duration_count, 0);
        store.record("alice", &event("three", Some(false))).unwrap();
        let next = store.claim("alice", now, 100).unwrap();
        assert_eq!(next.len(), 1);
        assert_ne!(next[0].bucket_id, rows[0].bucket_id);
        assert!(store.claim("bob", now, 100).unwrap().is_empty());
    }
    #[test]
    fn restart_recovers_claimed_rows_and_receipt_finish_removes_only_successes() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.sqlite");
        let store = TelemetryStore::open(&path).unwrap();
        store.record("alice", &event("one", Some(true))).unwrap();
        let now = chrono::Utc::now().timestamp() + 601;
        let first = store.claim("alice", now, 100).unwrap();
        drop(store);
        let store = TelemetryStore::open(&path).unwrap();
        let second = store.claim("alice", now, 100).unwrap();
        assert_eq!(
            serde_json::to_value(&first).unwrap(),
            serde_json::to_value(&second).unwrap()
        );
        store.finish(&[second[0].bucket_id.clone()], &[]).unwrap();
        assert_eq!(store.pending_count().unwrap(), 0);
    }
    #[test]
    fn retry_preserves_ids_and_respects_backoff_and_binding() {
        let dir = tempfile::tempdir().unwrap();
        let store = TelemetryStore::open(dir.path().join("t.sqlite")).unwrap();
        store.record("alice", &event("one", Some(true))).unwrap();
        let now = chrono::Utc::now().timestamp() + 601;
        let rows = store.claim("alice", now, 100).unwrap();
        let ids = vec![rows[0].bucket_id.clone()];
        store.retry(&ids, now).unwrap();
        assert!(store.claim("alice", now + 59, 100).unwrap().is_empty());
        assert!(store.claim("bob", now + 61, 100).unwrap().is_empty());
        assert_eq!(
            store.claim("alice", now + 61, 100).unwrap()[0].bucket_id,
            ids[0]
        );
        store.finish(&[], &ids).unwrap();
        assert_eq!(store.pending_count().unwrap(), 0);
    }
    #[test]
    fn rejects_newer_schema_and_unknown_event_fields_before_recording() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("t.sqlite");
        let store = TelemetryStore::open(&path).unwrap();
        let mut invalid = event("bad", None);
        invalid.module = "prompt-text".into();
        assert!(store.record("alice", &invalid).is_err());
        store
            .connection
            .lock()
            .unwrap()
            .execute_batch("PRAGMA user_version=99")
            .unwrap();
        drop(store);
        assert!(TelemetryStore::open(&path).is_err());
    }
}
