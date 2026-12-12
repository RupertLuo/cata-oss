#[cfg(test)]
pub(super) const SCHEMA_V1: &str = "
CREATE TABLE rss_sources (
  source_id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  sort_order INTEGER NOT NULL,
  active INTEGER NOT NULL CHECK(active IN (0,1)),
  etag TEXT,
  last_modified TEXT,
  last_attempt_at_ms INTEGER,
  last_success_at_ms INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  next_poll_at_ms INTEGER
);
CREATE TABLE rss_articles (
  article_id TEXT PRIMARY KEY NOT NULL,
  source_id TEXT NOT NULL REFERENCES rss_sources(source_id),
  guid TEXT,
  original_url TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT,
  published_at_ms INTEGER,
  first_seen_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX rss_articles_source_guid
  ON rss_articles(source_id,guid) WHERE guid IS NOT NULL;
CREATE UNIQUE INDEX rss_articles_source_url
  ON rss_articles(source_id,original_url);
CREATE INDEX rss_articles_order
  ON rss_articles(COALESCE(published_at_ms,first_seen_at_ms) DESC,first_seen_at_ms DESC,article_id DESC);
CREATE TABLE rss_poll_lease (
  lease_name TEXT PRIMARY KEY NOT NULL,
  holder_id TEXT NOT NULL,
  acquired_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
";

#[cfg(test)]
pub(super) const SCHEMA_V2: &str = "
CREATE TABLE rss_sources (
  source_id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  source_group TEXT CHECK(source_group IN ('CHINA','GLOBAL')),
  sort_order INTEGER NOT NULL,
  active INTEGER NOT NULL CHECK(active IN (0,1)),
  etag TEXT,
  last_modified TEXT,
  last_attempt_at_ms INTEGER,
  last_success_at_ms INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  next_poll_at_ms INTEGER
);
CREATE TABLE rss_articles (
  article_id TEXT PRIMARY KEY NOT NULL,
  source_id TEXT NOT NULL REFERENCES rss_sources(source_id),
  guid TEXT,
  original_url TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT,
  published_at_ms INTEGER,
  first_seen_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX rss_articles_source_guid
  ON rss_articles(source_id,guid) WHERE guid IS NOT NULL;
CREATE UNIQUE INDEX rss_articles_source_url
  ON rss_articles(source_id,original_url);
CREATE INDEX rss_articles_order
  ON rss_articles(COALESCE(published_at_ms,first_seen_at_ms) DESC,first_seen_at_ms DESC,article_id DESC);
CREATE TABLE rss_poll_lease (
  lease_name TEXT PRIMARY KEY NOT NULL,
  holder_id TEXT NOT NULL,
  acquired_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
";

pub(super) const SCHEMA_V3: &str = "
CREATE TABLE rss_sources (
  source_id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  source_group TEXT CHECK(source_group IN ('CHINA','GLOBAL')),
  sort_order INTEGER NOT NULL,
  active INTEGER NOT NULL CHECK(active IN (0,1)),
  etag TEXT,
  last_modified TEXT,
  last_attempt_at_ms INTEGER,
  last_success_at_ms INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error_code TEXT,
  last_failure_json TEXT,
  next_poll_at_ms INTEGER
);
CREATE TABLE rss_articles (
  article_id TEXT PRIMARY KEY NOT NULL,
  source_id TEXT NOT NULL REFERENCES rss_sources(source_id),
  guid TEXT,
  original_url TEXT NOT NULL,
  title TEXT NOT NULL,
  author TEXT,
  published_at_ms INTEGER,
  first_seen_at_ms INTEGER NOT NULL,
  last_seen_at_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX rss_articles_source_guid
  ON rss_articles(source_id,guid) WHERE guid IS NOT NULL;
CREATE UNIQUE INDEX rss_articles_source_url
  ON rss_articles(source_id,original_url);
CREATE INDEX rss_articles_order
  ON rss_articles(COALESCE(published_at_ms,first_seen_at_ms) DESC,first_seen_at_ms DESC,article_id DESC);
CREATE TABLE rss_poll_lease (
  lease_name TEXT PRIMARY KEY NOT NULL,
  holder_id TEXT NOT NULL,
  acquired_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
";
