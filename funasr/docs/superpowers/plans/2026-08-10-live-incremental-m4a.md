# Incremental Live M4A Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the normal live-recording stop path publish an already encoded, recoverable M4A instead of encoding the complete meeting after capture stops.

**Architecture:** Keep durable PCM as the recovery authority for this migration, but add a best-effort `LiveM4aWriter` to every fresh live pipeline. It continuously mixes and AAC-encodes capture frames into an MP4 staging file; graceful stop closes and verifies that file and commits a session-bound checkpoint. `finish-live` adopts a valid checkpoint without re-encoding, while resumed, corrupt, or legacy sessions retain the current PCM full-export fallback.

**Tech Stack:** C++20, FFmpeg libavcodec/libavformat/libavutil/libswresample, nlohmann/json, doctest, CMake/CTest.

## Global Constraints

- Preserve `audio.pcm`, `audio-microphone.pcm`, and `audio-system.pcm` as authoritative recovery inputs until a later storage migration.
- Never fail or stop capture merely because incremental M4A preparation fails; discard the staging candidate and retain the PCM fallback.
- A candidate is reusable only when session id, source, sample count, PCM digests, M4A digest, and decoded M4A duration all match.
- `finish-live` remains idempotent and must recover all existing sessions that do not contain the new checkpoint.
- Do not emit WAV artifacts in the default M4A mode.
- The published artifact remains one mono AAC-LC, 16 kHz, 48 kbps `recording.m4a`.
- No new third-party dependency.

---

### Task 0: Make sidecar abort able to interrupt a blocked transport

**Files:**
- Modify: `src/nano/sidecar_client.cpp`
- Modify: `src/nano/process_transport.cpp`
- Modify: `tests/test_nano_pipeline.cpp`

**Interfaces:**
- Produces: `NanoSidecarClient::abort()` terminates the currently active transport before joining its supervisor thread.
- Produces: Windows process termination cannot deadlock behind a synchronous pipe write.

- [ ] **Step 1: Write a failing blocked-send cancellation test**

Add a fake transport whose `send_line("audio.appended")` blocks until `terminate()` is called. Start a client, wait until the blocked send is entered, invoke `abort()` on a worker future, and require it to resolve within 250 ms with exactly one termination. If the assertion fails, release the fake manually before joining so the test process itself never hangs.

- [ ] **Step 2: Run the test and verify RED**

```powershell
cmake --build out/build/windows-release --target test_nano_pipeline --config Release
ctest --test-dir out/build/windows-release -C Release -R nano_pipeline --output-on-failure
```

Expected: the new assertion times out because `active_transport` is never assigned and `abort()` waits indefinitely in `supervisor.join()` until the test releases the fake.

- [ ] **Step 3: Publish active transport ownership and make termination non-blocking**

Hold the active transport in shared lifetime-managed storage visible to both the supervisor and `abort()`. Install it under the client mutex immediately after creation and clear it under the same mutex before destruction. In `abort()`, mark aborted, copy the active transport, release the client mutex, terminate the copy, notify, then join. On Windows, terminate/kill the child process before waiting for the pipe input mutex so a blocked synchronous `WriteFile` is released by reader shutdown; then close handles and reap the process.

- [ ] **Step 4: Run the test and verify GREEN**

Run the commands from Step 2.

Expected: `nano_pipeline` passes and blocked transport cancellation completes within the bound.

- [ ] **Step 5: Commit**

```powershell
git add src/nano/sidecar_client.cpp src/nano/process_transport.cpp tests/test_nano_pipeline.cpp
git commit -m "fix(nano): cancel blocked sidecar transport on interrupt"
```

### Task 1: Add the incremental FFmpeg writer

**Files:**
- Create: `include/funasr_portable/live_m4a_writer.hpp`
- Create: `src/audio/live_m4a_writer.cpp`
- Create: `tests/test_live_m4a_writer.cpp`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Produces: `LiveM4aWriter::create(directory, session_id, source)`, `append_mono(samples)`, `append_conference(microphone, system)`, `finish(duration_samples)`, and `abandon()`.
- Produces: `LiveM4aCheckpoint` containing schema version, session id, source, duration samples, PCM SHA-256 values, M4A SHA-256, and byte size.
- Consumes: the existing 16 kHz signed-16 PCM geometry and `verify_m4a_export`.

- [ ] **Step 1: Write failing writer tests**

Add doctest cases that create offline and online writers, append multiple non-frame-aligned chunks, call `finish`, and assert that `recording.m4a` decodes to the exact requested duration within one AAC frame, the online average is the half-gain mix, `recording.m4a.capture.json` contains the exact session/source/sample contract, and no staging file remains. Add a failure case that calls `abandon()` and asserts that neither final file nor checkpoint is published.

- [ ] **Step 2: Run the new test target and verify RED**

Run:

```powershell
cmake --build out/build/windows-release --target test_live_m4a_writer --config Release
ctest --test-dir out/build/windows-release -C Release -R live_m4a_writer --output-on-failure
```

Expected: build failure because `live_m4a_writer.hpp` and the target do not exist.

- [ ] **Step 3: Implement the minimal streaming writer**

Define this public shape:

```cpp
struct LiveM4aCheckpoint {
    int schema_version{1};
    std::string session_id;
    NanoSessionSource source{NanoSessionSource::offline};
    std::uint64_t duration_samples{};
    std::optional<std::string> mono_pcm_sha256;
    std::optional<std::string> microphone_pcm_sha256;
    std::optional<std::string> system_pcm_sha256;
    std::string m4a_sha256;
    std::uint64_t m4a_byte_size{};
};

class LiveM4aWriter {
public:
    static std::unique_ptr<LiveM4aWriter> create(
        const std::filesystem::path& directory,
        std::string session_id,
        NanoSessionSource source
    );
    void append_mono(std::span<const std::int16_t> samples);
    void append_conference(
        std::span<const std::int16_t> microphone,
        std::span<const std::int16_t> system
    );
    LiveM4aCheckpoint finish(std::uint64_t duration_samples);
    void abandon() noexcept;
    ~LiveM4aWriter();
};
```

Reuse the encoder geometry in `m4a_export.cpp`. Open `recording.m4a.staging`; submit continuous AAC frames as capture arrives; pad only the final AAC frame; write the MP4 trailer; flush; decode-verify the staging file once; atomically replace `recording.m4a`; compare the published byte size and SHA-256 with the verified staging file; then atomically write `recording.m4a.capture.json`. The destructor calls `abandon()` unless `finish()` committed. Durable PCM remains the crash-recovery path before the MP4 trailer is committed.

- [ ] **Step 4: Run writer tests and verify GREEN**

Run the two commands from Step 2.

Expected: `live_m4a_writer` passes with zero failures.

- [ ] **Step 5: Commit**

```powershell
git add CMakeLists.txt include/funasr_portable/live_m4a_writer.hpp src/audio/live_m4a_writer.cpp tests/test_live_m4a_writer.cpp
git commit -m "feat(media): encode live m4a during capture"
```

### Task 2: Feed the writer from fresh live pipelines without weakening PCM recovery

**Files:**
- Modify: `src/nano/meeting_pipeline.cpp`
- Modify: `tests/test_nano_pipeline.cpp`

**Interfaces:**
- Consumes: `LiveM4aWriter` from Task 1.
- Produces: fresh pipelines publish a capture checkpoint on graceful stop or explicit interrupt; resumed pipelines intentionally use the existing PCM fallback.

- [ ] **Step 1: Write failing pipeline tests**

Add tests proving that a fresh offline pipeline and a fresh online pipeline feed every accepted sample to the writer and publish the checkpoint before the sidecar drain completes. Add tests proving that explicit interrupt also publishes the checkpoint, while `continue_capture`, `abort`, and an injected writer failure leave PCM intact and allow session recovery.

- [ ] **Step 2: Verify RED**

```powershell
cmake --build out/build/windows-release --target test_nano_pipeline --config Release
ctest --test-dir out/build/windows-release -C Release -R nano_pipeline --output-on-failure
```

Expected: assertions fail because the pipeline does not create or feed an incremental writer.

- [ ] **Step 3: Implement pipeline ownership**

Add `std::unique_ptr<LiveM4aWriter> live_m4a` to `NanoMeetingPipeline::Impl`. Create it only in `NanoMeetingPipeline::create`. In `append_audio` and `append_conference_audio`, first durably append PCM through `NanoSessionStore`, then feed the same accepted samples to the writer. Catch writer exceptions, call `abandon`, reset the pointer, and continue capture. In `stop_capture` and explicit `interrupt_capture`, finish the writer for `captured_end_sample` before transitioning the durable session to `capture_stopped`; on finish failure, abandon it and continue the existing stop path. In abort paths, abandon staging output.

- [ ] **Step 4: Verify GREEN**

Run the commands from Step 2 and the `live_m4a_writer` test from Task 1.

Expected: both targets pass.

- [ ] **Step 5: Commit**

```powershell
git add src/nano/meeting_pipeline.cpp tests/test_nano_pipeline.cpp
git commit -m "feat(nano): stage m4a while recording live audio"
```

### Task 3: Adopt capture-produced M4A during `finish-live`

**Files:**
- Modify: `include/funasr_portable/live_artifacts.hpp`
- Modify: `src/nano/live_artifacts.cpp`
- Modify: `tests/test_live_artifacts.cpp`
- Modify: `tests/test_live_finish.cpp`

**Interfaces:**
- Consumes: `recording.m4a` and `recording.m4a.capture.json` from Task 2.
- Produces: `publish_live_artifacts` either adopts the verified capture candidate or executes `export_mixed_m4a` exactly as before.

- [ ] **Step 1: Write failing adoption and fallback tests**

Create a completed session with a valid checkpoint and assert that `finish-live` preserves the M4A bytes and modification time while publishing the normal one-artifact manifest. Parameterize corruption cases for wrong session id, wrong source, wrong sample count, changed equal-length PCM, changed M4A, missing checkpoint, missing M4A, and invalid AAC; each must rebuild from PCM and publish a valid result. Retain existing retry/idempotency assertions.

- [ ] **Step 2: Verify RED**

```powershell
cmake --build out/build/windows-release --target test_live_artifacts test_live_finish --config Release
ctest --test-dir out/build/windows-release -C Release -R "live_artifacts|live_finish" --output-on-failure
```

Expected: the valid-candidate test fails because publication always rebuilds when no prior formal artifact manifest exists.

- [ ] **Step 3: Implement checkpoint adoption**

Load the checkpoint defensively. Require exact session/source/duration matches, exact PCM lengths and SHA-256 values, exact M4A byte size and SHA-256, and one successful `verify_m4a_export`. When valid, construct the existing authoritative-input provenance and playback artifact from that file. When invalid, remove only the checkpoint/candidate pair and call the existing full PCM exporter. Never reject an otherwise recoverable session because the optional candidate is invalid.

- [ ] **Step 4: Verify GREEN**

Run the commands from Step 2.

Expected: both targets pass.

- [ ] **Step 5: Commit**

```powershell
git add include/funasr_portable/live_artifacts.hpp src/nano/live_artifacts.cpp tests/test_live_artifacts.cpp tests/test_live_finish.cpp
git commit -m "feat(media): reuse verified live m4a at finish"
```

### Task 4: Remove redundant full-file decode verification

**Files:**
- Modify: `include/funasr_portable/m4a_export.hpp`
- Modify: `src/audio/m4a_export.cpp`
- Modify: `src/nano/live_artifacts.cpp`
- Modify: `tests/test_m4a_export.cpp`

**Interfaces:**
- Produces: `export_mixed_m4a` performs one full decode verification before atomic publication and verifies post-publication identity by byte size plus SHA-256, not another decode.
- Consumes: the existing corruption and atomic replacement guarantees.

- [ ] **Step 1: Write failing verification-count and corruption tests**

Introduce an internal verifier callback seam scoped to `m4a_export.cpp` tests. Assert one decode-verifier invocation for a new export, zero extra invocation in `publish_live_artifacts` after a successful export, preservation of the previous output on staging verification failure, and rejection of late AAC corruption.

- [ ] **Step 2: Verify RED**

```powershell
cmake --build out/build/windows-release --target test_m4a_export test_live_artifacts --config Release
ctest --test-dir out/build/windows-release -C Release -R "m4a_export|live_artifacts" --output-on-failure
```

Expected: verification-count assertions report the current repeated full decodes.

- [ ] **Step 3: Implement the minimal deduplication**

Keep the staging decode before replacement. Record its byte size and SHA-256, atomically replace the destination, flush the directory, then require that the published file has the same size and SHA-256. Return the already verified result to `publish_live_artifacts`; call `verify_m4a_export` only for an adopted/reused file, not immediately after `export_mixed_m4a` returns.

- [ ] **Step 4: Verify GREEN**

Run the commands from Step 2.

Expected: both targets pass and all corruption tests remain green.

- [ ] **Step 5: Commit**

```powershell
git add include/funasr_portable/m4a_export.hpp src/audio/m4a_export.cpp src/nano/live_artifacts.cpp tests/test_m4a_export.cpp
git commit -m "perf(media): avoid repeated m4a decode verification"
```

### Task 5: Document, benchmark, and run the Runtime regression suite

**Files:**
- Modify: `README.md`
- Create: `tests/benchmark_live_finish.cpp`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Produces: documented normal/fallback behavior and a repeatable long-recording stop benchmark.

- [ ] **Step 1: Add the benchmark contract**

Create a benchmark that generates equivalent 1-hour mono and two-track sessions, measures incremental append cost, graceful writer finish, candidate adoption, and legacy full export separately, and prints milliseconds plus processed-audio/elapsed-time ratio. It must return nonzero if the adopted finish path changes duration, codec, channel count, or sample rate.

- [ ] **Step 2: Update Runtime documentation**

Document that fresh captures stage M4A while retaining PCM recovery authority; resumed/legacy captures may use full export; only `artifacts.json` makes playback formal; and capture-produced candidates are private session files until verified by `finish-live`.

- [ ] **Step 3: Run focused and full verification**

```powershell
cmake --build out/build/windows-release --config Release
ctest --test-dir out/build/windows-release -C Release -R "live_m4a_writer|nano_pipeline|m4a_export|live_artifacts|live_finish" --output-on-failure
ctest --test-dir out/build/windows-release -C Release --output-on-failure
```

Expected: all tests pass with zero failures.

- [ ] **Step 4: Run the benchmark and retain its output in the handoff**

```powershell
& 'out/build/windows-release/Release/benchmark_live_finish.exe'
```

Expected: adopted finish is independent of full AAC encoding time and materially faster than legacy full export; exact measured values are reported rather than assumed.

- [ ] **Step 5: Commit**

```powershell
git add README.md CMakeLists.txt tests/benchmark_live_finish.cpp
git commit -m "docs(media): document incremental live m4a lifecycle"
```

## Self-Review

- Spec coverage: a blocked sidecar can be cancelled; normal long recordings avoid stop-time full encoding; failures retain PCM fallback; online mixing, interruption, resume, corruption, retry, and idempotency are covered.
- Placeholder scan: no deferred implementation step or unspecified error path remains.
- Type consistency: `LiveM4aCheckpoint` and `LiveM4aWriter` are defined in Task 1 and consumed unchanged by Tasks 2–4.
