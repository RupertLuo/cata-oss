# Nano-Only Meetily-Style Meeting Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Replace Paraformer with a durable, Nano-only, VAD-segmented meeting pipeline and expose its stable transcript through a Meetily-inspired Workbench drawer without blocking capture, stop, navigation, or long-meeting recovery.

**Architecture:** The existing capture/AEC path appends normalized mono PCM to a durable session file before notifying a separate Fun-ASR-Nano sidecar. The sidecar tails acknowledged sample ranges, uses Silero VAD to close padded speech segments, decodes them on one persistent Nano worker, and returns immutable text events. CAM++ assigns provisional speakers in 8-minute windows with 1-minute overlap and commits canonical labels behind the open window. Workbench observes the durable Core resource, renders only stable segments in a resumable right drawer, and attaches the completed transcript to the composer without submitting it.

**Tech Stack:** C++17, CMake/CTest, sherpa-onnx 1.13.4 C API, ONNX Runtime in an isolated sidecar process, Silero VAD, existing CAM++, JSON Lines, Rust/Tokio Core and Local API, TypeScript/React, Vitest/Testing Library, TanStack Virtual.

## Global Constraints

- Preserve `ConferenceCapture` as the only online-meeting mixer: system audio feeds AEC render first, microphone is echo-cancelled, and the recognizer receives the existing clean-mic/system mix.
- Offline meetings use the microphone path only. File audio and both live modes converge after normalized 16 kHz mono PCM.
- Do not initialize `StreamingAsr` or Paraformer on any production meeting path.
- Append audio successfully before publishing its sample range. Metadata may reference offsets; it must never own the only copy of audio.
- Capture threads never wait for VAD, Nano, CAM++, file transcript formatting, or Workbench consumers.
- Stop means “stop capture now”; draining/finalization continues asynchronously with no meeting-length limit and no finalization timeout.
- Transcript text is immutable after `segment.final`. Speaker labels can change only inside the current uncommitted CAM++ window.
- Use 8-minute clustering windows, 1-minute overlap, and a 7-minute stride. Persist overlap anchors and multiple centroids per canonical speaker. Do not impose a default maximum speaker count.
- All durable cursors are sample offsets at 16 kHz. Event identifiers and segment identifiers must be stable across restart/replay.
- Every development Workbench command must use the existing worktree isolation scripts and must not use `~/.catalyst` or `~/.codex` as `CODEX_HOME`.
- Keep unrelated dirty worktree changes untouched.

---

### Task 1: Pin and build an isolated sherpa-onnx Nano sidecar

**Files:**
- Create: `deps/sherpa-nano.lock.json`
- Create: `scripts/bootstrap-sherpa-nano-macos.sh`
- Create: `scripts/test-sherpa-nano-lock.sh`
- Create: `sidecar/nano/CMakeLists.txt`
- Create: `sidecar/nano/main.cpp`
- Modify: `CMakeLists.txt`
- Modify: `scripts/build-package-macos.sh`
- Test: `scripts/test-sherpa-nano-lock.sh`

- [ ] **Step 1: Write a failing dependency-lock test**

  Assert that the lock names sherpa-onnx `1.13.4`, pins the reviewed source/archive checksum, pins `sherpa-onnx-funasr-nano-int8-2025-12-30`, pins Silero VAD, and declares `funasr-nano-sidecar` as a separately linked executable rather than a library loaded into `funasr`.

- [ ] **Step 2: Run the lock test and confirm it fails**

  Run: `bash scripts/test-sherpa-nano-lock.sh`

  Expected: failure because the lock and bootstrap script do not exist.

- [ ] **Step 3: Add the lock and idempotent bootstrap script**

  The script must download into `.deps/sherpa-nano`, verify SHA-256 before extraction, reuse matching artifacts, and fail closed on checksum/version mismatch. It must not rewrite files outside the worktree.

- [ ] **Step 4: Add the standalone sidecar build**

  Build sherpa-onnx and its ONNX Runtime only into the sidecar. `funasr` must retain its current runtime linkage until later replacement tasks and must not link two ONNX Runtime versions in one process. The initial executable prints a machine-readable version record and exits.

- [ ] **Step 5: Package the executable and model assets**

  Extend macOS packaging so the sidecar and pinned Nano/Silero assets live under the runtime package and can be resolved relative to the verified runtime root.

- [ ] **Step 6: Verify the isolated binary**

  Run: `bash scripts/test-sherpa-nano-lock.sh`

  Run: `cmake -S . -B out/build/nano-sidecar -DCMAKE_BUILD_TYPE=Release -DFUNASR_BUILD_NANO_SIDECAR=ON && cmake --build out/build/nano-sidecar --target funasr-nano-sidecar -j4`

  Run: `./out/build/nano-sidecar/sidecar/nano/funasr-nano-sidecar --version`

  Expected: lock test passes and the version record names the pinned sidecar/model format.

- [ ] **Step 7: Commit**

  `git add deps scripts sidecar CMakeLists.txt && git commit -m "build: add isolated Nano sidecar"`

---

### Task 2: Add a crash-safe append-only meeting session store

**Files:**
- Create: `include/funasr_portable/nano_session.hpp`
- Create: `src/nano/session_store.cpp`
- Create: `tests/test_nano_session.cpp`
- Modify: `CMakeLists.txt`

- [ ] **Step 1: Define failing session-store tests**

  Cover: atomic session creation, 16 kHz sample offsets, append-before-cursor semantics, reopening after simulated process death, truncated metadata recovery, stable segment IDs, append-only `audio.pcm`, append-only `segments.jsonl`, and absence of duration/speaker limits.

- [ ] **Step 2: Run the focused test and confirm it fails**

  Run: `cmake --build out/build/macos-release --target test_nano_session -j4 && ctest --test-dir out/build/macos-release -R nano_session --output-on-failure`

  Expected: target/source is missing.

- [ ] **Step 3: Implement the durable layout**

  Implement:

  ```text
  <session>/
    session.json
    audio.pcm
    segments.jsonl
    speaker-windows.jsonl
    transcript.md
  ```

  `session.json` records schema version, source mode, state, sample rate, `captured_end_sample`, `sidecar_acked_sample`, `vad_consumed_sample`, `nano_completed_sequence`, and speaker commit cursor. Replace it atomically with fsync/rename semantics after the referenced audio append is durable.

- [ ] **Step 4: Implement idempotent segment append/replay**

  Derive segment IDs from the session ID plus VAD sequence and unpadded sample range. Replaying an already committed event must be a no-op rather than a duplicate row.

- [ ] **Step 5: Verify store recovery**

  Run: `cmake --build out/build/macos-release --target test_nano_session -j4 && ctest --test-dir out/build/macos-release -R nano_session --output-on-failure`

  Expected: all store/recovery cases pass.

- [ ] **Step 6: Commit**

  `git add include/funasr_portable/nano_session.hpp src/nano tests/test_nano_session.cpp CMakeLists.txt && git commit -m "feat: persist append-only meeting sessions"`

---

### Task 3: Define the parent/sidecar JSON Lines protocol

**Files:**
- Create: `include/funasr_portable/nano_protocol.hpp`
- Create: `src/nano/protocol.cpp`
- Create: `sidecar/nano/protocol.hpp`
- Create: `sidecar/nano/protocol.cpp`
- Create: `tests/test_nano_protocol.cpp`
- Create: `sidecar/nano/tests/test_protocol.cpp`
- Modify: `CMakeLists.txt`
- Modify: `sidecar/nano/CMakeLists.txt`

- [ ] **Step 1: Write failing round-trip and rejection tests**

  Cover commands `start`, `audio.appended`, `stop`, and `abort`; events `ready`, `audio.ack`, `segment.final`, `speaker.update`, `speaker.commit`, `progress`, `drained`, and `error`. Reject path traversal, decreasing sample offsets, mismatched session IDs, malformed JSON, and unsupported schema versions.

- [ ] **Step 2: Run both protocol suites and confirm failure**

  Run: `cmake --build out/build/macos-release --target test_nano_protocol -j4 && ctest --test-dir out/build/macos-release -R nano_protocol --output-on-failure`

  Run: `cmake --build out/build/nano-sidecar --target nano_sidecar_protocol_test -j4 && ctest --test-dir out/build/nano-sidecar -R nano_sidecar_protocol --output-on-failure`

- [ ] **Step 3: Implement one canonical wire schema**

  Every record contains `schema`, `sessionId`, `eventId`, and `type`. `audio.appended` publishes only a durable `endSample`; the sidecar opens the session’s `audio.pcm` and reads from its last acknowledged offset. `segment.final` contains public unpadded timestamps, decoder source range, text, sequence, and provisional speaker state.

- [ ] **Step 4: Make replay and acknowledgements explicit**

  `ready` returns the sidecar’s durable/known cursors. The parent resends only the latest durable end offset. `audio.ack` is monotonic. `drained` contains the final consumed sample and completed Nano sequence.

- [ ] **Step 5: Verify both implementations serialize identically**

  Run both suites from Step 2 and compare shared golden JSONL fixtures.

- [ ] **Step 6: Commit**

  `git add include/funasr_portable/nano_protocol.hpp src/nano sidecar/nano tests/test_nano_protocol.cpp CMakeLists.txt && git commit -m "feat: define Nano sidecar protocol"`

---

### Task 4: Implement Silero segmentation and the persistent Nano decode queue

**Files:**
- Create: `sidecar/nano/vad_segmenter.hpp`
- Create: `sidecar/nano/vad_segmenter.cpp`
- Create: `sidecar/nano/nano_recognizer.hpp`
- Create: `sidecar/nano/nano_recognizer.cpp`
- Create: `sidecar/nano/session_worker.hpp`
- Create: `sidecar/nano/session_worker.cpp`
- Create: `sidecar/nano/tests/test_vad_segmenter.cpp`
- Create: `sidecar/nano/tests/test_session_worker.cpp`
- Modify: `sidecar/nano/main.cpp`
- Modify: `sidecar/nano/CMakeLists.txt`

- [ ] **Step 1: Write deterministic VAD tests**

  Use synthetic fixtures to assert threshold `0.3`, minimum speech `250 ms`, endpoint silence `400 ms`, decoder padding `300 ms` before and `400 ms` after, public timestamps excluding padding, EOF flush, and a `15 s` maximum continuous decode chunk without dropping contiguous speech.

- [ ] **Step 2: Write a slow-recognizer queue test**

  Inject a fake recognizer that sleeps while more `audio.appended` commands arrive. Assert acknowledgements/capture offsets keep advancing, every closed range is decoded exactly once in sequence, and stop emits `drained` only after EOF VAD flush and queue completion.

- [ ] **Step 3: Run tests and confirm failure**

  Run: `cmake --build out/build/nano-sidecar --target nano_sidecar_tests -j4 && ctest --test-dir out/build/nano-sidecar -R 'nano_vad|nano_session_worker' --output-on-failure`

- [ ] **Step 4: Implement file-tail VAD**

  Read only complete PCM16 samples through the announced durable end offset. Keep bounded VAD context in memory, enqueue sample ranges rather than copied meeting audio, and persist the consumed cursor before acknowledging it.

- [ ] **Step 5: Implement one persistent Nano recognizer**

  Initialize the sherpa-onnx Fun-ASR-Nano recognizer once per sidecar process. Decode complete padded ranges on a dedicated worker, normalize whitespace only, retry one transient decode failure, then emit a durable error containing the segment ID without losing later queued segments.

- [ ] **Step 6: Integrate the JSONL main loop**

  Stdout is protocol only; diagnostics go to stderr. Handle EOF as an abnormal parent disconnect: checkpoint and exit without marking the session completed.

- [ ] **Step 7: Run unit and real-model smoke tests**

  Run unit tests from Step 3.

  Run: `python3 tools/nano_file_eval.py --input tests/fixtures/short-meeting.wav --output output/nano-sidecar-smoke --sidecar ./out/build/nano-sidecar/sidecar/nano/funasr-nano-sidecar`

  Expected: stable nonempty segment events, monotonically increasing timestamps, and one recognizer initialization in stderr.

- [ ] **Step 8: Commit**

  `git add sidecar/nano && git commit -m "feat: decode VAD segments with Nano sidecar"`

---

### Task 5: Add a nonblocking Runtime client and recoverable meeting pipeline

**Files:**
- Create: `include/funasr_portable/nano_pipeline.hpp`
- Create: `src/nano/sidecar_client.cpp`
- Create: `src/nano/meeting_pipeline.cpp`
- Create: `tests/fakes/fake_nano_sidecar.py`
- Create: `tests/test_nano_pipeline.cpp`
- Modify: `CMakeLists.txt`

- [ ] **Step 1: Write failing capture-latency tests**

  With the fake sidecar delaying decode by 3 seconds, append audio representing speech during the delay. Assert `push_audio` returns within the file-write budget, the later speech remains in `audio.pcm`, and both segments eventually appear.

- [ ] **Step 2: Write restart/replay tests**

  Kill the fake sidecar between audio append and acknowledgement, restart it, and assert the parent resends the durable end offset, receives no duplicate segments, and resumes from the persisted cursors.

- [ ] **Step 3: Run focused tests and confirm failure**

  Run: `cmake --build out/build/macos-release --target test_nano_pipeline -j4 && ctest --test-dir out/build/macos-release -R nano_pipeline --output-on-failure`

- [ ] **Step 4: Implement asynchronous process ownership**

  The capture-facing method performs only bounded PCM append plus an in-memory notification. A control thread owns sidecar stdin/stdout, checkpoints acknowledgements/events, restarts crashed sidecars with backoff while capture continues, and never exposes raw process handles to capture code.

- [ ] **Step 5: Implement asynchronous stop and abort**

  `stop_capture()` closes capture immediately, persists `capture-stopped`, publishes `stop`, and returns. Background state transitions are `finalizing` then `completed` after `drained` and speaker commits. `abort()` stops capture, kills the sidecar, marks `aborted`, and retains or deletes artifacts only according to the explicit caller choice.

- [ ] **Step 6: Verify the queue and recovery invariants**

  Run the focused suite from Step 3 under repeated fake-sidecar failures.

- [ ] **Step 7: Commit**

  `git add include/funasr_portable/nano_pipeline.hpp src/nano tests/fakes tests/test_nano_pipeline.cpp CMakeLists.txt && git commit -m "feat: run Nano transcription asynchronously"`

---

### Task 6: Replace global CAM++ clustering with 8+1 minute rolling windows

**Files:**
- Create: `include/funasr_portable/speaker_window.hpp`
- Create: `src/speaker/speaker_window.cpp`
- Create: `tests/test_speaker_window.cpp`
- Modify: `include/funasr_portable/speaker.hpp`
- Modify: `src/speaker/speaker_labeler.cpp`
- Modify: `src/speaker/clusterer.cpp`
- Modify: `CMakeLists.txt`

- [ ] **Step 1: Write failing window-boundary tests**

  Assert windows `[0,8m]`, `[7m,15m]`, …; one-minute overlap; committed labels before 7 minutes are immutable; open-window labels may update; no final full-meeting fit is invoked; and the implementation accepts more than two and more than the old default speaker count.

- [ ] **Step 2: Write identity-carry tests**

  Feed deterministic embeddings where speakers disappear and return across multiple windows. Assert overlap anchors win when available, persistent multi-centroid profiles preserve IDs when anchors are absent, one-to-one matching prevents two local clusters from claiming one canonical speaker, and a sufficiently distant cluster gets a new canonical ID.

- [ ] **Step 3: Run and confirm failure**

  Run: `cmake --build out/build/macos-release --target test_speaker_window -j4 && ctest --test-dir out/build/macos-release -R speaker_window --output-on-failure`

- [ ] **Step 4: Implement rolling assignment**

  Store CAM++ embeddings per segment. Recluster only the open 8-minute window, use overlap segments as labeled anchors, solve one-to-one local-to-canonical assignment, then compare unmatched clusters with bounded persistent centroid banks. Persist provisional updates and commit events separately.

- [ ] **Step 5: Bound memory without bounding meeting duration**

  Drop raw PCM/old per-frame state after a window commits. Retain durable segments, compact embeddings needed by the overlap, and bounded centroid histories per canonical speaker. Do not add a meeting timer or whole-meeting vector.

- [ ] **Step 6: Verify real CAM++ integration**

  Run: `cmake --build out/build/macos-release -j4 && ctest --test-dir out/build/macos-release -R 'speaker_window|campplus|clusterer' --output-on-failure`

- [ ] **Step 7: Commit**

  `git add include/funasr_portable/speaker_window.hpp include/funasr_portable/speaker.hpp src/speaker tests/test_speaker_window.cpp CMakeLists.txt && git commit -m "feat: cluster speakers in rolling windows"`

---

### Task 7: Move CLI and native server meeting paths to Nano only

**Files:**
- Modify: `src/listen.cpp`
- Modify: `src/transcribe.cpp`
- Modify: `src/cli.cpp`
- Modify: `src/serve/native_backend.cpp`
- Modify: `src/serve/service.cpp`
- Modify: `include/funasr_portable/serve.hpp`
- Modify: `include/funasr_portable/serve_protocol.hpp`
- Modify: `src/serve/protocol.cpp`
- Modify: `tests/test_listen.cpp`
- Modify: `tests/test_transcribe.cpp`
- Modify: `tests/test_serve_protocol.cpp`
- Modify: `tests/test_serve_service.cpp`
- Modify: `tests/test_serve_integration.cpp`

- [ ] **Step 1: Change contract tests before implementation**

  Require stable `segment.final` events only, explicit `capture-stopped`, `finalizing`, `completed`, `failed`, and `aborted` states, queued/completed progress, speaker update/commit events, and immediate stop acknowledgement. Assert legacy streaming partial fields are rejected or ignored compatibly and no stop-timeout error exists.

- [ ] **Step 2: Add model-initialization regression tests**

  Launch file, offline-live, and online-live modes against fake model factories. Assert Nano, Silero, and CAM++ initialize while `StreamingAsr`, online Paraformer, offline Paraformer, and Paraformer punctuation do not.

- [ ] **Step 3: Run focused tests and confirm failure**

  Run: `cmake --build out/build/macos-release -j4 && ctest --test-dir out/build/macos-release -R 'listen|transcribe|serve' --output-on-failure`

- [ ] **Step 4: Replace the recognition owners**

  File input writes normalized PCM into the same durable pipeline and then requests asynchronous drain. Offline live feeds microphone samples. Online live continues to feed the existing `ConferenceCapture` result; preserve render-before-mic processing and current mix coefficients.

- [ ] **Step 5: Remove synchronous full-meeting speaker finalization**

  Delete the `end_realtime()` behavior that retains all meeting audio and calls global `speaker_.label`. Completion is driven by sidecar drain plus rolling speaker commit.

- [ ] **Step 6: Preserve a compatibility transcript artifact**

  Generate Markdown rows in `[start–end] SPK<n> text` form from durable final segments. Do not require transcript editing or auto-submit downstream.

- [ ] **Step 7: Verify AEC and server behavior**

  Run: `ctest --test-dir out/build/macos-release -R 'conference_capture|aec3|listen|transcribe|serve' --output-on-failure`

  Expected: existing AEC ordering/mix tests and new Nano-only lifecycle tests pass.

- [ ] **Step 8: Commit**

  `git add src include tests && git commit -m "feat: use Nano pipeline for meeting transcription"`

---

### Task 8: Migrate the runtime manifest and cross-platform package contract

**Files:**
- Modify: `config.json`
- Modify: `models/manifest.json`
- Modify: `src/config.cpp`
- Modify: `src/manifest.cpp`
- Modify: `tests/test_config_manifest.cpp`
- Modify: `scripts/prepare-models-macos.sh`
- Modify: `scripts/prepare-models.ps1`
- Modify: `scripts/build-package-macos.sh`
- Modify: `scripts/build-package.ps1`
- Modify: `scripts/verify-package.ps1`
- Modify: `CMakeLists.txt`

- [ ] **Step 1: Write failing manifest/package tests**

  Require Nano encoder/decoder/token/model assets, Silero, CAM++, and sidecar content IDs. Assert active meeting configuration has no online/offline Paraformer requirement and package verification fails when any sidecar asset is missing or mismatched.

- [ ] **Step 2: Run tests and confirm failure**

  Run: `cmake --build out/build/macos-release --target test_config_manifest -j4 && ctest --test-dir out/build/macos-release -R config_manifest --output-on-failure`

- [ ] **Step 3: Update configuration with explicit migration**

  Introduce a schema version that selects the Nano sidecar and VAD/window values. Continue reading the previous config only to emit a clear migration error or map known fields; never silently fall back to Paraformer.

- [ ] **Step 4: Update model preparation and verification**

  Both macOS and Windows scripts use pinned checksums and produce the same logical asset manifest. Paraformer artifacts may remain in an old installed runtime, but new active packages neither initialize nor require them.

- [ ] **Step 5: Verify package contents**

  Run: `bash scripts/build-package-macos.sh`

  Run on Windows: `pwsh -File scripts/build-package.ps1` followed by `pwsh -File scripts/verify-package.ps1 -Stage artifacts/funasr-portable-win-x64`. On macOS, verify `artifacts/funasr-portable-mac-arm64/package-manifest.json` with the manifest test and record the Windows command for CI rather than claiming it ran locally.

- [ ] **Step 6: Commit**

  `git add config.json models src/config.cpp src/manifest.cpp tests/test_config_manifest.cpp scripts CMakeLists.txt && git commit -m "build: package Nano-only runtime"`

---

### Task 9: Make Workbench Core finalization asynchronous and durable

**Worktree:** `/Users/luoruipu/source/catalyst-workbench-private/.worktrees/funasr-workbench-dev`

**Files:**
- Modify: `crates/core-service/src/meeting_transcription.rs`
- Modify: `crates/core-service/src/meeting_transcription/tests.rs`
- Modify: `crates/local-api/src/meeting_transcription.rs`
- Modify: `crates/local-api/src/meeting_transcription/tests.rs`
- Modify: `apps/desktop/src/core/contracts.ts`
- Modify: `apps/desktop/src/core/local-api-client.ts`
- Modify: `apps/desktop/src/state/meeting-transcription.ts`
- Modify: relevant generated schema fixtures if present

- [ ] **Step 1: Write failing Core lifecycle tests**

  Start a fake long meeting, make stop return a capture acknowledgement while finalization remains pending, restart Core, and assert the same resource reattaches and continues from durable events. Assert there is no `meeting_transcription_stop_timeout`, no fixed finalization deadline, and only one active capture session.

- [ ] **Step 2: Write failing API/TypeScript contract tests**

  Add states `capture-stopped`, `finalizing`, `completed`, `failed`, and `aborted`; progress counters; immutable segment/event IDs; provisional/committed speaker state; preserved-audio/retry metadata; and explicit abort/discard requests.

- [ ] **Step 3: Run focused tests and confirm failure**

  Run from the Workbench worktree: `cargo test -p catalyst-core-service meeting_transcription -- --nocapture`

  Run: `cargo test -p catalyst-local-api meeting_transcription -- --nocapture`

  Run: `pnpm --dir apps/desktop test -- meeting-transcription`

- [ ] **Step 4: Implement background finalization ownership**

  Core persists the resource before spawning/attaching Runtime, treats stop as an immediate state transition, consumes runtime events on a supervised background task, and broadcasts resource revisions. Restart scans incomplete resources and reattaches by session ID.

- [ ] **Step 5: Remove timeout-based long-meeting failure**

  Preserve process-health errors and explicit retryability, but do not turn elapsed finalization time into failure. Keep transcript attachment unavailable until state is `completed`.

- [ ] **Step 6: Verify with the isolated developer environment**

  Run the tests from Step 3. Any manual Core/App Server launch must use the worktree’s isolation launcher and verify the derived `CODEX_HOME` is below the app-local `codex-home/development/<worktree-id>/<runtime-content-id>` path.

- [ ] **Step 7: Commit**

  `git add crates apps/desktop/src/core apps/desktop/src/state && git commit -m "feat: finalize meeting transcripts in background"`

---

### Task 10: Move live transcription into a persistent right drawer

**Worktree:** `/Users/luoruipu/source/catalyst-workbench-private/.worktrees/funasr-workbench-dev`

**Files:**
- Create: `apps/desktop/src/features/meeting/MeetingTranscriptDrawer.tsx`
- Create: `apps/desktop/src/features/meeting/MeetingTranscriptDrawer.test.tsx`
- Create: `apps/desktop/src/features/meeting/TranscriptTurnList.tsx`
- Create: `apps/desktop/src/features/meeting/TranscriptTurnList.test.tsx`
- Create: `apps/desktop/src/features/meeting/useTranscriptFollow.ts`
- Create: `apps/desktop/src/features/meeting/useTranscriptReveal.ts`
- Modify: `apps/desktop/src/features/launchers/MeetingTranscriptPreparation.tsx`
- Modify: `apps/desktop/src/features/launchers/MeetingTranscriptPreparation.test.tsx`
- Modify: `apps/desktop/src/features/launchers/LauncherPage.tsx`
- Modify: `apps/desktop/src/features/launchers/LauncherPage.test.tsx`
- Modify: `apps/desktop/src/features/shell/WorkbenchShell.tsx`
- Modify: `apps/desktop/src/styles/launchers.css`
- Modify: `apps/desktop/package.json`
- Modify: `pnpm-lock.yaml`

- [ ] **Step 1: Write failing drawer ownership tests**

  Selecting a live source opens a nonmodal right drawer. Closing it collapses presentation without stopping capture. Navigation keeps the resource alive. A shell recording pill shows elapsed time and reopens the drawer. Narrow layouts use a full-width sheet. Exactly one live session can be started.

- [ ] **Step 2: Write failing transcript-list tests**

  Cover fixed independent height, listening empty state, adjacent same-speaker visual grouping with aggregated start/end time, provisional speaker updates, immutable committed rows, speaker colors, virtualization, bottom-follow within 100 px, paused follow with unseen count, `回到最新`, reduced motion, and completion of the previous reveal when a newer segment arrives.

- [ ] **Step 3: Add the virtualization dependency**

  Run: `pnpm --dir apps/desktop add @tanstack/react-virtual`

- [ ] **Step 4: Run tests and confirm failure**

  Run: `pnpm --dir apps/desktop test -- MeetingTranscriptDrawer TranscriptTurnList MeetingTranscriptPreparation LauncherPage`

- [ ] **Step 5: Implement the state-backed drawer**

  Use width `clamp(420px, 38vw, 640px)`, source/state/elapsed badges, online `麦克风`/`系统音频`/`AEC3` badges, and a “收起” close action. Keep the existing four-source launcher and minutes-style choices behind it.

- [ ] **Step 6: Implement mature transcript presentation**

  Virtualize source segments, project adjacent same-speaker items into turns without changing stored records, show compact `mm:ss–mm:ss`, reveal the latest already-complete text over about 800 ms, and preserve full accessible text. Never fabricate Nano partials.

- [ ] **Step 7: Implement lifecycle controls**

  Recording shows `停止并生成逐字稿` and confirmed `放弃本次录音`. Finalizing shows queue/CAM++ progress and permits collapse. Completed shows `逐字稿已生成` and `回到输入框`. Failed shows completed count, preserved audio, retry if supported, and explicit discard.

- [ ] **Step 8: Verify UI tests and typecheck**

  Run: `pnpm --dir apps/desktop test -- MeetingTranscriptDrawer TranscriptTurnList MeetingTranscriptPreparation LauncherPage`

  Run: `pnpm --dir apps/desktop typecheck`

- [ ] **Step 9: Commit**

  `git add apps/desktop pnpm-lock.yaml && git commit -m "feat: show live transcript in persistent drawer"`

---

### Task 11: Attach completed transcripts without automatic agent execution

**Worktree:** `/Users/luoruipu/source/catalyst-workbench-private/.worktrees/funasr-workbench-dev`

**Files:**
- Modify: `apps/desktop/src/features/meeting/MeetingTranscriptDrawer.tsx`
- Modify: `apps/desktop/src/features/meeting/MeetingTranscriptDrawer.test.tsx`
- Modify: `apps/desktop/src/features/launchers/LauncherPage.tsx`
- Modify: `apps/desktop/src/features/launchers/LauncherPage.test.tsx`
- Modify: `apps/desktop/src/features/conversation/Composer.tsx`
- Modify: `apps/desktop/src/features/conversation/Composer.test.tsx`
- Modify: `apps/desktop/src/app/App.tsx`
- Modify: `apps/desktop/src/app/App.test.tsx`

- [ ] **Step 1: Write failing handoff tests**

  Completion attaches exactly one transcript artifact in `[timestamp] speaker content` format, focuses the composer, preserves an optional user prompt, and never calls send automatically. Finalizing/failed/aborted sessions do not attach a completed transcript.

- [ ] **Step 2: Run and confirm failure**

  Run: `pnpm --dir apps/desktop test -- MeetingTranscriptDrawer LauncherPage`

- [ ] **Step 3: Implement idempotent attachment**

  Key attachment by meeting resource ID and transcript content ID. Reopening or replaying completion must not create another chip. `回到输入框` collapses the drawer and focuses the existing composer.

- [ ] **Step 4: Verify explicit-send behavior**

  Run the tests from Step 2 and the composer test suite. Assert the meeting-minute skill/agent begins only after a user send action.

- [ ] **Step 5: Commit**

  `git add apps/desktop/src && git commit -m "feat: hand completed transcripts to composer"`

---

### Task 12: End-to-end long-meeting, recovery, AEC, and release verification

**Files:**
- Create: `tests/test_nano_long_meeting.py`
- Create: `docs/verification/2026-07-16-nano-meeting-pipeline.md`
- Modify: runtime/Workbench test fixtures only as required by verified failures

- [ ] **Step 1: Run all Runtime unit and integration tests**

  Run: `cmake --build out/build/macos-release -j4`

  Run: `ctest --test-dir out/build/macos-release --output-on-failure`

  Run: `ctest --test-dir out/build/nano-sidecar --output-on-failure`

- [ ] **Step 2: Reprocess the 94-minute reference recording**

  Run the Nano-only file pipeline on `/Users/luoruipu/Downloads/新录音 50(1).m4a`. Record segment count, empty/error count, wall time, real-time factor, peak RSS, transcript paths, speaker-window count, and final canonical speaker count. Confirm no Paraformer initialization appears in logs.

- [ ] **Step 3: Prove crash recovery**

  Terminate the parent once during capture ingestion and terminate the sidecar once during Nano decode. Resume the same session and assert audio/sample cursors are continuous, event/segment IDs are unique, completed text is unchanged, and the final transcript reaches the original audio end.

- [ ] **Step 4: Prove online AEC routing**

  Run the existing automated `ConferenceCapture`/AEC3 tests and one manual macOS online meeting with speaker playback. Record device sample rates, adaptive conversion, AEC diagnostics, source badges, and absence of duplicated far-end speech in the mixed recording.

- [ ] **Step 5: Run Workbench verification in isolated development data**

  Run: `cargo test --workspace`

  Run: `pnpm test`

  Run: `pnpm typecheck`

  Launch via the worktree development script only after it prints and validates the isolated `CODEX_HOME`. Exercise drawer collapse/navigation/reopen, long-list scrolling, stop/background finalization, completion attachment, explicit send, abort confirmation, and recovery.

- [ ] **Step 6: Record evidence and remaining platform checks**

  Write exact commands/results/content IDs into `docs/verification/2026-07-16-nano-meeting-pipeline.md`. Do not describe Windows runtime behavior as verified unless it ran on Windows CI or a Windows host.

- [ ] **Step 7: Run final diff and package review**

  Run in both worktrees: `git status --short`, `git diff --check`, and review commits since their starting revisions. Confirm no unrelated changes, secrets, downloaded model blobs, user recordings, or generated transcript outputs are staged.

- [ ] **Step 8: Commit verification-only changes**

  Runtime: `git add tests/test_nano_long_meeting.py docs/verification && git commit -m "test: verify Nano meeting pipeline"`

  Workbench: commit only if verification required legitimate source/test fixes; otherwise leave it clean.

---

## Completion Criteria

- Production meeting recognition initializes only Fun-ASR-Nano, Silero VAD, and CAM++.
- Audio captured while Nano is decoding is durably retained and subsequently transcribed.
- Stop returns after capture closes; finalization has no arbitrary timeout and survives restart.
- A 94-minute file and simulated unbounded live stream complete without whole-meeting audio in memory.
- Speaker IDs remain canonical across 8-minute windows with 1-minute overlap, while committed labels never change.
- Online meetings retain the verified AEC3 render-before-mic path and existing clean-mic/system mix.
- Workbench shows a persistent, collapsible Meetily-style right drawer with mature long-transcript behavior.
- The completed transcript is formatted as timestamp, speaker, content and waits for the user’s prompt and explicit send before any skill/agent runs.
- Runtime and Workbench test suites pass, package checks pass on verified platforms, and both worktrees contain only intentional commits.
