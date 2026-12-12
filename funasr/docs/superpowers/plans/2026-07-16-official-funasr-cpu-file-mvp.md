# Official FunASR CPU File Pipeline MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the official FunASR long-audio pipeline on the user's complete M4A recording using CPU only, and produce an inspectable transcript plus reproducible resource measurements without changing Workbench or the production C++ runtime.

**Architecture:** A repository-local bootstrap creates an isolated Python environment under `.deps/official-funasr-cpu-mvp`. A tested runner invokes the official high-level `AutoModel` composition (`Fun-ASR-Nano-2512`, FSMN-VAD, CT-Punc, CAM++), converts `sentence_info` into timestamp/speaker/content lines, and atomically publishes raw output and metrics. Pure formatting and orchestration are tested with fakes before the real model is downloaded.

**Tech Stack:** Python 3.9, official FunASR 1.3.3, PyTorch 2.7.1 forced to CPU, Hugging Face model download, `unittest`, FFmpeg/ffprobe 8.0.1, POSIX shell.

## Global Constraints

- Never modify or copy `/Users/luoruipu/Downloads/新录音 50(1).m4a`.
- Keep packages, models, caches, and results under `.deps/official-funasr-cpu-mvp/`.
- Never read or write Catalyst Workbench development or production data.
- Use CPU only; never select MPS, CUDA, or a remote service.
- Pass the complete recording to the official file API without Catalyst windows, overlap, soft cuts, or text deduplication.
- Report bootstrap/download time separately from inference.
- Do not claim WER or CER without a human reference transcript.

---

### Task 1: Transcript artifact contract

**Files:**
- Create: `tools/official_funasr_cpu_mvp/__init__.py`
- Create: `tools/official_funasr_cpu_mvp/pipeline.py`
- Create: `tools/official_funasr_cpu_mvp/test_pipeline.py`

**Interfaces:**
- Consumes: official FunASR responses as `list[dict[str, object]]`.
- Produces: `normalize_response(response) -> list[TranscriptLine]`, `format_timestamp(milliseconds) -> str`, and `write_artifacts(output_dir, response, lines, metrics) -> None`.

- [ ] **Step 1: Write failing normalization and output tests**

```python
import json
import tempfile
import unittest
from pathlib import Path

from tools.official_funasr_cpu_mvp.pipeline import (
    format_timestamp, normalize_response, write_artifacts,
)


class PipelineTests(unittest.TestCase):
    def test_normalizes_official_sentence_info(self):
        response = [{"sentence_info": [
            {"start": 1250, "end": 2780, "spk": 2, "sentence": " 你好。 "},
            {"start": 3000, "end": 4500, "spk": "1", "text": "第二句"},
        ]}]
        lines = normalize_response(response)
        self.assertEqual(lines[0].speaker, "SPK2")
        self.assertEqual(lines[0].text, "你好。")
        self.assertEqual(lines[1].speaker, "SPK1")
        self.assertEqual(format_timestamp(3_661_007), "01:01:01.007")

    def test_writes_raw_transcript_and_metrics(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            response = [{"sentence_info": [
                {"start": 0, "end": 1000, "spk": 0, "sentence": "测试"},
            ]}]
            lines = normalize_response(response)
            write_artifacts(output, response, lines, {"status": "completed"})
            self.assertTrue((output / "result.raw.json").is_file())
            self.assertIn("SPK0 测试", (output / "transcript.txt").read_text())
            self.assertEqual(json.loads((output / "metrics.json").read_text())["status"], "completed")
```

- [ ] **Step 2: Verify the tests fail for the missing module**

Run: `python3 -m unittest tools.official_funasr_cpu_mvp.test_pipeline -v`

Expected: FAIL because `tools.official_funasr_cpu_mvp.pipeline` is missing.

- [ ] **Step 3: Implement the artifact module**

Create immutable `TranscriptLine(start_ms: int, end_ms: int, speaker: str, text: str)`. `normalize_response` accepts `sentence` or `text`, rejects negative or reversed timestamps, normalizes integer/string IDs to `SPK<number>`, stable-sorts by `(start_ms, original_index)`, and rejects missing/empty `sentence_info`. `write_artifacts` writes UTF-8 JSON with `ensure_ascii=False`, formats `[HH:MM:SS.mmm - HH:MM:SS.mmm] SPK<n> content`, fsyncs temporary files, and atomically replaces the three final artifacts.

- [ ] **Step 4: Verify the focused tests pass**

Run: `python3 -m unittest tools.official_funasr_cpu_mvp.test_pipeline -v`

Expected: 2 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add tools/official_funasr_cpu_mvp
git commit -m "test: define official FunASR MVP artifacts"
```

### Task 2: Isolated official CPU runner

**Files:**
- Create: `tools/official_funasr_cpu_mvp/requirements.txt`
- Create: `tools/official_funasr_cpu_mvp/bootstrap.sh`
- Create: `tools/official_funasr_cpu_mvp/run_official_pipeline.py`
- Modify: `tools/official_funasr_cpu_mvp/test_pipeline.py`

**Interfaces:**
- Consumes: `--input`, `--output`, `--dependency-root`, and `--threads` CLI options.
- Produces: Task 1 artifacts and exit codes `0` success, `2` input/config error, `3` model/bootstrap error, `4` inference error, and `5` serialization error.

- [ ] **Step 1: Add failing model-construction tests**

Use a fake `AutoModel` factory and assert construction includes:

```python
{
    "model": "FunAudioLLM/Fun-ASR-Nano-2512",
    "trust_remote_code": True,
    "vad_model": "fsmn-vad",
    "spk_model": "cam++",
    "punc_model": "ct-punc",
    "device": "cpu",
    "hub": "hf",
}
```

Assert `generate` receives one absolute filename, `cache={}`, `batch_size=1`, and `language="中文"`. Assert metrics include status, duration, load/inference/wall time, RTF, peak RSS, platform/package versions, model IDs, installed bytes, and `device: "cpu"`.

- [ ] **Step 2: Verify the runner tests fail**

Run: `python3 -m unittest tools.official_funasr_cpu_mvp.test_pipeline -v`

Expected: FAIL because the runner API is missing.

- [ ] **Step 3: Pin dependencies and write bootstrap**

Create `requirements.txt`:

```text
funasr==1.3.3
torch==2.7.1
torchaudio==2.7.1
huggingface_hub==0.33.4
tiktoken==0.9.0
psutil==7.0.0
soundfile==0.13.1
```

`bootstrap.sh` resolves the repository root from its own path, creates `.deps/official-funasr-cpu-mvp/venv`, installs only into that environment, sets `HF_HOME`, `MODELSCOPE_CACHE`, `TORCH_HOME`, and `XDG_CACHE_HOME` below the dependency root, verifies imports, and writes `resolved-requirements.txt` plus `bootstrap-metrics.json`. It fails closed if the dependency root is outside repository `.deps`.

- [ ] **Step 4: Implement the CPU runner**

Implement `probe_duration_ms` with `ffprobe`, `directory_size`, macOS/Linux-aware peak RSS using `resource.getrusage`, and injectable `run_official_pipeline(auto_model_factory, ...)`. Set cache environment variables before importing FunASR. Each failure stage writes a sanitized failed `metrics.json`; never dump environment variables.

- [ ] **Step 5: Verify Python and shell tests**

```bash
python3 -m unittest tools.official_funasr_cpu_mvp.test_pipeline -v
bash -n tools/official_funasr_cpu_mvp/bootstrap.sh
```

Expected: all tests PASS and shell syntax exits 0.

- [ ] **Step 6: Commit**

```bash
git add tools/official_funasr_cpu_mvp
git commit -m "feat: add official FunASR CPU MVP runner"
```

### Task 3: Real complete-file CPU benchmark

**Files:**
- Create under ignored data: `.deps/official-funasr-cpu-mvp/results/new-recording-50/`
- Create: `tools/official_funasr_cpu_mvp/README.md`

**Interfaces:**
- Consumes: Task 2 tooling and `/Users/luoruipu/Downloads/新录音 50(1).m4a`.
- Produces: raw JSON, readable transcript, metrics, run log, and a checked-in reproduction/measurement summary without user transcript content.

- [ ] **Step 1: Bootstrap the isolated environment**

Run: `tools/official_funasr_cpu_mvp/bootstrap.sh`

Expected: imports succeed and all environment/model/cache files remain under `.deps/official-funasr-cpu-mvp`.

- [ ] **Step 2: Run the complete recording on CPU**

```bash
env \
  HF_HOME="$PWD/.deps/official-funasr-cpu-mvp/cache/huggingface" \
  MODELSCOPE_CACHE="$PWD/.deps/official-funasr-cpu-mvp/cache/modelscope" \
  TORCH_HOME="$PWD/.deps/official-funasr-cpu-mvp/cache/torch" \
  XDG_CACHE_HOME="$PWD/.deps/official-funasr-cpu-mvp/cache/xdg" \
  "$PWD/.deps/official-funasr-cpu-mvp/venv/bin/python" \
  tools/official_funasr_cpu_mvp/run_official_pipeline.py \
  --input '/Users/luoruipu/Downloads/新录音 50(1).m4a' \
  --output "$PWD/.deps/official-funasr-cpu-mvp/results/new-recording-50" \
  --dependency-root "$PWD/.deps/official-funasr-cpu-mvp" \
  --threads 4 \
  2>&1 | tee "$PWD/.deps/official-funasr-cpu-mvp/results/new-recording-50/run.log"
```

Expected: exit 0 and all result files exist. If FunASR 1.3.3 rejects a documented option, capture the upstream error, adjust only to its supported official signature, update the fake test, and rerun from a clean result directory.

- [ ] **Step 3: Validate completeness and metrics**

```bash
jq '{status,input_duration_ms,model_load_ms,inference_ms,wall_ms,rtf,peak_rss_bytes,installed_bytes,device,models}' .deps/official-funasr-cpu-mvp/results/new-recording-50/metrics.json
jq '. | length' .deps/official-funasr-cpu-mvp/results/new-recording-50/result.raw.json
wc -l .deps/official-funasr-cpu-mvp/results/new-recording-50/transcript.txt
tail -20 .deps/official-funasr-cpu-mvp/results/new-recording-50/transcript.txt
```

Expected: completed status, positive duration/RTF/RSS, non-empty response, and transcript timestamps reaching the end of the recording.

- [ ] **Step 4: Perform qualitative comparison**

Inspect the first, middle, and final five minutes against the current INT8 output. Record short examples of terminology, Chinese/English switching, punctuation, repetitions, omissions, and speaker changes. Report materially better, equivalent, or worse; do not report WER/CER.

- [ ] **Step 5: Document results**

Write `README.md` with exact reproduction commands, package/model bytes, audio duration, inference time, RTF, peak RSS, sentence count, and qualitative conclusion. Do not include long user transcript excerpts.

- [ ] **Step 6: Run final verification**

```bash
python3 -m unittest tools.official_funasr_cpu_mvp.test_pipeline -v
bash -n tools/official_funasr_cpu_mvp/bootstrap.sh
git diff --check
git status --short
```

Expected: checks pass; `.deps`, models, input audio, raw result, and transcript remain ignored and uncommitted.

- [ ] **Step 7: Commit the benchmark summary**

```bash
git add tools/official_funasr_cpu_mvp/README.md
git commit -m "docs: report official FunASR CPU MVP results"
```
