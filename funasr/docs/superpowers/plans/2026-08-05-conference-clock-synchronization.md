# Conference Clock Synchronization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Align microphone and system capture from different native sample rates and independent device clocks onto one timestamped 16 kHz session timeline before AEC, durable storage, and recognition.

**Architecture:** Extend `IAudioCapture` with a backward-compatible timestamped packet read, add a platform-independent `ConferenceTimelineSynchronizer`, then integrate native timestamps from WASAPI, CoreAudio, and ScreenCaptureKit. `ConferenceCapture` remains the sole AEC/mixing boundary, but it consumes aligned 10 ms blocks and exposes synchronization diagnostics.

**Tech Stack:** C++20, CMake 3.28+, doctest, WASAPI/QPC, CoreAudio host time, CoreMedia timestamps, libswresample, WebRTC AEC3.

## Global Constraints

- Authoritative recognition and recovery inputs remain separate AEC-clean microphone and original system PCM tracks.
- Both aligned tracks remain 16 kHz, mono, signed 16-bit PCM.
- Mixed audio is not introduced by this plan and cannot affect transcript output.
- Existing `IAudioCapture::read()` callers remain source compatible.
- Drift correction changes a source by at most one sample per emitted 10 ms block.
- Native timestamp gaps or overlaps of at least 20 ms are explicit discontinuities, not drift.
- Before origin, each source is pulled fairly into a 32,000-sample (two-second) horizon; at most one indivisible adapter packet may be staged beyond it, and reaching the bound returns `Timeout` backpressure.
- Restart stops and joins both prior producers before synchronization, diagnostics, and AEC are reset or a new producer starts.
- CoreAudio and ScreenCaptureKit timestamps share the Core Media host-clock epoch. Every ScreenCaptureKit PTS is converted from its generation-bound stream synchronization clock to `CMClockGetHostTimeClock()`; callback receipt time must never be used as an anchor. Successive mapped ScreenCaptureKit observations, adjusted for the normalizer's exact pending native-frame duration, must remain visible to the conference drift estimator.
- Existing durable session directories and JSON schemas remain byte compatible in this plan.
- Windows x64 and macOS arm64 remain supported; platform-specific behavior is verified on its native host.

---

## File Structure

- `include/funasr_portable/capture.hpp` — capture packet API and public synchronization diagnostics.
- `include/funasr_portable/conference_timeline.hpp` — portable synchronizer interface.
- `src/audio/conference_timeline.cpp` — timestamp mapping, drift correction, gap/overlap handling, and aligned block emission.
- `src/audio/conference_capture.cpp` — source pulling, synchronizer integration, AEC, and diagnostic aggregation.
- `src/audio/wasapi_capture.cpp` — QPC timestamp propagation and normalized PCM sample-rate metadata.
- `src/audio/coreaudio_capture.cpp` — CoreAudio host-time propagation through normalization.
- `src/audio/sckit_capture.mm` — ScreenCaptureKit PTS-to-host-time mapping through normalization.
- `tests/test_capture_timestamps.cpp` — default timestamped-read compatibility behavior.
- `tests/test_conference_timeline.cpp` — pure synchronization and drift tests.
- `tests/test_conference_capture.cpp` — AEC integration and existing behavior regression tests.
- `CMakeLists.txt` — compile the new source and tests.

### Task 1: Timestamped capture packet contract

**Files:**
- Modify: `include/funasr_portable/capture.hpp`
- Modify: `src/audio/conference_capture.cpp`
- Create: `tests/test_capture_timestamps.cpp`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Consumes: existing `IAudioCapture::read(std::vector<std::int16_t>&, std::chrono::milliseconds)`.
- Produces: `CapturePacket` and `IAudioCapture::read_packet(CapturePacket&, std::chrono::milliseconds)`.

- [ ] **Step 1: Write the failing compatibility test**

Add a fake capture that implements only `read()` and assert that `read_packet()` returns the same samples with no native timestamp:

```cpp
TEST_CASE("timestamped capture read adapts legacy sequential sources") {
    LegacyCapture capture({1, 2, 3});
    portable::CapturePacket packet;
    CHECK(capture.read_packet(packet, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Data);
    CHECK(packet.samples == std::vector<std::int16_t>{1, 2, 3});
    CHECK_FALSE(packet.first_sample_time_ns.has_value());
    CHECK_FALSE(packet.native_timestamp);
    CHECK(packet.sample_rate == 16000);
}
```

- [ ] **Step 2: Build the test and verify RED**

Run:

```powershell
cmake --build --preset windows-debug --target funasr_portable_tests
out/build/windows-debug/Debug/funasr_portable_tests.exe --test-case="*timestamped capture*"
```

Expected: compilation fails because `CapturePacket` and `read_packet` do not exist.

- [ ] **Step 3: Add the minimal compatibility API**

Add:

```cpp
struct CapturePacket {
    std::vector<std::int16_t> samples;
    std::optional<std::int64_t> first_sample_time_ns;
    int sample_rate{16000};
    bool native_timestamp{};
};
```

Add a non-pure virtual `read_packet` whose default implementation clears the packet, delegates to `read`, and leaves the timestamp absent. Keep `read()` pure virtual.

- [ ] **Step 4: Rebuild and verify GREEN**

Run the Task 1 command again. Expected: the new test passes and existing capture tests still compile.

- [ ] **Step 5: Commit**

```powershell
git add CMakeLists.txt include/funasr_portable/capture.hpp src/audio/conference_capture.cpp tests/test_capture_timestamps.cpp
git commit -m "feat(capture): add timestamped packet contract"
```

### Task 2: Portable conference timeline synchronizer

**Files:**
- Create: `include/funasr_portable/conference_timeline.hpp`
- Create: `src/audio/conference_timeline.cpp`
- Create: `tests/test_conference_timeline.cpp`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Consumes: `CapturePacket` from Task 1.
- Produces:
  - `ConferenceTimelineSynchronizer::push_microphone(CapturePacket)`;
  - `ConferenceTimelineSynchronizer::push_system(CapturePacket)`;
  - `ConferenceTimelineSynchronizer::finish_microphone()` and `finish_system()`;
  - `std::optional<ConferenceAudioFrame> pop()`;
  - `ConferenceSynchronizationStats stats() const`.

- [ ] **Step 1: Write failing startup-alignment tests**

Create packets with 160 samples and timestamps 50 ms apart. Assert that the earlier source is paired with silence for five blocks and both sources align from block six. Add a second test using arbitrary 73- and 91-sample packet sizes and assert every emitted frame contains equal microphone/system lengths of at most 160 samples.

- [ ] **Step 2: Verify startup tests are RED**

Run:

```powershell
cmake --build --preset windows-debug --target funasr_portable_tests
out/build/windows-debug/Debug/funasr_portable_tests.exe --test-case="*conference timeline*"
```

Expected: compilation fails because the synchronizer header does not exist.

- [ ] **Step 3: Implement canonical timestamp placement**

Implement a shared origin and per-source queues. Convert nanoseconds to canonical samples with an overflow-safe integer calculation:

```cpp
std::int64_t time_to_sample(std::int64_t time_ns, std::int64_t origin_ns) {
    const auto delta = time_ns - origin_ns;
    return static_cast<std::int64_t>(std::llround(
        static_cast<long double>(delta) * 16000.0L / 1'000'000'000.0L
    ));
}
```

Delay emission until both sources have either produced their first packet or have finished. Missing time before a source's first sample is emitted as silence.

- [ ] **Step 4: Verify startup tests are GREEN**

Run the Task 2 command. Expected: both startup tests pass.

- [ ] **Step 5: Write failing gap and overlap tests**

Add tests proving a 40 ms timestamp gap emits four silent blocks and a 40 ms overlap never rewrites already emitted samples. Assert `gap_samples` and `overlap_samples` diagnostics equal 640.

- [ ] **Step 6: Implement explicit discontinuities**

For absolute timing error of 320 samples or more, insert silence or trim overlapped input. Record the exact affected sample count. Never move the shared output cursor backward.

- [ ] **Step 7: Verify discontinuity tests are GREEN**

Run the Task 2 command. Expected: all conference timeline tests pass.

- [ ] **Step 8: Write the failing drift test**

Simulate two hours in one-second packets. The microphone timestamp advances at +200 ppm relative to the system clock. Assert:

```cpp
CHECK(std::abs(stats.microphone.correction_samples) >= 1400);
CHECK(stats.microphone.gap_samples == 0);
CHECK(stats.microphone.overlap_samples == 0);
CHECK(std::abs(stats.microphone.estimated_drift_ppm - 200.0) <= 5.0);
CHECK(std::abs(stats.microphone.timeline_error_samples) < 160);
```

- [ ] **Step 9: Implement bounded gradual correction**

For absolute timing error below 320 samples, adjust packet output length with linear interpolation. Limit each packet's correction to `ceil(packet.samples.size() / 160)` samples, which is at most one sample per future 10 ms block. Accumulate residual error naturally through the next absolute timestamp comparison. Estimate drift from the first and latest native timestamp/sample-count observations, excluding explicit discontinuities.

- [ ] **Step 10: Verify drift test and full synchronizer suite**

Run the Task 2 command. Expected: startup, packet-boundary, discontinuity, and ±200 ppm tests pass.

- [ ] **Step 11: Commit**

```powershell
git add CMakeLists.txt include/funasr_portable/conference_timeline.hpp src/audio/conference_timeline.cpp tests/test_conference_timeline.cpp
git commit -m "feat(capture): align conference sources on a shared clock"
```

### Task 3: Integrate synchronization before AEC

**Files:**
- Modify: `include/funasr_portable/capture.hpp`
- Modify: `src/audio/conference_capture.cpp`
- Modify: `tests/test_conference_capture.cpp`

**Interfaces:**
- Consumes: `ConferenceTimelineSynchronizer` from Task 2 and `IAudioCapture::read_packet` from Task 1.
- Produces: aligned `ConferenceAudioFrame` values and `ConferenceCapture::synchronization_stats()`.

- [ ] **Step 1: Write a failing AEC alignment test**

Create timestamped fake microphone and system captures with a 30 ms startup offset. Feed distinctive ascending sample values and assert the AEC spy receives three silent microphone blocks followed by blocks whose render and capture timestamps correspond to the same canonical interval.

- [ ] **Step 2: Verify RED**

Run:

```powershell
cmake --build --preset windows-debug --target funasr_portable_tests
out/build/windows-debug/Debug/funasr_portable_tests.exe --test-case="*conference capture*"
```

Expected: the new test fails because `ConferenceCapture` still pairs reads by availability.

- [ ] **Step 3: Route packets through the synchronizer**

Replace direct source-buffer pairing with `read_packet`, push packets into the synchronizer, and invoke AEC only on frames returned by `pop()`. Preserve the existing timeout policy, source-finish draining, near-end gate, diagnostics, errors, and public `read()`/`read_channels()` behavior.

- [ ] **Step 4: Verify GREEN and existing conference behavior**

Run the Task 3 command. Expected: every existing and new conference-capture test passes.

- [ ] **Step 5: Commit**

```powershell
git add include/funasr_portable/capture.hpp src/audio/conference_capture.cpp tests/test_conference_capture.cpp
git commit -m "feat(capture): synchronize conference audio before AEC"
```

### Task 4: Propagate Windows WASAPI QPC timestamps

**Files:**
- Modify: `src/audio/wasapi_capture.cpp`
- Modify: `tests/test_capture_timestamps.cpp`

**Interfaces:**
- Consumes: WASAPI `qpc_position` in 100 ns units and `CapturePacket`.
- Produces: native timestamped packets for microphone and system loopback.

- [ ] **Step 1: Write failing QPC conversion tests**

Extract a portable helper and assert `12'345'678` 100 ns units becomes `1'234'567'800` ns. Add tests that draining queued packets preserves the first packet timestamp and represented PCM sample rate.

- [ ] **Step 2: Verify RED**

Run the timestamped-capture test command from Task 1. Expected: compilation fails because the conversion helper and timestamped queue entry do not exist.

- [ ] **Step 3: Store timestamped WASAPI queue entries**

Replace queued raw vectors with packet records. Preserve the first packet QPC position while combining queued buffers, expose 16,000 as the sample rate represented by the normalized PCM, set `native_timestamp = true`, and keep legacy `read()` as a wrapper around `read_packet()`.

- [ ] **Step 4: Verify GREEN**

Run the Task 1 test command. Expected: QPC conversion and queue tests pass.

- [ ] **Step 5: Commit**

```powershell
git add src/audio/wasapi_capture.cpp tests/test_capture_timestamps.cpp
git commit -m "feat(capture): preserve WASAPI packet timestamps"
```

### Task 5: Propagate macOS capture timestamps

**Files:**
- Modify: `src/audio/coreaudio_capture.cpp`
- Modify: `src/audio/sckit_capture.mm`
- Create: `include/funasr_portable/apple_capture_clock.hpp`
- Create: `src/audio/apple_capture_clock.cpp`
- Modify: `tests/test_apple_capture_format.cpp`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Consumes: CoreAudio host time, ScreenCaptureKit `CMSampleBuffer` PTS plus the generation-bound stream synchronization clock, and normalized output counts.
- Produces: host-monotonic `first_sample_time_ns` values for both macOS sources.

- [ ] **Step 1: Write failing synchronization-clock conversion tests**

Test the portable seam used by production to map a ScreenCaptureKit PTS and an optional synchronization-clock conversion result to checked host nanoseconds. Verify that callback delivery delay cannot affect the result, synchronization mode rejects missing or invalid conversions, clock absence fails closed, legacy direct-host PTS is used only in its explicit mode, and stale generations cannot replace the current mapping. Retain the existing rational anchor tests for positive offsets, negative pre-roll offsets, and exact integer rounding at 44.1 and 48 kHz time bases.

- [ ] **Step 2: Verify RED on the macOS worker**

Run:

```bash
cmake --build --preset macos-release --target funasr_portable_tests -j4
./out/build/macos-release/funasr_portable_tests --test-case="*Apple capture clock*"
```

Expected: compilation fails because `apple_capture_clock.hpp` does not exist.

- [ ] **Step 3: Implement host-clock conversion**

CoreAudio packets use `AudioConvertHostTimeToNanos(inTimeStamp->mHostTime)`. For every ScreenCaptureKit sample buffer, convert both `CMSampleBufferGetPresentationTimeStamp` and the end PTS (`PTS + frames / native_rate`) from that generation's retained `SCStream` synchronization clock to `CMClockGetHostTimeClock()` with `CMSyncConvertTime`, then convert the resulting rational times to checked nanoseconds before mutating the normalizer. Resolve the newer clock property with a typed Objective-C runtime selector so older SDKs still compile. Selector absence alone selects the documented legacy direct-host-clock PTS interpretation; a present but null clock or an invalid conversion fails closed. Never sample callback receipt time.

The production-called portable tracker keeps cumulative native input frames and normalized emitted samples for one uninterrupted normalizer segment. At callback start it computes the exact rational pending duration `input_frames / native_rate - emitted_samples / 16000`, rounds only that duration to the nearest nanosecond with half-way values away from zero, and subtracts it from the successive mapped start PTS. This preparation is validated, including monotonicity, before the normalizer consumes input; afterward an opaque revision-bound token commits the actual emitted count. A short backwards mapping becomes an explicit old-tail/new-segment boundary before mutation. An impossible post-mutation commit failure invalidates both normalizer and tracker so terminal handling cannot publish a tail against stale counters. Empty output records the input observation without publishing a packet. Stop/error flushes use the last mapped end PTS; format, epoch, and discontinuity changes flush the old tail before resetting counters and anchoring the new segment. Checked arithmetic rejects overflow, negative pending duration, invalid boundaries, and a backwards packet timestamp within a segment.

- [ ] **Step 4: Verify GREEN on macOS**

Run the Task 5 command. Expected: Apple clock and existing capture-format tests pass.

- [ ] **Step 5: Commit**

```bash
git add CMakeLists.txt include/funasr_portable/apple_capture_clock.hpp src/audio/apple_capture_clock.cpp src/audio/coreaudio_capture.cpp src/audio/sckit_capture.mm tests/test_apple_capture_format.cpp
git commit -m "feat(capture): preserve macOS source timestamps"
```

### Task 6: Diagnostics and cross-platform regression verification

**Files:**
- Modify: `include/funasr_portable/capture.hpp`
- Modify: `src/audio/aec_diagnostics.cpp`
- Modify: `tests/test_aec_diagnostics.cpp`
- Modify: `README.md`

**Interfaces:**
- Consumes: `ConferenceSynchronizationStats`.
- Produces: stable diagnostic fields for source timestamp authority, initial offset, estimated drift ppm, correction samples, gap samples, and overlap samples.

- [ ] **Step 1: Write failing diagnostics tests**

Assert the AEC diagnostic log contains exact keys:

```text
microphone_native_timestamp=true
system_native_timestamp=true
microphone_drift_ppm=200
microphone_correction_samples=1440
microphone_gap_samples=0
microphone_overlap_samples=0
```

- [ ] **Step 2: Verify RED**

Run:

```powershell
cmake --build --preset windows-debug --target funasr_portable_tests
out/build/windows-debug/Debug/funasr_portable_tests.exe --test-case="*AEC diagnostic*"
```

Expected: the new synchronization fields are absent.

- [ ] **Step 3: Publish diagnostics and document behavior**

Pass final synchronization stats to the diagnostic sink, write stable key/value fields, and document that different native sample rates are normalized while independent device clocks are aligned before AEC. State explicitly that mixed exports are non-authoritative.

- [ ] **Step 4: Run focused Windows verification**

```powershell
cmake --build --preset windows-debug --target funasr_portable_tests
out/build/windows-debug/Debug/funasr_portable_tests.exe --test-case="*timestamped capture*,*conference timeline*,*conference capture*,*AEC*"
```

Expected: all selected doctest cases pass with zero failures.

- [ ] **Step 5: Run the full Windows suite**

```powershell
cmake --build --preset windows-debug
ctest --preset windows-debug
```

Expected: all configured Windows tests pass.

- [ ] **Step 6: Run the full macOS suite on the macOS worker**

```bash
cmake --build --preset macos-release -j4
ctest --preset macos-release
```

Expected: all configured macOS tests pass.

- [ ] **Step 7: Commit**

```powershell
git add README.md include/funasr_portable/capture.hpp src/audio/aec_diagnostics.cpp tests/test_aec_diagnostics.cpp
git commit -m "docs(capture): report conference clock synchronization"
```

## Final Whole-Branch Review Corrections

The final review makes the following implementation details part of this plan's
contract:

1. `CapturePacket::sample_rate` is the rate represented by `samples`; normalized
   production packets therefore report 16,000. It does not report the hardware
   input rate.
2. Before the shared origin exists, `ConferenceCapture` attempts at most one fair
   pull per source per read cycle. The synchronizer accepts at most 32,000 samples
   per source and exposes both that two-second horizon and current pre-origin
   counts. One whole adapter packet that crosses the limit is retained in a single
   staging slot. At the bound, reads return `Timeout`; accepted audio is never
   split, discarded, or rewritten.
3. A source with non-empty `error()` is not a clean finish. Its originating error
   is checked before and immediately after each adapter read; a packet returned
   alongside a visible terminal error is rejected. The first source error remains
   authoritative even if AEC later fails while draining. Both producers are
   aborted through a source-compatible default virtual hook, both synchronizer
   inputs are finished, and only already accepted audio is drained.
4. `ConferenceCapture::start()` is an explicit restart when a session is active:
   stop and join both old children first, reset session state and AEC next, then
   start new children. Partial start failure aborts every attempted child. The
   source-compatible default `IEchoCanceller::reset()` keeps legacy implementations
   valid; WebRTC reset recreates adaptive state and clears all session statistics.
   CoreAudio abort follows an explicit teardown plan so a partially allocated or
   initialized `AudioUnit` is uninitialized when needed and always disposed even
   if startup never set the adapter's started flag.
5. WASAPI clean stop preserves queued packets for `read_packet()` drain. A new
   start clears prior undrained packets. Timestamp-error and explicit-abort paths
   may discard queued samples only while counting those samples; timestamp error
   also preserves its originating error.
6. Apple terminal paths enqueue a normalizer tail before publishing `Finished`.
   ScreenCaptureKit latches the first generation-scoped error synchronously,
   grants one stop owner for the active generation, blocks restart while that
   owner drains the serial producer queue without holding the lifecycle mutex,
   and invalidates/clears state only when the same owner completes. CoreAudio
   real-time callbacks request terminal handling and a joined control worker does
   the flush/enqueue/publish sequence.
7. AEC diagnostic publication acquires a process-wide lock keyed by canonical
   output directory across the complete five-file backup, replacement, cleanup,
   and rollback transaction. Two sinks finishing concurrently in one directory
   must leave one coherent generation.
8. ScreenCaptureKit converts every valid sample-buffer PTS from the retained,
   generation-specific stream synchronization clock to the Core Media host clock
   with `CMSyncConvertTime`. The property is resolved through a typed runtime
   selector to preserve older-SDK compilation. Selector absence alone uses the
   legacy direct-host PTS interpretation; a present but unusable clock or invalid
    conversion terminates timestamp production. Callback arrival time is never a
    fallback.
9. ScreenCaptureKit packet timestamps use every successive mapped PTS after
   subtracting the exact rational duration still buffered by the streaming
   normalizer. The tracker advances native-frame observations even when a push
   emits no output, timestamps terminal tails from the last mapped end, and
   flushes the old segment before resetting on format, epoch, or discontinuity
   boundaries. Portable adapter tests run real normalization at +/-200 ppm and
   prove the conference synchronizer observes and corrects that drift without
   false gaps or overlaps.

Portable/Windows regression coverage is required for each correction. Objective-C++
and native CoreAudio/ScreenCaptureKit compilation and hardware behavior remain a
macOS CI/acceptance obligation and are not inferred from Windows seam tests.

## Follow-on Plans

After this plan is verified, create and execute these plans in order:

1. `2026-08-05-idempotent-live-finish.md` — make normal and interrupted completion use one durable `finish` transaction.
2. `2026-08-05-m4a-artifact-manifest.md` — add AAC-LC mixed export, verification, atomic publication, and `artifacts.json`.
3. `2026-08-05-live-session-service-protocol.md` — expose inspect, interrupt, continue, and finish over stdio.
4. `2026-08-05-workbench-media-session-migration.md` — switch Workbench to the protocol and delete duplicated media orchestration.
