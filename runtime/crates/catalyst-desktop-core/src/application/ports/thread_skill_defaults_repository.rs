use crate::domain::placements::ThreadId;
use crate::domain::skills::AtomicSkillRef;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ThreadSkillDefaultsSnapshot {
    pub thread_id: ThreadId,
    pub revision: i64,
    pub skills: Vec<AtomicSkillRef>,
}

pub trait ThreadSkillDefaultsRepository {
    fn read(
        &self,
        thread_id: &ThreadId,
    ) -> Result<ThreadSkillDefaultsSnapshot, ThreadSkillDefaultsRepositoryError>;

    fn replace(
        &self,
        thread_id: &ThreadId,
        expected_revision: i64,
        skills: &[AtomicSkillRef],
        updated_at: i64,
    ) -> Result<ThreadSkillDefaultsSnapshot, ThreadSkillDefaultsRepositoryError>;
}

#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
pub enum ThreadSkillDefaultsRepositoryError {
    #[error("thread Skill defaults revision is stale; current revision is {current_revision}")]
    StaleRevision { current_revision: i64 },
    #[error("thread Skill defaults storage is unavailable")]
    Storage,
}
