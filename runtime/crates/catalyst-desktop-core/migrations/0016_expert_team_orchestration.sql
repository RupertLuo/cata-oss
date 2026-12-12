CREATE TABLE IF NOT EXISTS expert_team_member_attempts (
    team_run_id TEXT NOT NULL,
    member_task_id TEXT NOT NULL,
    attempt INTEGER NOT NULL CHECK (attempt > 0),
    status TEXT NOT NULL CHECK (status IN (
        'dispatching', 'running', 'waiting', 'completed', 'failed', 'interrupted'
    )),
    child_thread_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (team_run_id, member_task_id, attempt),
    FOREIGN KEY (team_run_id, member_task_id)
        REFERENCES expert_team_member_runs(team_run_id, member_task_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_expert_team_attempt_child_thread
    ON expert_team_member_attempts(child_thread_id)
    WHERE child_thread_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS expert_team_member_dependencies (
    team_run_id TEXT NOT NULL,
    member_task_id TEXT NOT NULL,
    dependency_member_task_id TEXT NOT NULL,
    PRIMARY KEY (team_run_id, member_task_id, dependency_member_task_id),
    FOREIGN KEY (team_run_id, member_task_id)
        REFERENCES expert_team_member_runs(team_run_id, member_task_id) ON DELETE CASCADE,
    FOREIGN KEY (team_run_id, dependency_member_task_id)
        REFERENCES expert_team_member_runs(team_run_id, member_task_id) ON DELETE RESTRICT
);

INSERT OR IGNORE INTO expert_team_member_attempts (
    team_run_id, member_task_id, attempt, status, child_thread_id, created_at, updated_at
)
SELECT team_run_id, member_task_id, attempt, status, child_thread_id, created_at, updated_at
FROM expert_team_member_runs;

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (16, unixepoch());
