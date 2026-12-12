use serde::{Deserialize, Deserializer, Serialize, Serializer};
use std::path::{Component, Path};
use thiserror::Error;

const GENERATED_ID_BYTES: usize = 16;
const GENERATED_ID_LENGTH: usize = GENERATED_ID_BYTES * 2;
const MAX_TITLE_BYTES: usize = 256;

#[derive(Clone, Debug, Eq, Error, PartialEq)]
pub enum MeetingModelError {
    #[error("invalid meeting id")]
    InvalidId,
    #[error("meeting title is invalid")]
    InvalidTitle,
    #[error("at least one minute output is required")]
    EmptyGenerationSelection,
    #[error("secure random generation is unavailable")]
    RandomUnavailable,
    #[error("job goal is invalid")]
    InvalidJobGoal,
}

macro_rules! generated_id {
    ($name:ident) => {
        #[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
        pub struct $name(String);

        impl $name {
            pub fn generate() -> Result<Self, MeetingModelError> {
                let mut bytes = [0_u8; GENERATED_ID_BYTES];
                getrandom::fill(&mut bytes).map_err(|_| MeetingModelError::RandomUnavailable)?;
                let mut value = String::with_capacity(GENERATED_ID_LENGTH);
                for byte in bytes {
                    value.push(char::from_digit(u32::from(byte >> 4), 16).unwrap());
                    value.push(char::from_digit(u32::from(byte & 0x0f), 16).unwrap());
                }
                Ok(Self(value))
            }

            pub fn parse(value: &str) -> Result<Self, MeetingModelError> {
                valid_generated_id(value)
                    .then(|| Self(value.to_owned()))
                    .ok_or(MeetingModelError::InvalidId)
            }

            pub fn as_str(&self) -> &str {
                &self.0
            }
        }

        impl Serialize for $name {
            fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
            where
                S: Serializer,
            {
                serializer.serialize_str(self.as_str())
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
            where
                D: Deserializer<'de>,
            {
                let value = String::deserialize(deserializer)?;
                Self::parse(&value).map_err(serde::de::Error::custom)
            }
        }
    };
}

generated_id!(MeetingId);
generated_id!(SourceId);
generated_id!(SegmentId);
generated_id!(JobId);
generated_id!(VersionId);

fn valid_generated_id(value: &str) -> bool {
    value.len() == GENERATED_ID_LENGTH
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct MeetingTitle(String);

impl MeetingTitle {
    pub fn new(value: impl AsRef<str>) -> Result<Self, MeetingModelError> {
        let value = value.as_ref().trim();
        if value.is_empty() || value.len() > MAX_TITLE_BYTES || value.contains('\0') {
            return Err(MeetingModelError::InvalidTitle);
        }
        Ok(Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

macro_rules! wire_enum {
    ($name:ident { $($variant:ident),+ $(,)? }) => {
        #[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
        #[serde(rename_all = "camelCase")]
        pub enum $name {
            $($variant),+
        }
    };
}

wire_enum!(MeetingKind {
    Imported,
    OfflineLive,
    OnlineLive,
});
wire_enum!(MeetingLifecycle {
    Active,
    Interrupted,
    Ended,
    Trashed,
});
wire_enum!(LiveState {
    Starting,
    Recording,
    Paused,
    Finalizing,
    Interrupted,
    Completed,
});
wire_enum!(DraftTranscriptState {
    Pending,
    Running,
    Completed,
    Failed,
});
wire_enum!(SourceRole {
    SegmentMaterial,
    Supplement,
    LiveDraftTranscript,
});
wire_enum!(SourceMediaType {
    Audio,
    Transcript,
    Document,
});
wire_enum!(MinuteKind {
    Detailed,
    Brief,
    Redacted,
});
wire_enum!(JobKind {
    InitialMinutes,
    AiEdit,
});
wire_enum!(JobStage {
    HighQualityTranscript,
    Minutes,
});
wire_enum!(JobState {
    Running,
    WaitingForUser,
    Interrupted,
    Failed,
    Completed,
});
wire_enum!(JobTurnPurpose {
    TranscriptReconciliation,
    Minutes,
    AiEdit,
});

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceAssignment {
    pub source_id: SourceId,
    pub segment_id: Option<SegmentId>,
    pub role: SourceRole,
    pub media_type: SourceMediaType,
    pub sort_order: u32,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GenerationSelection {
    kinds: Vec<MinuteKind>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JobGoal {
    outputs: Vec<MinuteKind>,
    prompt: String,
    model_id: String,
    reasoning_effort: String,
    workspace_relative_path: String,
    source_version_id: Option<VersionId>,
}

impl JobGoal {
    pub fn new(
        outputs: Vec<MinuteKind>,
        prompt: impl Into<String>,
        model_id: impl Into<String>,
        reasoning_effort: impl Into<String>,
        workspace_relative_path: impl Into<String>,
        source_version_id: Option<VersionId>,
    ) -> Result<Self, MeetingModelError> {
        let value = Self {
            outputs,
            prompt: prompt.into(),
            model_id: model_id.into(),
            reasoning_effort: reasoning_effort.into(),
            workspace_relative_path: workspace_relative_path.into(),
            source_version_id,
        };
        if value.outputs.is_empty()
            || value.outputs.len() > 3
            || has_duplicates(&value.outputs)
            || value.prompt.len() > 65_536
            || !valid_identifier(&value.model_id, 160)
            || !valid_identifier(&value.reasoning_effort, 64)
            || !valid_relative_path(&value.workspace_relative_path)
        {
            return Err(MeetingModelError::InvalidJobGoal);
        }
        Ok(value)
    }

    pub fn model_id(&self) -> &str {
        &self.model_id
    }

    pub fn prompt(&self) -> &str {
        &self.prompt
    }

    pub fn outputs(&self) -> &[MinuteKind] {
        &self.outputs
    }

    pub fn reasoning_effort(&self) -> &str {
        &self.reasoning_effort
    }

    pub fn workspace_relative_path(&self) -> &str {
        &self.workspace_relative_path
    }

    pub fn source_version_id(&self) -> Option<&VersionId> {
        self.source_version_id.as_ref()
    }
}

fn has_duplicates(values: &[MinuteKind]) -> bool {
    values
        .iter()
        .enumerate()
        .any(|(index, value)| values[..index].contains(value))
}

fn valid_identifier(value: &str, maximum: usize) -> bool {
    !value.is_empty()
        && value.len() <= maximum
        && !value.contains('\0')
        && value.chars().all(|character| !character.is_control())
}

fn valid_relative_path(value: &str) -> bool {
    let path = Path::new(value);
    !value.is_empty()
        && !value.contains('\0')
        && !path.is_absolute()
        && path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

impl GenerationSelection {
    pub fn new(detailed: bool, brief: bool, redacted: bool) -> Result<Self, MeetingModelError> {
        let mut kinds = Vec::with_capacity(3);
        if detailed {
            kinds.push(MinuteKind::Detailed);
        }
        if brief {
            kinds.push(MinuteKind::Brief);
        }
        if redacted {
            kinds.push(MinuteKind::Redacted);
        }
        if kinds.is_empty() {
            return Err(MeetingModelError::EmptyGenerationSelection);
        }
        Ok(Self { kinds })
    }

    pub fn kinds(&self) -> &[MinuteKind] {
        &self.kinds
    }
}
