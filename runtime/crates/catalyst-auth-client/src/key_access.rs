use catalyst_private_skills::PrivateSkillError;
use catalyst_private_skills::ReleaseIdentity;
use catalyst_private_skills::SkillDataKey;
use catalyst_private_skills::SkillKeyAccess;
use catalyst_private_skills::SkillKeyFuture;
use catalyst_private_skills::decode_data_key;

use crate::CatalystAuthClient;

impl SkillKeyAccess for CatalystAuthClient {
    fn data_key(&self, release: ReleaseIdentity) -> SkillKeyFuture<'_, SkillDataKey> {
        Box::pin(async move {
            let response = self
                .request_skill_key(&release)
                .await
                .map_err(|_| PrivateSkillError::ReleaseKey("product authorization unavailable"))?;
            decode_data_key(&response.data_key)
        })
    }
}
