use std::path::Path;

use rusqlite::Connection;

use super::{DATABASE_FILE, LEGACY_DATABASE_FILE, StoreError};

/// Releases before the per-tab layout kept the WeChat store and its cache and
/// content directories at the Selected Channel root. An upgrade must carry the
/// user's subscriptions and downloads into the `wechat/` layout, so the legacy
/// store is adopted on first open — including over a store that a pre-adoption
/// run created but that never synchronized an article, which is all a fresh
/// store can be.
pub(super) fn adopt_legacy_layout(root: &Path) -> Result<(), StoreError> {
    let Some(parent) = root.parent() else {
        return Ok(());
    };
    let legacy_database = parent.join(LEGACY_DATABASE_FILE);
    if !legacy_database.is_file() {
        return Ok(());
    }
    let database = root.join(DATABASE_FILE);
    if database.exists() && !database_is_practically_fresh(&database)? {
        return Ok(());
    }
    std::fs::create_dir_all(root)?;
    if database.exists() {
        let superseded = root.join("wechat-v1.superseded.sqlite3");
        let _ = std::fs::remove_file(&superseded);
        std::fs::rename(&database, &superseded)?;
        for suffix in ["-wal", "-shm"] {
            let _ = std::fs::remove_file(root.join(format!("{DATABASE_FILE}{suffix}")));
        }
    }
    std::fs::rename(&legacy_database, &database)?;
    for suffix in ["-wal", "-shm"] {
        let sidecar = parent.join(format!("{LEGACY_DATABASE_FILE}{suffix}"));
        if sidecar.is_file() {
            std::fs::rename(sidecar, root.join(format!("{DATABASE_FILE}{suffix}")))?;
        }
    }
    for directory in ["cache", "content"] {
        merge_directory(&parent.join(directory), &root.join(directory))?;
    }
    Ok(())
}

fn database_is_practically_fresh(path: &Path) -> Result<bool, StoreError> {
    let connection = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let articles_table: i64 = connection.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'wechat_articles'",
        [],
        |row| row.get(0),
    )?;
    if articles_table == 0 {
        return Ok(true);
    }
    let articles: i64 =
        connection.query_row("SELECT COUNT(*) FROM wechat_articles", [], |row| row.get(0))?;
    Ok(articles == 0)
}

fn merge_directory(source: &Path, target: &Path) -> std::io::Result<()> {
    if !source.is_dir() {
        return Ok(());
    }
    std::fs::create_dir_all(target)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let destination = target.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            merge_directory(&entry.path(), &destination)?;
        } else if !destination.exists() {
            std::fs::rename(entry.path(), &destination)?;
        }
    }
    let _ = std::fs::remove_dir(source);
    Ok(())
}
