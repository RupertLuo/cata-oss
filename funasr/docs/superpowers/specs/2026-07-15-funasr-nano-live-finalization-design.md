# Fun-ASR-Nano Live Finalization Design

## Goal

Evaluate Fun-ASR-Nano-2512 INT8 as the final text recognizer for live meetings without regressing the existing low-latency transcript, AEC3 conference capture, or CAM++ speaker labels.

The experiment succeeds when a representative Chinese-English technical meeting produces visibly better final text, capture reports zero dropped frames, and Nano processing remains faster than accumulated speech on the target Mac. The existing Paraformer two-pass path remains available as an immediate rollback.

## Current Behavior

`StreamingAsr` calls the FunASR two-pass runtime synchronously. The online Paraformer result becomes a replaceable partial event. The offline Paraformer result becomes a final event and is retained for the transcript. CAM++ labels final events online and performs a global relabel over the captured audio when the session stops.

The FunASR two-pass call owns VAD internally. Replacing its offline model file with Nano is not possible because Nano has a different encoder-adaptor, embedding, Qwen tokenizer, and autoregressive LLM runtime.

## Considered Approaches

### 1. Replace the existing offline ONNX file in place

Rejected. Fun-ASR-Nano is not ABI- or graph-compatible with the Paraformer offline model. Treating it as a model-file swap would fail at initialization and would not provide the tokenizer or KV-cache decoding implementation.

### 2. Invoke Nano synchronously when the two-pass runtime emits a final event

Rejected. This is the smallest code change, but a multi-second Nano decode would block `StreamingAsr::push()`. Device capture would continue only inside finite OS ring buffers, causing delayed live captions and eventual dropped frames under load.

### 3. Link sherpa-onnx into the existing runtime process

Rejected for the first experiment. The existing FunASR and CAM++ runtime is pinned to ONNX Runtime 1.16.1, while current sherpa-onnx Nano support defaults to ONNX Runtime 1.27.0. Loading both into one process risks dynamic-symbol and ABI conflicts. Upgrading and rebuilding every existing model runtime would broaden an ASR experiment into a cross-platform runtime migration.

### 4. Add Nano as an asynchronous local sidecar finalizer

Selected. Preserve the current two-pass engine for low-latency partials and provisional final boundaries during the experiment. A persistent local sidecar loads Nano and its own compatible ONNX Runtime once. When a provisional final arrives, copy its timestamped PCM into a serial Nano job queue. Continue capture and online recognition immediately. When Nano finishes, emit a replacement final carrying the original segment identity, time range, and speaker label.

This first experiment intentionally keeps the current offline Paraformer boundary pass. It avoids simultaneously replacing VAD and ASR, lets us compare Paraformer and Nano on identical segments, and minimizes capture risk. If Nano wins, a later change may expose FSMN-VAD independently and remove the redundant Paraformer offline decode.

## Runtime Architecture

The Nano backend will use the sherpa-onnx Fun-ASR-Nano C++ implementation with the pinned INT8 model export. It is the available cross-platform implementation for macOS arm64 and Windows x64 and avoids adding Python, PyTorch, CUDA, a network listener, or a cloud service.

New boundaries:

- `funasr-nano-sidecar`: a local child executable linked to the sherpa-compatible ONNX Runtime; loads the model once and serves a private parent-owned IPC channel.
- `INanoFinalizer`: transcribes one immutable 16 kHz mono PCM segment and returns text plus inference timing.
- `NanoFinalizationQueue`: owns the sidecar lifecycle, accepts ordered segment jobs, and returns ordered replacement results.
- `SessionPcmTimeline`: retains immutable 16 kHz mono meeting audio independently of speaker diarization, so every finalized timestamp range can be copied without relying on a device ring buffer.
- `TranscriptFinalizer`: maps provisional final time ranges to the session PCM timeline, retains provisional text for fallback, and associates Nano output with the original segment.
- Existing capture, AEC3, streaming Paraformer, and CAM++ implementations remain unchanged.

The sidecar processes one request at a time to prevent concurrent LLM decoders from exhausting memory and to preserve chronological completion. IPC uses a framed local pipe, not TCP, and carries request metadata plus copied PCM. Ten seconds of signed 16-bit 16 kHz mono audio costs about 320 KB per queued job. The queue has configurable job-count and total-audio-duration limits. When either limit is reached, new segments retain their Paraformer final and are marked `nano_skipped_overload`; recording and online recognition never wait for queue capacity. If the child exits, the parent retains Paraformer finals and reports a warning; capture never depends on the child staying alive.

The session PCM timeline is append-only while recording and is released after finalization or cancellation. It is not the finite CoreAudio, ScreenCaptureKit, or WASAPI capture queue. This preserves audio spoken while Nano is decoding and also supports Nano finalization when speaker diarization is disabled. Long-session storage follows the existing full-session recording policy; the Nano job queue itself stores only bounded segment copies.

## Events and Transcript Semantics

During the experiment:

1. Online Paraformer partial events continue to drive the mutable UI row.
2. The existing two-pass final closes the row and establishes its timestamp range.
3. Nano receives that range's PCM asynchronously.
4. A successful non-empty Nano result replaces the provisional text for the same segment.
5. A Nano error, empty result, cancellation, or deadline retains the Paraformer text and records a warning.
6. CAM++ speaker labels are preserved when text is replaced.
7. Session finalization waits for already queued Nano jobs using a configurable duration-aware deadline and reports pending/completed/failed/skipped counts. On expiry, remaining segments keep their Paraformer finals and the sidecar is cancelled cleanly.

The external JSONL protocol will gain a stable, session-local segment identifier and a replacement event or monotonic revision number. A Nano revision changes only text and recognition metadata; its segment identity, timestamps, and resolved CAM++ speaker remain stable. Existing consumers that understand only partial/final events continue to receive the provisional final; Workbench will opt into applying revisions before Nano becomes the default.

## Configuration and Rollback

Add an explicit finalizer mode:

- `paraformer`: current behavior and default during the experiment.
- `nano`: emit provisional Paraformer finals, then Nano revisions.

Nano paths, tokenizer directory, thread count, language hint, hotwords, and maximum generated tokens are configuration values. Startup fails closed when `nano` is selected but dependency or model verification fails. It never silently loads an unverified model and never changes AEC or speaker settings.

## Dependency and Model Packaging

The sherpa-onnx source/runtime version, its separate ONNX Runtime, and model archive will be pinned. Bootstrap scripts must verify hashes and stage the sidecar, libraries, tokenizer files, and ONNX graphs beneath `.deps/`. The primary runtime remains linked to ONNX Runtime 1.16.1; the sidecar is built and packaged independently with its compatible runtime. CMake must verify the staged sidecar dependency before enabling Nano. Package scripts must include applicable sherpa-onnx, ONNX Runtime, tokenizer, and model license notices.

The experiment may use the downloaded model from `.deps`, but production packaging remains blocked until macOS and Windows artifacts, hashes, notices, and model-license compatibility are verified.

## Observability

For every segment record:

- segment duration;
- Paraformer final text and inference time;
- Nano final text and inference time;
- real-time factor;
- queue wait time and queue depth;
- whether Nano replaced or fell back;
- capture dropped-frame count.

A comparison artifact will make the two transcripts inspectable without changing the user-facing transcript format.

## Testing

Unit tests cover ordered queue behavior, copied-audio ownership, result replacement, timeout fallback, empty-result fallback, overload fallback, speaker preservation, and shutdown draining. Timeline tests prove that audio appended during an in-flight decode remains available to the next segment. Protocol tests cover backward-compatible final events and Nano revisions. Integration tests use a fake finalizer before enabling the real model.

The real-model benchmark uses the same representative Chinese-English technical meeting audio for Paraformer and Nano. Acceptance requires zero capture loss, processing real-time factor below 1.0 after warm-up, bounded stop finalization, and manual confirmation that technical English is improved rather than hallucinated.

## Non-Goals

- Replacing AEC3, audio mixing, or CAM++.
- Re-running the entire meeting through Nano after stop.
- Running multiple Nano decoders concurrently.
- Removing the current Paraformer offline pass in the first experiment.
- Making Nano the production default before cross-platform packaging and accuracy validation.
