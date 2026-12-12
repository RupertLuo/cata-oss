use std::collections::{BTreeMap, VecDeque};
use std::future::Future;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};

use catalyst_projections::ThreadView;
use sha2::{Digest, Sha256};
use tokio::sync::{Notify, watch};

mod reconciliation;

pub(crate) use reconciliation::merge_cached_projection;

const DEFAULT_MAX_RETAINED_COUNT: usize = 128;
const DEFAULT_MAX_ENTRY_BYTES: usize = 128 * 1024 * 1024;
const DEFAULT_MAX_RETAINED_BYTES: usize = 256 * 1024 * 1024;

#[derive(Clone, Copy)]
struct ProjectionCacheConfig {
    max_retained_count: usize,
    max_entry_bytes: usize,
    max_retained_bytes: usize,
}

impl Default for ProjectionCacheConfig {
    fn default() -> Self {
        Self {
            max_retained_count: DEFAULT_MAX_RETAINED_COUNT,
            max_entry_bytes: DEFAULT_MAX_ENTRY_BYTES,
            max_retained_bytes: DEFAULT_MAX_RETAINED_BYTES,
        }
    }
}

#[derive(Clone)]
pub(crate) struct ProjectionCache {
    root: PathBuf,
    config: ProjectionCacheConfig,
    writer: Arc<ProjectionCacheWriter>,
    io: Arc<dyn ProjectionCacheIo>,
}

struct ProjectionCacheWriter {
    state: Arc<Mutex<WriterState>>,
    wake: Arc<Notify>,
    done: watch::Sender<bool>,
    task: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

struct WriterState {
    admission_open: bool,
    next_generation: u64,
    retained_thread_count: usize,
    retained_bytes: usize,
    in_flight: Option<CacheWork>,
    pending: BTreeMap<String, CacheWork>,
    ready_threads: VecDeque<String>,
    invalidations: VecDeque<CacheInvalidation>,
    thread_generations: BTreeMap<String, ThreadGeneration>,
}

#[derive(Clone, Copy)]
struct ThreadGeneration {
    generation: u64,
    disk_eligible: bool,
    active_disk_reads: usize,
    invalidation_settled: bool,
}

struct CacheInvalidation {
    thread_id: String,
    generation: u64,
}

enum CacheTask {
    Persist(CacheWork),
    Invalidate(CacheInvalidation),
}

struct CacheWork {
    thread_id: String,
    generation: u64,
    bytes: Arc<[u8]>,
}

struct BoundedBytes {
    bytes: Vec<u8>,
    limit: usize,
}

impl Write for BoundedBytes {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if bytes.len() > self.limit.saturating_sub(self.bytes.len()) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "projection cache entry exceeds byte budget",
            ));
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

trait ProjectionCacheIo: Send + Sync {
    fn persist(
        &self,
        root: PathBuf,
        thread_id: String,
        bytes: Arc<[u8]>,
    ) -> Pin<Box<dyn Future<Output = std::io::Result<()>> + Send>>;

    fn load(
        &self,
        path: PathBuf,
    ) -> Pin<Box<dyn Future<Output = std::io::Result<Vec<u8>>> + Send>> {
        Box::pin(tokio::fs::read(path))
    }

    fn remove(&self, path: PathBuf) -> Pin<Box<dyn Future<Output = std::io::Result<()>> + Send>> {
        Box::pin(async move {
            match tokio::fs::remove_file(path).await {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(error) => Err(error),
            }
        })
    }
}

struct FsProjectionCacheIo;

impl ProjectionCacheIo for FsProjectionCacheIo {
    fn persist(
        &self,
        root: PathBuf,
        thread_id: String,
        bytes: Arc<[u8]>,
    ) -> Pin<Box<dyn Future<Output = std::io::Result<()>> + Send>> {
        Box::pin(persist_thread(root, thread_id, bytes))
    }
}

impl ProjectionCache {
    pub(crate) fn new(root: PathBuf) -> Self {
        Self::new_with_config_and_io(
            root,
            ProjectionCacheConfig::default(),
            Arc::new(FsProjectionCacheIo),
        )
    }

    fn new_with_config_and_io(
        root: PathBuf,
        config: ProjectionCacheConfig,
        io: Arc<dyn ProjectionCacheIo>,
    ) -> Self {
        let root = long_path_safe_root(root);
        let state = Arc::new(Mutex::new(WriterState {
            admission_open: true,
            next_generation: 0,
            retained_thread_count: 0,
            retained_bytes: 0,
            in_flight: None,
            pending: BTreeMap::new(),
            ready_threads: VecDeque::new(),
            invalidations: VecDeque::new(),
            thread_generations: BTreeMap::new(),
        }));
        let wake = Arc::new(Notify::new());
        let (done, _) = watch::channel(false);
        let worker_root = root.clone();
        let worker_state = Arc::clone(&state);
        let worker_wake = Arc::clone(&wake);
        let worker_done = done.clone();
        let worker_io = Arc::clone(&io);
        let task = tokio::spawn(async move {
            persistence_worker(
                worker_root,
                worker_state,
                worker_wake,
                worker_done,
                worker_io,
            )
            .await;
        });
        Self {
            root,
            config,
            io,
            writer: Arc::new(ProjectionCacheWriter {
                state,
                wake,
                done,
                task: Mutex::new(Some(task)),
            }),
        }
    }

    pub(crate) fn store(&self, thread: ThreadView) -> bool {
        if thread.ephemeral {
            return false;
        }
        let thread_id = thread.id.clone();
        let Some(bytes) = serialize_thread_bounded(&thread, self.config.max_entry_bytes) else {
            invalidate_rejected_latest(&self.writer.state, &self.root, &thread_id);
            return false;
        };
        let bytes: Arc<[u8]> = bytes.into();
        let candidate_bytes = bytes.len();
        let accepted = {
            let mut state = mutex_lock(&self.writer.state);
            if !state.admission_open {
                return false;
            }
            let replaced_bytes = state
                .pending
                .get(&thread_id)
                .map_or(0, |pending| pending.bytes.len());
            let had_pending = state.pending.contains_key(&thread_id);
            let owns_thread = had_pending
                || state
                    .in_flight
                    .as_ref()
                    .is_some_and(|in_flight| in_flight.thread_id == thread_id);
            let Some(candidate_count) = state
                .retained_thread_count
                .checked_add(usize::from(!owns_thread))
            else {
                supersede_pending_and_invalidate(&mut state, &self.root, &thread_id);
                return false;
            };
            let Some(retained_bytes) = state
                .retained_bytes
                .checked_sub(replaced_bytes)
                .and_then(|retained| retained.checked_add(candidate_bytes))
            else {
                supersede_pending_and_invalidate(&mut state, &self.root, &thread_id);
                return false;
            };
            if candidate_count > self.config.max_retained_count
                || retained_bytes > self.config.max_retained_bytes
            {
                supersede_pending_and_invalidate(&mut state, &self.root, &thread_id);
                return false;
            }
            let Some(generation) = state.next_generation.checked_add(1) else {
                supersede_pending_and_invalidate(&mut state, &self.root, &thread_id);
                return false;
            };
            state.next_generation = generation;
            let active_disk_reads = state
                .thread_generations
                .get(&thread_id)
                .map_or(0, |current| current.active_disk_reads);
            state.thread_generations.insert(
                thread_id.clone(),
                ThreadGeneration {
                    generation,
                    disk_eligible: false,
                    active_disk_reads,
                    invalidation_settled: false,
                },
            );
            state.retained_thread_count = candidate_count;
            state.retained_bytes = retained_bytes;
            state.pending.insert(
                thread_id.clone(),
                CacheWork {
                    thread_id: thread_id.clone(),
                    generation,
                    bytes,
                },
            );
            if !had_pending {
                state.ready_threads.push_back(thread_id);
            }
            true
        };
        if accepted {
            self.writer.wake.notify_one();
        }
        accepted
    }

    /// Closes admission and waits for every write accepted before the close.
    /// All clones share this writer, so a late `store` is rejected after this returns.
    pub(crate) async fn shutdown(&self) {
        let mut done = self.writer.done.subscribe();
        mutex_lock(&self.writer.state).admission_open = false;
        self.writer.wake.notify_one();
        let task = self
            .writer
            .task
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take();
        if let Some(task) = task {
            let _ = task.await;
            self.writer.done.send_replace(true);
        } else {
            while !*done.borrow_and_update() {
                if done.changed().await.is_err() {
                    break;
                }
            }
        }
    }

    pub(crate) async fn load(&self, thread_id: &str) -> Option<ThreadView> {
        loop {
            let read = match begin_cache_read(&self.writer.state, thread_id) {
                CacheReadStart::Resident(bytes) => return serde_json::from_slice(&bytes).ok(),
                CacheReadStart::Ineligible => return None,
                CacheReadStart::Disk(read) => read,
            };
            let disk = self.io.load(cache_path(&self.root, thread_id)).await.ok();
            match read.finish() {
                CacheReadFinish::Resident(bytes) => return serde_json::from_slice(&bytes).ok(),
                CacheReadFinish::Retry => continue,
                CacheReadFinish::Ineligible => return None,
                CacheReadFinish::Disk => {
                    return disk.and_then(|bytes| serde_json::from_slice(&bytes).ok());
                }
            }
        }
    }
}

fn serialize_thread_bounded(thread: &ThreadView, limit: usize) -> Option<Vec<u8>> {
    let mut writer = BoundedBytes {
        bytes: Vec::new(),
        limit,
    };
    serde_json::to_writer(&mut writer, thread).ok()?;
    Some(writer.bytes)
}

impl Drop for ProjectionCacheWriter {
    fn drop(&mut self) {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .admission_open = false;
        self.wake.notify_one();
    }
}

async fn persistence_worker(
    root: PathBuf,
    state: Arc<Mutex<WriterState>>,
    wake: Arc<Notify>,
    done: watch::Sender<bool>,
    io: Arc<dyn ProjectionCacheIo>,
) {
    loop {
        let work = loop {
            let notified = wake.notified();
            {
                let mut state = mutex_lock(&state);
                if let Some(invalidation) = state.invalidations.pop_front() {
                    break Some(CacheTask::Invalidate(invalidation));
                }
                if let Some(thread_id) = state.ready_threads.pop_front() {
                    let work = state
                        .pending
                        .remove(&thread_id)
                        .expect("pending key exists");
                    state.in_flight = Some(CacheWork {
                        thread_id: work.thread_id.clone(),
                        generation: work.generation,
                        bytes: Arc::clone(&work.bytes),
                    });
                    break Some(CacheTask::Persist(work));
                }
                if !state.admission_open {
                    done.send_replace(true);
                    break None;
                }
            }
            notified.await;
        };
        let Some(task) = work else {
            return;
        };
        match task {
            CacheTask::Persist(work) => {
                let persisted = io
                    .persist(
                        root.clone(),
                        work.thread_id.clone(),
                        Arc::clone(&work.bytes),
                    )
                    .await
                    .is_ok();
                let mut state = mutex_lock(&state);
                if state
                    .in_flight
                    .as_ref()
                    .is_some_and(|in_flight| in_flight.generation == work.generation)
                {
                    state.in_flight = None;
                    state.retained_bytes -= work.bytes.len();
                    if !state.pending.contains_key(&work.thread_id) {
                        state.retained_thread_count -= 1;
                    }
                }
                let current_generation = state
                    .thread_generations
                    .get(&work.thread_id)
                    .map(|current| current.generation);
                if current_generation == Some(work.generation) {
                    if let Some(current) = state.thread_generations.get_mut(&work.thread_id) {
                        current.disk_eligible = persisted;
                        current.invalidation_settled = persisted;
                    }
                    reclaim_settled_generation(&mut state, &work.thread_id);
                } else if !state.pending.contains_key(&work.thread_id)
                    && let Some(generation) = state
                        .thread_generations
                        .get(&work.thread_id)
                        .filter(|current| !current.disk_eligible && !current.invalidation_settled)
                        .map(|current| current.generation)
                {
                    state.invalidations.push_back(CacheInvalidation {
                        thread_id: work.thread_id,
                        generation,
                    });
                }
            }
            CacheTask::Invalidate(invalidation) => {
                let removed = io
                    .remove(cache_path(&root, &invalidation.thread_id))
                    .await
                    .is_ok();
                if removed {
                    let mut state = mutex_lock(&state);
                    if let Some(current) = state.thread_generations.get_mut(&invalidation.thread_id)
                        && current.generation == invalidation.generation
                        && !current.disk_eligible
                    {
                        current.invalidation_settled = true;
                    }
                    reclaim_settled_generation(&mut state, &invalidation.thread_id);
                }
            }
        }
    }
}

enum CacheReadStart {
    Resident(Arc<[u8]>),
    Ineligible,
    Disk(DiskReadGuard),
}

enum CacheReadFinish {
    Resident(Arc<[u8]>),
    Retry,
    Ineligible,
    Disk,
}

struct DiskReadGuard {
    state: Arc<Mutex<WriterState>>,
    thread_id: String,
    generation: u64,
    finished: bool,
}

impl DiskReadGuard {
    fn finish(mut self) -> CacheReadFinish {
        let outcome = {
            let mut state = mutex_lock(&self.state);
            let current = state
                .thread_generations
                .get_mut(&self.thread_id)
                .expect("active disk read retains its generation");
            current.active_disk_reads -= 1;
            let current_generation = current.generation;
            let generation_changed = current_generation != self.generation;
            let disk_eligible = current.disk_eligible;
            let resident = resident_bytes(&state, &self.thread_id, current_generation);
            reclaim_settled_generation(&mut state, &self.thread_id);
            if let Some(resident) = resident {
                CacheReadFinish::Resident(resident)
            } else if generation_changed {
                CacheReadFinish::Retry
            } else if disk_eligible {
                CacheReadFinish::Disk
            } else {
                CacheReadFinish::Ineligible
            }
        };
        self.finished = true;
        outcome
    }
}

impl Drop for DiskReadGuard {
    fn drop(&mut self) {
        if self.finished {
            return;
        }
        let mut state = mutex_lock(&self.state);
        if let Some(current) = state.thread_generations.get_mut(&self.thread_id) {
            current.active_disk_reads -= 1;
        }
        reclaim_settled_generation(&mut state, &self.thread_id);
    }
}

fn begin_cache_read(state: &Arc<Mutex<WriterState>>, thread_id: &str) -> CacheReadStart {
    let mut locked = mutex_lock(state);
    let current = locked
        .thread_generations
        .entry(thread_id.to_string())
        .or_insert(ThreadGeneration {
            generation: 0,
            disk_eligible: true,
            active_disk_reads: 0,
            invalidation_settled: true,
        });
    let generation = current.generation;
    if let Some(resident) = resident_bytes(&locked, thread_id, generation) {
        return CacheReadStart::Resident(resident);
    }
    let current = locked
        .thread_generations
        .get_mut(thread_id)
        .expect("cache read generation exists");
    if !current.disk_eligible {
        return CacheReadStart::Ineligible;
    }
    current.active_disk_reads += 1;
    CacheReadStart::Disk(DiskReadGuard {
        state: Arc::clone(state),
        thread_id: thread_id.to_string(),
        generation,
        finished: false,
    })
}

fn resident_bytes(state: &WriterState, thread_id: &str, generation: u64) -> Option<Arc<[u8]>> {
    let pending = state
        .pending
        .get(thread_id)
        .filter(|work| work.generation == generation);
    let in_flight = state
        .in_flight
        .as_ref()
        .filter(|work| work.thread_id == thread_id && work.generation == generation);
    match (pending, in_flight) {
        (Some(pending), Some(in_flight)) if in_flight.generation > pending.generation => {
            Some(Arc::clone(&in_flight.bytes))
        }
        (Some(pending), _) => Some(Arc::clone(&pending.bytes)),
        (None, Some(in_flight)) => Some(Arc::clone(&in_flight.bytes)),
        (None, None) => None,
    }
}

fn invalidate_rejected_latest(state: &Mutex<WriterState>, root: &Path, thread_id: &str) {
    let mut state = mutex_lock(state);
    if state.admission_open {
        supersede_pending_and_invalidate(&mut state, root, thread_id);
    }
}

fn supersede_pending_and_invalidate(state: &mut WriterState, root: &Path, thread_id: &str) {
    let in_flight = state
        .in_flight
        .as_ref()
        .is_some_and(|work| work.thread_id == thread_id);
    if let Some(pending) = state.pending.remove(thread_id) {
        state.retained_bytes -= pending.bytes.len();
        if !in_flight {
            state.retained_thread_count -= 1;
        }
        state.ready_threads.retain(|ready| ready != thread_id);
    }
    let generation = state.next_generation.checked_add(1);
    if let Some(generation) = generation {
        state.next_generation = generation;
        let active_disk_reads = state
            .thread_generations
            .get(thread_id)
            .map_or(0, |current| current.active_disk_reads);
        state.thread_generations.insert(
            thread_id.to_string(),
            ThreadGeneration {
                generation,
                disk_eligible: false,
                active_disk_reads,
                invalidation_settled: false,
            },
        );
        if !in_flight {
            let settled = remove_cache_file(cache_path(root, thread_id)).is_ok();
            if let Some(current) = state.thread_generations.get_mut(thread_id) {
                current.invalidation_settled = settled;
            }
            reclaim_settled_generation(state, thread_id);
        }
    } else if let Some(current) = state.thread_generations.get_mut(thread_id) {
        current.disk_eligible = false;
        current.invalidation_settled = false;
    }
}

fn remove_cache_file(path: PathBuf) -> std::io::Result<()> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn reclaim_settled_generation(state: &mut WriterState, thread_id: &str) {
    let reclaim = state
        .thread_generations
        .get(thread_id)
        .is_some_and(|current| current.active_disk_reads == 0 && current.invalidation_settled);
    if reclaim {
        state.thread_generations.remove(thread_id);
    }
}

fn mutex_lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

async fn persist_thread(root: PathBuf, thread_id: String, bytes: Arc<[u8]>) -> std::io::Result<()> {
    tokio::fs::create_dir_all(&root).await?;
    let path = cache_path(&root, &thread_id);
    tokio::task::spawn_blocking(move || {
        let mut temporary = tempfile::NamedTempFile::new_in(root)?;
        temporary.write_all(bytes.as_ref())?;
        temporary
            .persist(path)
            .map(|_| ())
            .map_err(|error| error.error)
    })
    .await
    .map_err(std::io::Error::other)?
}

/// The isolated development layout nests the cache under two 64-hex path
/// segments, which pushes cache file paths past the Windows MAX_PATH limit
/// (260). `tempfile::persist` fails on such destinations even when system
/// long paths are enabled, so every write failed silently and conversations
/// lost their reasoning/tool cards on the next resume (rollout reasoning is
/// encrypted, so this cache is the only place the cards survive). A `\\?\`
/// verbatim root is exempt from the limit.
fn long_path_safe_root(root: PathBuf) -> PathBuf {
    std::fs::create_dir_all(&root)
        .ok()
        .and_then(|_| std::fs::canonicalize(&root).ok())
        .unwrap_or(root)
}

fn cache_path(root: &Path, thread_id: &str) -> PathBuf {
    let digest = Sha256::digest(thread_id.as_bytes());
    let name = digest
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    root.join(format!("{name}.json"))
}

#[cfg(test)]
mod tests {
    use std::future::Future;
    use std::path::PathBuf;
    use std::pin::Pin;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};

    use catalyst_projections::{ItemKind, ItemState, ItemView, ThreadView, TurnState, TurnView};
    use tokio::sync::Semaphore;

    const TEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

    use super::{
        FsProjectionCacheIo, ProjectionCache, ProjectionCacheConfig, ProjectionCacheIo, cache_path,
        persist_thread,
    };

    #[derive(Clone)]
    struct BlockingIoControl {
        started: Arc<Semaphore>,
        release: Arc<Semaphore>,
        attempted: Arc<std::sync::Mutex<Vec<String>>>,
    }

    struct BlockingIo {
        control: BlockingIoControl,
    }

    impl ProjectionCacheIo for BlockingIo {
        fn persist(
            &self,
            root: PathBuf,
            thread_id: String,
            bytes: Arc<[u8]>,
        ) -> Pin<Box<dyn Future<Output = std::io::Result<()>> + Send>> {
            let control = self.control.clone();
            Box::pin(async move {
                let preview = serde_json::from_slice::<ThreadView>(&bytes)
                    .expect("accepted cache bytes decode")
                    .preview;
                super::mutex_lock(&control.attempted).push(preview);
                control.started.add_permits(1);
                let permit = tokio::time::timeout(TEST_TIMEOUT, control.release.acquire())
                    .await
                    .expect("blocked cache I/O must be released before timeout")
                    .expect("test gate open");
                permit.forget();
                persist_thread(root, thread_id, bytes).await
            })
        }
    }

    #[derive(Clone)]
    struct CapturedReadControl {
        started: Arc<Semaphore>,
        release: Arc<Semaphore>,
        capture_next: Arc<AtomicBool>,
    }

    struct CapturedReadIo {
        control: CapturedReadControl,
    }

    impl ProjectionCacheIo for CapturedReadIo {
        fn persist(
            &self,
            root: PathBuf,
            thread_id: String,
            bytes: Arc<[u8]>,
        ) -> Pin<Box<dyn Future<Output = std::io::Result<()>> + Send>> {
            Box::pin(persist_thread(root, thread_id, bytes))
        }

        fn load(
            &self,
            path: PathBuf,
        ) -> Pin<Box<dyn Future<Output = std::io::Result<Vec<u8>>> + Send>> {
            let control = self.control.clone();
            Box::pin(async move {
                let captured = tokio::fs::read(path).await?;
                if control.capture_next.swap(false, Ordering::SeqCst) {
                    control.started.add_permits(1);
                    let permit = tokio::time::timeout(TEST_TIMEOUT, control.release.acquire())
                        .await
                        .expect("captured cache read must be released before timeout")
                        .expect("test gate open");
                    permit.forget();
                }
                Ok(captured)
            })
        }
    }

    fn blocking_cache(
        root: PathBuf,
        config: ProjectionCacheConfig,
    ) -> (ProjectionCache, BlockingIoControl) {
        let control = BlockingIoControl {
            started: Arc::new(Semaphore::new(0)),
            release: Arc::new(Semaphore::new(0)),
            attempted: Arc::new(std::sync::Mutex::new(Vec::new())),
        };
        let cache = ProjectionCache::new_with_config_and_io(
            root,
            config,
            Arc::new(BlockingIo {
                control: control.clone(),
            }),
        );
        (cache, control)
    }

    async fn wait_for_persist(control: &BlockingIoControl) {
        let permit = tokio::time::timeout(TEST_TIMEOUT, control.started.acquire())
            .await
            .expect("cache persistence must start before timeout")
            .expect("worker remains alive");
        permit.forget();
    }

    async fn wait_for_admission_close(cache: &ProjectionCache) {
        tokio::time::timeout(TEST_TIMEOUT, async {
            while super::mutex_lock(&cache.writer.state).admission_open {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("cache admission must close before timeout");
    }

    async fn wait_for_generation_reclaimed(cache: &ProjectionCache, thread_id: &str) {
        tokio::time::timeout(TEST_TIMEOUT, async {
            while super::mutex_lock(&cache.writer.state)
                .thread_generations
                .contains_key(thread_id)
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("settled cache generation must be reclaimed before timeout");
    }

    async fn shutdown_cache(cache: &ProjectionCache) {
        tokio::time::timeout(TEST_TIMEOUT, cache.shutdown())
            .await
            .expect("cache shutdown must finish before timeout");
    }

    fn item(id: &str, kind: ItemKind) -> ItemView {
        ItemView {
            id: id.to_string(),
            kind,
            state: ItemState::Completed,
            text: None,
            reasoning_summary: Vec::new(),
            reasoning_content: Vec::new(),
            command: None,
            cwd: None,
            output: None,
            exit_code: None,
            input_summary: None,
            error_message: None,
            details: Vec::new(),
            file_changes: Vec::new(),
            progress_messages: Vec::new(),
            terminal_interaction_count: 0,
            tool_namespace: None,
            tool_name: None,
            tool_success: None,
            web_search_action: None,
            web_search_queries: Vec::new(),
            web_search_url: None,
            web_search_pattern: None,
            duration_ms: None,
            activity_status: None,
            saved_path: None,
            result_available: None,
            diagnostic_code: None,
        }
    }

    fn thread(state: TurnState, items: Vec<ItemView>) -> ThreadView {
        ThreadView {
            id: "thread-1".to_string(),
            name: None,
            preview: "hello".to_string(),
            ephemeral: false,
            model_provider: "catalyst".to_string(),
            model: Some("model".to_string()),
            reasoning_effort: None,
            cwd: "/workspace".to_string(),
            thread_source: None,
            updated_at: None,
            recency_at: None,
            turns: vec![TurnView {
                input: None,
                id: "turn-1".to_string(),
                state,
                items,
                started_at: Some(1),
                completed_at: Some(2),
                duration_ms: Some(1),
                error_message: None,
            }],
        }
    }

    fn version(name: &str) -> ThreadView {
        let mut thread = thread(TurnState::Completed, Vec::new());
        thread.preview = name.to_string();
        thread
    }

    fn config(max_retained_count: usize, max_retained_bytes: usize) -> ProjectionCacheConfig {
        ProjectionCacheConfig {
            max_retained_count,
            max_entry_bytes: max_retained_bytes,
            max_retained_bytes,
        }
    }

    #[test]
    fn cached_threads_from_before_updated_at_remain_readable() {
        let expected = thread(TurnState::Completed, Vec::new());
        let mut legacy = serde_json::to_value(&expected).unwrap();
        legacy.as_object_mut().unwrap().remove("updatedAt");

        let decoded: ThreadView = serde_json::from_value(legacy).unwrap();

        assert_eq!(decoded.updated_at, None);
    }

    #[tokio::test]
    async fn cache_round_trips_under_a_max_path_exceeding_root() {
        // The development layout nests the cache root under two 64-hex path
        // segments; cache file paths then exceed the Windows MAX_PATH limit
        // and every persist used to fail silently.
        let directory = tempfile::tempdir().unwrap();
        let mut root = directory.path().to_path_buf();
        while root.as_os_str().len() < 240 {
            root.push("segment-segment-segment-segment-segment-segment");
        }
        let cache = ProjectionCache::new(root);
        let expected = thread(
            TurnState::Completed,
            vec![item("reasoning", ItemKind::Reasoning)],
        );

        assert!(cache.store(expected.clone()));
        shutdown_cache(&cache).await;
        let loaded = cache
            .load("thread-1")
            .await
            .expect("cache write must survive a MAX_PATH-exceeding root");

        assert_eq!(loaded, expected);
    }

    #[tokio::test]
    async fn cache_round_trips_a_full_projection() {
        let directory = tempfile::tempdir().unwrap();
        let cache = ProjectionCache::new(directory.path().to_path_buf());
        let expected = thread(
            TurnState::Completed,
            vec![item("command", ItemKind::CommandExecution)],
        );

        assert!(cache.store(expected.clone()));
        shutdown_cache(&cache).await;
        let loaded = cache.load("thread-1").await.unwrap();

        assert_eq!(loaded, expected);
    }

    #[tokio::test]
    async fn capacity_one_coalesces_same_thread_to_latest_successor_while_io_is_blocked() {
        let directory = tempfile::tempdir().unwrap();
        let (cache, control) =
            blocking_cache(directory.path().to_path_buf(), config(1, usize::MAX));
        let v1 = version("v1");
        let v2 = version("v2");
        let v3 = version("v3");

        assert!(cache.store(v1));
        wait_for_persist(&control).await;
        assert!(cache.store(v2));
        assert!(cache.store(v3.clone()));

        assert_eq!(cache.load("thread-1").await, Some(v3.clone()));
        control.release.add_permits(2);
        shutdown_cache(&cache).await;
        assert_eq!(cache.load("thread-1").await, Some(v3));
        assert_eq!(
            super::mutex_lock(&control.attempted).clone(),
            vec!["v1".to_string(), "v3".to_string()]
        );
    }

    #[tokio::test]
    async fn capacity_one_accepts_and_persists_an_in_flight_thread_successor() {
        let directory = tempfile::tempdir().unwrap();
        let (cache, control) =
            blocking_cache(directory.path().to_path_buf(), config(1, usize::MAX));
        let v1 = version("v1");
        let v2 = version("v2");
        let retained_bytes =
            serde_json::to_vec(&v1).unwrap().len() + serde_json::to_vec(&v2).unwrap().len();

        assert!(cache.store(v1));
        wait_for_persist(&control).await;
        assert!(cache.store(v2.clone()));
        {
            let state = super::mutex_lock(&cache.writer.state);
            assert_eq!(state.retained_thread_count, 1);
            assert_eq!(state.retained_bytes, retained_bytes);
        }

        control.release.add_permits(2);
        shutdown_cache(&cache).await;
        assert_eq!(cache.load("thread-1").await, Some(v2));
        assert_eq!(
            super::mutex_lock(&control.attempted).clone(),
            vec!["v1".to_string(), "v2".to_string()]
        );
    }

    #[tokio::test]
    async fn ready_threads_are_persisted_in_deduplicated_fifo_order() {
        let directory = tempfile::tempdir().unwrap();
        let (cache, control) =
            blocking_cache(directory.path().to_path_buf(), config(3, usize::MAX));
        let mut in_flight = version("in-flight");
        in_flight.id = "thread-current".to_string();
        let mut high_v1 = version("high-v1");
        high_v1.id = "thread-z".to_string();
        let mut high_v2 = version("high-v2");
        high_v2.id = "thread-z".to_string();
        let mut low = version("low");
        low.id = "thread-a".to_string();

        assert!(cache.store(in_flight));
        wait_for_persist(&control).await;
        assert!(cache.store(high_v1));
        assert!(cache.store(high_v2));
        assert!(cache.store(low));

        control.release.add_permits(3);
        shutdown_cache(&cache).await;
        assert_eq!(
            super::mutex_lock(&control.attempted).clone(),
            vec![
                "in-flight".to_string(),
                "high-v2".to_string(),
                "low".to_string()
            ]
        );
    }

    #[tokio::test]
    async fn count_rejection_preserves_the_accepted_pending_thread() {
        let directory = tempfile::tempdir().unwrap();
        let (cache, control) =
            blocking_cache(directory.path().to_path_buf(), config(2, usize::MAX));
        let mut in_flight = version("in-flight");
        in_flight.id = "thread-1".to_string();
        let mut pending = version("pending");
        pending.id = "thread-2".to_string();
        let mut rejected = version("rejected");
        rejected.id = "thread-3".to_string();

        assert!(cache.store(in_flight));
        wait_for_persist(&control).await;
        assert!(cache.store(pending.clone()));
        assert!(!cache.store(rejected));
        assert_eq!(cache.load("thread-2").await, Some(pending));

        control.release.add_permits(2);
        shutdown_cache(&cache).await;
    }

    #[tokio::test]
    async fn aggregate_byte_rejection_supersedes_pending_and_invalidates_disk_eligibility() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().to_path_buf();
        let seed = ProjectionCache::new(root.clone());
        let disk = version("disk");
        assert!(seed.store(disk));
        shutdown_cache(&seed).await;

        let in_flight = version("in-flight");
        let pending = version("pending");
        let mut latest = version("latest");
        latest.preview.push_str(&"x".repeat(64));
        let byte_budget = serde_json::to_vec(&in_flight).unwrap().len()
            + serde_json::to_vec(&pending).unwrap().len();
        assert!(serde_json::to_vec(&latest).unwrap().len() <= byte_budget);
        let (cache, control) = blocking_cache(root.clone(), config(2, byte_budget));

        assert!(cache.store(in_flight.clone()));
        wait_for_persist(&control).await;
        assert!(cache.store(pending));
        assert!(!cache.store(latest));
        assert_eq!(cache.load("thread-1").await, None);
        {
            let state = super::mutex_lock(&cache.writer.state);
            assert!(!state.pending.contains_key("thread-1"));
            assert_eq!(
                state.retained_bytes,
                serde_json::to_vec(&in_flight).unwrap().len()
            );
        }

        control.release.add_permits(1);
        shutdown_cache(&cache).await;
        assert_eq!(cache.load("thread-1").await, None);
        assert!(!cache_path(&root, "thread-1").exists());
        assert!(
            super::mutex_lock(&cache.writer.state)
                .thread_generations
                .is_empty()
        );
    }

    #[tokio::test]
    async fn load_retries_when_generation_finishes_after_disk_bytes_are_captured() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().to_path_buf();
        let old = version("old-disk");
        persist_thread(
            root.clone(),
            old.id.clone(),
            serde_json::to_vec(&old).unwrap().into(),
        )
        .await
        .unwrap();
        let control = CapturedReadControl {
            started: Arc::new(Semaphore::new(0)),
            release: Arc::new(Semaphore::new(0)),
            capture_next: Arc::new(AtomicBool::new(true)),
        };
        let cache = ProjectionCache::new_with_config_and_io(
            root,
            config(1, usize::MAX),
            Arc::new(CapturedReadIo {
                control: control.clone(),
            }),
        );
        let loading_cache = cache.clone();
        let load = tokio::spawn(async move { loading_cache.load("thread-1").await });
        let permit = tokio::time::timeout(TEST_TIMEOUT, control.started.acquire())
            .await
            .expect("cache read must capture disk bytes before timeout")
            .expect("test gate open");
        permit.forget();

        let latest = version("latest");
        assert!(cache.store(latest.clone()));
        shutdown_cache(&cache).await;
        {
            let state = super::mutex_lock(&cache.writer.state);
            let generation = state.thread_generations["thread-1"].generation;
            assert!(super::resident_bytes(&state, "thread-1", generation).is_none());
        }

        control.release.add_permits(1);
        let loaded = tokio::time::timeout(TEST_TIMEOUT, load)
            .await
            .expect("cache load must finish before timeout")
            .unwrap();
        assert_eq!(loaded, Some(latest));
        assert!(
            super::mutex_lock(&cache.writer.state)
                .thread_generations
                .is_empty()
        );
    }

    #[tokio::test]
    async fn sequential_unique_generations_are_reclaimed_after_acceptance_and_rejection() {
        let directory = tempfile::tempdir().unwrap();
        let root = directory.path().to_path_buf();
        let mut template = version("accepted");
        template.id = "thread-000".to_string();
        let entry_bytes = serde_json::to_vec(&template).unwrap().len();
        let cache = ProjectionCache::new_with_config_and_io(
            root.clone(),
            config(1, entry_bytes),
            Arc::new(FsProjectionCacheIo),
        );

        for index in 0..64 {
            let thread_id = format!("thread-{index:03}");
            let mut accepted = version("accepted");
            accepted.id = thread_id.clone();
            assert_eq!(serde_json::to_vec(&accepted).unwrap().len(), entry_bytes);
            assert!(cache.store(accepted.clone()));
            wait_for_generation_reclaimed(&cache, &thread_id).await;
            assert!(cache_path(&root, &thread_id).is_file());

            accepted.preview.push_str(&"x".repeat(entry_bytes));
            assert!(!cache.store(accepted));
            wait_for_generation_reclaimed(&cache, &thread_id).await;
            assert!(!cache_path(&root, &thread_id).exists());
            assert_eq!(cache.load(&thread_id).await, None);
            let state = super::mutex_lock(&cache.writer.state);
            assert!(state.thread_generations.is_empty());
            assert!(state.invalidations.is_empty());
        }

        shutdown_cache(&cache).await;
    }

    #[tokio::test]
    async fn serialized_byte_budget_accepts_exact_boundary_and_rejects_one_over() {
        let exact = version("exact");
        let exact_bytes = serde_json::to_vec(&exact).unwrap().len();
        let mut oversize = exact.clone();
        oversize.preview.push('x');
        assert_eq!(
            serde_json::to_vec(&oversize).unwrap().len(),
            exact_bytes + 1
        );

        let exact_directory = tempfile::tempdir().unwrap();
        let (exact_cache, exact_control) =
            blocking_cache(exact_directory.path().to_path_buf(), config(1, exact_bytes));
        assert!(exact_cache.store(exact));
        wait_for_persist(&exact_control).await;
        exact_control.release.add_permits(1);
        shutdown_cache(&exact_cache).await;

        let oversize_directory = tempfile::tempdir().unwrap();
        let oversize_cache = ProjectionCache::new_with_config_and_io(
            oversize_directory.path().to_path_buf(),
            config(1, exact_bytes),
            Arc::new(FsProjectionCacheIo),
        );
        assert!(!oversize_cache.store(oversize));
        shutdown_cache(&oversize_cache).await;
    }

    #[tokio::test]
    async fn ephemeral_threads_are_not_admitted() {
        let directory = tempfile::tempdir().unwrap();
        let cache = ProjectionCache::new(directory.path().to_path_buf());
        let mut ephemeral = version("ephemeral");
        ephemeral.ephemeral = true;

        assert!(!cache.store(ephemeral));
        shutdown_cache(&cache).await;
        assert_eq!(cache.load("thread-1").await, None);
    }

    #[tokio::test]
    async fn shutdown_drains_accepted_writes_and_rejects_late_writes() {
        let directory = tempfile::tempdir().unwrap();
        let (cache, control) =
            blocking_cache(directory.path().to_path_buf(), config(2, usize::MAX));
        let accepted = version("accepted");
        let successor = version("successor");
        assert!(cache.store(accepted));
        wait_for_persist(&control).await;
        assert!(cache.store(successor.clone()));

        let shutdown_cache = cache.clone();
        let shutdown = tokio::spawn(async move { shutdown_cache.shutdown().await });
        wait_for_admission_close(&cache).await;
        let mut late = version("late");
        late.id = "thread-late".to_string();
        assert!(!cache.store(late));
        assert!(!shutdown.is_finished());

        control.release.add_permits(2);
        tokio::time::timeout(TEST_TIMEOUT, shutdown)
            .await
            .expect("spawned cache shutdown must join before timeout")
            .unwrap();
        assert_eq!(cache.load("thread-1").await, Some(successor));
        assert_eq!(cache.load("thread-late").await, None);
    }
}
