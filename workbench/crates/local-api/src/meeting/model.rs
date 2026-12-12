use serde::{Deserialize, Serialize};

use crate::ReasoningEffortResource;

macro_rules! meeting_enum {
    ($name:ident { $($variant:ident),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
        #[serde(rename_all = "camelCase")]
        pub enum $name {
            $($variant),+
        }
    };
}

meeting_enum!(MeetingKindResource {
    Imported,
    OfflineLive,
    OnlineLive,
});
meeting_enum!(MeetingLifecycleResource {
    Active,
    Interrupted,
    Ended,
    Trashed,
});
meeting_enum!(MeetingSourceRoleResource {
    SegmentMaterial,
    Supplement,
    LiveDraftTranscript,
});
meeting_enum!(MeetingSourceMediaTypeResource {
    Audio,
    Transcript,
    Document,
});
meeting_enum!(MinuteKindResource {
    Detailed,
    Brief,
    Redacted,
});
meeting_enum!(MeetingJobKindResource {
    InitialMinutes,
    AiEdit,
});
meeting_enum!(MeetingJobStageResource {
    HighQualityTranscript,
    Minutes,
});
meeting_enum!(MeetingJobStateResource {
    Running,
    WaitingForUser,
    Stopped,
    Interrupted,
    Failed,
    Completed,
});
meeting_enum!(MeetingFileKindResource {
    Recording,
    Transcript,
    Minutes,
});
meeting_enum!(MeetingLiveStateResource {
    Starting,
    Recording,
    Paused,
    Finalizing,
    Interrupted,
    Completed,
});
meeting_enum!(MeetingDraftTranscriptStateResource {
    Pending,
    Running,
    Completed,
    Failed,
});
meeting_enum!(MeetingLiveAction {
    Pause,
    Resume,
    Stop,
});
meeting_enum!(MeetingLifecycleAction {
    Trash,
    Restore,
    Delete,
});
meeting_enum!(MeetingPrimaryStatusResource {
    RecordingStarting,
    Recording,
    RecordingPaused,
    RecordingInterrupted,
    Saving,
    SaveFailed,
    GeneratingTranscript,
    GeneratingMinutes,
    NeedsUser,
    GenerationStopped,
    GenerationFailed,
    NeedsSourceConfirmation,
    ReadyToGenerate,
    Generated,
    Trashed,
});
meeting_enum!(MeetingAllowedActionResource {
    Rename,
    PauseLive,
    ResumeLive,
    StopLive,
    RetryLiveSave,
    ConfirmSources,
    EditSources,
    GenerateMinutes,
    StopJob,
    ContinueJob,
    ReplyJob,
    AbandonJob,
    EditMinutes,
    Trash,
    Restore,
    Delete,
});

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingWorkflowResource {
    pub primary: MeetingPrimaryStatusResource,
    pub error_code: Option<String>,
    pub failure: Option<crate::FailureSnapshotResource>,
    pub allowed_actions: Vec<MeetingAllowedActionResource>,
    pub blocks_new_live: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingListQuery {
    #[serde(default)]
    pub query: String,
    #[serde(default)]
    pub trash: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingJobProjectionResource {
    pub job_id: String,
    pub stage: MeetingJobStageResource,
    pub state: MeetingJobStateResource,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSummaryResource {
    pub meeting_id: String,
    pub title: String,
    pub kind: MeetingKindResource,
    pub lifecycle: MeetingLifecycleResource,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub ended_at_ms: Option<i64>,
    pub source_count: u32,
    pub recording_count: u32,
    pub active_job: Option<MeetingJobProjectionResource>,
    pub workflow: MeetingWorkflowResource,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingListResource {
    pub data: Vec<MeetingSummaryResource>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingLiveTranscriptQuery {
    #[serde(default)]
    pub cursor: Option<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingLiveTranscriptSegmentResource {
    pub sequence: u64,
    pub start_ms: u64,
    pub end_ms: u64,
    pub speaker: Option<String>,
    pub text: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingLiveTranscriptPageResource {
    pub session_id: String,
    pub state: MeetingDraftTranscriptStateResource,
    pub data: Vec<MeetingLiveTranscriptSegmentResource>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSourceResource {
    pub source_id: String,
    pub segment_id: Option<String>,
    pub role: MeetingSourceRoleResource,
    pub media_type: MeetingSourceMediaTypeResource,
    pub original_name: String,
    pub byte_size: u64,
    pub sort_order: u32,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingSegmentResource {
    pub segment_id: String,
    pub sort_order: u32,
    pub source_ids: Vec<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingFileResource {
    pub file_id: String,
    pub kind: MeetingFileKindResource,
    pub name: String,
    pub mime_type: String,
    pub byte_size: u64,
    pub created_at_ms: i64,
    pub preview_path: Option<String>,
    pub export_path: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MinuteVersionResource {
    pub file_id: String,
    pub kind: MeetingFileKindResource,
    pub name: String,
    pub mime_type: String,
    pub byte_size: u64,
    pub created_at_ms: i64,
    pub preview_path: Option<String>,
    pub export_path: Option<String>,
    pub version_id: String,
    pub minute_kind: MinuteKindResource,
    pub modified_at_ms: i64,
    pub parent_version_id: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingJobResource {
    pub job_id: String,
    pub kind: MeetingJobKindResource,
    pub stage: MeetingJobStageResource,
    pub state: MeetingJobStateResource,
    pub model_id: String,
    pub reasoning_effort: ReasoningEffortResource,
    pub thread_id: Option<String>,
    pub turn_ids: Vec<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub error_code: Option<String>,
    pub failure: Option<crate::FailureSnapshotResource>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingDetailResource {
    pub meeting_id: String,
    pub title: String,
    pub kind: MeetingKindResource,
    pub lifecycle: MeetingLifecycleResource,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub sources_confirmed: bool,
    pub sources_frozen: bool,
    pub sources: Vec<MeetingSourceResource>,
    pub segments: Vec<MeetingSegmentResource>,
    pub transcript: Option<MeetingFileResource>,
    pub recordings: Vec<MeetingFileResource>,
    pub minute_versions: Vec<MinuteVersionResource>,
    pub active_job: Option<MeetingJobResource>,
    pub live: Option<MeetingLiveStatusResource>,
    pub workflow: MeetingWorkflowResource,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingLiveStatusResource {
    pub session_id: String,
    pub state: MeetingLiveStateResource,
    pub error_code: Option<String>,
    pub failure: Option<crate::FailureSnapshotResource>,
    pub retryable: bool,
    pub draft_transcript_state: MeetingDraftTranscriptStateResource,
    pub draft_transcript_error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingImportSourceRequest {
    pub path: String,
    #[serde(default)]
    pub original_name: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingImportRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub sources: Vec<MeetingImportSourceRequest>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingRenameRequest {
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingAddSourcesRequest {
    pub sources: Vec<MeetingImportSourceRequest>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingSourceAssignmentRequest {
    pub source_id: String,
    pub segment_id: Option<String>,
    pub role: MeetingSourceRoleResource,
    pub media_type: MeetingSourceMediaTypeResource,
    pub sort_order: u32,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingSourcesRequest {
    pub sources: Vec<MeetingSourceAssignmentRequest>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingLiveStartRequest {
    pub kind: MeetingKindResource,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingGenerateRequest {
    pub outputs: Vec<MinuteKindResource>,
    #[serde(default)]
    pub prompt: String,
    pub model_id: String,
    pub reasoning_effort: ReasoningEffortResource,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingEditRequest {
    pub prompt: String,
    pub model_id: String,
    pub reasoning_effort: ReasoningEffortResource,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MeetingJobReplyRequest {
    pub response: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MeetingCommand {
    Rename {
        meeting_id: String,
        request: MeetingRenameRequest,
    },
    AddSources {
        meeting_id: String,
        request: MeetingAddSourcesRequest,
    },
    RemoveSource {
        meeting_id: String,
        source_id: String,
    },
    ConfirmSources {
        meeting_id: String,
        request: MeetingSourcesRequest,
    },
    LiveStart {
        request: MeetingLiveStartRequest,
    },
    LiveControl {
        meeting_id: String,
        action: MeetingLiveAction,
    },
    LiveRetrySave {
        meeting_id: String,
    },
    Generate {
        meeting_id: String,
        request: MeetingGenerateRequest,
    },
    Continue {
        meeting_id: String,
        job_id: String,
    },
    StopJob {
        meeting_id: String,
        job_id: String,
    },
    ReplyJob {
        meeting_id: String,
        job_id: String,
        request: MeetingJobReplyRequest,
    },
    AbandonJob {
        meeting_id: String,
        job_id: String,
    },
    Edit {
        meeting_id: String,
        version_id: String,
        request: MeetingEditRequest,
    },
    Lifecycle {
        meeting_id: String,
        action: MeetingLifecycleAction,
    },
}
