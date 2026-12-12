#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub enum CompanyModule {
    Overview,
    Registration,
    RiskOverview,
    ActualController,
    PeerAnalysis,
    Shareholders,
    KeyPersonnel,
    OutwardInvestments,
    ControlledCompanies,
    ChangeRecords,
    Branches,
}

impl CompanyModule {
    pub const ALL: [Self; 11] = [
        Self::Overview,
        Self::Registration,
        Self::RiskOverview,
        Self::ActualController,
        Self::PeerAnalysis,
        Self::Shareholders,
        Self::KeyPersonnel,
        Self::OutwardInvestments,
        Self::ControlledCompanies,
        Self::ChangeRecords,
        Self::Branches,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Overview => "overview",
            Self::Registration => "registration",
            Self::RiskOverview => "risk_overview",
            Self::ActualController => "actual_controller",
            Self::PeerAnalysis => "peer_analysis",
            Self::Shareholders => "shareholders",
            Self::KeyPersonnel => "key_personnel",
            Self::OutwardInvestments => "outward_investments",
            Self::ControlledCompanies => "controlled_companies",
            Self::ChangeRecords => "change_records",
            Self::Branches => "branches",
        }
    }

    pub const fn is_table(self) -> bool {
        matches!(
            self,
            Self::Shareholders
                | Self::KeyPersonnel
                | Self::OutwardInvestments
                | Self::ControlledCompanies
                | Self::ChangeRecords
                | Self::Branches
        )
    }

    pub(crate) fn from_storage(value: &str) -> Option<Self> {
        match value {
            "overview" => Some(Self::Overview),
            "registration" => Some(Self::Registration),
            "risk_overview" => Some(Self::RiskOverview),
            "actual_controller" => Some(Self::ActualController),
            "peer_analysis" => Some(Self::PeerAnalysis),
            "shareholders" => Some(Self::Shareholders),
            "key_personnel" => Some(Self::KeyPersonnel),
            "outward_investments" => Some(Self::OutwardInvestments),
            "controlled_companies" => Some(Self::ControlledCompanies),
            "change_records" => Some(Self::ChangeRecords),
            "branches" => Some(Self::Branches),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ModuleResultKind {
    Ready,
    Empty,
    Unavailable,
    Failed,
}

impl ModuleResultKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Ready => "ready",
            Self::Empty => "empty",
            Self::Unavailable => "unavailable",
            Self::Failed => "failed",
        }
    }

    pub(crate) fn from_storage(value: &str) -> Option<Self> {
        match value {
            "ready" => Some(Self::Ready),
            "empty" => Some(Self::Empty),
            "unavailable" => Some(Self::Unavailable),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ModuleRunState {
    Pending,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Interrupted,
}

impl ModuleRunState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Interrupted => "interrupted",
        }
    }

    pub(crate) fn from_storage(value: &str) -> Option<Self> {
        match value {
            "pending" => Some(Self::Pending),
            "running" => Some(Self::Running),
            "succeeded" => Some(Self::Succeeded),
            "failed" => Some(Self::Failed),
            "cancelled" => Some(Self::Cancelled),
            "interrupted" => Some(Self::Interrupted),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum UpdateRunState {
    Running,
    Succeeded,
    Partial,
    Failed,
    Cancelled,
    Interrupted,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum UpdateStatusState {
    Running,
    WaitingForUser,
    Succeeded,
    Partial,
    Failed,
    Cancelled,
    Interrupted,
}

impl From<UpdateRunState> for UpdateStatusState {
    fn from(value: UpdateRunState) -> Self {
        match value {
            UpdateRunState::Running => Self::Running,
            UpdateRunState::Succeeded => Self::Succeeded,
            UpdateRunState::Partial => Self::Partial,
            UpdateRunState::Failed => Self::Failed,
            UpdateRunState::Cancelled => Self::Cancelled,
            UpdateRunState::Interrupted => Self::Interrupted,
        }
    }
}

impl PartialEq<UpdateRunState> for UpdateStatusState {
    fn eq(&self, other: &UpdateRunState) -> bool {
        *self == Self::from(*other)
    }
}

impl PartialEq<UpdateStatusState> for UpdateRunState {
    fn eq(&self, other: &UpdateStatusState) -> bool {
        UpdateStatusState::from(*self) == *other
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CancellationCause {
    UserStop,
    Shutdown,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum WaitDecision {
    Resume,
    Cancel(CancellationCause),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ResumeError {
    StaleRun,
    NotWaiting,
    CheckInFlight,
    Unavailable,
}

impl UpdateRunState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Succeeded => "succeeded",
            Self::Partial => "partial",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Interrupted => "interrupted",
        }
    }

    pub(crate) fn from_storage(value: &str) -> Option<Self> {
        match value {
            "running" => Some(Self::Running),
            "succeeded" => Some(Self::Succeeded),
            "partial" => Some(Self::Partial),
            "failed" => Some(Self::Failed),
            "cancelled" => Some(Self::Cancelled),
            "interrupted" => Some(Self::Interrupted),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ChangeKind {
    Added,
    Removed,
    Changed,
    Decreased,
}

impl ChangeKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Added => "added",
            Self::Removed => "removed",
            Self::Changed => "changed",
            Self::Decreased => "decreased",
        }
    }

    pub(crate) fn from_storage(value: &str) -> Option<Self> {
        match value {
            "added" => Some(Self::Added),
            "removed" => Some(Self::Removed),
            "changed" => Some(Self::Changed),
            "decreased" => Some(Self::Decreased),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EventSeverity {
    Normal,
    Attention,
}

impl EventSeverity {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Attention => "attention",
        }
    }

    pub(crate) fn from_storage(value: &str) -> Option<Self> {
        match value {
            "normal" => Some(Self::Normal),
            "attention" => Some(Self::Attention),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ConfirmedCompany {
    pub unified_social_credit_code: String,
    pub name: String,
    pub qcc_key_no: String,
    pub status: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct StructuredField {
    pub key: String,
    pub label: String,
    pub value: String,
}

#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct ModuleRow {
    pub row_id: String,
    pub fields: Vec<StructuredField>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FollowedCompany {
    pub unified_social_credit_code: String,
    pub name: String,
    pub status: Option<String>,
    pub followed: bool,
    pub followed_at_ms: i64,
    pub unfollowed_at_ms: Option<i64>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FollowedCompaniesOverview {
    pub followed_company_count: usize,
    pub latest_run_event_count: usize,
    pub attention_event_count: usize,
    pub needs_attention_company_count: usize,
    pub last_update_at_ms: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StoredFailureSnapshot {
    pub version: u8,
    pub code: String,
    pub occurred_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompanyModuleDetail {
    pub module: CompanyModule,
    pub result_kind: Option<ModuleResultKind>,
    pub last_success_at_ms: Option<i64>,
    pub latest_run_state: Option<ModuleRunState>,
    pub latest_run_result_kind: Option<ModuleResultKind>,
    pub latest_run_finished_at_ms: Option<i64>,
    pub latest_run_error_code: Option<String>,
    pub latest_run_failure: Option<StoredFailureSnapshot>,
    pub direct_rows: Vec<ModuleRow>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FollowedCompanyDetail {
    pub company: FollowedCompany,
    pub latest_update_state: Option<UpdateRunState>,
    pub latest_update_error_code: Option<String>,
    pub latest_update_finished_at_ms: Option<i64>,
    pub latest_update_failure: Option<StoredFailureSnapshot>,
    pub modules: Vec<CompanyModuleDetail>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CompanyEvent {
    pub event_id: String,
    pub run_id: String,
    pub unified_social_credit_code: String,
    pub module: CompanyModule,
    pub schema_version: i64,
    pub severity: EventSeverity,
    pub change_kind: ChangeKind,
    pub row_id: Option<String>,
    pub field_key: String,
    pub field_label: String,
    pub before: Option<serde_json::Value>,
    pub after: Option<serde_json::Value>,
    pub discovered_at_ms: i64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Page<T> {
    pub data: Vec<T>,
    pub next_offset: Option<usize>,
    pub total: usize,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PageQuery {
    pub offset: usize,
    pub limit: usize,
}

impl Default for PageQuery {
    fn default() -> Self {
        Self {
            offset: 0,
            limit: 50,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CompanyQuery {
    pub followed: Option<bool>,
    pub offset: usize,
    pub limit: usize,
}

impl Default for CompanyQuery {
    fn default() -> Self {
        Self {
            followed: Some(true),
            offset: 0,
            limit: 50,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventQuery {
    pub unified_social_credit_code: Option<String>,
    pub module: Option<CompanyModule>,
    pub offset: usize,
    pub limit: usize,
}

impl Default for EventQuery {
    fn default() -> Self {
        Self {
            unified_social_credit_code: None,
            module: None,
            offset: 0,
            limit: 50,
        }
    }
}
