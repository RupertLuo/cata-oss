use std::collections::HashSet;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{HomeContextExport, HomeError, HomeSnapshot};

pub const SNAPSHOT_PREFIX: &str = "catalyst-selected-channel-context-read-first-";
const LEGACY_SNAPSHOT_PREFIX: &str = "catalyst-selected-channel-context-";
pub const SNAPSHOT_FILES: [&str; 10] = [
    "README.md",
    "manifest.json",
    "wechat-catalog.jsonl",
    "wechat-articles.jsonl",
    "wechat-content.jsonl",
    "followed-companies.jsonl",
    "followed-company-details.jsonl",
    "followed-company-events.jsonl",
    "rss-sources.jsonl",
    "rss-articles.jsonl",
];

pub struct HomeSnapshotBuilder {
    snapshots_root: PathBuf,
}

impl HomeSnapshotBuilder {
    pub fn open(home_root: &Path) -> Result<Self, HomeError> {
        let snapshots_root = home_root.join("snapshots");
        let staging_root = snapshots_root.join(".staging");
        std::fs::create_dir_all(&staging_root)?;
        for entry in std::fs::read_dir(&staging_root)? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                std::fs::remove_dir_all(entry.path())?;
            } else {
                std::fs::remove_file(entry.path())?;
            }
        }
        Ok(Self { snapshots_root })
    }

    pub fn publish(&self, export: &HomeContextExport) -> Result<HomeSnapshot, HomeError> {
        let payloads = payloads(export)?;
        let digest = digest_payloads(&payloads);
        let final_root = self
            .snapshots_root
            .join(format!("{SNAPSHOT_PREFIX}{digest}"));
        if !final_root.exists() {
            self.publish_new_snapshot(export, &payloads, &digest, &final_root)?;
        }
        Ok(HomeSnapshot {
            files: SNAPSHOT_FILES
                .iter()
                .map(|name| final_root.join(name))
                .collect(),
            digest,
            root: final_root,
        })
    }

    pub fn collect_unreferenced(&self, referenced: &HashSet<String>) -> Result<(), HomeError> {
        for entry in std::fs::read_dir(&self.snapshots_root)? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            let Some(digest) = snapshot_digest_from_directory_name(name) else {
                continue;
            };
            if !referenced.contains(digest) {
                std::fs::remove_dir_all(entry.path())?;
            }
        }
        Ok(())
    }

    fn publish_new_snapshot(
        &self,
        export: &HomeContextExport,
        payloads: &[(&'static str, Vec<u8>)],
        digest: &str,
        final_root: &Path,
    ) -> Result<(), HomeError> {
        let mut random = [0_u8; 16];
        getrandom::fill(&mut random).map_err(|_| HomeError::InvalidInput)?;
        let staging = self
            .snapshots_root
            .join(".staging")
            .join(hex::encode(random));
        std::fs::create_dir(&staging)?;
        for (name, bytes) in payloads {
            write_file(&staging.join(name), bytes)?;
        }
        let manifest = serde_json::to_vec_pretty(&serde_json::json!({
            "schemaVersion": 1,
            "digest": digest,
            "generatedAtMs": now_ms()?,
            "sources": {
                "wechat": {
                    "articles": export.wechat.articles.len(),
                    "downloadedContent": export.wechat.downloaded_content.len()
                },
                "followedCompanies": {
                    "companies": export.followed_companies.companies.len(),
                    "events": export.followed_companies.events.len()
                },
                "rss": {
                    "sources": export.rss.sources.len(),
                    "articles": export.rss.articles.len()
                }
            }
        }))?;
        write_file(&staging.join("manifest.json"), &manifest)?;
        if let Err(error) = std::fs::rename(&staging, final_root) {
            if final_root.exists() {
                std::fs::remove_dir_all(staging)?;
            } else {
                return Err(error.into());
            }
        }
        Ok(())
    }
}

fn payloads(export: &HomeContextExport) -> Result<Vec<(&'static str, Vec<u8>)>, HomeError> {
    let catalog = export
        .wechat
        .categories
        .iter()
        .map(|value| serde_json::json!({ "kind": "category", "data": value }))
        .chain(
            export
                .wechat
                .accounts
                .iter()
                .map(|value| serde_json::json!({ "kind": "account", "data": value })),
        )
        .collect::<Vec<_>>();
    Ok(vec![
        (
            "README.md",
            b"# Selected Channel context\n\nLocal committed data for this Turn. Cite source URLs when available.\n"
                .to_vec(),
        ),
        ("wechat-catalog.jsonl", jsonl(&catalog)?),
        ("wechat-articles.jsonl", jsonl(&export.wechat.articles)?),
        (
            "wechat-content.jsonl",
            jsonl(&export.wechat.downloaded_content)?,
        ),
        (
            "followed-companies.jsonl",
            jsonl(&export.followed_companies.companies)?,
        ),
        (
            "followed-company-details.jsonl",
            jsonl(&export.followed_companies.details)?,
        ),
        (
            "followed-company-events.jsonl",
            jsonl(&export.followed_companies.events)?,
        ),
        ("rss-sources.jsonl", jsonl(&export.rss.sources)?),
        ("rss-articles.jsonl", jsonl(&export.rss.articles)?),
    ])
}

fn digest_payloads(payloads: &[(&str, Vec<u8>)]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"selected-channel-home-v1\0");
    for (name, bytes) in payloads {
        hasher.update(name.as_bytes());
        hasher.update([0]);
        hasher.update(bytes);
    }
    hex::encode(hasher.finalize())
}

fn jsonl<T: Serialize>(values: &[T]) -> Result<Vec<u8>, HomeError> {
    let mut bytes = Vec::new();
    for value in values {
        serde_json::to_writer(&mut bytes, value)?;
        bytes.push(b'\n');
    }
    Ok(bytes)
}

fn write_file(path: &Path, bytes: &[u8]) -> Result<(), HomeError> {
    let mut file = File::create(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn now_ms() -> Result<i64, HomeError> {
    i64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(std::io::Error::other)?
            .as_millis(),
    )
    .map_err(|_| HomeError::InvalidInput)
}

fn snapshot_digest_from_directory_name(name: &str) -> Option<&str> {
    let digest = name
        .strip_prefix(SNAPSHOT_PREFIX)
        .or_else(|| name.strip_prefix(LEGACY_SNAPSHOT_PREFIX))?;
    valid_digest(digest).then_some(digest)
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
}
