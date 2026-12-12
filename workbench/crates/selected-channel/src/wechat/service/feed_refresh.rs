use std::collections::VecDeque;
use std::sync::Arc;

use sha2::{Digest, Sha256};
use tokio::task::JoinSet;

use super::{ServiceError, WechatService};
use crate::wechat::{
    AccountRefreshResult, FEED_MAX_CONCURRENCY, FeedError, FeedSyncOutcome, FeedSyncState,
    RefreshPhase, RefreshProgress, RefreshSummary, SearchCandidate, StoreError, WechatFeedSource,
    synchronize_feed,
};

const NORMAL_POLL_MS: i64 = 30 * 60 * 1_000;
const HOST_PAUSE_MS: i64 = 5 * 60 * 1_000;
const SOURCE_REPAIR_RETRY_MS: i64 = 60 * 1_000;
const MAX_RETRY_AFTER_MS: i64 = 6 * 60 * 60 * 1_000;
const HOST_FAILURE_LIMIT: usize = 4;

pub type RefreshObserver = Arc<dyn Fn(RefreshProgress) + Send + Sync>;

struct FeedJob {
    source: WechatFeedSource,
    state: FeedSyncState,
    local_head: Option<String>,
    repair_candidate: Option<SearchCandidate>,
}

struct CompletedJob {
    job: FeedJob,
    result: Result<FeedSyncOutcome, FeedError>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum FeedAdmission {
    Wait,
    FillAll,
    FillOne,
    PausePending,
}

#[derive(Default)]
struct HostFailureAdmission {
    consecutive: usize,
}

impl HostFailureAdmission {
    fn complete(&mut self, host_failed: bool, tasks_empty: bool) -> FeedAdmission {
        self.consecutive = if host_failed {
            self.consecutive.saturating_add(1)
        } else {
            0
        };
        if self.consecutive >= HOST_FAILURE_LIMIT {
            FeedAdmission::PausePending
        } else if self.consecutive == 0 {
            FeedAdmission::FillAll
        } else if tasks_empty {
            FeedAdmission::FillOne
        } else {
            FeedAdmission::Wait
        }
    }
}

impl WechatService {
    pub async fn refresh_articles(
        &self,
        product_account_id: &str,
    ) -> Result<RefreshSummary, ServiceError> {
        self.refresh_articles_with_observer(product_account_id, Arc::new(|_| {}))
            .await
    }

    pub async fn refresh_articles_with_observer(
        &self,
        product_account_id: &str,
        observer: RefreshObserver,
    ) -> Result<RefreshSummary, ServiceError> {
        self.refresh_articles_internal(product_account_id, observer, None, "manual")
            .await
    }

    pub async fn refresh_due_articles_with_observer(
        &self,
        product_account_id: &str,
        observer: RefreshObserver,
        now_ms: i64,
        device_seed: &str,
    ) -> Result<RefreshSummary, ServiceError> {
        if now_ms < 0 || device_seed.is_empty() || device_seed.len() > 256 {
            return Err(ServiceError::InvalidInput);
        }
        self.refresh_articles_internal(product_account_id, observer, Some(now_ms), device_seed)
            .await
    }

    pub fn has_due_article_refresh(
        &self,
        product_account_id: &str,
        now_ms: i64,
    ) -> Result<bool, ServiceError> {
        if now_ms < 0 {
            return Err(ServiceError::InvalidInput);
        }
        let mut store = self.store()?;
        let sources =
            store.refresh_feed_sources(product_account_id, self.server.hub_feed_origin())?;
        for source in sources {
            let state = store.feed_sync_state(product_account_id, &source.account_id)?;
            if state.next_due_at_ms.is_none_or(|due| due <= now_ms) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub fn try_acquire_poll_lease(
        &self,
        product_account_id: &str,
        holder: &str,
        now_ms: i64,
        expires_at_ms: i64,
    ) -> Result<bool, ServiceError> {
        Ok(self.store()?.try_acquire_poll_lease(
            product_account_id,
            holder,
            now_ms,
            expires_at_ms,
        )?)
    }

    pub fn release_poll_lease(
        &self,
        product_account_id: &str,
        holder: &str,
    ) -> Result<(), ServiceError> {
        Ok(self
            .store()?
            .release_poll_lease(product_account_id, holder)?)
    }

    async fn refresh_articles_internal(
        &self,
        product_account_id: &str,
        observer: RefreshObserver,
        due_at_ms: Option<i64>,
        device_seed: &str,
    ) -> Result<RefreshSummary, ServiceError> {
        let now_ms = due_at_ms.unwrap_or(super::super::store::current_time_ms()?);
        let jobs = self.feed_jobs(product_account_id, due_at_ms, now_ms)?;
        let account_total = jobs.len();
        let mut progress = RefreshProgress {
            phase: RefreshPhase::Feeds,
            completed: 0,
            total: account_total,
            account_succeeded: 0,
            account_failed: 0,
            article_discovered: 0,
        };
        observer(progress.clone());
        if jobs.is_empty() {
            progress.phase = RefreshPhase::Metadata;
            progress.total = 0;
            observer(progress);
            return Ok(empty_summary());
        }

        let mut pending = VecDeque::from(jobs);
        let mut tasks = JoinSet::new();
        fill_tasks(
            &mut tasks,
            &mut pending,
            &self.feed_client,
            now_ms,
            device_seed,
        );
        let mut results = Vec::with_capacity(account_total);
        let mut admission = HostFailureAdmission::default();

        while let Some(task) = tasks.join_next().await {
            let completed = task.map_err(|_| ServiceError::Unavailable)?;
            let host_failed = matches!(completed.result, Err(FeedError::HostUnavailable));
            let result = self
                .persist_feed_result(product_account_id, completed, now_ms, device_seed)
                .await?;
            update_progress(&mut progress, &result);
            observer(progress.clone());
            results.push(result);

            match admission.complete(host_failed, tasks.is_empty()) {
                FeedAdmission::PausePending => {
                    debug_assert!(tasks.is_empty());
                    while let Some(job) = pending.pop_front() {
                        let result = self.persist_host_pause(product_account_id, job, now_ms)?;
                        update_progress(&mut progress, &result);
                        observer(progress.clone());
                        results.push(result);
                    }
                    break;
                }
                FeedAdmission::FillAll => fill_tasks(
                    &mut tasks,
                    &mut pending,
                    &self.feed_client,
                    now_ms,
                    device_seed,
                ),
                FeedAdmission::FillOne => {
                    fill_one_task(
                        &mut tasks,
                        &mut pending,
                        &self.feed_client,
                        now_ms,
                        device_seed,
                    );
                }
                FeedAdmission::Wait => {}
            }
        }

        results.sort_by(|left, right| left.account_id.cmp(&right.account_id));
        observer(RefreshProgress {
            phase: RefreshPhase::Metadata,
            completed: 0,
            total: 0,
            account_succeeded: progress.account_succeeded,
            account_failed: progress.account_failed,
            article_discovered: progress.article_discovered,
        });
        Ok(RefreshSummary {
            account_total,
            account_succeeded: progress.account_succeeded,
            account_failed: progress.account_failed,
            article_discovered: progress.article_discovered,
            results,
        })
    }

    fn feed_jobs(
        &self,
        product_account_id: &str,
        due_at_ms: Option<i64>,
        now_ms: i64,
    ) -> Result<Vec<FeedJob>, ServiceError> {
        let mut store = self.store()?;
        store
            .refresh_feed_sources(product_account_id, self.server.hub_feed_origin())?
            .into_iter()
            .map(|source| {
                let state = store.feed_sync_state(product_account_id, &source.account_id)?;
                if due_at_ms.is_some() && state.next_due_at_ms.is_some_and(|due| due > now_ms) {
                    return Ok(None);
                }
                let repair_candidate =
                    store.feed_repair_candidate(product_account_id, &source.account_id)?;
                let local_head =
                    store.latest_article_url(product_account_id, &source.account_id)?;
                Ok(Some(FeedJob {
                    source,
                    state,
                    local_head,
                    repair_candidate,
                }))
            })
            .filter_map(|result: Result<Option<_>, StoreError>| result.transpose())
            .collect::<Result<Vec<_>, StoreError>>()
            .map_err(ServiceError::from)
    }

    async fn persist_feed_result(
        &self,
        product_account_id: &str,
        completed: CompletedJob,
        now_ms: i64,
        device_seed: &str,
    ) -> Result<AccountRefreshResult, ServiceError> {
        let account_id = completed.job.source.account_id.clone();
        match completed.result {
            Ok(FeedSyncOutcome::Updated(commit)) => {
                let discovered = self
                    .store()?
                    .save_feed_success(product_account_id, &commit)?;
                Ok(success_result(account_id, discovered))
            }
            Ok(FeedSyncOutcome::NotModified(http)) => {
                let next_due = now_ms
                    .saturating_add(
                        NORMAL_POLL_MS
                            .saturating_add(device_poll_jitter_ms(device_seed, &account_id)),
                    )
                    .max(http.cache_until_ms.unwrap_or(now_ms));
                self.store()?.save_feed_not_modified(
                    product_account_id,
                    &account_id,
                    &http,
                    next_due,
                )?;
                Ok(success_result(account_id, 0))
            }
            Err(error) => {
                let (code, delay_ms) = self
                    .failure_policy(product_account_id, &completed.job, error)
                    .await?;
                let occurred_at_ms = self.store()?.save_feed_failure(
                    product_account_id,
                    &account_id,
                    &code,
                    now_ms.saturating_add(delay_ms),
                )?;
                Ok(failure_result(account_id, code, occurred_at_ms))
            }
        }
    }

    async fn failure_policy(
        &self,
        product_account_id: &str,
        job: &FeedJob,
        error: FeedError,
    ) -> Result<(String, i64), ServiceError> {
        let backoff = feed_failure_backoff_ms(job.state.consecutive_errors);
        match error {
            FeedError::RetryAfter(delay_ms) => Ok((
                error.code().to_owned(),
                delay_ms.clamp(1_000, MAX_RETRY_AFTER_MS),
            )),
            FeedError::SourceMissing
                if job.repair_candidate.is_some()
                    && !matches!(
                        job.state.last_error.as_deref(),
                        Some(
                            "feed_source_repaired"
                                | "feed_source_repair_failed"
                                | "feed_source_missing_persistent"
                        )
                    ) =>
            {
                let repair_candidate = job.repair_candidate.as_ref().expect("guarded above");
                match self.server.ensure_source(repair_candidate).await {
                    Ok(source) => {
                        self.store()?
                            .merge_user_source(product_account_id, &source)?;
                        Ok(("feed_source_repaired".to_owned(), SOURCE_REPAIR_RETRY_MS))
                    }
                    Err(_) => Ok(("feed_source_repair_failed".to_owned(), backoff)),
                }
            }
            FeedError::SourceMissing => Ok(("feed_source_missing_persistent".to_owned(), backoff)),
            _ => Ok((error.code().to_owned(), backoff)),
        }
    }

    fn persist_host_pause(
        &self,
        product_account_id: &str,
        job: FeedJob,
        now_ms: i64,
    ) -> Result<AccountRefreshResult, ServiceError> {
        let account_id = job.source.account_id;
        let code = "feed_host_unavailable";
        let occurred_at_ms = self.store()?.save_feed_failure(
            product_account_id,
            &account_id,
            code,
            now_ms.saturating_add(HOST_PAUSE_MS),
        )?;
        Ok(failure_result(account_id, code.to_owned(), occurred_at_ms))
    }
}

fn fill_tasks(
    tasks: &mut JoinSet<CompletedJob>,
    pending: &mut VecDeque<FeedJob>,
    client: &reqwest::Client,
    now_ms: i64,
    device_seed: &str,
) {
    while tasks.len() < FEED_MAX_CONCURRENCY {
        if !fill_one_task(tasks, pending, client, now_ms, device_seed) {
            break;
        }
    }
}

fn fill_one_task(
    tasks: &mut JoinSet<CompletedJob>,
    pending: &mut VecDeque<FeedJob>,
    client: &reqwest::Client,
    now_ms: i64,
    device_seed: &str,
) -> bool {
    let Some(job) = pending.pop_front() else {
        return false;
    };
    let client = client.clone();
    let jitter_ms = device_poll_jitter_ms(device_seed, &job.source.account_id);
    tasks.spawn(async move {
        let result = synchronize_feed(
            &client,
            &job.source,
            &job.state,
            job.local_head.as_deref(),
            now_ms,
            jitter_ms,
        )
        .await;
        CompletedJob { job, result }
    });
    true
}

fn update_progress(progress: &mut RefreshProgress, result: &AccountRefreshResult) {
    progress.completed = progress.completed.saturating_add(1);
    if result.succeeded {
        progress.account_succeeded = progress.account_succeeded.saturating_add(1);
        progress.article_discovered = progress
            .article_discovered
            .saturating_add(result.article_discovered);
    } else {
        progress.account_failed = progress.account_failed.saturating_add(1);
    }
}

fn success_result(account_id: String, article_discovered: usize) -> AccountRefreshResult {
    AccountRefreshResult {
        account_id,
        succeeded: true,
        article_discovered,
        error_code: None,
        failure_occurred_at_ms: None,
    }
}

fn failure_result(account_id: String, code: String, occurred_at_ms: i64) -> AccountRefreshResult {
    AccountRefreshResult {
        account_id,
        succeeded: false,
        article_discovered: 0,
        error_code: Some(code),
        failure_occurred_at_ms: Some(occurred_at_ms),
    }
}

fn empty_summary() -> RefreshSummary {
    RefreshSummary {
        account_total: 0,
        account_succeeded: 0,
        account_failed: 0,
        article_discovered: 0,
        results: Vec::new(),
    }
}

pub fn device_poll_jitter_ms(device_seed: &str, account_id: &str) -> i64 {
    const SPAN: u64 = 120_001;
    let mut hasher = Sha256::new();
    hasher.update(device_seed.as_bytes());
    hasher.update([0]);
    hasher.update(account_id.as_bytes());
    let digest = hasher.finalize();
    let mut prefix = [0_u8; 8];
    prefix.copy_from_slice(&digest[..8]);
    i64::try_from(u64::from_be_bytes(prefix) % SPAN).unwrap_or(0)
}

pub fn feed_failure_backoff_ms(consecutive_errors: i64) -> i64 {
    const DELAYS: [i64; 7] = [
        300_000, 900_000, 1_800_000, 3_600_000, 7_200_000, 14_400_000, 21_600_000,
    ];
    let index = usize::try_from(consecutive_errors.max(0))
        .unwrap_or(usize::MAX)
        .min(DELAYS.len() - 1);
    DELAYS[index]
}

#[cfg(test)]
mod tests {
    use super::{FeedAdmission, HostFailureAdmission};

    #[test]
    fn four_logical_host_failures_pause_every_remaining_feed() {
        let mut admission = HostFailureAdmission::default();
        let mut active = 4_usize;
        let mut pending = 16_usize;
        let admitted = active;
        let mut paused = 0_usize;

        for completed in 1..=4 {
            active -= 1;
            let decision = admission.complete(true, active == 0);
            if completed < 4 {
                assert_eq!(decision, FeedAdmission::Wait);
            } else {
                assert_eq!(decision, FeedAdmission::PausePending);
                paused = pending;
                pending = 0;
            }
        }

        assert_eq!(admitted, 4);
        assert_eq!(paused, 16);
        assert_eq!(pending, 0);
    }

    #[test]
    fn successful_completion_resets_host_failure_admission() {
        let mut admission = HostFailureAdmission::default();
        assert_eq!(admission.complete(true, false), FeedAdmission::Wait);
        assert_eq!(admission.complete(false, false), FeedAdmission::FillAll);
        assert_eq!(admission.complete(true, true), FeedAdmission::FillOne);
    }
}
