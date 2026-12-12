use crate::application::ports::project_repository::{ProjectRepository, ProjectRepositoryError};
use crate::domain::projects::{Project, ProjectId, ProjectName};
use crate::domain::tasks::{Task, TaskId};
use rusqlite::{Connection, ErrorCode, OptionalExtension, params};
use std::path::PathBuf;

pub struct SqliteProjectRepository<'a> {
    connection: &'a Connection,
}

impl<'a> SqliteProjectRepository<'a> {
    pub fn new(connection: &'a Connection) -> Self {
        Self { connection }
    }
}

impl ProjectRepository for SqliteProjectRepository<'_> {
    fn open_project(
        &self,
        project: &Project,
        client_request_id: &str,
    ) -> Result<Project, ProjectRepositoryError> {
        let transaction = self.connection.unchecked_transaction()?;
        if let Some(replay) =
            read_idempotent::<Project>(&transaction, "project.open", client_request_id)?
        {
            transaction.rollback()?;
            return Ok(replay);
        }
        let result = transaction.execute(
            "INSERT INTO projects(id, display_name, root_path, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, ?5) \
             ON CONFLICT(id) DO UPDATE SET \
               display_name = excluded.display_name, \
               root_path = excluded.root_path, \
               updated_at = excluded.updated_at",
            params![
                project.id.as_str(),
                project.name.as_str(),
                project.root.to_string_lossy(),
                project.created_at,
                project.updated_at,
            ],
        );
        if let Err(error) = result {
            if is_unique_violation(&error) {
                return Err(ProjectRepositoryError::DuplicateProjectRoot {
                    root: project.root.clone(),
                });
            }
            return Err(error.into());
        }
        let persisted = transaction.query_row(
            "SELECT id, display_name, root_path, created_at, updated_at \
             FROM projects WHERE id = ?1",
            [project.id.as_str()],
            project_from_row,
        )?;
        write_idempotent(
            &transaction,
            "project.open",
            client_request_id,
            &persisted,
            project.created_at,
        )?;
        transaction.commit()?;
        Ok(persisted)
    }

    fn list_projects(&self) -> Result<Vec<Project>, ProjectRepositoryError> {
        let mut statement = self.connection.prepare(
            "SELECT id, display_name, root_path, created_at, updated_at \
             FROM projects ORDER BY created_at, id",
        )?;
        let rows = statement.query_map([], project_from_row)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    fn remove_project(
        &self,
        project_id: &ProjectId,
        client_request_id: &str,
        removed_at: i64,
    ) -> Result<ProjectId, ProjectRepositoryError> {
        let transaction = self.connection.unchecked_transaction()?;
        if let Some(replay) =
            read_idempotent::<ProjectId>(&transaction, "project.remove", client_request_id)?
        {
            transaction.rollback()?;
            return Ok(replay);
        }
        transaction.execute(
            "UPDATE thread_placements SET \
               project_id = NULL, task_id = NULL, revision = revision + 1, updated_at = ?1 \
             WHERE project_id = ?2",
            params![removed_at, project_id.as_str()],
        )?;
        let changed =
            transaction.execute("DELETE FROM projects WHERE id = ?1", [project_id.as_str()])?;
        if changed == 0 {
            return Err(ProjectRepositoryError::ProjectNotFound(project_id.clone()));
        }
        write_idempotent(
            &transaction,
            "project.remove",
            client_request_id,
            project_id,
            removed_at,
        )?;
        transaction.commit()?;
        Ok(project_id.clone())
    }

    fn create_task(
        &self,
        task: &Task,
        client_request_id: &str,
    ) -> Result<Task, ProjectRepositoryError> {
        let transaction = self.connection.unchecked_transaction()?;
        if let Some(replay) =
            read_idempotent::<Task>(&transaction, "task.create", client_request_id)?
        {
            transaction.rollback()?;
            return Ok(replay);
        }
        transaction.execute(
            "INSERT INTO tasks(id, project_id, parent_task_id, title, archived_at, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6)",
            params![
                task.id.as_str(),
                task.project_id.as_str(),
                task.parent_task_id.as_ref().map(TaskId::as_str),
                task.title,
                task.created_at,
                task.updated_at,
            ],
        )?;
        write_idempotent(
            &transaction,
            "task.create",
            client_request_id,
            task,
            task.created_at,
        )?;
        transaction.commit()?;
        Ok(task.clone())
    }

    fn get_task(&self, id: &TaskId) -> Result<Task, ProjectRepositoryError> {
        self.connection
            .query_row(
                "SELECT id, project_id, parent_task_id, title, archived_at, created_at, updated_at \
                 FROM tasks WHERE id = ?1",
                [id.as_str()],
                task_from_row,
            )
            .optional()?
            .ok_or_else(|| ProjectRepositoryError::TaskNotFound(id.clone()))
    }

    fn list_tasks(&self, project_id: &ProjectId) -> Result<Vec<Task>, ProjectRepositoryError> {
        let mut statement = self.connection.prepare(
            "SELECT id, project_id, parent_task_id, title, archived_at, created_at, updated_at \
             FROM tasks WHERE project_id = ?1 ORDER BY created_at, id",
        )?;
        let rows = statement.query_map([project_id.as_str()], task_from_row)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(Into::into)
    }

    fn rename_task(
        &self,
        id: &TaskId,
        title: &str,
        updated_at: i64,
    ) -> Result<Task, ProjectRepositoryError> {
        let transaction = self.connection.unchecked_transaction()?;
        transaction.execute(
            "UPDATE tasks SET title = ?2, updated_at = ?3 WHERE id = ?1",
            params![id.as_str(), title, updated_at],
        )?;
        let task = transaction
            .query_row(
                "SELECT id, project_id, parent_task_id, title, archived_at, created_at, updated_at \
                 FROM tasks WHERE id = ?1",
                [id.as_str()],
                task_from_row,
            )
            .optional()?
            .ok_or_else(|| ProjectRepositoryError::TaskNotFound(id.clone()))?;
        transaction.commit()?;
        Ok(task)
    }

    fn move_task(
        &self,
        id: &TaskId,
        parent: Option<&TaskId>,
        updated_at: i64,
    ) -> Result<Task, ProjectRepositoryError> {
        let transaction = self.connection.unchecked_transaction()?;
        transaction.execute(
            "UPDATE tasks SET parent_task_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![id.as_str(), parent.map(TaskId::as_str), updated_at],
        )?;
        let task = transaction.query_row(
            "SELECT id, project_id, parent_task_id, title, archived_at, created_at, updated_at \
             FROM tasks WHERE id = ?1",
            [id.as_str()],
            task_from_row,
        )?;
        transaction.commit()?;
        Ok(task)
    }

    fn archive_task(
        &self,
        id: &TaskId,
        reparent_children_to: Option<&TaskId>,
        archive_descendants: bool,
        archived_at: i64,
    ) -> Result<(), ProjectRepositoryError> {
        let transaction = self.connection.unchecked_transaction()?;
        if archive_descendants {
            transaction.execute(
                "WITH RECURSIVE descendants(id) AS (\
                   SELECT id FROM tasks WHERE id = ?1 UNION ALL \
                   SELECT tasks.id FROM tasks JOIN descendants ON tasks.parent_task_id = descendants.id\
                 ) UPDATE tasks SET archived_at = ?2, updated_at = ?2 \
                 WHERE id IN (SELECT id FROM descendants)",
                params![id.as_str(), archived_at],
            )?;
        } else {
            transaction.execute(
                "UPDATE tasks SET parent_task_id = ?2, updated_at = ?3 WHERE parent_task_id = ?1",
                params![
                    id.as_str(),
                    reparent_children_to.map(TaskId::as_str),
                    archived_at
                ],
            )?;
            transaction.execute(
                "UPDATE tasks SET archived_at = ?2, updated_at = ?2 WHERE id = ?1",
                params![id.as_str(), archived_at],
            )?;
        }
        transaction.commit()?;
        Ok(())
    }
}

fn project_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Project> {
    let name: String = row.get(1)?;
    Ok(Project {
        id: ProjectId::new(row.get::<_, String>(0)?),
        name: ProjectName::new(name).expect("stored project names are validated"),
        root: PathBuf::from(row.get::<_, String>(2)?),
        created_at: row.get(3)?,
        updated_at: row.get(4)?,
    })
}

fn task_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Task> {
    Ok(Task {
        id: TaskId::new(row.get::<_, String>(0)?),
        project_id: ProjectId::new(row.get::<_, String>(1)?),
        parent_task_id: row.get::<_, Option<String>>(2)?.map(TaskId::new),
        title: row.get(3)?,
        archived_at: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
    })
}

fn read_idempotent<T: serde::de::DeserializeOwned>(
    connection: &Connection,
    scope: &str,
    client_request_id: &str,
) -> Result<Option<T>, ProjectRepositoryError> {
    let json = connection
        .query_row(
            "SELECT response_json FROM idempotency_keys WHERE scope = ?1 AND client_request_id = ?2",
            params![scope, client_request_id],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    json.map(|value| serde_json::from_str(&value).map_err(Into::into))
        .transpose()
}

fn write_idempotent<T: serde::Serialize>(
    connection: &Connection,
    scope: &str,
    client_request_id: &str,
    response: &T,
    created_at: i64,
) -> Result<(), ProjectRepositoryError> {
    connection.execute(
        "INSERT INTO idempotency_keys(scope, client_request_id, response_json, created_at) \
         VALUES (?1, ?2, ?3, ?4)",
        params![
            scope,
            client_request_id,
            serde_json::to_string(response)?,
            created_at
        ],
    )?;
    Ok(())
}

fn is_unique_violation(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(code, _)
            if code.code == ErrorCode::ConstraintViolation
    )
}
