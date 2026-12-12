# Fun-ASR-Nano File MVP Design

## Goal

Decide whether Fun-ASR-Nano-2512 INT8 materially improves the final transcript of a real 94-minute Chinese-English meeting before integrating it into the production runtime.

## Scope

The MVP is a macOS-only evaluation harness. It does not change `funasr transcribe`, live meeting capture, AEC3, CAM++, the model manifest, or production packaging. It consumes `/Users/luoruipu/Downloads/新录音 50(1).m4a` and produces timestamped Markdown and JSON beside a current-Paraformer baseline.

## Selected Approach

Use the official sherpa-onnx Python wheel and its Fun-ASR-Nano INT8 export in an isolated repository-local virtual environment. FFmpeg decodes the input to 16 kHz mono PCM. The official Silero-VAD integration splits speech into bounded utterances, and one persistent Nano recognizer decodes them serially so the model is loaded only once.

This is selected over replacing the existing ONNX file, which is graph-incompatible, and over linking sherpa-onnx into the current process, which would mix ONNX Runtime 1.27 with the runtime's pinned 1.16.1. A standalone evaluator is also preferred to a production sidecar until the model has demonstrated better text.

## Components and Data Flow

1. A bootstrap script creates `.deps/funasr-nano-mvp/venv`, pins the sherpa-onnx wheel, downloads the official INT8 model and Silero-VAD files, and verifies recorded SHA-256 hashes.
2. A file evaluator decodes the input with FFmpeg, feeds 16 kHz float PCM to Silero-VAD, and caps speech segments at 15 seconds with 500 ms end silence.
3. One `OfflineRecognizer.from_funasr_nano` instance decodes each segment with deterministic settings: CPU provider, temperature `1e-6`, top-p `0.8`, seed `42`, ITN enabled, automatic language, and no hotwords.
4. Empty results remain explicit warnings rather than disappearing. Each output segment carries absolute start/end milliseconds, text, inference milliseconds, and real-time factor.
5. The evaluator writes `transcript.nano.json`, `transcript.nano.md`, and `nano-metrics.json` atomically.
6. The existing release binary transcribes the same file separately into a baseline output directory. The evaluator never edits baseline output.

## Error Handling

Bootstrap fails if a download, archive extraction, hash check, wheel import, or model initialization fails. Evaluation preserves completed segments in a checkpoint after every 25 segments and can resume only when the input fingerprint and model fingerprint match. A failed segment is recorded with its time range and error; it does not shift later timestamps.

## Success Criteria

- Both outputs cover the same input duration and are directly inspectable.
- Nano processes all VAD segments without a crash or timestamp regression.
- Aggregate Nano RTF and total wall-clock time are reported.
- Manual inspection shows whether Chinese-English technical terms, omissions, repetitions, and hallucinations improve over Paraformer.
- No production runtime behavior changes as part of this MVP.

## Follow-up if Nano Wins

Adopt a Meetily-style single-layer transcription pipeline rather than retaining the current online/offline two-pass display:

1. Capture and AEC3 continuously append audio without waiting for recognition.
2. FSMN-VAD closes a bounded speech segment and copies it into an asynchronous FIFO queue.
3. One persistent Nano worker decodes completed segments serially.
4. The UI receives only stable Nano segment results; it does not show Paraformer partials and does not revise an online row later.
5. CAM++ labels completed segments by timestamp, and stop-time global clustering may still normalize speaker identities.
6. The session PCM timeline remains append-only until finalization. Queue entries reference timestamp ranges instead of owning unbounded PCM copies, so backlog cannot exhaust capture buffers; capture never blocks on Nano inference and no speech is discarded when Nano falls behind.

The expected UI delay is one VAD endpoint plus Nano inference rather than token-level realtime latency. Paraformer remains available only as a configuration rollback during validation, not as the first layer of the Nano pipeline. This production integration receives its own design and implementation plan after the MVP demonstrates better text and acceptable RTF.
