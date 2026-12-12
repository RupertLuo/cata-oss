pub(super) const SCHEMA_V1: &str = r#"
CREATE TABLE followed_companies (
    unified_social_credit_code TEXT PRIMARY KEY,
    qcc_key_no TEXT NOT NULL,
    name TEXT NOT NULL,
    status TEXT,
    followed INTEGER NOT NULL CHECK (followed IN (0, 1)),
    followed_at_ms INTEGER NOT NULL,
    unfollowed_at_ms INTEGER,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE followed_company_update_runs (
    run_id TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('running','succeeded','partial','failed','cancelled','interrupted')),
    started_at_ms INTEGER NOT NULL,
    finished_at_ms INTEGER,
    total_companies INTEGER NOT NULL CHECK (total_companies >= 0),
    completed_companies INTEGER NOT NULL DEFAULT 0 CHECK (completed_companies >= 0),
    current_credit_code TEXT,
    current_module TEXT,
    error_code TEXT,
    failure_json TEXT
);

CREATE TABLE followed_company_update_run_companies (
    run_id TEXT NOT NULL,
    unified_social_credit_code TEXT NOT NULL,
    queue_position INTEGER NOT NULL CHECK (queue_position >= 0),
    state TEXT NOT NULL CHECK (state IN ('pending','running','succeeded','partial','failed','cancelled','interrupted')),
    started_at_ms INTEGER,
    finished_at_ms INTEGER,
    error_code TEXT,
    failure_json TEXT,
    PRIMARY KEY (run_id, unified_social_credit_code),
    UNIQUE (run_id, queue_position),
    FOREIGN KEY (run_id) REFERENCES followed_company_update_runs(run_id),
    FOREIGN KEY (unified_social_credit_code)
        REFERENCES followed_companies(unified_social_credit_code)
);

CREATE TABLE followed_company_update_run_modules (
    run_id TEXT NOT NULL,
    unified_social_credit_code TEXT NOT NULL,
    module TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending','running','succeeded','failed','cancelled','interrupted')),
    result_kind TEXT CHECK (result_kind IS NULL OR result_kind IN ('ready','empty','unavailable','failed')),
    started_at_ms INTEGER,
    finished_at_ms INTEGER,
    staged_row_count INTEGER NOT NULL DEFAULT 0 CHECK (staged_row_count >= 0),
    expected_total INTEGER CHECK (expected_total IS NULL OR expected_total >= 0),
    last_page_marker TEXT,
    complete INTEGER NOT NULL DEFAULT 0 CHECK (complete IN (0, 1)),
    error_code TEXT,
    failure_json TEXT,
    PRIMARY KEY (run_id, unified_social_credit_code, module),
    FOREIGN KEY (run_id, unified_social_credit_code)
        REFERENCES followed_company_update_run_companies(run_id, unified_social_credit_code)
);

CREATE TABLE followed_company_snapshots (
    unified_social_credit_code TEXT NOT NULL,
    module TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    result_kind TEXT NOT NULL CHECK (result_kind IN ('ready','empty')),
    payload_json TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    last_success_run_id TEXT NOT NULL,
    last_success_at_ms INTEGER NOT NULL,
    PRIMARY KEY (unified_social_credit_code, module),
    FOREIGN KEY (unified_social_credit_code)
        REFERENCES followed_companies(unified_social_credit_code),
    FOREIGN KEY (last_success_run_id)
        REFERENCES followed_company_update_runs(run_id)
);

CREATE TABLE followed_company_rows (
    unified_social_credit_code TEXT NOT NULL,
    module TEXT NOT NULL,
    row_id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK (position >= 0),
    fields_json TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    PRIMARY KEY (unified_social_credit_code, module, row_id),
    FOREIGN KEY (unified_social_credit_code)
        REFERENCES followed_companies(unified_social_credit_code)
);
CREATE INDEX followed_company_rows_position
    ON followed_company_rows(unified_social_credit_code, module, position, row_id);

CREATE TABLE followed_company_staging_rows (
    run_id TEXT NOT NULL,
    unified_social_credit_code TEXT NOT NULL,
    module TEXT NOT NULL,
    row_id TEXT NOT NULL,
    position INTEGER NOT NULL CHECK (position >= 0),
    fields_json TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    PRIMARY KEY (run_id, unified_social_credit_code, module, row_id),
    FOREIGN KEY (run_id, unified_social_credit_code, module)
        REFERENCES followed_company_update_run_modules(run_id, unified_social_credit_code, module)
);

CREATE TABLE followed_company_events (
    event_id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    unified_social_credit_code TEXT NOT NULL,
    module TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    severity TEXT NOT NULL CHECK (severity IN ('normal','attention')),
    change_kind TEXT NOT NULL CHECK (change_kind IN ('added','removed','changed','decreased')),
    row_id TEXT,
    field_key TEXT NOT NULL,
    field_label TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    discovered_at_ms INTEGER NOT NULL,
    FOREIGN KEY (unified_social_credit_code)
        REFERENCES followed_companies(unified_social_credit_code),
    FOREIGN KEY (run_id) REFERENCES followed_company_update_runs(run_id)
);
CREATE INDEX followed_company_events_newest
    ON followed_company_events(
        unified_social_credit_code, module, discovered_at_ms DESC, event_id DESC
    );
"#;
