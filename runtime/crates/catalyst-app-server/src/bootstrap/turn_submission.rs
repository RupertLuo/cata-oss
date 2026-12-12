//! Concrete dependencies for the Turn application service; no request execution here.
use std::sync::Arc;

use crate::application::turns::{TurnSubmissionService, ports::TurnSubmissionPorts};
use crate::infrastructure::filesystem::local_attachment_normalizer::LocalAttachmentNormalizer;
use crate::infrastructure::skills::private_skill_preparation::PrivateSkillPreparation;
use crate::infrastructure::sqlite::SharedDatabase;
use crate::infrastructure::sqlite::placement_context_resolver::SqlitePlacementContextResolver;
use crate::infrastructure::sqlite::plugin_grant_repository::SharedPluginGrantRepository;
use crate::infrastructure::sqlite::run_metadata_store::SharedRunMetadataStore;
use catalyst_private_skills::PrivateSkillProvider;

pub(super) fn build_turn_submission_service(
    database: SharedDatabase,
    provider: Arc<PrivateSkillProvider>,
) -> TurnSubmissionService {
    TurnSubmissionService::new(TurnSubmissionPorts {
        placement: Arc::new(SqlitePlacementContextResolver::new(Arc::clone(&database))),
        runs: Arc::new(SharedRunMetadataStore::new(Arc::clone(&database))),
        grants: Arc::new(SharedPluginGrantRepository::new(Arc::clone(&database))),
        skills: Arc::new(PrivateSkillPreparation::new(database, provider)),
        attachments: Arc::new(LocalAttachmentNormalizer),
    })
}
