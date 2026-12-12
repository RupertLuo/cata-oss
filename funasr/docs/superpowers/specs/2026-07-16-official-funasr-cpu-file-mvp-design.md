# Official FunASR CPU File Pipeline MVP Design

## Goal

Evaluate the official FunASR long-audio pipeline on CPU before integrating it
into Catalyst. The MVP accepts one complete recording file and produces an
inspectable transcript plus runtime measurements. It does not change the
existing C++ real-time meeting pipeline or Workbench.

The initial evaluation input is:

`/Users/luoruipu/Downloads/新录音 50(1).m4a`

## Official pipeline

Use the official high-level FunASR Python API with the official
`Fun-ASR-Nano-2512` checkpoint and its composed long-audio pipeline:

- FSMN-VAD for official long-file segmentation;
- Fun-ASR-Nano for recognition;
- CT-Punc for punctuation;
- CAM++ for speaker diarization;
- CPU inference only.

Catalyst does not add its own fixed window, overlap, soft-cut, or text
deduplication to this MVP. The recording is passed to the official file API as
one input and the official pipeline owns its internal segmentation policy.

## Isolation

All Python packages, downloaded models, caches, and generated results live
under a repository-local ignored directory:

`.deps/official-funasr-cpu-mvp/`

The MVP must not install packages into the user's global Python environment and
must not read or write Catalyst Workbench development or production data. A
bootstrap script creates the virtual environment and records resolved package
versions so the experiment can be repeated.

## Inputs and outputs

The runner takes an absolute audio path and an absolute output directory. It
writes:

- `result.raw.json`: the serializable response returned by official FunASR;
- `transcript.txt`: readable timestamp, speaker, and content lines derived from
  `sentence_info`;
- `metrics.json`: wall-clock time, input duration, real-time factor, peak RSS,
  CPU architecture, Python version, package versions, model identifiers, and
  success or failure state;
- `run.log`: diagnostic output without environment-variable dumps.

The original audio is never modified or copied into the output directory.

## Measurement method

The bootstrap and model download time is reported separately from inference.
The benchmark measures a warm model load plus one complete file inference in a
fresh worker process. Peak RSS is collected from the worker process and its
children. Audio duration is read independently so real-time factor can be
calculated even if the model response omits it.

## Evaluation

The MVP is successful when:

1. the complete recording finishes on the local CPU without truncation or OOM;
2. official `sentence_info` produces timestamped, punctuated speaker turns;
3. generated artifacts can be inspected without launching Workbench;
4. elapsed time, real-time factor, peak RSS, and installed/model size are
   recorded;
5. the transcript is qualitatively compared with the current sherpa-onnx INT8
   output for the same recording.

The benchmark does not claim a WER or CER because no human reference transcript
exists. The decision is a qualitative Chinese/English terminology review plus
the objective resource measurements.

## Failure handling

Bootstrap, model loading, decoding, inference, and serialization failures use
distinct exit codes and remain in `metrics.json` and `run.log`. Partial output
is written to a temporary directory and promoted only after the raw result and
metrics are durable. A failed run can be retried without deleting downloaded
models.

## Follow-up decision

If quality is materially better and CPU resource use is acceptable, a separate
production design will cover durable dual-track file jobs, per-track official
pipeline execution, `MIC-SPK*` / `SYS-SPK*` label namespaces, absolute-time
merge, caching, cancellation, packaging, and Workbench's explicit
"Generate transcript" action. None of those production changes are part of
this MVP.
