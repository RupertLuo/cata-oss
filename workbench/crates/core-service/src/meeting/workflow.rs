use catalyst_local_api::MeetingWorkflowResource;
use catalyst_meeting::{JobRecord, MeetingDetail};

use super::{PolicyFacts, evaluate_policy};

pub(super) fn project_workflow(
    detail: &MeetingDetail,
    latest_job: Option<&JobRecord>,
) -> MeetingWorkflowResource {
    evaluate_policy(&PolicyFacts::from_detail(detail, latest_job)).workflow
}
