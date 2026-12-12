use std::collections::HashSet;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::pacing::{PacingError, UpdatePacer};
use super::service::QccCompanySearchPort;
use super::update_execution::{BatchOutcome, now_ms, run_batch};
use super::{
    BrowserCommandGuard, CancellationCause, CompanyModule, ConfirmedCompany,
    FollowedCompaniesRuntime, FollowedCompaniesStore, QccOperationLease, ResumeError,
    UpdateStatusState, WaitDecision,
};
use tokio::sync::Notify;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct UpdateStatus {
    pub run_id: String,
    pub state: UpdateStatusState,
    pub total_companies: usize,
    pub completed_companies: usize,
    pub current_company_name: Option<String>,
    pub current_module: Option<CompanyModule>,
    pub stop_requested: bool,
    pub error_code: Option<UpdateErrorCode>,
    pub failure_occurred_at_ms: Option<i64>,
    pub started_at_ms: i64,
    pub finished_at_ms: Option<i64>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum UpdateErrorCode {
    UserCancelled,
    LoginRequired,
    HumanVerificationRequired,
    RateLimited,
    BrowserUnavailable,
    BrowserStateUnknown,
    CompanyIdentityMismatch,
    ModuleUnavailable,
    ModuleFailed,
    Storage,
    RuntimeUnavailable,
    TaskFailed,
    AppShutdown,
}

impl UpdateErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UserCancelled => "user_cancelled",
            Self::LoginRequired => "login_required",
            Self::HumanVerificationRequired => "human_verification_required",
            Self::RateLimited => "rate_limited",
            Self::BrowserUnavailable => "browser_unavailable",
            Self::BrowserStateUnknown => "browser_state_unknown",
            Self::CompanyIdentityMismatch => "company_identity_mismatch",
            Self::ModuleUnavailable => "module_unavailable",
            Self::ModuleFailed => "module_failed",
            Self::Storage => "storage_failed",
            Self::RuntimeUnavailable => "runtime_unavailable",
            Self::TaskFailed => "task_failed",
            Self::AppShutdown => "app_shutdown",
        }
    }
}

pub trait UpdateObserver: Send + Sync {
    fn publish(&self, status: UpdateStatus);
}

impl<F> UpdateObserver for F
where
    F: Fn(UpdateStatus) + Send + Sync,
{
    fn publish(&self, status: UpdateStatus) {
        self(status);
    }
}

#[derive(Clone)]
pub struct CancellationFlag {
    command_guard: BrowserCommandGuard,
    cancelled_notify: Arc<Notify>,
    cause: Arc<Mutex<Option<CancellationCause>>>,
}

impl Default for CancellationFlag {
    fn default() -> Self {
        Self {
            command_guard: BrowserCommandGuard::default(),
            cancelled_notify: Arc::new(Notify::new()),
            cause: Arc::new(Mutex::new(None)),
        }
    }
}

impl CancellationFlag {
    pub fn cancel(&self) {
        self.cancel_with_cause(CancellationCause::UserStop);
    }

    pub(crate) fn cancel_with_cause(&self, cause: CancellationCause) {
        let mut stored = self.cause.lock().unwrap_or_else(|error| error.into_inner());
        if stored.is_some() {
            return;
        }
        *stored = Some(cause);
        self.command_guard.cancel();
        drop(stored);
        self.cancelled_notify.notify_waiters();
    }

    pub fn cancelled(&self) -> bool {
        self.command_guard.cancelled()
    }

    pub(crate) fn command_guard(&self) -> BrowserCommandGuard {
        self.command_guard.clone()
    }

    pub(crate) fn cause(&self) -> Option<CancellationCause> {
        *self.cause.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(crate) async fn wait_cancelled(&self) -> CancellationCause {
        loop {
            let notified = self.cancelled_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if let Some(cause) = self.cause() {
                return cause;
            }
            notified.await;
        }
    }

    pub(crate) async fn wait_or_cancel(&self, duration: Duration) -> Result<(), PacingError> {
        let notified = self.cancelled_notify.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if self.cancelled() {
            return Err(PacingError::Cancelled);
        }
        tokio::select! {
            () = tokio::time::sleep(duration) => Ok(()),
            () = &mut notified => Err(PacingError::Cancelled),
        }
    }
}

#[derive(Clone)]
pub(crate) struct UpdateCoordinator {
    inner: Arc<Mutex<CoordinatorState>>,
    observer: Arc<dyn UpdateObserver>,
    worker_exited: Arc<Notify>,
    resume_notify: Arc<Notify>,
}

impl UpdateCoordinator {
    pub(crate) fn new(observer: Arc<dyn UpdateObserver>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(CoordinatorState::default())),
            observer,
            worker_exited: Arc::new(Notify::new()),
            resume_notify: Arc::new(Notify::new()),
        }
    }

    pub(crate) fn begin(&self, status: UpdateStatus, cancellation: CancellationFlag) {
        let mut state = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        state.active_workers.insert(status.run_id.clone());
        state.current_run_id = Some(status.run_id.clone());
        state.status = Some(status.clone());
        state.cancellation = Some(cancellation);
        drop(state);
        self.publish(status);
    }

    pub(crate) fn snapshot(&self) -> Option<UpdateStatus> {
        self.inner.lock().ok()?.status.clone()
    }

    pub(crate) fn request_stop(&self) -> Option<UpdateStatus> {
        let status = {
            let mut state = self.inner.lock().ok()?;
            let cancellation = state.cancellation.clone()?;
            let status = state.status.as_mut()?;
            if !matches!(
                status.state,
                UpdateStatusState::Running | UpdateStatusState::WaitingForUser
            ) {
                return None;
            }
            cancellation.cancel_with_cause(CancellationCause::UserStop);
            status.stop_requested = true;
            status.clone()
        };
        self.publish(status.clone());
        Some(status)
    }

    pub(crate) fn request_shutdown(&self) -> Option<UpdateStatus> {
        let status = {
            let mut state = self.inner.lock().ok()?;
            let cancellation = state.cancellation.clone()?;
            let status = state.status.as_mut()?;
            if !matches!(
                status.state,
                UpdateStatusState::Running | UpdateStatusState::WaitingForUser
            ) {
                return None;
            }
            cancellation.cancel_with_cause(CancellationCause::Shutdown);
            status.stop_requested = true;
            status.clone()
        };
        self.publish(status.clone());
        Some(status)
    }

    pub(crate) async fn wait_for_user_action(
        &self,
        run_id: &str,
        error: UpdateErrorCode,
        occurred_at_ms: i64,
    ) -> WaitDecision {
        let (generation, cancellation, status) = {
            let mut state = self.inner.lock().unwrap_or_else(|error| error.into_inner());
            if state.current_run_id.as_deref() != Some(run_id) {
                return WaitDecision::Cancel(CancellationCause::Shutdown);
            }
            state.resume_checking = false;
            let generation = state.resume_generation;
            let cancellation = state
                .cancellation
                .clone()
                .expect("active update has cancellation");
            let Some(status) = state.status.as_mut() else {
                return WaitDecision::Cancel(CancellationCause::Shutdown);
            };
            status.state = UpdateStatusState::WaitingForUser;
            status.error_code = Some(error);
            status.failure_occurred_at_ms = Some(occurred_at_ms);
            (generation, cancellation, status.clone())
        };
        self.publish(status);
        loop {
            let resumed = self.resume_notify.notified();
            tokio::pin!(resumed);
            resumed.as_mut().enable();
            if cancellation.cause().is_some() {
                return WaitDecision::Cancel(cancellation.cause().unwrap());
            }
            if self
                .inner
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .resume_generation
                > generation
            {
                return WaitDecision::Resume;
            }
            tokio::select! {
                () = &mut resumed => {}
                cause = cancellation.wait_cancelled() => return WaitDecision::Cancel(cause),
            }
        }
    }

    pub(crate) fn begin_resume_check(&self, run_id: &str) -> Result<(), ResumeError> {
        let mut state = self.inner.lock().map_err(|_| ResumeError::Unavailable)?;
        if state.current_run_id.as_deref() != Some(run_id) {
            return Err(ResumeError::StaleRun);
        }
        if state
            .status
            .as_ref()
            .is_none_or(|status| status.state != UpdateStatusState::WaitingForUser)
        {
            return Err(ResumeError::NotWaiting);
        }
        if state.resume_checking {
            return Err(ResumeError::CheckInFlight);
        }
        state.resume_checking = true;
        Ok(())
    }

    pub(crate) fn keep_waiting(
        &self,
        run_id: &str,
        error: UpdateErrorCode,
        occurred_at_ms: i64,
    ) -> Result<UpdateStatus, ResumeError> {
        let status = {
            let mut state = self.inner.lock().map_err(|_| ResumeError::Unavailable)?;
            validate_waiting_resume(&state, run_id)?;
            state.resume_checking = false;
            let status = state.status.as_mut().ok_or(ResumeError::Unavailable)?;
            status.error_code = Some(error);
            status.failure_occurred_at_ms = Some(occurred_at_ms);
            status.clone()
        };
        self.publish(status.clone());
        Ok(status)
    }

    pub(crate) fn resume(&self, run_id: &str) -> Result<UpdateStatus, ResumeError> {
        let status = {
            let mut state = self.inner.lock().map_err(|_| ResumeError::Unavailable)?;
            validate_waiting_resume(&state, run_id)?;
            state.resume_checking = false;
            state.resume_generation = state.resume_generation.wrapping_add(1);
            let status = state.status.as_mut().ok_or(ResumeError::Unavailable)?;
            status.state = UpdateStatusState::Running;
            status.error_code = None;
            status.failure_occurred_at_ms = None;
            status.clone()
        };
        self.publish(status.clone());
        self.resume_notify.notify_waiters();
        Ok(status)
    }

    pub(crate) fn finish_resume_check(&self, run_id: &str) -> Result<(), ResumeError> {
        let mut state = self.inner.lock().map_err(|_| ResumeError::Unavailable)?;
        if state.current_run_id.as_deref() != Some(run_id) {
            return Err(ResumeError::StaleRun);
        }
        state.resume_checking = false;
        Ok(())
    }

    pub(crate) fn command_guard(&self, run_id: &str) -> Result<BrowserCommandGuard, ResumeError> {
        let state = self.inner.lock().map_err(|_| ResumeError::Unavailable)?;
        if state.current_run_id.as_deref() != Some(run_id) {
            return Err(ResumeError::StaleRun);
        }
        if state
            .status
            .as_ref()
            .is_none_or(|status| status.state != UpdateStatusState::WaitingForUser)
        {
            return Err(ResumeError::NotWaiting);
        }
        Ok(state
            .cancellation
            .as_ref()
            .ok_or(ResumeError::Unavailable)?
            .command_guard())
    }

    pub(crate) fn progress(
        &self,
        completed_companies: usize,
        company_name: Option<String>,
        module: Option<CompanyModule>,
    ) {
        let status = {
            let Ok(mut state) = self.inner.lock() else {
                return;
            };
            let Some(status) = state.status.as_mut() else {
                return;
            };
            status.completed_companies = completed_companies;
            status.current_company_name = company_name;
            status.current_module = module;
            status.clone()
        };
        self.publish(status);
    }

    fn finish(&self, run_id: &str, outcome: BatchOutcome, finished_at_ms: i64) {
        let status = {
            let mut state = self.inner.lock().unwrap_or_else(|error| error.into_inner());
            if state.current_run_id.as_deref() != Some(run_id) {
                return;
            }
            let snapshot = {
                let status = state.status.get_or_insert_with(|| UpdateStatus {
                    run_id: String::new(),
                    state: outcome.state.into(),
                    total_companies: 0,
                    completed_companies: outcome.completed_companies,
                    current_company_name: None,
                    current_module: None,
                    stop_requested: false,
                    error_code: outcome.error_code,
                    failure_occurred_at_ms: outcome.error_code.map(|_| finished_at_ms),
                    started_at_ms: finished_at_ms,
                    finished_at_ms: Some(finished_at_ms),
                });
                status.state = outcome.state.into();
                status.completed_companies = outcome.completed_companies;
                status.current_company_name = None;
                status.current_module = None;
                status.error_code = outcome.error_code;
                status.failure_occurred_at_ms = outcome.error_code.map(|_| finished_at_ms);
                status.finished_at_ms = Some(finished_at_ms);
                status.clone()
            };
            state.cancellation = None;
            snapshot
        };
        self.publish(status);
    }

    fn mark_worker_exited(&self, run_id: &str) {
        let removed = self
            .inner
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .active_workers
            .remove(run_id);
        if removed {
            self.worker_exited.notify_waiters();
        }
    }

    pub(crate) async fn wait_for_idle(&self) {
        loop {
            let notified = self.worker_exited.notified();
            if self
                .inner
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .active_workers
                .is_empty()
            {
                return;
            }
            notified.await;
        }
    }

    fn publish(&self, status: UpdateStatus) {
        let observer = Arc::clone(&self.observer);
        let _ = catch_unwind(AssertUnwindSafe(move || observer.publish(status)));
    }
}

#[derive(Default)]
struct CoordinatorState {
    status: Option<UpdateStatus>,
    cancellation: Option<CancellationFlag>,
    current_run_id: Option<String>,
    active_workers: HashSet<String>,
    resume_generation: u64,
    resume_checking: bool,
}

fn validate_waiting_resume(state: &CoordinatorState, run_id: &str) -> Result<(), ResumeError> {
    if state.current_run_id.as_deref() != Some(run_id) {
        return Err(ResumeError::StaleRun);
    }
    if state
        .status
        .as_ref()
        .is_none_or(|status| status.state != UpdateStatusState::WaitingForUser)
    {
        return Err(ResumeError::NotWaiting);
    }
    if !state.resume_checking {
        return Err(ResumeError::NotWaiting);
    }
    Ok(())
}

#[derive(Clone)]
pub(crate) struct BatchContext {
    pub store: Arc<Mutex<FollowedCompaniesStore>>,
    pub qcc: Arc<dyn QccCompanySearchPort>,
    pub runtime: Arc<dyn FollowedCompaniesRuntime>,
    pub pacer: Arc<dyn UpdatePacer>,
    pub first_qcc_action: Arc<std::sync::atomic::AtomicBool>,
    pub coordinator: UpdateCoordinator,
    pub cancellation: CancellationFlag,
    pub run_id: String,
    pub companies: Vec<ConfirmedCompany>,
    pub started_at_ms: i64,
}

pub(crate) fn spawn_update(context: BatchContext, lease: QccOperationLease) {
    tokio::spawn(async move {
        let worker_context = context.clone();
        let worker = tokio::spawn(async move { run_batch(worker_context).await });
        let mut outcome = match worker.await {
            Ok(outcome) => outcome,
            Err(_) => BatchOutcome::failed(
                context
                    .coordinator
                    .snapshot()
                    .map_or(0, |status| status.completed_companies),
                UpdateErrorCode::TaskFailed,
            ),
        };
        let finished_at_ms = match now_ms(&context) {
            Ok(finished_at_ms) => finished_at_ms,
            Err(_) => {
                outcome = BatchOutcome::failed(
                    context
                        .coordinator
                        .snapshot()
                        .map_or(outcome.completed_companies, |status| {
                            status.completed_companies
                        }),
                    UpdateErrorCode::RuntimeUnavailable,
                );
                context.started_at_ms
            }
        };
        let persisted = context.store.lock().map_err(|_| ()).and_then(|mut store| {
            store
                .finish_update_run(
                    &context.run_id,
                    outcome.state,
                    outcome.error_code.map(UpdateErrorCode::as_str),
                    finished_at_ms,
                )
                .map_err(|_| ())
        });
        let final_outcome = if persisted.is_ok() {
            outcome
        } else {
            BatchOutcome::failed(outcome.completed_companies, UpdateErrorCode::Storage)
        };
        context
            .coordinator
            .finish(&context.run_id, final_outcome, finished_at_ms);
        drop(lease);
        context.coordinator.mark_worker_exited(&context.run_id);
    });
}
