use crate::application::turn_preflight::TurnInputSnapshot;

#[derive(Debug)]
pub enum TurnInputRepositoryError {
    Storage,
}

pub trait TurnInputRepository {
    fn list(&self, turn_ids: &[String])
    -> Result<Vec<TurnInputSnapshot>, TurnInputRepositoryError>;
}
