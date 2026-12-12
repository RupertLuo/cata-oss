use std::path::PathBuf;

use catalyst_desktop_core::application::ports::placement_repository::PlacementRepository;
use catalyst_desktop_core::application::turn_preflight::{
    PlacementContextResolver, TurnPreflightError,
};
use catalyst_desktop_core::domain::placements::{PlacementTarget, ThreadId};
use catalyst_desktop_core::infrastructure::sqlite::placement_repository::SqlitePlacementRepository;
use rusqlite::OptionalExtension;

use super::SharedDatabase;
use crate::application::turns::unix_timestamp;

pub(crate) struct SqlitePlacementContextResolver(SharedDatabase);

impl SqlitePlacementContextResolver {
    pub(crate) fn new(database: SharedDatabase) -> Self {
        Self(database)
    }
}

impl PlacementContextResolver for SqlitePlacementContextResolver {
    fn resolve(
        &self,
        thread_id: &ThreadId,
        revision: i64,
    ) -> Result<Option<PathBuf>, TurnPreflightError> {
        let database = self
            .0
            .lock()
            .map_err(|_| TurnPreflightError::PlacementInvalid)?;
        let placement = SqlitePlacementRepository::new(database.connection())
            .get_or_create(thread_id, unix_timestamp())
            .map_err(|_| TurnPreflightError::PlacementInvalid)?;
        if placement.revision != revision {
            return Err(TurnPreflightError::PlacementInvalid);
        }
        let project_id = match placement.target {
            PlacementTarget::Temporary => return Ok(None),
            PlacementTarget::ProjectRoot(project_id) => project_id,
            PlacementTarget::Task { project_id, .. } => project_id,
        };
        let root = database
            .connection()
            .query_row(
                "SELECT root_path FROM projects WHERE id = ?1",
                [project_id.as_str()],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|_| TurnPreflightError::PlacementInvalid)?
            .map(PathBuf::from)
            .ok_or(TurnPreflightError::PlacementInvalid)?;
        if !root.is_dir() {
            return Err(TurnPreflightError::PlacementInvalid);
        }
        Ok(Some(root))
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    use catalyst_desktop_core::application::turn_preflight::{
        PlacementContextResolver, TurnPreflightError,
    };
    use catalyst_desktop_core::domain::placements::ThreadId;
    use catalyst_desktop_core::infrastructure::sqlite::WorkspaceDatabase;
    use rusqlite::params;

    use super::SqlitePlacementContextResolver;
    use crate::infrastructure::sqlite::SharedDatabase;

    struct ResolverFixture {
        home: tempfile::TempDir,
        database: SharedDatabase,
    }

    impl ResolverFixture {
        fn new() -> Self {
            let home = tempfile::tempdir().unwrap();
            let database = WorkspaceDatabase::open(home.path().join("workspace.sqlite3")).unwrap();
            Self {
                home,
                database: Arc::new(Mutex::new(database)),
            }
        }

        fn insert_project(&self, id: &str) -> PathBuf {
            let root = self.home.path().join(id);
            std::fs::create_dir(&root).unwrap();
            self.insert_project_at(id, &root);
            root
        }

        fn insert_project_at(&self, id: &str, root: &std::path::Path) {
            self.database
                .lock()
                .unwrap()
                .connection()
                .execute(
                    "INSERT INTO projects(id, display_name, root_path, created_at, updated_at) \
                     VALUES (?1, ?1, ?2, 1, 1)",
                    params![id, root.to_string_lossy()],
                )
                .unwrap();
        }

        fn place(&self, thread_id: &str, project_id: &str, task_id: Option<&str>, revision: i64) {
            let database = self.database.lock().unwrap();
            if let Some(task_id) = task_id {
                database
                    .connection()
                    .execute(
                        "INSERT INTO tasks( \
                           id, project_id, parent_task_id, title, archived_at, created_at, updated_at \
                         ) VALUES (?1, ?2, NULL, ?1, NULL, 1, 1)",
                        params![task_id, project_id],
                    )
                    .unwrap();
            }
            database
                .connection()
                .execute(
                    "INSERT INTO thread_placements( \
                       thread_id, project_id, task_id, revision, updated_at \
                     ) VALUES (?1, ?2, ?3, ?4, 1)",
                    params![thread_id, project_id, task_id, revision],
                )
                .unwrap();
        }

        fn temporary(&self, thread_id: &str, revision: i64) {
            self.database
                .lock()
                .unwrap()
                .connection()
                .execute(
                    "INSERT INTO thread_placements( \
                       thread_id, project_id, task_id, revision, updated_at \
                     ) VALUES (?1, NULL, NULL, ?2, 1)",
                    params![thread_id, revision],
                )
                .unwrap();
        }

        fn place_with_missing_project(&self, thread_id: &str, project_id: &str, revision: i64) {
            let database = self.database.lock().unwrap();
            database
                .connection()
                .pragma_update(None, "foreign_keys", false)
                .unwrap();
            database
                .connection()
                .execute(
                    "INSERT INTO thread_placements( \
                       thread_id, project_id, task_id, revision, updated_at \
                     ) VALUES (?1, ?2, NULL, ?3, 1)",
                    params![thread_id, project_id, revision],
                )
                .unwrap();
            database
                .connection()
                .pragma_update(None, "foreign_keys", true)
                .unwrap();
        }

        fn try_resolve(
            &self,
            thread_id: &str,
            revision: i64,
        ) -> Result<Option<PathBuf>, TurnPreflightError> {
            SqlitePlacementContextResolver::new(Arc::clone(&self.database))
                .resolve(&ThreadId::new(thread_id), revision)
        }
    }

    #[test]
    fn project_and_task_placements_resolve_the_owning_project_root() {
        let fixture = ResolverFixture::new();
        let project = fixture.insert_project("project-1");
        fixture.place("root-thread", "project-1", None, 1);
        fixture.place("task-thread", "project-1", Some("task-1"), 1);

        assert_eq!(
            fixture.try_resolve("root-thread", 1),
            Ok(Some(project.clone()))
        );
        assert_eq!(fixture.try_resolve("task-thread", 1), Ok(Some(project)));
    }

    #[test]
    fn temporary_placement_keeps_the_native_thread_cwd() {
        let fixture = ResolverFixture::new();
        fixture.temporary("thread-1", 0);

        assert_eq!(fixture.try_resolve("thread-1", 0), Ok(None));
    }

    #[test]
    fn stale_missing_or_unavailable_project_context_is_rejected() {
        let fixture = ResolverFixture::new();
        fixture.place_with_missing_project("missing-thread", "missing", 2);
        let unavailable = fixture.home.path().join("unavailable");
        fixture.insert_project_at("unavailable", &unavailable);
        fixture.place("unavailable-thread", "unavailable", None, 1);

        assert_eq!(
            fixture.try_resolve("missing-thread", 1),
            Err(TurnPreflightError::PlacementInvalid),
        );
        assert_eq!(
            fixture.try_resolve("missing-thread", 2),
            Err(TurnPreflightError::PlacementInvalid),
        );
        assert_eq!(
            fixture.try_resolve("unavailable-thread", 1),
            Err(TurnPreflightError::PlacementInvalid),
        );
    }
}
