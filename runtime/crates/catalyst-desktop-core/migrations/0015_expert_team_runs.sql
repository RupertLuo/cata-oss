CREATE TABLE IF NOT EXISTS expert_team_runs (
    id TEXT PRIMARY KEY NOT NULL,
    team_id TEXT NOT NULL,
    team_version TEXT NOT NULL,
    parent_thread_id TEXT NOT NULL,
    parent_turn_id TEXT,
    status TEXT NOT NULL CHECK (status IN (
        'planning', 'dispatching', 'running', 'waiting', 'synthesizing', 'reviewing',
        'completed', 'partial', 'failed', 'interrupted'
    )),
    revision INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS expert_team_member_runs (
    team_run_id TEXT NOT NULL,
    member_task_id TEXT NOT NULL,
    expert_id TEXT NOT NULL,
    expert_version TEXT NOT NULL,
    task_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN (
        'dispatching', 'running', 'waiting', 'completed', 'failed', 'interrupted'
    )),
    child_thread_id TEXT,
    attempt INTEGER NOT NULL CHECK (attempt > 0),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (team_run_id, member_task_id),
    FOREIGN KEY (team_run_id) REFERENCES expert_team_runs(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_expert_team_runs_parent_thread
    ON expert_team_runs(parent_thread_id, updated_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_expert_team_member_child_thread
    ON expert_team_member_runs(child_thread_id)
    WHERE child_thread_id IS NOT NULL;

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (15, unixepoch());
