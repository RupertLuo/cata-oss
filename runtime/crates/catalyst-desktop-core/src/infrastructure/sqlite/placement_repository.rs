use crate::application::ports::placement_repository::{
    PlacementRepository, PlacementRepositoryError,
};
use crate::domain::placements::{PlacementTarget, ThreadId, ThreadPlacement};
use crate::domain::projects::ProjectId;
use crate::domain::tasks::TaskId;
use rusqlite::{Connection, OptionalExtension, params};

pub struct SqlitePlacementRepository<'a> {
    connection: &'a Connection,
}

impl<'a> SqlitePlacementRepository<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }
}

impl PlacementRepository for SqlitePlacementRepository<'_> {
    fn get_or_create(
        &self,
        thread_id: &ThreadId,
        created_at: i64,
    ) -> Result<ThreadPlacement, PlacementRepositoryError> {
        let transaction = self.connection.unchecked_transaction()?;
        insert_default_placement(&transaction, thread_id, created_at)?;
        let placement = read_placement(&transaction, thread_id)?
            .expect("insert-or-ignore guarantees a placement");
        transaction.commit()?;
        Ok(placement)
    }

    fn placements_for(
        &self,
        thread_ids: &[ThreadId],
        created_at: i64,
    ) -> Result<Vec<ThreadPlacement>, PlacementRepositoryError> {
        let transaction = self.connection.unchecked_transaction()?;
        let mut placements = Vec::with_capacity(thread_ids.len());
        for thread_id in thread_ids {
            insert_default_placement(&transaction, thread_id, created_at)?;
            placements.push(
                read_placement(&transaction, thread_id)?
                    .expect("insert-or-ignore guarantees a placement"),
            );
        }
        transaction.commit()?;
        Ok(placements)
    }

    fn move_placement(
        &self,
        thread_id: &ThreadId,
        target: &PlacementTarget,
        expected_revision: i64,
        updated_at: i64,
    ) -> Result<ThreadPlacement, PlacementRepositoryError> {
        let transaction = self.connection.unchecked_transaction()?;
        validate_target(&transaction, target)?;
        let (project_id, task_id) = target_columns(target);
        let changed = transaction.execute(
            "UPDATE thread_placements \
             SET project_id = ?2, task_id = ?3, revision = revision + 1, updated_at = ?4 \
             WHERE thread_id = ?1 AND revision = ?5",
            params![
                thread_id.as_str(),
                project_id,
                task_id,
                updated_at,
                expected_revision
            ],
        )?;
        if changed == 0 {
            let current = read_placement(&transaction, thread_id)?
                .ok_or(PlacementRepositoryError::InvalidTarget)?;
            transaction.rollback()?;
            return Err(PlacementRepositoryError::RevisionConflict { current });
        }
        let placement =
            read_placement(&transaction, thread_id)?.expect("updated placement must exist");
        transaction.commit()?;
        Ok(placement)
    }
}

fn insert_default_placement(
    connection: &Connection,
    thread_id: &ThreadId,
    created_at: i64,
) -> rusqlite::Result<()> {
    connection.execute(
        "INSERT OR IGNORE INTO thread_placements(thread_id, project_id, task_id, revision, updated_at) \
         VALUES (?1, NULL, NULL, 0, ?2)",
        params![thread_id.as_str(), created_at],
    )?;
    Ok(())
}

fn validate_target(
    connection: &Connection,
    target: &PlacementTarget,
) -> Result<(), PlacementRepositoryError> {
    let valid = match target {
        PlacementTarget::Temporary => true,
        PlacementTarget::ProjectRoot(project_id) => connection
            .query_row(
                "SELECT 1 FROM projects WHERE id = ?1",
                [project_id.as_str()],
                |_| Ok(true),
            )
            .optional()?
            .unwrap_or(false),
        PlacementTarget::Task {
            project_id,
            task_id,
        } => connection
            .query_row(
                "SELECT 1 FROM tasks WHERE id = ?1 AND project_id = ?2 AND archived_at IS NULL",
                params![task_id.as_str(), project_id.as_str()],
                |_| Ok(true),
            )
            .optional()?
            .unwrap_or(false),
    };
    if valid {
        Ok(())
    } else {
        Err(PlacementRepositoryError::InvalidTarget)
    }
}

fn target_columns(target: &PlacementTarget) -> (Option<&str>, Option<&str>) {
    match target {
        PlacementTarget::Temporary => (None, None),
        PlacementTarget::ProjectRoot(project_id) => (Some(project_id.as_str()), None),
        PlacementTarget::Task {
            project_id,
            task_id,
        } => (Some(project_id.as_str()), Some(task_id.as_str())),
    }
}

fn read_placement(
    connection: &Connection,
    thread_id: &ThreadId,
) -> rusqlite::Result<Option<ThreadPlacement>> {
    connection
        .query_row(
            "SELECT project_id, task_id, revision, updated_at \
             FROM thread_placements WHERE thread_id = ?1",
            [thread_id.as_str()],
            |row| {
                let project_id = row.get::<_, Option<String>>(0)?.map(ProjectId::new);
                let task_id = row.get::<_, Option<String>>(1)?.map(TaskId::new);
                let target = match (project_id, task_id) {
                    (None, None) => PlacementTarget::Temporary,
                    (Some(project_id), None) => PlacementTarget::ProjectRoot(project_id),
                    (Some(project_id), Some(task_id)) => PlacementTarget::Task {
                        project_id,
                        task_id,
                    },
                    (None, Some(_)) => unreachable!("schema prevents a task without a project"),
                };
                Ok(ThreadPlacement {
                    thread_id: thread_id.clone(),
                    target,
                    revision: row.get(2)?,
                    updated_at: row.get(3)?,
                })
            },
        )
        .optional()
}
