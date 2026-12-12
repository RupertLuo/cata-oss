# macOS AEC3 Conference Capture Phase 2 Design

## Goal

Remove loudspeaker echo from the microphone side of macOS conference capture before the existing mixed, single-channel FunASR pipeline. This phase makes external-speaker meetings usable without also implementing independent per-source recognition, event merging, or cross-channel speaker embedding selection.

The public command and transcript contract remain unchanged:

```text
funasr listen --conference
```

The command continues to produce one transcript, and the existing post-recording CAM++ pass continues to assign anonymous `SPK` labels.

## Scope

This phase supports macOS arm64 only. Windows conference capture remains unsupported. The later dual-channel recognition architecture in `2026-07-15-adaptive-conference-audio-design.md` remains the target architecture; this phase deliberately keeps one mixed ASR stream so echo cancellation can be measured and stabilized independently.

## Dependency

Use the WebRTC Audio Processing Module and AEC3 from WebRTC source commit:

```text
81630fe02b592718144646d038237653996c560c
```

The dependency preparation step builds a macOS arm64 static library and stages its public headers beneath `.deps/webrtc-audio-processing/`. A checked-in lock file records:

- the exact WebRTC source commit;
- target platform `darwin-arm64`;
- archive or staged-library SHA-256;
- the public header-set SHA-256;
- the license and patent-notice paths.

CMake validates the staged files against the lock before enabling conference capture. Missing files, an unsupported architecture, or a digest mismatch fail configuration. The runtime never falls back to sample subtraction or unprocessed microphone mixing after an AEC initialization or processing failure.

## Processing Format

CoreAudio and ScreenCaptureKit continue to inspect their real native formats and use the existing stateful converters. Their conference-facing boundary remains mono signed 16-bit PCM at 16 kHz.

AEC processing uses strict 10 ms blocks:

- sample rate: 16 kHz;
- channels: one render channel and one capture channel;
- samples per block: 160;
- WebRTC processing representation: deinterleaved float samples using the APM public stream API.

Using 16 kHz avoids another resampling boundary and matches the ASR input bandwidth. Hardware frequency remains adaptive because neither capture implementation assumes the device rate.

## Components

### Echo Canceller Boundary

Add an `IEchoCanceller` interface whose operation accepts one system/render block and one microphone/capture block and returns one cleaned microphone block. The contract requires exactly 160 samples per block and preserves block count and duration.

The production `WebRtcEchoCanceller` owns one WebRTC `AudioProcessing` instance configured with AEC3 enabled. Other processing features remain disabled in this phase so gain control or noise suppression cannot obscure AEC measurements.

For every block, the implementation:

1. converts the system block to the WebRTC render format;
2. calls the reverse-stream processing API;
3. supplies the current stream-delay estimate;
4. converts and processes the microphone capture block;
5. clamps the cleaned result back to signed 16-bit PCM.

The interface is injectable so conference framing and failure behavior can be tested without depending on adaptive-filter convergence.

### Conference Framing

`ConferenceCapture` keeps independent microphone and system queues and reframes arbitrary source reads into 160-sample blocks. It does not call the echo canceller until both logical blocks are available. A temporarily absent source contributes a zero block after the read deadline; it does not shift or stop the other source.

Startup and completion rules are:

- the session clock starts when both capture objects have been started;
- a source that has not produced its first block contributes silence;
- a finished source continues to contribute silence while the other source drains;
- capture finishes only after both sources finish and both queues are drained;
- partial final blocks are zero-padded for processing, then trimmed to the remaining logical duration.

### Delay Handling

Phase 2 starts with WebRTC's AEC3 delay estimator and an explicit configurable initial render-to-capture delay of 50 ms. The value is expressed as an `aec.initial_delay_ms` configuration field, must be within 0–500 ms, and defaults to 50 ms.

The implementation reports the configured delay to APM on each capture block. AEC3's internal delay controller adapts to the acoustic and device-path delay. This phase does not implement a separate cross-device clock controller; duration preservation and bounded source queues prevent block-count drift introduced by the application itself. Measured long-session device drift belongs to the later timestamped dual-channel phase.

### Output Mix

After AEC, the cleaned microphone and original system block are mixed for the existing single ASR session. Each input is multiplied by 0.5 before summation, giving approximately 6 dB of headroom per source. The result is rounded and saturated to signed 16-bit PCM.

The original system stream is never modified by AEC. The original microphone stream is not sent to ASR and is retained only by opt-in diagnostic capture.

## Diagnostics

An off-by-default `aec.diagnostics` configuration flag writes four PCM WAV streams under the command output directory:

- `aec-system.wav`;
- `aec-microphone-raw.wav`;
- `aec-microphone-clean.wav`;
- `aec-mixed.wav`.

Diagnostic files use 16 kHz mono signed 16-bit PCM, are finalized atomically on normal stop, and are excluded from transcript inputs. They contain user audio, so the CLI prints an explicit warning when diagnostics are enabled. No diagnostic audio is written by default.

The run log records AEC enabled state, configured delay, processed block count, processing failures, and aggregate input/output RMS values. It does not claim an echo-reduction metric when no render activity is present.

## Error Handling

- WebRTC construction or initialization failure prevents capture from starting.
- A reverse-stream or capture-stream processing error stops the conference session and becomes a transcript warning/error.
- Invalid block geometry is a programming error surfaced immediately in tests and as `aec_invalid_block` at the capture boundary.
- A missing or invalid WebRTC dependency fails CMake configuration.
- System-audio permission and native capture failures keep their existing explicit errors.
- Queue overflow remains visible through the existing dropped-frame accounting.

There is no silent bypass for AEC processing failures. Normal absence of render energy is not a failure; the clean microphone output is expected to remain close to its input in that case.

## Configuration

Add this optional section to `config.json`:

```json
"aec": {
  "enabled": true,
  "initial_delay_ms": 50,
  "diagnostics": false
}
```

AEC defaults to enabled for `--conference` and is unused for microphone-only `listen`. `enabled: false` exists for controlled A/B diagnosis and uses the same headroom-aware mixer, but the CLI prints that echo cancellation is disabled.

## Testing

Production changes follow test-first development.

1. Configuration tests cover defaults and reject delay values outside 0–500 ms.
2. Conference framing tests prove that arbitrary read sizes become ordered 160-sample render/capture calls.
3. A spy echo canceller proves reverse processing precedes capture processing for every block.
4. Startup delay, temporary timeout, one-sided completion, and partial-tail tests preserve logical duration.
5. Mixing tests verify 0.5 gain per source, rounding, and saturation.
6. Failure tests prove initialization and block-processing errors terminate instead of bypassing AEC.
7. A WebRTC integration test uses a delayed, filtered synthetic render echo plus independent near-end speech. It requires at least 12 dB render-echo attenuation after convergence while retaining at least 70% of near-end RMS during double-talk.
8. A render-silence integration test requires the cleaned microphone RMS to remain within 1 dB of the input after startup.
9. Existing unit and integration tests must pass.

## Manual Acceptance

With external speakers, play a known speech video and record at least 30 seconds while also speaking locally for part of the interval. Enable diagnostics for this test only.

Acceptance requires:

- wall time and final audio duration differ by no more than 500 ms over 30 seconds;
- no capture drops, format errors, or AEC processing errors;
- remote speech remains clear in `aec-system.wav`;
- remote speech is materially reduced in `aec-microphone-clean.wav` compared with `aec-microphone-raw.wav`;
- local speech remains intelligible in the clean microphone and final mix;
- the final transcript contains both remote and local speech without the obvious repeated remote phrases caused by loudspeaker pickup.

## Non-Goals

- Independent ASR sessions for microphone and system audio.
- Timestamped cross-channel event merge.
- Cross-channel CAM++ embedding extraction.
- Windows AEC or WASAPI loopback.
- Participant identity resolution.
- Noise suppression, automatic gain control, or beamforming.
