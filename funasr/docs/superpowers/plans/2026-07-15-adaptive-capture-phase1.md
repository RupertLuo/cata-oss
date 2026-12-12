# Adaptive Capture Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make macOS microphone and ScreenCaptureKit capture derive their real input formats and produce duration-correct 16 kHz mono PCM for the existing ASR pipeline.

**Architecture:** Generalize the existing FFmpeg `StreamingAudioNormalizer` so CoreAudio signed-16 input and ScreenCaptureKit float input both use one stateful resampling path. CoreAudio renders at the selected device's native rate, then normalizes callback data; ScreenCaptureKit reads the real `AudioBufferList`, then normalizes each buffer without assuming interleaved stereo. The public capture interface and current single-ASR conference behavior remain unchanged in this phase.

**Tech Stack:** C++20, CoreAudio/AUHAL, ScreenCaptureKit/CoreMedia, FFmpeg libswresample, CMake/Ninja, doctest.

## Global Constraints

- The ASR boundary remains 16 kHz, mono, signed 16-bit PCM.
- Input sample rate and channel layout must be discovered at runtime; no 48 kHz device assumption is allowed.
- Stateful resampling must preserve fractional delay across callbacks.
- Invalid formats fail closed with a descriptive capture error.
- Existing transcript formats, CAM++, and downstream meeting-minutes behavior remain unchanged.
- Development runtime processes must not use shared `~/.catalyst` or `~/.codex` data; this CLI-only phase does not start Catalyst Workbench Core or App Server.

---

### Task 1: Generalize the Streaming Audio Normalizer

**Files:**
- Modify: `include/funasr_portable/audio_normalizer.hpp`
- Modify: `src/serve/audio_normalizer.cpp`
- Modify: `tests/test_audio_normalizer.cpp`

**Interfaces:**
- Produces: `enum class PcmSampleFormat { Signed16, Float32 };`
- Produces: `StreamingAudioNormalizer(int input_sample_rate, int input_channels, PcmSampleFormat format, bool planar)`
- Produces: `push_interleaved_s16`, `push_interleaved_f32`, and `push_planar_f32`
- Preserves: the existing two-argument constructor and `push(span<const int16_t>)` API for server callers.

- [ ] **Step 1: Write failing duration and layout tests**

Add these helpers and cases to `tests/test_audio_normalizer.cpp`:

```cpp
std::vector<std::int16_t> drain(portable::StreamingAudioNormalizer& normalizer) {
    return normalizer.flush();
}

TEST_CASE("float capture formats preserve ten-second duration") {
    for (const int rate : {44100, 48000, 96000}) {
        std::vector<float> stereo(static_cast<std::size_t>(rate) * 10 * 2, 0.25F);
        portable::StreamingAudioNormalizer normalizer(
            rate, 2, portable::PcmSampleFormat::Float32, false
        );
        auto output = normalizer.push_interleaved_f32(stereo);
        auto tail = drain(normalizer);
        output.insert(output.end(), tail.begin(), tail.end());
        CHECK(output.size() == 160000);
    }
}

TEST_CASE("planar float capture is downmixed before resampling") {
    std::vector<float> left(4800, 0.25F);
    std::vector<float> right(4800, 0.75F);
    const std::array<std::span<const float>, 2> planes{left, right};
    portable::StreamingAudioNormalizer normalizer(
        48000, 2, portable::PcmSampleFormat::Float32, true
    );
    auto output = normalizer.push_planar_f32(planes);
    auto tail = drain(normalizer);
    output.insert(output.end(), tail.begin(), tail.end());
    REQUIRE(output.size() == 1600);
    CHECK(std::all_of(output.begin() + 32, output.end(), [](std::int16_t sample) {
        return std::abs(static_cast<int>(sample) - 16384) <= 2;
    }));
}

TEST_CASE("normalizer rejects API and declared format mismatches") {
    portable::StreamingAudioNormalizer floats(
        48000, 2, portable::PcmSampleFormat::Float32, false
    );
    CHECK_THROWS_AS(
        floats.push_interleaved_s16(std::vector<std::int16_t>(960, 1)),
        std::logic_error
    );
    portable::StreamingAudioNormalizer planar(
        48000, 2, portable::PcmSampleFormat::Float32, true
    );
    CHECK_THROWS_AS(
        planar.push_interleaved_f32(std::vector<float>(960, 0.1F)),
        std::logic_error
    );
}
```

- [ ] **Step 2: Run the focused tests and verify RED**

Run:

```bash
cmake --build out/build/macos-release --target funasr_portable_tests
out/build/macos-release/funasr_portable_tests --test-case="*float capture*"
```

Expected: compilation fails because `PcmSampleFormat` and float push methods do not exist.

- [ ] **Step 3: Add the format-aware public interface**

Make `include/funasr_portable/audio_normalizer.hpp` expose:

```cpp
enum class PcmSampleFormat { Signed16, Float32 };

class StreamingAudioNormalizer {
public:
    StreamingAudioNormalizer(int input_sample_rate, int input_channels);
    StreamingAudioNormalizer(
        int input_sample_rate,
        int input_channels,
        PcmSampleFormat format,
        bool planar
    );
    ~StreamingAudioNormalizer();

    StreamingAudioNormalizer(StreamingAudioNormalizer&&) noexcept;
    StreamingAudioNormalizer& operator=(StreamingAudioNormalizer&&) noexcept;
    StreamingAudioNormalizer(const StreamingAudioNormalizer&) = delete;
    StreamingAudioNormalizer& operator=(const StreamingAudioNormalizer&) = delete;

    std::vector<std::int16_t> push(std::span<const std::int16_t> interleaved_pcm);
    std::vector<std::int16_t> push_interleaved_s16(
        std::span<const std::int16_t> pcm
    );
    std::vector<std::int16_t> push_interleaved_f32(std::span<const float> pcm);
    std::vector<std::int16_t> push_planar_f32(
        std::span<const std::span<const float>> planes
    );
    std::vector<std::int16_t> flush();

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};
```

- [ ] **Step 4: Implement one stateful libswresample path**

In `src/serve/audio_normalizer.cpp`, store the declared format and layout in `Impl`, select `AV_SAMPLE_FMT_S16`, `AV_SAMPLE_FMT_FLT`, or `AV_SAMPLE_FMT_FLTP`, and route all push methods through:

```cpp
std::vector<std::int16_t> convert(
    const std::uint8_t* const* input_planes,
    int input_frames
) {
    const auto capacity = output_capacity(context, input_sample_rate, input_frames);
    std::vector<std::int16_t> output(static_cast<std::size_t>(capacity));
    std::uint8_t* output_planes[]{
        reinterpret_cast<std::uint8_t*>(output.data())
    };
    const auto count = swr_convert(
        context, output_planes, capacity, input_planes, input_frames
    );
    if (count < 0) {
        throw_ffmpeg("swr_convert", count);
    }
    output.resize(static_cast<std::size_t>(count));
    return output;
}
```

Validate channel alignment, equal planar lengths, declared sample format, planar/interleaved mode, maximum `int` frame count, moved-from state, and post-flush pushes. Keep the two-argument constructor equivalent to `Signed16, false`, and keep `push()` delegating to `push_interleaved_s16()`.

- [ ] **Step 5: Run normalizer tests and verify GREEN**

Run:

```bash
cmake --build out/build/macos-release --target funasr_portable_tests
out/build/macos-release/funasr_portable_tests --test-case="*normalizer*"
```

Expected: all normalizer cases pass with zero failures.

- [ ] **Step 6: Commit Task 1**

```bash
git add include/funasr_portable/audio_normalizer.hpp src/serve/audio_normalizer.cpp tests/test_audio_normalizer.cpp
git commit -m "feat: normalize native capture formats"
```

---

### Task 2: Render CoreAudio at the Device's Native Rate

**Files:**
- Create: `include/funasr_portable/capture_normalizer.hpp`
- Create: `src/audio/capture_normalizer.cpp`
- Modify: `src/audio/coreaudio_capture.cpp`
- Create: `tests/test_capture_normalizer.cpp`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Consumes: `StreamingAudioNormalizer(native_rate, channels)` from Task 1.
- Produces: `NativeCaptureNormalizer(int native_rate, int channels)` with `push`, `flush`, and `output_sample_rate()`.
- Produces: duration-correct 16 kHz samples from any CoreAudio device rate between 8 and 192 kHz.

- [ ] **Step 1: Add the exact three-times regression case against the missing capture adapter**

Create `tests/test_capture_normalizer.cpp`:

```cpp
#include <doctest/doctest.h>

#include <algorithm>
#include <cstdint>
#include <span>
#include <vector>

#include "funasr_portable/capture_normalizer.hpp"

TEST_CASE("48 kHz native microphone frames do not become three-times audio") {
    constexpr int seconds = 12;
    std::vector<std::int16_t> native(48000 * seconds, 1000);
    portable::NativeCaptureNormalizer normalizer(48000, 1);
    std::vector<std::int16_t> output;
    constexpr std::size_t callback_frames = 480;
    for (std::size_t offset = 0; offset < native.size(); offset += callback_frames) {
        auto chunk = normalizer.push(std::span<const std::int16_t>(native).subspan(
            offset, std::min(callback_frames, native.size() - offset)
        ));
        output.insert(output.end(), chunk.begin(), chunk.end());
    }
    auto tail = normalizer.flush();
    output.insert(output.end(), tail.begin(), tail.end());
    CHECK(output.size() == 16000 * seconds);
    CHECK(normalizer.output_sample_rate() == 16000);
}
```

- [ ] **Step 2: Register the test source and verify RED**

Add `tests/test_capture_normalizer.cpp` to `funasr_portable_tests` in `CMakeLists.txt`, reconfigure, then run:

Run:

```bash
cmake --preset macos-release
cmake --build out/build/macos-release --target funasr_portable_tests
out/build/macos-release/funasr_portable_tests --test-case="*three-times audio*"
```

Expected: compilation fails because `funasr_portable/capture_normalizer.hpp` does not exist.

- [ ] **Step 3: Implement the tested native-capture adapter**

Create `include/funasr_portable/capture_normalizer.hpp` with:

```cpp
#pragma once

#include <cstdint>
#include <memory>
#include <span>
#include <vector>

namespace portable {

class NativeCaptureNormalizer {
public:
    NativeCaptureNormalizer(int native_sample_rate, int channels);
    ~NativeCaptureNormalizer();
    NativeCaptureNormalizer(NativeCaptureNormalizer&&) noexcept;
    NativeCaptureNormalizer& operator=(NativeCaptureNormalizer&&) noexcept;
    NativeCaptureNormalizer(const NativeCaptureNormalizer&) = delete;
    NativeCaptureNormalizer& operator=(const NativeCaptureNormalizer&) = delete;

    std::vector<std::int16_t> push(std::span<const std::int16_t> native_pcm);
    std::vector<std::int16_t> flush();
    int output_sample_rate() const noexcept { return 16000; }

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace portable
```

Implement `src/audio/capture_normalizer.cpp` as a focused owner/delegator for `StreamingAudioNormalizer`. Add it to `FUNASR_PORTABLE_CORE_SOURCES`.

- [ ] **Step 4: Run the focused test and verify GREEN**

```bash
cmake --build out/build/macos-release --target funasr_portable_tests
out/build/macos-release/funasr_portable_tests --test-case="*three-times audio*"
```

Expected: one matching case passes with zero failures.

- [ ] **Step 5: Add native device-rate discovery**

In `src/audio/coreaudio_capture.cpp`, add:

```cpp
double device_sample_rate(AudioDeviceID device_id) {
    Float64 rate{};
    UInt32 size = sizeof(rate);
    AudioObjectPropertyAddress address{
        kAudioDevicePropertyNominalSampleRate,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain,
    };
    check_osstatus(
        AudioObjectGetPropertyData(device_id, &address, 0, nullptr, &size, &rate),
        "AudioObjectGetPropertyData(nominal sample rate)"
    );
    if (!std::isfinite(rate) || rate < 8000.0 || rate > 192000.0 ||
        std::floor(rate) != rate) {
        throw std::runtime_error("unsupported CoreAudio input sample rate: " +
                                 std::to_string(rate));
    }
    return rate;
}
```

Store `native_sample_rate` and `std::unique_ptr<NativeCaptureNormalizer>` in `CoreAudioCapture::Impl`.

- [ ] **Step 6: Normalize rendered native frames before queueing**

Set `desired_format.mSampleRate` to the discovered native rate, initialize the normalizer before `AudioUnitInitialize`, and replace direct `capture_buf` insertion with:

```cpp
auto normalized = self->normalizer->push(capture_buf);
{
    std::lock_guard lock(self->buffer_mutex);
    self->append_to_ring(normalized);
}
```

Extract `append_to_ring(span<const int16_t>)` on `Impl` so the same capacity and dropped-frame accounting applies to normalized output. Catch callback exceptions, store the first message in `error_message`, set `finished`, notify the condition variable, and return `kAudio_ParamError`.

- [ ] **Step 7: Preserve buffered samples when capture stops**

Change `read()` so `finished` returns `Finished` only when `ring_buffer` is empty. Stop the AudioUnit first, flush the normalizer, append its tail, then set `finished` and notify. This makes `run_listen()`'s post-stop drain loop effective.

- [ ] **Step 8: Build the macOS release binary**

Run:

```bash
cmake --build out/build/macos-release --target funasr
```

Expected: exit 0 with no compile or link errors.

- [ ] **Step 9: Run a 12-second microphone duration test**

Run:

```bash
rm -rf /tmp/funasr-phase1-mic
./out/build/macos-release/funasr listen \
  --config config.json --duration 12 --no-speaker \
  --output /tmp/funasr-phase1-mic
jq '{audio_ms,warnings}' /tmp/funasr-phase1-mic/transcript.json
```

Expected: `audio_ms` is between 11500 and 12500 and `warnings` is empty. It must not be approximately 36000.

- [ ] **Step 10: Commit Task 2**

```bash
git add CMakeLists.txt include/funasr_portable/capture_normalizer.hpp \
  src/audio/capture_normalizer.cpp src/audio/coreaudio_capture.cpp \
  tests/test_capture_normalizer.cpp
git commit -m "fix: resample CoreAudio from native rate"
```

---

### Task 3: Normalize Real ScreenCaptureKit Buffer Layouts

**Files:**
- Create: `include/funasr_portable/apple_capture_format.hpp`
- Create: `src/audio/apple_capture_format.cpp`
- Modify: `src/audio/sckit_capture.mm`
- Create: `tests/test_apple_capture_format.cpp`
- Modify: `CMakeLists.txt`

**Interfaces:**
- Consumes: float interleaved and planar normalizer APIs from Task 1.
- Produces: `AppleCaptureFormat validate_screen_capture_format(const AudioStreamBasicDescription&)`.
- Produces: duration-correct 16 kHz mono PCM from the actual ScreenCaptureKit ASBD and `AudioBufferList`.

- [ ] **Step 1: Add chunk-boundary drift coverage for float input**

Add to `tests/test_audio_normalizer.cpp`:

```cpp
TEST_CASE("float resampling does not drift across ScreenCaptureKit block sizes") {
    std::vector<float> input(48000 * 2 * 2, 0.125F);
    portable::StreamingAudioNormalizer normalizer(
        48000, 2, portable::PcmSampleFormat::Float32, false
    );
    std::vector<std::int16_t> output;
    const std::size_t block_samples[]{960, 2048, 512, 1536};
    std::size_t offset{};
    std::size_t block{};
    while (offset < input.size()) {
        auto count = std::min(block_samples[block++ % 4], input.size() - offset);
        count -= count % 2;
        auto chunk = normalizer.push_interleaved_f32(
            std::span<const float>(input).subspan(offset, count)
        );
        output.insert(output.end(), chunk.begin(), chunk.end());
        offset += count;
    }
    auto tail = normalizer.flush();
    output.insert(output.end(), tail.begin(), tail.end());
    CHECK(output.size() == 32000);
}
```

- [ ] **Step 2: Run the new test and verify GREEN at the converter boundary**

Run:

```bash
cmake --build out/build/macos-release --target funasr_portable_tests
out/build/macos-release/funasr_portable_tests --test-case="*ScreenCaptureKit block sizes*"
```

Expected: PASS. The live ScreenCaptureKit path still uses stateless interpolation until Steps 6-7.

- [ ] **Step 3: Write a failing test for ASBD validation**

Create `tests/test_apple_capture_format.cpp`:

```cpp
#include <doctest/doctest.h>

#include <AudioToolbox/AudioToolbox.h>

#include "funasr_portable/apple_capture_format.hpp"

TEST_CASE("ScreenCaptureKit float layouts retain detected geometry") {
    AudioStreamBasicDescription interleaved{};
    interleaved.mSampleRate = 48000;
    interleaved.mFormatID = kAudioFormatLinearPCM;
    interleaved.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
    interleaved.mBitsPerChannel = 32;
    interleaved.mChannelsPerFrame = 2;
    auto format = portable::validate_screen_capture_format(interleaved);
    CHECK(format.sample_rate == 48000);
    CHECK(format.channels == 2);
    CHECK_FALSE(format.planar);

    interleaved.mFormatFlags |= kAudioFormatFlagIsNonInterleaved;
    format = portable::validate_screen_capture_format(interleaved);
    CHECK(format.planar);
}

TEST_CASE("ScreenCaptureKit rejects unsupported PCM descriptions") {
    AudioStreamBasicDescription invalid{};
    invalid.mSampleRate = 48000;
    invalid.mFormatID = kAudioFormatMPEG4AAC;
    invalid.mChannelsPerFrame = 2;
    CHECK_THROWS_AS(
        portable::validate_screen_capture_format(invalid), std::runtime_error
    );
}
```

Register this file only inside the `APPLE` branch for `funasr_portable_tests`.

- [ ] **Step 4: Run the format tests and verify RED**

```bash
cmake --preset macos-release
cmake --build out/build/macos-release --target funasr_portable_tests
out/build/macos-release/funasr_portable_tests --test-case="ScreenCaptureKit*"
```

Expected: compilation fails because `apple_capture_format.hpp` does not exist.

- [ ] **Step 5: Implement and verify the ASBD validator**

Create `include/funasr_portable/apple_capture_format.hpp` and `src/audio/apple_capture_format.cpp`:

```cpp
struct AppleCaptureFormat {
    int sample_rate{};
    int channels{};
    bool planar{};
};

AppleCaptureFormat validate_screen_capture_format(
    const AudioStreamBasicDescription& description
);
```

The implementation enforces linear PCM, float32, 8-192 kHz integral sample rate, 1-8 channels, and packed samples, then returns the detected geometry. Add the source only on Apple. Rebuild and expect both `ScreenCaptureKit*` cases to pass.

- [ ] **Step 6: Replace raw CMBlockBuffer assumptions with AudioBufferList extraction**

Use `CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer` to obtain an `AudioBufferList` and retained block buffer. Validate:

```objc
const bool is_float = (asbd->mFormatFlags & kAudioFormatFlagIsFloat) != 0;
const bool is_non_interleaved =
    (asbd->mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
if (asbd->mFormatID != kAudioFormatLinearPCM || !is_float ||
    asbd->mBitsPerChannel != 32 || asbd->mSampleRate < 8000.0 ||
    asbd->mSampleRate > 192000.0 || channels < 1 || channels > 8) {
    // Store a descriptive ASBD error and stop capture.
}
```

Calculate frames from `CMSampleBufferGetNumSamples(sampleBuffer)`, not total byte length.

- [ ] **Step 7: Keep one converter per stable ASBD**

Add normalizer state to `SckitCaptureImpl`: input rate, channel count, planar flag, and `unique_ptr<StreamingAudioNormalizer>`. Initialize it on the first buffer. If a later ASBD differs, flush the old normalizer into the ring buffer before creating the replacement. Route one-buffer interleaved float data to `push_interleaved_f32`; route one-buffer-per-channel planar float data to `push_planar_f32`.

Remove the per-callback linear interpolation loop entirely.

- [ ] **Step 8: Flush and drain on stop**

Stop ScreenCaptureKit, flush the converter under the serial capture queue, append the tail, then mark the source finished. As in CoreAudio, return `Finished` only after the ring buffer drains.

- [ ] **Step 9: Build and run an 8-second system-audio probe**

Compile the existing `/tmp/sckit_duration_probe.cpp` against the rebuilt core library and run it while a video is playing:

```bash
cmake --build out/build/macos-release --target funasr_portable_core
clang++ -std=c++20 -Iinclude /tmp/sckit_duration_probe.cpp \
  out/build/macos-release/libfunasr_portable_core.a \
  -framework ScreenCaptureKit -framework AVFoundation -framework CoreMedia \
  -framework CoreFoundation -framework CoreAudio -framework AudioUnit \
  -framework AudioToolbox -o /tmp/sckit_duration_probe
/tmp/sckit_duration_probe
```

Expected: `audio_seconds` is between 7.5 and 8.5, RMS is greater than zero, `dropped=0`, and `error=` is empty.

- [ ] **Step 10: Commit Task 3**

```bash
git add CMakeLists.txt include/funasr_portable/apple_capture_format.hpp \
  src/audio/apple_capture_format.cpp src/audio/sckit_capture.mm \
  tests/test_apple_capture_format.cpp tests/test_audio_normalizer.cpp
git commit -m "fix: normalize ScreenCaptureKit audio buffers"
```

---

### Task 4: Phase 1 Regression and Live Conference Verification

**Files:**
- Modify if required by failures: only files changed in Tasks 1-3
- Verify: `out/build/macos-release/funasr`

**Interfaces:**
- Verifies: both capture sources deliver duration-correct 16 kHz PCM to the unchanged single-ASR conference path.

- [ ] **Step 1: Run the complete unit suite**

```bash
cmake --build out/build/macos-release --target funasr_portable_tests
ctest --test-dir out/build/macos-release --output-on-failure
```

Expected: all configured tests pass with zero failures.

- [ ] **Step 2: Run a 12-second live conference test**

With a video playing:

```bash
rm -rf /tmp/funasr-phase1-conference
./out/build/macos-release/funasr listen --conference \
  --config config.json --duration 12 --no-speaker \
  --output /tmp/funasr-phase1-conference
jq '{audio_ms,segments,warnings}' \
  /tmp/funasr-phase1-conference/transcript.json
```

Expected: `audio_ms` is between 11500 and 12500, every segment satisfies `0 <= start_ms <= end_ms <= audio_ms`, and `warnings` is empty.

- [ ] **Step 3: Compare the original reproduction**

Confirm the original failure no longer occurs:

```bash
jq '[.audio_ms, ([.segments[].end_ms] | max // 0)]' \
  /tmp/funasr-phase1-conference/transcript.json
```

Expected: both values are near the 12-second recording window, not 35-36 seconds.

- [ ] **Step 4: Check repository hygiene**

```bash
git diff --check
git status --short
```

Expected: no whitespace errors and only intentional files are modified.

- [ ] **Step 5: Commit any verification-only corrections**

If verification required a correction, commit only that correction and its regression test:

```bash
git add include/funasr_portable/audio_normalizer.hpp \
  src/serve/audio_normalizer.cpp src/audio/coreaudio_capture.cpp \
  src/audio/sckit_capture.mm tests/test_audio_normalizer.cpp
git commit -m "test: cover adaptive macOS capture duration"
```

If no correction was required, do not create an empty commit.

## Follow-on Plans

Phase 1 deliberately retains the current conference mix and single ASR so it can ship as an isolated correctness fix. After it passes live verification:

1. Create `2026-07-15-dual-channel-transcription-phase2.md` for timestamped dual-channel capture, independent FunASR state, stable event merging, and source-aware global CAM++ clustering.
2. Create `2026-07-15-webrtc-aec3-phase3.md` after selecting and locking a signed macOS/Windows WebRTC Audio Processing dependency; cover 10 ms framing, reverse/capture streams, delay/drift handling, double-talk, residual echo tests, and packaging.
