use super::SharedDatabase;
use catalyst_desktop_core::application::ports::thread_skill_defaults_repository::*;
use catalyst_desktop_core::domain::{placements::ThreadId, skills::AtomicSkillRef};
use catalyst_desktop_core::infrastructure::sqlite::thread_skill_defaults_repository::SqliteThreadSkillDefaultsRepository;
pub(crate) struct SharedSkillDefaultsRepository(pub SharedDatabase);
impl ThreadSkillDefaultsRepository for SharedSkillDefaultsRepository {
    fn read(
        &self,
        thread_id: &ThreadId,
    ) -> Result<ThreadSkillDefaultsSnapshot, ThreadSkillDefaultsRepositoryError> {
        let database = self
            .0
            .lock()
            .map_err(|_| ThreadSkillDefaultsRepositoryError::Storage)?;
        SqliteThreadSkillDefaultsRepository::new(database.connection()).read(thread_id)
    }
    fn replace(
        &self,
        thread_id: &ThreadId,
        expected_revision: i64,
        skills: &[AtomicSkillRef],
        updated_at: i64,
    ) -> Result<ThreadSkillDefaultsSnapshot, ThreadSkillDefaultsRepositoryError> {
        let database = self
            .0
            .lock()
            .map_err(|_| ThreadSkillDefaultsRepositoryError::Storage)?;
        SqliteThreadSkillDefaultsRepository::new(database.connection()).replace(
            thread_id,
            expected_revision,
            skills,
            updated_at,
        )
    }
}
