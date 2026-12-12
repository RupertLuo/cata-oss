//! Quarantine helpers for isolating incompatible legacy rows.
//!
//! Domain stores that add a `quarantined INTEGER DEFAULT 0` column can use
//! these helpers to count and purge quarantined rows.

use rusqlite::Connection;

use crate::MigrationError;

/// Summary of quarantined rows in a single table.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuarantineSummary {
    pub table: String,
    pub count: u64,
}

/// Count quarantined rows across the specified tables.
///
/// Each table must have a `quarantined INTEGER DEFAULT 0` column.
pub fn count_quarantined(
    conn: &Connection,
    tables: &[&str],
) -> Result<Vec<QuarantineSummary>, MigrationError> {
    let mut results = Vec::new();
    for &table in tables {
        // Use dynamic SQL carefully — table names are compile-time constants from store code.
        let sql = format!("SELECT COUNT(*) FROM [{table}] WHERE quarantined = 1");
        let count: i64 = conn.query_row(&sql, [], |row| row.get(0))?;
        if count > 0 {
            results.push(QuarantineSummary {
                table: table.to_owned(),
                count: count as u64,
            });
        }
    }
    Ok(results)
}

/// Permanently delete quarantined rows from the specified tables.
///
/// Returns the total number of rows deleted.
pub fn purge_quarantined(conn: &Connection, tables: &[&str]) -> Result<u64, MigrationError> {
    let mut total = 0u64;
    for &table in tables {
        let sql = format!("DELETE FROM [{table}] WHERE quarantined = 1");
        let deleted = conn.execute(&sql, [])?;
        total += deleted as u64;
    }
    Ok(total)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup_db() -> Connection {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE items (
                id INTEGER PRIMARY KEY,
                value TEXT,
                quarantined INTEGER DEFAULT 0
             );
             INSERT INTO items (value, quarantined) VALUES ('good', 0);
             INSERT INTO items (value, quarantined) VALUES ('bad1', 1);
             INSERT INTO items (value, quarantined) VALUES ('bad2', 1);
             INSERT INTO items (value, quarantined) VALUES ('good2', 0);",
        )
        .unwrap();
        conn
    }

    #[test]
    fn count_quarantined_rows() {
        let conn = setup_db();
        let summaries = count_quarantined(&conn, &["items"]).unwrap();
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].table, "items");
        assert_eq!(summaries[0].count, 2);
    }

    #[test]
    fn count_returns_empty_when_none_quarantined() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE clean (id INTEGER PRIMARY KEY, quarantined INTEGER DEFAULT 0);
             INSERT INTO clean (quarantined) VALUES (0);",
        )
        .unwrap();
        let summaries = count_quarantined(&conn, &["clean"]).unwrap();
        assert!(summaries.is_empty());
    }

    #[test]
    fn purge_deletes_quarantined_rows() {
        let conn = setup_db();
        let deleted = purge_quarantined(&conn, &["items"]).unwrap();
        assert_eq!(deleted, 2);

        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM items", [], |row| row.get(0))
            .unwrap();
        assert_eq!(remaining, 2); // only the good ones remain
    }
}
