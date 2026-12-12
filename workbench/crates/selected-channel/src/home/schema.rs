pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS home_conversations (
  account_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_id, thread_id)
);
CREATE TABLE IF NOT EXISTS home_side_conversations (
  account_id TEXT NOT NULL,
  parent_thread_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  updated_at_ms INTEGER NOT NULL,
  PRIMARY KEY (account_id, thread_id)
);
CREATE INDEX IF NOT EXISTS home_side_parent
  ON home_side_conversations(account_id, parent_thread_id, updated_at_ms);
CREATE TABLE IF NOT EXISTS home_preferences (
  account_id TEXT PRIMARY KEY,
  selected_thread_id TEXT,
  updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS home_turn_snapshots (
  account_id TEXT NOT NULL,
  account_epoch INTEGER NOT NULL,
  client_request_id TEXT NOT NULL,
  runtime_client_request_id TEXT NOT NULL,
  thread_id TEXT,
  turn_id TEXT,
  snapshot_digest TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  committed_at_ms INTEGER,
  PRIMARY KEY (account_id, account_epoch, client_request_id),
  UNIQUE (account_id, account_epoch, thread_id, turn_id)
);
"#;

pub const CREATE_HOME_TURN_SNAPSHOTS: &str = r#"
CREATE TABLE home_turn_snapshots (
  account_id TEXT NOT NULL,
  account_epoch INTEGER NOT NULL,
  client_request_id TEXT NOT NULL,
  runtime_client_request_id TEXT NOT NULL,
  thread_id TEXT,
  turn_id TEXT,
  snapshot_digest TEXT NOT NULL,
  created_at_ms INTEGER NOT NULL,
  committed_at_ms INTEGER,
  PRIMARY KEY (account_id, account_epoch, client_request_id),
  UNIQUE (account_id, account_epoch, thread_id, turn_id)
);
"#;
