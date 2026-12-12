use crate::application::artifacts::artifact_application_service::ArtifactApplicationService;
use crate::application::artifacts::completed_output_capture::CompletedOutputCapture;
use crate::artifact_capture_extension::ArtifactCaptureExtension;
use crate::infrastructure::artifacts::completed_output_store::NativeCompletedOutputStore;
use crate::infrastructure::artifacts::workspace_artifact_repository::WorkspaceArtifactRepository;
use crate::infrastructure::sqlite::SharedDatabase;
use crate::rpc::artifact_controller::ArtifactController;
use std::path::PathBuf;
use std::sync::Arc;

pub(crate) fn build_artifact_capture(
    database: SharedDatabase,
    root: PathBuf,
) -> ArtifactCaptureExtension {
    ArtifactCaptureExtension::new(Arc::new(CompletedOutputCapture::new(Arc::new(
        NativeCompletedOutputStore::new(database, root),
    ))))
}

pub(crate) fn build_artifact_controller(
    database: SharedDatabase,
    root: PathBuf,
) -> ArtifactController {
    ArtifactController::new(ArtifactApplicationService::new(Arc::new(
        WorkspaceArtifactRepository::new(database, root),
    )))
}
