pub(super) const SCHEMA_V3_ARTICLES_TABLE: &str = "
CREATE TABLE wechat_articles (
    article_id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL REFERENCES wechat_accounts(account_id) ON DELETE CASCADE,
    original_url TEXT NOT NULL UNIQUE,
    title TEXT,
    published_at_ms INTEGER,
    discovered_at_ms INTEGER NOT NULL,
    parse_status TEXT NOT NULL CHECK (parse_status IN ('pending', 'ready', 'failed')),
    parse_error TEXT,
    download_state TEXT NOT NULL CHECK (download_state IN ('not_downloaded', 'downloaded')),
    html_path TEXT,
    content_hash TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    CHECK (
      (download_state = 'not_downloaded' AND html_path IS NULL)
      OR
      (download_state = 'downloaded' AND html_path IS NOT NULL)
    )
);
";

pub(super) const SCHEMA_V5_ARTICLES_TABLE: &str = "
CREATE TABLE wechat_articles (
    article_id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL REFERENCES wechat_accounts(account_id) ON DELETE CASCADE,
    original_url TEXT NOT NULL UNIQUE,
    title TEXT,
    summary TEXT,
    author_name TEXT,
    cover_url TEXT,
    published_at_ms INTEGER,
    original_published_at_ms INTEGER,
    is_original INTEGER CHECK (is_original IN (0, 1)),
    source_biz TEXT,
    source_mid TEXT,
    source_idx INTEGER,
    source_sn TEXT,
    metadata_parsed_at_ms INTEGER,
    discovered_at_ms INTEGER NOT NULL,
    parse_status TEXT NOT NULL CHECK (parse_status IN ('pending', 'ready', 'failed')),
    parse_error TEXT,
    download_state TEXT NOT NULL CHECK (download_state IN ('not_downloaded', 'downloaded')),
    html_path TEXT,
    content_hash TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    CHECK (
      (download_state = 'not_downloaded' AND html_path IS NULL)
      OR
      (download_state = 'downloaded' AND html_path IS NOT NULL)
    )
);
";
pub(super) const SCHEMA_V7_ARTICLES_TABLE: &str = "
CREATE TABLE wechat_articles (
    article_id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL REFERENCES wechat_accounts(account_id) ON DELETE CASCADE,
    original_url TEXT NOT NULL,
    title TEXT,
    summary TEXT,
    author_name TEXT,
    cover_url TEXT,
    published_at_ms INTEGER,
    original_published_at_ms INTEGER,
    is_original INTEGER CHECK (is_original IN (0, 1)),
    source_biz TEXT,
    source_mid TEXT,
    source_idx INTEGER,
    source_sn TEXT,
    metadata_parsed_at_ms INTEGER,
    discovered_at_ms INTEGER NOT NULL,
    parse_status TEXT NOT NULL CHECK (parse_status IN ('pending', 'ready', 'failed')),
    parse_error TEXT,
    download_state TEXT NOT NULL CHECK (download_state IN ('not_downloaded', 'downloaded')),
    html_path TEXT,
    content_hash TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    UNIQUE(account_id, original_url),
    CHECK (
      (download_state = 'not_downloaded' AND html_path IS NULL)
      OR
      (download_state = 'downloaded' AND html_path IS NOT NULL)
    )
);
";

pub(super) const SCHEMA_V7_SYNC_TABLES: &str = "
CREATE TABLE wechat_feed_sync_state (
    account_id TEXT PRIMARY KEY REFERENCES wechat_accounts(account_id) ON DELETE CASCADE,
    etag TEXT,
    last_modified TEXT,
    cache_until_ms INTEGER,
    last_checked_at_ms INTEGER,
    last_success_at_ms INTEGER,
    next_due_at_ms INTEGER,
    head_guid TEXT,
    archive_cursor TEXT,
    initial_sync_complete INTEGER NOT NULL DEFAULT 0
        CHECK (initial_sync_complete IN (0, 1)),
    continuity TEXT NOT NULL DEFAULT 'unknown'
        CHECK (continuity IN ('unknown', 'complete', 'unproven')),
    consecutive_errors INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
);
CREATE TABLE wechat_poll_lease (
    lease_name TEXT PRIMARY KEY,
    holder_id TEXT NOT NULL,
    acquired_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL
);
";

pub(super) const SCHEMA_V9: &str = "
CREATE TABLE wechat_categories (
    product_account_id TEXT,
    category_id TEXT NOT NULL,
    server_category_id INTEGER,
    server_name TEXT,
    display_name TEXT NOT NULL,
    origin TEXT NOT NULL CHECK (origin IN ('server', 'user', 'system')),
    server_sort_order INTEGER,
    local_sort_order INTEGER NOT NULL,
    hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (product_account_id, category_id),
    UNIQUE (product_account_id, server_category_id)
);
CREATE TABLE wechat_accounts (
    product_account_id TEXT,
    account_id TEXT PRIMARY KEY NOT NULL,
    fakeid TEXT NOT NULL,
    nickname TEXT NOT NULL,
    alias TEXT NOT NULL,
    avatar_url TEXT NOT NULL,
    discovery_url TEXT,
    server_category_id INTEGER,
    local_category_id TEXT NOT NULL,
    category_assignment TEXT NOT NULL CHECK (category_assignment IN ('server', 'user')),
    subscribed INTEGER NOT NULL DEFAULT 0 CHECK (subscribed IN (0, 1)),
    server_present INTEGER NOT NULL DEFAULT 0 CHECK (server_present IN (0, 1)),
    last_update_attempt_at_ms INTEGER,
    last_update_success_at_ms INTEGER,
    last_update_error TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    user_managed INTEGER NOT NULL DEFAULT 0 CHECK (user_managed IN (0, 1)),
    source_nickname TEXT,
    source_username TEXT,
    source_alias TEXT,
    last_failure_json TEXT,
    UNIQUE (product_account_id, account_id),
    UNIQUE (product_account_id, fakeid),
    FOREIGN KEY (product_account_id, local_category_id)
      REFERENCES wechat_categories(product_account_id, category_id)
);
CREATE INDEX wechat_accounts_category
    ON wechat_accounts(product_account_id, local_category_id, subscribed, nickname);
CREATE TABLE wechat_articles (
    product_account_id TEXT,
    article_id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL,
    original_url TEXT NOT NULL,
    title TEXT,
    summary TEXT,
    author_name TEXT,
    cover_url TEXT,
    published_at_ms INTEGER,
    original_published_at_ms INTEGER,
    is_original INTEGER CHECK (is_original IN (0, 1)),
    source_biz TEXT,
    source_mid TEXT,
    source_idx INTEGER,
    source_sn TEXT,
    metadata_parsed_at_ms INTEGER,
    discovered_at_ms INTEGER NOT NULL,
    parse_status TEXT NOT NULL CHECK (parse_status IN ('pending', 'ready', 'failed')),
    parse_error TEXT,
    download_state TEXT NOT NULL CHECK (download_state IN ('not_downloaded', 'downloaded')),
    html_path TEXT,
    content_hash TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    UNIQUE(product_account_id, account_id, original_url),
    FOREIGN KEY (product_account_id, account_id)
      REFERENCES wechat_accounts(product_account_id, account_id) ON DELETE CASCADE,
    CHECK (
      (download_state = 'not_downloaded' AND html_path IS NULL)
      OR
      (download_state = 'downloaded' AND html_path IS NOT NULL)
    )
);
CREATE INDEX wechat_articles_feed
    ON wechat_articles(product_account_id, published_at_ms DESC, discovered_at_ms DESC, article_id);
CREATE INDEX wechat_articles_discovered
    ON wechat_articles(product_account_id, discovered_at_ms DESC, article_id);
CREATE TABLE wechat_feed_sync_state (
    product_account_id TEXT,
    account_id TEXT NOT NULL,
    etag TEXT,
    last_modified TEXT,
    cache_until_ms INTEGER,
    last_checked_at_ms INTEGER,
    last_success_at_ms INTEGER,
    next_due_at_ms INTEGER,
    head_guid TEXT,
    archive_cursor TEXT,
    initial_sync_complete INTEGER NOT NULL DEFAULT 0
        CHECK (initial_sync_complete IN (0, 1)),
    continuity TEXT NOT NULL DEFAULT 'unknown'
        CHECK (continuity IN ('unknown', 'complete', 'unproven')),
    consecutive_errors INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    PRIMARY KEY (product_account_id, account_id),
    FOREIGN KEY (product_account_id, account_id)
      REFERENCES wechat_accounts(product_account_id, account_id) ON DELETE CASCADE
);
CREATE TABLE wechat_poll_lease (
    product_account_id TEXT,
    lease_name TEXT NOT NULL,
    holder_id TEXT NOT NULL,
    acquired_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    PRIMARY KEY (product_account_id, lease_name)
);
CREATE TABLE wechat_legacy_owner (
    claim_key INTEGER PRIMARY KEY NOT NULL CHECK (claim_key = 1),
    product_account_id TEXT NOT NULL
);
";

pub(super) const SCHEMA_V10_SUBSCRIPTIONS: &str = "
CREATE TABLE wechat_subscription_owner_epoch (
    product_account_id TEXT PRIMARY KEY NOT NULL,
    account_epoch INTEGER NOT NULL CHECK (account_epoch >= 0),
    updated_at_ms INTEGER NOT NULL
);
CREATE TABLE wechat_subscription_quota (
    product_account_id TEXT PRIMARY KEY NOT NULL,
    quota_used INTEGER NOT NULL CHECK (quota_used >= 0),
    quota_limit INTEGER NOT NULL CHECK (quota_limit > 0 AND quota_used <= quota_limit),
    updated_at_ms INTEGER NOT NULL
);
CREATE TABLE wechat_subscription_operations (
    product_account_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    request_id TEXT,
    account_epoch INTEGER NOT NULL CHECK (account_epoch >= 0),
    state TEXT NOT NULL CHECK (state IN ('queued','resolving','following','active','failed','cancelled')),
    source_id TEXT,
    source_display_name TEXT,
    source_state TEXT CHECK (source_state IN ('provisioning','active','dormant','failed','quarantined')),
    source_feed_url TEXT,
    quota_used INTEGER NOT NULL CHECK (quota_used >= 0),
    quota_limit INTEGER NOT NULL CHECK (quota_limit > 0 AND quota_used <= quota_limit),
    message TEXT NOT NULL,
    retry_after_seconds INTEGER CHECK (retry_after_seconds BETWEEN 1 AND 300),
    error_code TEXT,
    error_message TEXT,
    error_retryable INTEGER CHECK (error_retryable IN (0,1)),
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL CHECK (updated_at_ms >= created_at_ms),
    PRIMARY KEY (product_account_id, operation_id),
    UNIQUE (product_account_id, request_id),
    CHECK ((source_id IS NULL AND source_display_name IS NULL AND source_state IS NULL AND source_feed_url IS NULL)
        OR (source_id IS NOT NULL AND source_display_name IS NOT NULL AND source_state IS NOT NULL AND source_feed_url IS NOT NULL)),
    CHECK ((error_code IS NULL AND error_message IS NULL AND error_retryable IS NULL)
        OR (error_code IS NOT NULL AND error_message IS NOT NULL AND error_retryable IS NOT NULL))
);
CREATE INDEX wechat_subscription_operations_updated
    ON wechat_subscription_operations(product_account_id, updated_at_ms DESC, operation_id);
CREATE TABLE wechat_hub_memberships (
    product_account_id TEXT NOT NULL,
    source_id TEXT NOT NULL,
    origin TEXT NOT NULL CHECK (origin IN ('preset','user_link')),
    source_display_name TEXT NOT NULL,
    source_state TEXT NOT NULL CHECK (source_state IN ('provisioning','active','dormant','failed','quarantined')),
    source_feed_url TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (product_account_id, source_id)
);
CREATE TABLE wechat_subscription_notifications (
    product_account_id TEXT NOT NULL,
    notification_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    account_epoch INTEGER NOT NULL CHECK (account_epoch >= 0),
    event_type TEXT NOT NULL CHECK (event_type IN ('subscription_succeeded','subscription_failed')),
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    source_id TEXT,
    source_display_name TEXT,
    source_state TEXT CHECK (source_state IN ('provisioning','active','dormant','failed','quarantined')),
    source_feed_url TEXT,
    error_code TEXT,
    error_message TEXT,
    error_retryable INTEGER CHECK (error_retryable IN (0,1)),
    created_at_ms INTEGER NOT NULL,
    seen_at_ms INTEGER CHECK (seen_at_ms IS NULL OR seen_at_ms >= created_at_ms),
    toast_receipt_at_ms INTEGER,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (product_account_id, notification_id),
    CHECK ((source_id IS NULL AND source_display_name IS NULL AND source_state IS NULL AND source_feed_url IS NULL)
        OR (source_id IS NOT NULL AND source_display_name IS NOT NULL AND source_state IS NOT NULL AND source_feed_url IS NOT NULL)),
    CHECK ((error_code IS NULL AND error_message IS NULL AND error_retryable IS NULL)
        OR (error_code IS NOT NULL AND error_message IS NOT NULL AND error_retryable IS NOT NULL))
);
CREATE INDEX wechat_subscription_notifications_created
    ON wechat_subscription_notifications(product_account_id, created_at_ms, notification_id);
CREATE TABLE wechat_subscription_notification_cursor (
    product_account_id TEXT PRIMARY KEY NOT NULL,
    account_epoch INTEGER NOT NULL CHECK (account_epoch >= 0),
    cursor TEXT,
    updated_at_ms INTEGER NOT NULL
);
CREATE TABLE wechat_subscription_poll_schedule (
    product_account_id TEXT PRIMARY KEY NOT NULL,
    account_epoch INTEGER NOT NULL CHECK (account_epoch >= 0),
    next_poll_at_ms INTEGER NOT NULL,
    interval_seconds INTEGER NOT NULL CHECK (interval_seconds IN (3,10,30)),
    consecutive_failures INTEGER NOT NULL CHECK (consecutive_failures >= 0),
    updated_at_ms INTEGER NOT NULL
);
";
