# macOS AEC3 Conference Capture Phase 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove loudspeaker echo from macOS conference microphone audio with WebRTC AEC3 before the existing headroom-aware single-channel FunASR pipeline.

**Architecture:** Build a pinned WebRTC APM static library behind a repository-owned C ABI shim, then wrap that ABI with an injectable C++ `IEchoCanceller`. `ConferenceCapture` reframes independently captured 16 kHz streams into 10 ms blocks, feeds system audio before microphone audio to AEC3, and mixes the cleaned microphone with the original system block. Optional diagnostics stream four atomic WAV files and an AEC run log without changing transcript formats.

**Tech Stack:** C++20, CMake/Ninja, WebRTC Audio Processing Module/AEC3, GN/depot_tools, CoreAudio, ScreenCaptureKit, doctest.

## Global Constraints

- Platform scope is macOS arm64; Windows conference capture remains unsupported.
- Pin WebRTC source commit `81630fe02b592718144646d038237653996c560c`.
- Pin depot_tools source commit `9073d17d5650ede601bc1f59c822973d2c25b86a` and set `DEPOT_TOOLS_UPDATE=0` during dependency preparation.
- AEC input/output is mono signed 16-bit PCM at 16 kHz in exactly 160-sample blocks.
- AEC3 is enabled; WebRTC noise suppression, gain control, and voice detection remain disabled.
- The default initial render-to-capture delay is 50 ms; valid values are 0–500 ms.
- Process system/reverse audio before microphone/capture audio for every block.
- AEC failures terminate conference capture; never fall back silently to raw mixing or sample subtraction.
- Final mixing applies 0.5 gain to cleaned microphone and 0.5 gain to original system audio before signed-16 saturation.
- Public transcript JSON, Markdown, SRT, and CAM++ behavior remain unchanged.
- Diagnostic audio is disabled by default and must warn before writing user audio.
- Production changes follow test-first red/green cycles.

---

## File Structure

### Create

- `third_party/webrtc_apm_shim/catalyst_webrtc_aec.h` — stable C ABI consumed by FunASR.
- `third_party/webrtc_apm_shim/catalyst_webrtc_aec.cc` — WebRTC builder, reverse/capture processing, and error translation.
- `third_party/webrtc_apm_shim/BUILD.gn` — complete static APM shim target.
- `scripts/bootstrap-webrtc-apm-macos.sh` — pinned depot_tools/WebRTC checkout, build, staging, and lock update/verification.
- `scripts/test-webrtc-apm-lock.sh` — dependency-lock and tamper regression test.
- `cmake/VerifyWebRtcApm.cmake` — configure-time platform and SHA-256 verification.
- `include/funasr_portable/echo_canceller.hpp` — 10 ms block type, interface, stats, bypass, and production factory.
- `src/audio/webrtc_echo_canceller.cpp` — C ABI adapter and signed-16 block processing.
- `include/funasr_portable/aec_diagnostics.hpp` — diagnostic frame and sink boundary.
- `src/audio/aec_diagnostics.cpp` — atomic streaming WAV files and `aec-run.log`.
- `tests/test_echo_canceller.cpp` — interface, geometry, bypass, and WebRTC smoke tests.
- `tests/test_aec_diagnostics.cpp` — WAV header/finalization and run-log tests.
- `tests/test_aec3_integration.cpp` — synthetic echo attenuation, double-talk, and render-silence acceptance.

### Modify

- `deps.lock.json` — WebRTC/depot_tools commits plus staged library/header hashes.
- `CMakeLists.txt` — verify/import/link APM and register sources/tests.
- `include/funasr_portable/types.hpp` — `AecConfig` and `AppConfig::aec`.
- `src/config.cpp` — optional AEC defaults and validation.
- `config.json` — explicit production AEC defaults.
- `tests/test_config_manifest.cpp` — AEC default, override, and invalid-delay coverage.
- `include/funasr_portable/capture.hpp` — injected echo canceller/diagnostic sink and conference stats.
- `src/audio/conference_capture.cpp` — 160-sample framing, silence rules, AEC ordering, and headroom mix.
- `tests/test_conference_capture.cpp` — framing, ordering, duration, failure, and mixing coverage.
- `src/cli.cpp` — construct AEC and diagnostics for `listen --conference` and surface failures.
- `src/report.cpp` — no schema change; only preserve existing warning output from capture failures.
- `scripts/build-package-macos.sh` — include WebRTC notices and verify the statically linked binary.
- `README.md` — AEC configuration, diagnostics privacy warning, and manual test command.

---

### Task 1: Pin and Build the WebRTC APM Shim

**Files:**
- Create: `third_party/webrtc_apm_shim/catalyst_webrtc_aec.h`
- Create: `third_party/webrtc_apm_shim/catalyst_webrtc_aec.cc`
- Create: `third_party/webrtc_apm_shim/BUILD.gn`
- Create: `scripts/bootstrap-webrtc-apm-macos.sh`
- Create: `scripts/test-webrtc-apm-lock.sh`
- Create: `cmake/VerifyWebRtcApm.cmake`
- Modify: `deps.lock.json`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Produces: staged `.deps/webrtc-audio-processing/include/catalyst_webrtc_aec.h`.
- Produces: staged `.deps/webrtc-audio-processing/lib/libcatalyst_webrtc_aec.a`.
- Produces C ABI: `catalyst_webrtc_aec_create`, `catalyst_webrtc_aec_process`, `catalyst_webrtc_aec_destroy`, and `catalyst_webrtc_aec_last_error`.
- Consumes: no application code.

- [ ] **Step 1: Write the dependency tamper test first**

Create `scripts/test-webrtc-apm-lock.sh` so it copies a known-good staged fixture to a temporary directory, invokes CMake verification successfully, changes one byte in the archive, and then requires verification to fail with `WebRTC APM library SHA-256 mismatch`.

```bash
#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAGED="$ROOT/.deps/webrtc-audio-processing"
test -f "$STAGED/lib/libcatalyst_webrtc_aec.a"
test -f "$STAGED/include/catalyst_webrtc_aec.h"
cmake -DREPO_ROOT="$ROOT" -P "$ROOT/cmake/VerifyWebRtcApm.cmake"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
cp -R "$STAGED" "$TMP/webrtc-audio-processing"
printf x >> "$TMP/webrtc-audio-processing/lib/libcatalyst_webrtc_aec.a"
if cmake -DREPO_ROOT="$ROOT" -DWEBRTC_APM_ROOT="$TMP/webrtc-audio-processing" \
    -P "$ROOT/cmake/VerifyWebRtcApm.cmake" >"$TMP/output" 2>&1; then
  echo "tampered WebRTC APM archive was accepted" >&2
  exit 1
fi
grep -q "WebRTC APM library SHA-256 mismatch" "$TMP/output"
```

- [ ] **Step 2: Run the test and verify the RED state**

Run: `bash scripts/test-webrtc-apm-lock.sh`

Expected: FAIL because the staged APM library and `cmake/VerifyWebRtcApm.cmake` do not exist.

- [ ] **Step 3: Add the stable C ABI shim**

Define the public ABI without exposing WebRTC C++ types:

```c
#pragma once
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct catalyst_webrtc_aec catalyst_webrtc_aec;
catalyst_webrtc_aec* catalyst_webrtc_aec_create(int sample_rate_hz, int delay_ms);
int catalyst_webrtc_aec_process(
    catalyst_webrtc_aec* instance,
    const int16_t* render,
    const int16_t* capture,
    size_t frames,
    int16_t* clean_capture);
const char* catalyst_webrtc_aec_last_error(const catalyst_webrtc_aec* instance);
void catalyst_webrtc_aec_destroy(catalyst_webrtc_aec* instance);
#ifdef __cplusplus
}
#endif
```

In the `.cc`, configure only `config.echo_canceller.enabled = true`, build with `webrtc::BuiltinAudioProcessingBuilder(config).Build(webrtc::CreateEnvironment())`, require `frames == AudioProcessing::GetFrameSize(sample_rate_hz)`, call `ProcessReverseStream`, then `set_stream_delay_ms`, then `ProcessStream`. Store stable error strings inside the opaque object and return nonzero on every WebRTC error code.

- [ ] **Step 4: Add the minimal complete-static-library GN target**

```gn
import("//webrtc.gni")
rtc_static_library("catalyst_webrtc_aec") {
  complete_static_lib = true
  suppressed_configs += [ "//build/config/compiler:thin_archive" ]
  sources = [
    "catalyst_webrtc_aec.cc",
    "catalyst_webrtc_aec.h",
  ]
  deps = [
    "//api/audio:audio_processing",
    "//api/audio:builtin_audio_processing_builder",
    "//api/environment:environment_factory",
    "//modules/audio_processing:audio_processing",
  ]
}
```

- [ ] **Step 5: Add pinned bootstrap and lock generation**

The bootstrap script must clone depot_tools at `9073d17d5650ede601bc1f59c822973d2c25b86a`, fetch WebRTC, checkout `81630fe02b592718144646d038237653996c560c`, run `gclient sync -D --revision src@81630fe02b592718144646d038237653996c560c`, copy the shim directory into `src/catalyst_webrtc_aec`, and build with:

```bash
gn gen out/catalyst-aec --args='target_os="mac" target_cpu="arm64" is_debug=false is_component_build=false rtc_include_tests=false rtc_build_examples=false rtc_build_tools=false rtc_enable_protobuf=false use_custom_libcxx=false'
autoninja -C out/catalyst-aec catalyst_webrtc_aec
```

Stage `obj/catalyst_webrtc_aec/libcatalyst_webrtc_aec.a`, the C header, `LICENSE`, and `PATENTS`. Calculate lowercase SHA-256 values with `shasum -a 256` and atomically update `deps.lock.json.webrtc` with `repo`, `commit`, `depot_tools_repo`, `depot_tools_commit`, `platform`, `library_sha256`, and `header_sha256`.

- [ ] **Step 6: Add configure-time verification and imported target**

`cmake/VerifyWebRtcApm.cmake` must read `deps.lock.json` with `string(JSON ...)`, require platform `darwin-arm64`, compute both staged hashes with `file(SHA256 ...)`, and emit exact fatal messages for a missing file, wrong platform, library mismatch, or header mismatch.

In `CMakeLists.txt`, execute the verification during Apple configuration, create imported target `webrtc_apm`, set its imported location and include directory, and link it privately into `funasr_portable_core` along with `find_package(Threads REQUIRED)` / `Threads::Threads`.

- [ ] **Step 7: Build the dependency and verify GREEN plus tamper rejection**

Run:

```bash
bash scripts/bootstrap-webrtc-apm-macos.sh
bash scripts/test-webrtc-apm-lock.sh
cmake --preset macos-release -DCMAKE_PREFIX_PATH=/Users/luoruipu/homebrew -DPKG_CONFIG_EXECUTABLE=/Users/luoruipu/homebrew/bin/pkg-config
cmake --build --preset macos-release
```

Expected: the lock test passes, CMake reports the verified pinned WebRTC APM archive, and the existing binary links successfully.

- [ ] **Step 8: Commit the dependency boundary**

```bash
git add CMakeLists.txt cmake/VerifyWebRtcApm.cmake deps.lock.json scripts/bootstrap-webrtc-apm-macos.sh scripts/test-webrtc-apm-lock.sh third_party/webrtc_apm_shim
git commit -m "build: pin WebRTC AEC3 for macOS"
```

---

### Task 2: Add AEC Configuration

**Files:**
- Modify: `include/funasr_portable/types.hpp`
- Modify: `src/config.cpp`
- Modify: `config.json`
- Modify: `tests/test_config_manifest.cpp`

**Interfaces:**
- Produces: `struct AecConfig { bool enabled; int initial_delay_ms; bool diagnostics; }`.
- Produces: `AppConfig::aec`.
- Consumes: existing `load_config(path)`.

- [ ] **Step 1: Write failing config tests**

Add tests proving that a config without `aec` yields `{true, 50, false}`, a complete section overrides all three values, and `initial_delay_ms` values `-1` and `501` throw `invalid config values`.

```cpp
CHECK(config.aec.enabled);
CHECK(config.aec.initial_delay_ms == 50);
CHECK_FALSE(config.aec.diagnostics);
CHECK_THROWS_WITH_AS(portable::load_config(invalid_path),
                     "invalid config values", std::runtime_error);
```

- [ ] **Step 2: Run the focused tests and verify RED**

Run: `cmake --build --preset macos-release && ./out/build/macos-release/funasr_portable_tests --test-case="*config*"`

Expected: compilation fails because `AppConfig` has no `aec` member.

- [ ] **Step 3: Implement defaults and optional parsing**

Add:

```cpp
struct AecConfig {
    bool enabled{true};
    int initial_delay_ms{50};
    bool diagnostics{false};
};
```

If the JSON contains `aec`, require it to be an object and read only present keys with `value("enabled", true)`, `value("initial_delay_ms", 50)`, and `value("diagnostics", false)`. Extend validation with `initial_delay_ms < 0 || initial_delay_ms > 500`.

- [ ] **Step 4: Run focused and full unit tests**

Run:

```bash
cmake --build --preset macos-release
./out/build/macos-release/funasr_portable_tests --test-case="*config*"
ctest --test-dir out/build/macos-release --output-on-failure
```

Expected: focused tests pass and CTest reports zero failures.

- [ ] **Step 5: Commit configuration**

```bash
git add config.json include/funasr_portable/types.hpp src/config.cpp tests/test_config_manifest.cpp
git commit -m "feat: configure conference echo cancellation"
```

---

### Task 3: Introduce the Echo Canceller C++ Boundary

**Files:**
- Create: `include/funasr_portable/echo_canceller.hpp`
- Create: `src/audio/webrtc_echo_canceller.cpp`
- Create: `tests/test_echo_canceller.cpp`
- Create: `tests/test_aec3_integration.cpp`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Produces: `using AecBlock = std::array<std::int16_t, 160>`.
- Produces: `IEchoCanceller::process(const AecBlock& render, const AecBlock& capture) -> AecBlock`.
- Produces: `make_webrtc_echo_canceller(int delay_ms)` and `make_bypass_echo_canceller()`.
- Produces: `EchoCancellerStats { processed_blocks, processing_failures, render_rms, capture_input_rms, capture_output_rms }`.

- [ ] **Step 1: Write failing boundary tests**

Test that bypass returns capture unchanged and increments the block count, and that a production instance accepts one all-zero block without error:

```cpp
portable::AecBlock render{};
portable::AecBlock capture{};
capture.fill(1234);
auto bypass = portable::make_bypass_echo_canceller();
CHECK(bypass->process(render, capture) == capture);
CHECK(bypass->stats().processed_blocks == 1);

auto aec = portable::make_webrtc_echo_canceller(50);
CHECK(aec->process({}, {}) == portable::AecBlock{});
```

Also create the numerical acceptance tests now, before the adapter exists. Generate 12 seconds of deterministic band-limited render audio; create microphone audio from a 50 ms delayed render signal filtered by taps `{0.55, 0.22, -0.08}`; add independent near-end audio during seconds 7–10. After discarding 4 seconds of convergence, require at least 12 dB echo attenuation and at least 70% near-end RMS retention. A second five-second zero-render test discards its first second and requires microphone output/input level change within 1 dB. Register these tests in a separate `funasr_aec3_integration_tests` target.

- [ ] **Step 2: Run the tests and verify RED**

Run: `cmake --build --preset macos-release`

Expected: compilation fails because `echo_canceller.hpp` and the factories do not exist. This is the RED state for smoke, attenuation, double-talk, and render-silence behavior.

- [ ] **Step 3: Implement the interface, bypass, and WebRTC adapter**

The public boundary is:

```cpp
struct EchoCancellerStats {
    std::uint64_t processed_blocks{};
    std::uint64_t processing_failures{};
    double render_rms{};
    double capture_input_rms{};
    double capture_output_rms{};
};
class IEchoCanceller {
public:
    virtual ~IEchoCanceller() = default;
    virtual AecBlock process(const AecBlock& render, const AecBlock& capture) = 0;
    virtual EchoCancellerStats stats() const noexcept = 0;
};
```

The production factory rejects delays outside 0–500, owns the C handle with a custom deleter, passes exactly 160 frames, and increments `processing_failures` before throwing `std::runtime_error("aec_process_failed: " + error)` on a nonzero ABI result. RMS statistics use a running sum of squares and sample count so meeting length does not accumulate every block in memory.

- [ ] **Step 4: Run focused and full tests**

Run:

```bash
cmake --build --preset macos-release
./out/build/macos-release/funasr_portable_tests --test-case="*echo canceller*"
./out/build/macos-release/funasr_aec3_integration_tests
ctest --test-dir out/build/macos-release --output-on-failure
```

Expected: boundary tests pass, echo attenuation is at least 12 dB, near-end retention is at least 70%, render-silence level change is within 1 dB, and the existing suite passes. Preserve the fixed fixture and approved thresholds if a numerical check fails; investigate processing order, delay, or the adapter instead of lowering the threshold.

- [ ] **Step 5: Commit the echo-canceller boundary**

```bash
git add CMakeLists.txt include/funasr_portable/echo_canceller.hpp src/audio/webrtc_echo_canceller.cpp tests/test_echo_canceller.cpp tests/test_aec3_integration.cpp
git commit -m "feat: wrap WebRTC AEC3 processing"
```

---

### Task 4: Reframe Conference Capture and Apply AEC

**Files:**
- Modify: `include/funasr_portable/capture.hpp`
- Modify: `src/audio/conference_capture.cpp`
- Modify: `tests/test_conference_capture.cpp`

**Interfaces:**
- Consumes: `std::unique_ptr<IEchoCanceller>`.
- Produces: `ConferenceCapture(mic, system, echo_canceller, diagnostics = nullptr)`.
- Produces: `ConferenceCapture::aec_stats() const noexcept`.
- Preserves: `IAudioCapture::read` returns a single mixed PCM stream.

- [ ] **Step 1: Write a spy-canceller ordering test**

Create `SpyEchoCanceller` that records each render and capture block and returns a capture block filled with `2000`. Feed system samples `1000` and microphone samples `3000` in unequal chunk sizes. Require every call to contain 160 samples, require system data to be in the render argument, and require mixed output samples to equal `1500` (`0.5 * 2000 + 0.5 * 1000`).

- [ ] **Step 2: Write startup, tail, and error tests**

Add separate tests for:

- three initial system timeouts produce zero render blocks without shifting microphone duration;
- a source finishing early contributes zero blocks until the other source drains;
- a 173-sample tail yields 173 logical output samples, not 320;
- an echo canceller throwing `aec_process_failed` makes capture return `Finished` and `error()` contain that code;
- `dropped_frames()` still sums both native captures.

- [ ] **Step 3: Run tests and verify RED**

Run: `cmake --build --preset macos-release && ./out/build/macos-release/funasr_portable_tests --test-case="*conference*"`

Expected: compilation fails because the constructor does not accept an echo canceller and existing framing uses 320-sample direct mixing.

- [ ] **Step 4: Implement strict 160-sample framing**

Replace `mix_frames = 320` with `aec_frames = 160`. Keep independent queues, track logical samples remaining at final drain, and construct `AecBlock` values with zero fill. Pull source data until its queue contains a full block, it times out for the current read deadline, or it finishes. A timeout contributes silence only for the current logical block and does not mark the source finished.

- [ ] **Step 5: Apply AEC and headroom-aware mixing**

For each logical block:

```cpp
const auto clean = echo_canceller_->process(render, capture);
for (std::size_t i = 0; i < logical_count; ++i) {
    const auto mixed = std::lround(0.5 * clean[i] + 0.5 * render[i]);
    samples[i] = static_cast<std::int16_t>(std::clamp(mixed, -32768L, 32767L));
}
```

Catch processing exceptions at the capture boundary, store `aec_process_failed: <message>`, stop both sources, and return `Finished`. Never process capture before render.

- [ ] **Step 6: Run focused and full tests**

Run:

```bash
cmake --build --preset macos-release
./out/build/macos-release/funasr_portable_tests --test-case="*conference*"
ctest --test-dir out/build/macos-release --output-on-failure
```

Expected: conference tests pass, the original 12-second unequal-chunk test still returns exactly 192000 samples, and the full suite has zero failures.

- [ ] **Step 7: Commit conference AEC framing**

```bash
git add include/funasr_portable/capture.hpp src/audio/conference_capture.cpp tests/test_conference_capture.cpp
git commit -m "feat: cancel echo before conference mixing"
```

---

### Task 5: Wire AEC into the CLI

**Files:**
- Modify: `src/cli.cpp`
- Modify: `tests/test_config_manifest.cpp`

**Interfaces:**
- Consumes: `AppConfig::aec` and both echo-canceller factories.
- Produces: `listen --conference` defaults to WebRTC AEC3.
- Produces: explicit console notice when AEC is disabled.

- [ ] **Step 1: Add a failing CLI construction test seam**

Extract a macOS-only helper with this signature so construction can be tested without starting hardware:

```cpp
std::unique_ptr<IEchoCanceller> make_conference_echo_canceller(const AecConfig& config);
```

Test that enabled config returns a production canceller, disabled config returns bypass, and invalid delay throws before capture startup.

- [ ] **Step 2: Run and verify RED**

Run: `cmake --build --preset macos-release`

Expected: compilation fails because `make_conference_echo_canceller` does not exist.

- [ ] **Step 3: Construct AEC before starting native capture**

In the macOS conference branch, create the echo canceller before `CoreAudioCapture` and `SckitCapture`, then pass it into `ConferenceCapture`. When disabled, print exactly `warning: conference echo cancellation is disabled`. Leave microphone-only `listen` unchanged.

- [ ] **Step 4: Verify CLI and full tests**

Run:

```bash
cmake --build --preset macos-release
./out/build/macos-release/funasr --help
ctest --test-dir out/build/macos-release --output-on-failure
```

Expected: help still lists `listen --conference`, all tests pass, and no native capture starts during unit tests.

- [ ] **Step 5: Commit CLI wiring**

```bash
git add src/cli.cpp tests/test_config_manifest.cpp
git commit -m "feat: enable AEC3 for conference listening"
```

---

### Task 6: Add Privacy-Safe AEC Diagnostics

**Files:**
- Create: `include/funasr_portable/aec_diagnostics.hpp`
- Create: `src/audio/aec_diagnostics.cpp`
- Create: `tests/test_aec_diagnostics.cpp`
- Modify: `include/funasr_portable/capture.hpp`
- Modify: `src/audio/conference_capture.cpp`
- Modify: `src/cli.cpp`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Produces: `AecDiagnosticFrame { system, microphone_raw, microphone_clean, mixed, logical_samples }`.
- Produces: `IAecDiagnosticSink::record(frame)` and `finish(stats)`.
- Produces: `make_wav_aec_diagnostics(output_directory, enabled, initial_delay_ms)`.
- Consumes: one processed conference block and `EchoCancellerStats`.

- [ ] **Step 1: Write failing atomic-WAV tests**

Record two 160-sample frames, call `finish`, and verify each of the four files begins with `RIFF`, contains `WAVE`, reports mono/16 kHz/16-bit PCM, and has a data chunk of 640 bytes. Verify no final filenames exist before `finish`, and destructor cleanup removes unfinished temporary files.

- [ ] **Step 2: Write failing run-log test**

Require `aec-run.log` to contain:

```text
enabled=true
initial_delay_ms=50
processed_blocks=2
render_rms=
capture_input_rms=
capture_output_rms=
processing_failures=0
```

- [ ] **Step 3: Run and verify RED**

Run: `cmake --build --preset macos-release`

Expected: compilation fails because the diagnostic sink does not exist.

- [ ] **Step 4: Implement streaming WAV writers**

Open `.tmp` files in the output directory, write placeholder 44-byte PCM WAV headers, stream only `logical_samples`, seek back on `finish` to write RIFF/data sizes, flush/close, then atomically rename to the four final names. On destruction without `finish`, close and remove every `.tmp` file. Write `aec-run.log.tmp` and rename it only after all WAV files finalize.

- [ ] **Step 5: Wire diagnostics without changing default behavior**

Construct the sink only when `config.aec.diagnostics` is true. Before capture starts, print exactly `warning: AEC diagnostics will write captured user audio to <output>`. Pass every raw/clean/mixed frame to the sink. When diagnostics are false, create no diagnostic files and perform no diagnostic allocations.

- [ ] **Step 6: Run focused and full tests**

Run:

```bash
cmake --build --preset macos-release
./out/build/macos-release/funasr_portable_tests --test-case="*AEC diagnostic*"
ctest --test-dir out/build/macos-release --output-on-failure
```

Expected: WAV and log tests pass and CTest reports zero failures.

- [ ] **Step 7: Commit diagnostics**

```bash
git add CMakeLists.txt include/funasr_portable/aec_diagnostics.hpp include/funasr_portable/capture.hpp src/audio/aec_diagnostics.cpp src/audio/conference_capture.cpp src/cli.cpp tests/test_aec_diagnostics.cpp
git commit -m "feat: add opt-in AEC diagnostics"
```

---

### Task 7: Package, Document, and Perform macOS Acceptance

**Files:**
- Modify: `scripts/build-package-macos.sh`
- Modify: `README.md`

**Interfaces:**
- Consumes: statically linked `funasr` and staged WebRTC `LICENSE`/`PATENTS`.
- Produces: package license notices and reproducible manual test instructions.

- [ ] **Step 1: Add package verification before copying artifacts**

Extend the package script to require both WebRTC notice files, copy them to `licenses/WebRTC-LICENSE.txt` and `licenses/WebRTC-PATENTS.txt`, and reject any unexpected dynamic WebRTC dependency:

```bash
if otool -L out/build/macos-release/funasr | grep -qi webrtc; then
  echo "WebRTC APM must be statically linked" >&2
  exit 1
fi
```

- [ ] **Step 2: Document normal and diagnostic commands**

Document `aec.enabled`, `aec.initial_delay_ms`, and `aec.diagnostics`, including that diagnostics contain private captured audio. Provide the exact manual command:

```bash
./out/build/macos-release/funasr listen --conference --config config.json --duration 30
```

- [ ] **Step 3: Run clean configure, build, tests, and package**

Run:

```bash
rm -rf out/build/macos-release
cmake --preset macos-release -DCMAKE_PREFIX_PATH=/Users/luoruipu/homebrew -DPKG_CONFIG_EXECUTABLE=/Users/luoruipu/homebrew/bin/pkg-config
cmake --build --preset macos-release
ctest --test-dir out/build/macos-release --output-on-failure
bash scripts/build-package-macos.sh
```

Expected: clean build succeeds, every test passes, and packaging reports no dynamic WebRTC library.

- [ ] **Step 4: Run the 30-second external-speaker acceptance**

Temporarily set `aec.diagnostics` to true in a noncommitted config copy, play a known speech video through external speakers, speak locally during seconds 10–20, and run the 30-second command. Check:

- `audio_ms` is between 29500 and 30500;
- no capture drops or AEC errors appear;
- system speech remains clear in `aec-system.wav`;
- the same speech is materially lower in `aec-microphone-clean.wav` than `aec-microphone-raw.wav`;
- local speech remains intelligible in `aec-microphone-clean.wav` and `aec-mixed.wav`;
- the transcript contains local and remote content without obvious repeated remote phrases.

- [ ] **Step 5: Inspect final diff and commit documentation/package changes**

Run: `git diff --check && git status --short && git log --oneline -10`

Expected: no whitespace errors and only intended files are modified.

```bash
git add README.md scripts/build-package-macos.sh
git commit -m "docs: document macOS conference AEC3"
```

- [ ] **Step 6: Final verification before merge**

Run:

```bash
cmake --build --preset macos-release
ctest --test-dir out/build/macos-release --output-on-failure
git status --short --branch
```

Expected: build exits zero, CTest reports zero failures, and the feature branch is clean.
