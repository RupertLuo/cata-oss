# FunASR Portable Runtime

Cross-platform local speech recognition (ASR) runtime for Catalyst Workbench.
Performs offline file transcription, real-time microphone transcription, and
anonymous CAM++ speaker clustering — all local, no network access.

## Features

- Offline transcription (Paraformer-large + VAD + punctuation)
- Two-pass real-time streaming transcription
- macOS conference capture with WebRTC AEC3 echo cancellation
- Anonymous CAM++ speaker clustering
- JSON/Markdown/SRT report generation
- `serve --stdio` JSONL protocol for host integration
- No Python, PyTorch, or ModelScope at runtime

## Platforms

| Platform | Status |
|---|---|
| Windows x64 | ✅ Signed release assets published from `main` (MSVC + vcpkg) |
| macOS arm64 (Apple Silicon) | ✅ Internal ad-hoc and formal Developer ID release supported (Clang + Homebrew + CoreAudio) |

See [`docs/RELEASE.md`](docs/RELEASE.md) for the two-platform release procedure and the
environment traps that will otherwise cost you an afternoon.

## Quick start (macOS)

### Prerequisites

- macOS 14+ (Apple Silicon)
- Xcode Command Line Tools
- [Homebrew](https://brew.sh)

### Build

```bash
# Install dependencies and compile FunASR C++ Runtime
./scripts/bootstrap-deps-macos.sh

# Build
cmake --preset macos-release -DFUNASR_BUILD_NANO_SIDECAR=ON
cmake --build --preset macos-release

# Verify models
./out/build/macos-release/funasr verify-models

# Transcribe an audio file
./out/build/macos-release/funasr transcribe input.mp3 --output artifacts/offline

# List capture devices
./out/build/macos-release/funasr devices

# Live microphone transcription
./out/build/macos-release/funasr listen --output artifacts/live

# 30-second conference transcript (system audio + microphone + AEC3)
./out/build/macos-release/funasr listen --conference --config config.json --duration 30

# Serve mode (for Workbench integration)
./out/build/macos-release/funasr serve --stdio

# Build and verify macOS arm64 internal assets (never publish these)
bash scripts/build-package-macos.sh \
  --version 0.1.0-rc.2 \
  --allow-unsigned-internal
python3 scripts/funasr_release.py verify \
  --archive artifacts/funasr-runtime-darwin-arm64-0.1.0-rc.2.tar.gz \
  --manifest artifacts/funasr-release-manifest-darwin-arm64.json
```

## macOS conference echo cancellation

Conference capture reads each device at its native format and adaptively
normalizes different device sample rates to mono 16 kHz PCM. Because the
microphone and system source have independent hardware clocks, their native
timestamps are aligned on a shared conference timeline and gradual clock drift
is corrected before the streams reach WebRTC AEC3 in its required 10 ms blocks.
The 16 kHz AEC processing rate is therefore not a hard-coded assumption about
either physical device rate.

The AEC-clean microphone track and the original system track are authoritative
for ASR and recovery. The mixed track is provided only for convenient playback;
it is non-authoritative and must not replace either source track in recognition
or recovery workflows.

The optional `aec` section in `config.json` controls this behavior:

```json
"aec": {
  "enabled": true,
  "initial_delay_ms": 50,
  "diagnostics": false
}
```

- `enabled` defaults to `true`. Online recognition keeps system audio and the
  cleaned microphone as separate durable tracks; disabling AEC bypasses only
  microphone cleaning and prints a warning.
- `initial_delay_ms` is the initial speaker-to-microphone delay estimate and
  accepts values from 0 through 500 ms. The default is 50 ms.
- `diagnostics` defaults to `false`. When enabled, the output directory receives
  four WAV files (`aec-system.wav`, `aec-microphone-raw.wav`,
  `aec-microphone-clean.wav`, and `aec-mixed.wav`) plus `aec-run.log`. The log
  records stable synchronization fields for native timestamp authority, initial
  source offsets, estimated drift, and correction, gap, and overlap sample
  counts. Each `initial_offset_samples` value is measured in canonical 16 kHz
  samples relative to the earliest native source timestamp: the earliest source
  is zero, and a positive value means that source began later.

Native-timestamp sources are not padded while waiting for their first packet,
because invented audio would have no authoritative clock position. A native
backend that remains live but produces neither a packet nor a terminal state can
therefore keep conference reads timing out until the backend reports data or
completion.

On macOS, ScreenCaptureKit presentation timestamps are converted from the
generation-bound stream synchronization clock to the Core Media host clock. An
older runtime without that clock property uses ScreenCaptureKit's legacy direct
host-clock PTS interpretation; a present but unusable clock or an invalid
conversion fails closed. Callback delivery time is never used as a timestamp
anchor. Before the normalizer consumes a callback, a prepared packet timestamp
uses the successive mapped input observation minus the normalizer's exact
pending duration, derived from cumulative native frames and emitted 16 kHz
samples; the actual output count is committed afterward. This preserves gradual
device-clock drift without assigning newly emitted samples to the current
callback when they began in buffered prior input. Format, epoch, and timestamp
discontinuities flush the old tail against its last mapped boundary before
starting a new timing segment.

Diagnostic sessions are transactional across capture restarts: new WAV and log
files are written under unique temporary names, prior completed diagnostics stay
available until the replacement session finishes, and an aborted or failed start
keeps those prior files. Diagnostic sink callbacks may inspect
`synchronization_stats()`. Calling `start()`, `read()`, or `read_channels()`
reentrantly from a sink callback is rejected with `std::logic_error` rather than
blocking or mutating the active capture operation.

Diagnostic WAV files contain private captured meeting audio. Enable them only
for an intentional local test, protect the output directory, and delete them
when debugging is complete.

## Durable live-session recovery and artifacts

Give a live capture a stable session identity and keep using the same output
directory for every follow-up command:

```powershell
funasr listen --session-id meeting-a --output artifacts/meeting-a --jsonl-events
```

If capture is interrupted, the durable session is preserved. Choose one of the
following paths:

```powershell
# Resume capture, then finish normally later.
funasr continue-live --output artifacts/meeting-a --jsonl-events

# Or stop capturing permanently, recover any stable transcript tail, and
# publish the final artifacts in one idempotent operation.
funasr finish-live --output artifacts/meeting-a --config config.json --jsonl-events
```

`finish-live` defaults to producing one `recording.m4a` without WAV artifacts;
pass `--no-m4a` only for compatibility with consumers that still require
authoritative WAV files. Repeating `finish-live` is safe. On success,
human-readable output is the `artifacts.json` manifest path, while
`--jsonl-events` emits one flushed `live.finished` event containing that path
and every published artifact. `inspect-live`, and the legacy two-step
`recover-live` then `seal-live` flow, remain available for diagnosis and
compatibility.

In the default M4A mode, the durable capture PCM remains authoritative inside
the live session while `recording.m4a` is the single portable recording. Fresh
live sessions AAC-encode a private M4A staging file as accepted PCM arrives;
graceful stop writes the container trailer and a session-bound checkpoint.
`finish-live` adopts that candidate only after its session, source, duration,
PCM hashes, M4A hash, and decoded audio geometry all match. Legacy, resumed,
or damaged candidates fall back to a full export from durable PCM. The M4A may
be used as input to later file transcription, but not for live-session resume,
AEC, or transcript recovery. Conference capture retains separate microphone
and system PCM for recovery while feeding the aligned half-gain mix to the live
encoder. A successful consumer should archive the formally manifested M4A and
then remove the private live-session directory.

## Safety invariants

- All inference is local; no network access at runtime
- Speaker labels are anonymous (`SPK0`, `SPK1`, ...) and recording-local
- Model manifest uses SHA-256 verification
- `serve --stdio` protocol events are deterministic JSONL

## Repository structure

```
include/funasr_portable/   # Public headers (15)
src/                       # Implementation (24 source files)
  audio/                   # FFmpeg decoder, WASAPI/CoreAudio capture
  runtime/                 # FunASR inference wrappers
  serve/                   # JSONL protocol, service, stdio server
  speaker/                 # CAM++, clusterer, speaker labeler
tests/                     # 18 test files
scripts/                   # Build/bootstrap scripts
resources/                 # Default config files
```

## License

See `licenses/THIRD_PARTY_NOTICES.md` for bundled third-party components.

### Cloud ASR capture bridge

`listen --capture-only --output <new-session-directory> --session-id <id>
--jsonl-events --control-stdin` runs the existing microphone / conference capture
and AEC path without loading a model manifest or starting the Nano sidecar. Add
`--conference` for separate microphone and system PCM. `continue-live
--capture-only` resumes only a session with a validated `capture-engine.json`
marker; it cannot reinterpret a legacy Nano session. `--config` is optional in
capture-only mode (default AEC remains enabled).

The host reads canonical PCM only after a `capture.audio` JSON event advertises
its committed `[startSample, endSample)` range, at 16 kHz signed 16-bit mono per
source. These ranges are absolute across continuation. A `capture.closed` event
means capture stopped, **not** ASR completion; the cloud task and billing belong
to the host. Pause/resume and interrupt controls keep their existing behavior.
The canonical session stays `capture-stopped`, without advancing local ASR/VAD
cursors. Interrupted PCM is retained.

`seal-capture --output <session-directory>` recovers and publishes source WAVs
under the session lease. `--m4a` instead publishes the full playback recording,
including continued capture. Legacy `seal-live` / `finish-live` retain their
existing recovery requirements.

`prepare-audio <input> --output <new-directory>` incrementally decodes a file to
mono 16 kHz WAV and emits `audio.prepared` with exact samples, byte size and rounded
up milliseconds. Empty input and audio longer than 12 hours fail; oversized audio
is never silently truncated. The output directory must not already exist. These
commands do not contact Qwen or bill the user; the Workbench host owns those steps.
