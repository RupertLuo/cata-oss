# Official Fun-ASR-Nano GGUF CPU MVP

This experiment runs the official `runtime-llamacpp-v0.1.4` macOS ARM64
binary with the official GGUF weights:

- `funasr-encoder-f16.gguf`
- `qwen3-0.6b-q5km.gguf`
- `fsmn-vad.gguf`

All runtime files, models, converted audio, and results stay below
`.deps/official-funasr-gguf-mvp`. The runner validates the published SHA-256
for every model before inference.

Run:

```sh
python3 tools/official_funasr_cpu_mvp/run_gguf_pipeline.py \
  --input '/Users/luoruipu/Downloads/新录音 50(1).m4a' \
  --dependency-root .deps/official-funasr-gguf-mvp \
  --output .deps/official-funasr-gguf-mvp/results/new-recording-50
```

Artifacts:

- `input-16k-mono.wav`: input normalized for the current runtime
- `transcript.raw.txt`: native runtime transcript output
- `runtime.log`: native runtime diagnostic output
- `metrics.json`: duration, runtime, RTF, peak RSS, and exact model names

This MVP evaluates ASR and native FSMN-VAD only. Speaker diarization and
punctuation remain separate Catalyst stages for the production pipeline.
