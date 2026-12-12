# Durable Live Finish and Artifacts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make one idempotent FunASR `finish-live` operation recover a lease-free durable meeting, publish verified authoritative WAV tracks, optionally export a 48 kbit/s AAC-LC mixed M4A, and atomically commit `artifacts.json`.

**Architecture:** Keep capture and transcript state in `NanoSessionStore`. A finish coordinator holds the session lease through recovery and publication, delegates deterministic WAV/M4A creation to an artifact publisher, and commits the manifest last. The AAC exporter streams bounded PCM chunks through libavcodec/libavformat so meeting length does not determine memory use; Workbench and stdio protocol changes remain later slices.

**Tech Stack:** C++20, `std::filesystem`, nlohmann/json, FFmpeg libavformat/libavcodec/libavutil/libswresample, doctest, CMake/CTest.

## Global Constraints

- FunASR is the sole authority for durable media state and artifact publication.
- Authoritative inputs remain separate aligned 16 kHz mono PCM16 microphone and system tracks.
- Mixed M4A is playback-only and must never feed recovery, AEC, speaker extraction, or ASR.
- `recording.m4a` uses AAC-LC, 16 kHz mono, target bit rate 48 kbit/s, and gain 0.5 per input track.
- A microphone-only offline live session uses unity gain because there is no second source to sum.
- Encoding is streaming and bounded-memory; do not materialize a whole meeting or intermediate mixed PCM file.
- `artifacts.json` schema version 1 is the only publication contract and is committed after all requested files verify.
- A repeated identical finish request is idempotent and does not rewrite valid artifacts.
- Temporary files use the destination name plus `.tmp`, are never included in a manifest, and are removed after failure.
- `seal-live` remains compatible and publishes WAV artifacts without implicitly requesting M4A.
- Every production behavior is introduced by a failing test first.

---

### Task 1: Artifact manifest model and atomic store

**Files:**
- Create: `include/funasr_portable/live_artifacts.hpp`
- Create: `src/atomic_file.hpp`
- Create: `src/atomic_file.cpp`
- Create: `src/nano/live_artifacts.cpp`
- Create: `tests/test_live_artifacts.cpp`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Consumes: `sha256_file(const std::filesystem::path&)` from `hash.hpp`.
- Produces: `LiveArtifact`, `LiveArtifactManifest`, `load_live_artifact_manifest()`, `commit_live_artifact_manifest()`, plus internal durable file-replacement primitives shared with WAV/M4A publication.

- [ ] **Step 1: Add the manifest test target and failing round-trip tests**

Add `test_live_artifacts` to CMake and write tests that construct this exact public model:

```cpp
portable::LiveArtifactManifest manifest{
    .schema_version = 1,
    .session_id = "meeting-artifacts",
    .artifacts = {{
        .role = "authoritative",
        .source = "microphone",
        .path = "recording-microphone.wav",
        .container = "wav",
        .codec = "pcm_s16le",
        .sample_rate = 16000,
        .channels = 1,
        .duration_samples = 320,
        .byte_size = 684,
        .sha256 = std::string(64, 'a'),
    }},
};
portable::commit_live_artifact_manifest(directory, manifest);
CHECK(portable::load_live_artifact_manifest(directory) == manifest);
CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json.tmp"));
```

Also test rejection of schema versions other than `1`, absolute paths, `..` path traversal, duplicate relative paths, invalid SHA strings, and a destination named as a directory. Verify the previous valid `artifacts.json` remains byte-identical when a replacement commit fails.

- [ ] **Step 2: Run the target and verify RED**

Run:

```powershell
cmake --build --preset windows-debug --target test_live_artifacts -j4
```

Expected: compile or link failure because the manifest types/functions do not exist.

- [ ] **Step 3: Implement the public model and strict JSON conversion**

Declare exactly:

```cpp
struct LiveArtifact {
    std::string role;
    std::string source;
    std::filesystem::path path;
    std::string container;
    std::string codec;
    int sample_rate{};
    int channels{};
    std::uint64_t duration_samples{};
    std::uint64_t byte_size{};
    std::string sha256;
    bool operator==(const LiveArtifact&) const = default;
};

struct LiveArtifactManifest {
    int schema_version{1};
    std::string session_id;
    std::vector<LiveArtifact> artifacts;
    bool operator==(const LiveArtifactManifest&) const = default;
};

std::optional<LiveArtifactManifest> load_live_artifact_manifest(
    const std::filesystem::path& session_directory
);
void commit_live_artifact_manifest(
    const std::filesystem::path& session_directory,
    const LiveArtifactManifest& manifest
);
```

Serialize snake_case keys. Validate all fields before any write. Write formatted JSON plus one trailing newline to `artifacts.json.tmp`, flush the file, atomically replace `artifacts.json`, flush the directory, and remove the temporary on every exception. Move the generic platform durability behavior from `pcm_wav.cpp` behind `portable::detail::flush_file()`, `portable::detail::flush_directory()`, and `portable::detail::replace_file()` in `src/atomic_file.hpp`; keep their implementation in `src/atomic_file.cpp` and preserve the existing WAV error semantics.

- [ ] **Step 4: Run focused and existing WAV tests GREEN**

Run:

```powershell
cmake --build --preset windows-debug --target test_live_artifacts test_live_sealing -j4
ctest --test-dir out/build/windows-debug -C Debug -R "live_artifacts|live_sealing" --output-on-failure
```

Expected: both targets pass and no `.tmp` files remain.

- [ ] **Step 5: Commit**

```powershell
git add CMakeLists.txt include/funasr_portable/live_artifacts.hpp src/atomic_file.hpp src/atomic_file.cpp src/nano/live_artifacts.cpp tests/test_live_artifacts.cpp src/audio/pcm_wav.cpp
git commit -m "feat(media): add atomic live artifact manifest"
```

### Task 2: Streaming AAC-LC M4A exporter and verifier

**Files:**
- Create: `include/funasr_portable/m4a_export.hpp`
- Create: `src/audio/m4a_export.cpp`
- Create: `tests/test_m4a_export.cpp`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Consumes: one or two headerless little-endian PCM16 files and an exact sample count.
- Produces: `export_mixed_m4a()` and `verify_m4a_export()`.

- [ ] **Step 1: Write failing bounded-streaming and media-contract tests**

Create short deterministic PCM files, invoke:

```cpp
portable::M4aExportRequest request{
    .microphone_pcm = directory / "audio-microphone.pcm",
    .system_pcm = directory / "audio-system.pcm",
    .output = directory / "recording.m4a",
    .duration_samples = 32000,
};
const auto result = portable::export_mixed_m4a(request);
CHECK(result.codec == "aac-lc");
CHECK(result.sample_rate == 16000);
CHECK(result.channels == 1);
CHECK(result.duration_samples == 32000);
CHECK(result.byte_size == std::filesystem::file_size(request.output));
CHECK(portable::verify_m4a_export(request.output, 32000) == result);
CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.tmp"));
```

Use +12000 microphone and +12000 system constant input and decode the M4A with the existing `decode_audio()` to prove the average decoded amplitude is near +12000, not clipped +24000. Test one-source offline export, unequal PCM lengths, incomplete samples, zero samples, a corrupt pre-existing output, and a destination directory that forces publication failure. Require retry success and temporary cleanup.

- [ ] **Step 2: Run the target and verify RED**

Run:

```powershell
cmake --build --preset windows-debug --target test_m4a_export -j4
```

Expected: compile or link failure because the exporter API does not exist.

- [ ] **Step 3: Implement the exact exporter API**

Declare:

```cpp
struct M4aExportRequest {
    std::filesystem::path microphone_pcm;
    std::optional<std::filesystem::path> system_pcm;
    std::filesystem::path output;
    std::uint64_t duration_samples{};
};

struct M4aExportResult {
    std::string codec{"aac-lc"};
    int sample_rate{16000};
    int channels{1};
    std::uint64_t duration_samples{};
    std::uint64_t byte_size{};
    bool operator==(const M4aExportResult&) const = default;
};

M4aExportResult export_mixed_m4a(const M4aExportRequest& request);
M4aExportResult verify_m4a_export(
    const std::filesystem::path& path,
    std::uint64_t expected_duration_samples
);
```

The implementation must:

1. validate exact PCM byte lengths before creating a temporary;
2. read at most 4096 samples from each source per iteration;
3. compute each mixed sample as `(mic / 2) + (system / 2)` in 32-bit arithmetic;
4. configure the native AAC encoder for mono, 16 kHz, 48,000 bit/s, `FF_PROFILE_AAC_LOW`, and an encoder-supported sample format;
5. use `SwrContext` to convert S16 input to the encoder format;
6. submit full encoder frames, zero-pad only the encoder's final frame, and set packet timestamps/durations so the MP4 stream duration is the authoritative input sample count;
7. flush codec and container trailers, close and durability-flush the temporary;
8. reopen the temporary with libavformat and require one decodable AAC-LC audio stream, 16 kHz mono geometry, and container duration within one AAC frame of the expected duration;
9. atomically publish only after verification, then verify the final path again;
10. remove the temporary on every failure.

Treat every negative FFmpeg return code as an exception containing `av_strerror()` output. Use RAII for format, codec, frame, packet, and resampler ownership.

- [ ] **Step 4: Run exporter and decoder tests GREEN**

Run:

```powershell
cmake --build --preset windows-debug --target test_m4a_export funasr_portable_tests -j4
ctest --test-dir out/build/windows-debug -C Debug -R "m4a_export|funasr_portable_tests" --output-on-failure
```

Expected: M4A tests pass, decoded audio is non-empty and unclipped, and existing FFmpeg decode tests remain green.

- [ ] **Step 5: Commit**

```powershell
git add CMakeLists.txt include/funasr_portable/m4a_export.hpp src/audio/m4a_export.cpp tests/test_m4a_export.cpp
git commit -m "feat(media): export verified mixed AAC M4A"
```

### Task 3: Idempotent authoritative artifact publisher

**Files:**
- Modify: `include/funasr_portable/live_artifacts.hpp`
- Modify: `src/nano/live_artifacts.cpp`
- Modify: `include/funasr_portable/live_commands.hpp`
- Modify: `src/nano/live_commands.cpp`
- Modify: `tests/test_live_artifacts.cpp`
- Modify: `tests/test_live_sealing.cpp`

**Interfaces:**
- Consumes: a fully recovered `NanoSessionStore`, existing WAV sealer, M4A exporter, and hash API.
- Produces: `publish_live_artifacts()` returning the only committed media contract.

- [ ] **Step 1: Write failing publication and idempotency tests**

Add:

```cpp
struct LiveArtifactRequest {
    bool mixed_m4a{true};
    bool operator==(const LiveArtifactRequest&) const = default;
};

struct LiveArtifactPublication {
    NanoSessionSnapshot snapshot;
    LiveArtifactManifest manifest;
    std::filesystem::path manifest_path;
};

LiveArtifactPublication publish_live_artifacts(
    const std::filesystem::path& session_directory,
    LiveArtifactRequest request
);
```

Tests must prove:

- online publication has authoritative microphone/system WAV entries plus one playback mixed M4A entry;
- offline publication has one authoritative microphone WAV plus a microphone-only playback M4A;
- every manifest hash/size matches the committed file and all paths are relative;
- source PCM hashes are unchanged with M4A on versus off;
- identical retry preserves artifact bytes and last-write times;
- deleting/corrupting one derived artifact rebuilds it and republishes a valid manifest;
- failure before manifest commit leaves an earlier valid manifest untouched;
- publication rejects undrained, failed, aborted, and file-transcription sessions.

- [ ] **Step 2: Run focused tests and verify RED**

Run:

```powershell
cmake --build --preset windows-debug --target test_live_artifacts test_live_sealing -j4
ctest --test-dir out/build/windows-debug -C Debug -R "live_artifacts|live_sealing" --output-on-failure
```

Expected: new publication assertions fail because only raw WAV sealing exists.

- [ ] **Step 3: Implement publication with manifest-last ordering**

For each authoritative PCM track, call `finalize_pcm16_wav`, then create a `LiveArtifact` with role `authoritative`, source `microphone` or `system`, container `wav`, codec `pcm_s16le`, 16 kHz, mono, exact source sample count, file size, and SHA-256. When requested, export/verify `recording.m4a` and add role `playback`, source `mixed` for online or `microphone` for offline, container `m4a`, codec `aac`, and the same authoritative duration.

Before returning an existing manifest, verify its session identity, requested artifact set, geometry, byte sizes, SHA values, and media decodability. Otherwise rebuild only invalid/missing derived files and commit the complete new manifest last. `seal_live_session()` must delegate to this layer with `.mixed_m4a = false` and translate authoritative entries back to its legacy result.

- [ ] **Step 4: Run focused tests GREEN**

Run:

```powershell
cmake --build --preset windows-debug --target test_live_artifacts test_live_sealing -j4
ctest --test-dir out/build/windows-debug -C Debug -R "live_artifacts|live_sealing" --output-on-failure
```

Expected: all publication, retry, compatibility, and PCM immutability cases pass.

- [ ] **Step 5: Commit**

```powershell
git add include/funasr_portable/live_artifacts.hpp src/nano/live_artifacts.cpp include/funasr_portable/live_commands.hpp src/nano/live_commands.cpp tests/test_live_artifacts.cpp tests/test_live_sealing.cpp
git commit -m "feat(media): publish idempotent live artifacts"
```

### Task 4: Unified lease-safe `finish_live_session`

**Files:**
- Modify: `include/funasr_portable/live_commands.hpp`
- Modify: `src/nano/live_commands.cpp`
- Create: `tests/test_live_finish.cpp`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Consumes: `NanoMeetingPipeline::resume(..., NanoResumeMode::finalize)`, `SessionLease`, and `publish_live_artifacts()`.
- Produces: `finish_live_session()` for completed and interrupted/crashed sessions.

- [ ] **Step 1: Write failing state-machine tests with the real fake sidecar transport**

Declare:

```cpp
struct LiveFinishResult {
    NanoSessionSnapshot snapshot;
    LiveArtifactManifest manifest;
    std::filesystem::path manifest_path;
};

LiveFinishResult finish_live_session(
    const std::filesystem::path& session_directory,
    LiveArtifactRequest request,
    NanoSidecarClient::TransportFactory transport_factory,
    std::chrono::milliseconds timeout,
    NanoSidecarClient::EventSink observer = {}
);
```

Tests cover completed sessions (factory must not be invoked), `capture_stopped`, lease-free stale `capturing`, `finalizing`, a held lease returning `live_session_in_use`, duplicate finish producing one transcript tail and byte-identical artifacts, recovery timeout leaving no manifest, and export failure remaining retryable without altering authoritative PCM.

- [ ] **Step 2: Run and verify RED**

Run:

```powershell
cmake --build --preset windows-debug --target test_live_finish -j4
```

Expected: compile/link failure because `finish_live_session` is absent.

- [ ] **Step 3: Implement one lease owner through recovery and publication**

For an already completed session, acquire `SessionLease`, publish while it remains alive, and return. For any recoverable non-completed state, create `NanoMeetingPipeline::resume(..., finalize)`, wait for completion, publish before destroying the pipeline (therefore while its lease is held), and return. Map lease acquisition failure to exact code `live_session_in_use`; reject failed/aborted/non-recoverable states before starting the sidecar. Do not call the sidecar for an already completed session.

- [ ] **Step 4: Run finish, recovery, lease, and artifact tests GREEN**

Run:

```powershell
cmake --build --preset windows-debug --target test_live_finish test_live_recovery test_session_lease test_live_artifacts -j4
ctest --test-dir out/build/windows-debug -C Debug -R "live_finish|live_recovery|session_lease|live_artifacts" --output-on-failure
```

Expected: all state and concurrency cases pass.

- [ ] **Step 5: Commit**

```powershell
git add CMakeLists.txt include/funasr_portable/live_commands.hpp src/nano/live_commands.cpp tests/test_live_finish.cpp
git commit -m "feat(media): unify durable live finish"
```

### Task 5: `finish-live` CLI and legacy compatibility

**Files:**
- Modify: `include/funasr_portable/live_commands.hpp`
- Modify: `src/nano/live_commands.cpp`
- Modify: `src/cli.cpp`
- Modify: `tests/test_live_finish.cpp`
- Modify: `tests/test_live_sealing.cpp`
- Modify: `README.md`

**Interfaces:**
- Consumes: `finish_live_session()` and the existing model/config resolution used by `recover-live`.
- Produces: `finish-live --output DIR [--config FILE] [--m4a|--no-m4a] [--jsonl-events]`.

- [ ] **Step 1: Write failing CLI and JSON event tests**

Require `finish-live --help` to document the durable finish command and M4A choice. For a completed fixture, call `run_finish_live_command()` and assert one flushed event:

```json
{
  "kind": "live.finished",
  "sessionId": "meeting-a",
  "state": "completed",
  "manifestPath": ".../artifacts.json",
  "artifacts": [
    {"role":"authoritative","source":"microphone","path":"recording-microphone.wav"},
    {"role":"playback","source":"mixed","path":"recording.m4a"}
  ]
}
```

Test `--no-m4a`, duplicate calls, and error events with stable codes `live_session_in_use`, `live_finish_failed`, and retryable flags. Keep existing `inspect-live`, `recover-live`, and `seal-live` tests unchanged and green.

- [ ] **Step 2: Run CLI tests and verify RED**

Run:

```powershell
cmake --build --preset windows-debug --target test_live_finish test_live_sealing -j4
ctest --test-dir out/build/windows-debug -C Debug -R "live_finish|live_sealing" --output-on-failure
```

Expected: help/event tests fail because the command is missing.

- [ ] **Step 3: Wire the command without duplicating finish logic**

Add the CLI options, validate config/model manifest only when recovery is needed, construct the existing sidecar transport factory, call `finish_live_session`, and serialize paths as UTF-8. Human output prints the manifest path. JSON errors must contain `kind`, `code`, `message`, and `retryable`; do not expose a PID or raw temporary path.

Update README with the exact interruption-to-finish sequence and state that `recording.m4a` is playback-only while the two WAV tracks remain authoritative.

- [ ] **Step 4: Run focused and complete Windows verification GREEN**

Run:

```powershell
cmake --build --preset windows-debug -j4
ctest --preset windows-debug
git diff --check
```

Expected: full build succeeds, all CTest cases pass, and diff check is clean.

- [ ] **Step 5: Commit**

```powershell
git add include/funasr_portable/live_commands.hpp src/nano/live_commands.cpp src/cli.cpp tests/test_live_finish.cpp tests/test_live_sealing.cpp README.md
git commit -m "feat(cli): finish durable live sessions"
```

### Task 6: Native macOS verification and final review

**Files:**
- Modify only if verification exposes a tested portability defect.

**Interfaces:**
- Consumes: dedicated runner label `[self-hosted, macOS, ARM64, catalyst-funasr]` and `.github/workflows/macos-ci.yml`.
- Produces: reviewable branch with Windows and macOS evidence.

- [ ] **Step 1: Run a fresh Windows full suite**

Run:

```powershell
cmake --build --preset windows-debug -j4
ctest --preset windows-debug
```

Expected: all targets and tests pass from the final commit.

- [ ] **Step 2: Push and run the native macOS workflow**

Push the branch, open a draft PR to `main`, and require macOS Configure, full Build, and CTest to pass. The M4A tests must use the runner's FFmpeg libraries and decode the produced file rather than shelling out to an external `ffmpeg` executable.

- [ ] **Step 3: Review behavior and repository boundaries**

Inspect the whole diff for manifest path traversal, lease gaps, partial publication, unbounded allocations, AAC timestamp/duration errors, accidental mixed-audio ASR usage, and platform-specific cleanup leaks. Confirm no Workbench files or protocol contracts changed in this slice.

- [ ] **Step 4: Apply only tested review fixes**

For every defect, first add a failing regression test, run it RED, apply the minimal fix, then run it GREEN plus the affected suite.

- [ ] **Step 5: Final verification commit if needed**

```powershell
git status --short
git diff --check
git log --oneline --decorate -8
```

Expected: only intentional committed changes, clean diff, and both platform checks green.
