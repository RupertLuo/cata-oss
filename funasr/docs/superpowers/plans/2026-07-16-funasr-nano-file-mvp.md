# Fun-ASR-Nano File MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Produce directly comparable Paraformer and Fun-ASR-Nano timestamped transcripts for the supplied 94-minute M4A without changing production runtime behavior.

**Architecture:** A repository-local Python evaluator decodes the file to 16 kHz mono PCM with FFmpeg, segments it with Silero-VAD, and serially decodes completed segments through one persistent sherpa-onnx Fun-ASR-Nano recognizer. Pure formatting, checkpoint, and orchestration code is tested with `unittest`; the real model is exercised only after those tests pass.

**Tech Stack:** Python 3.9+, `sherpa-onnx==1.13.4`, NumPy, stdlib `wave`/`json`/`unittest`, FFmpeg, existing C++ `funasr transcribe` baseline.

## Global Constraints

- Do not modify `funasr transcribe`, live capture, AEC3, CAM++, model manifests, or production packaging.
- Store downloaded dependencies only below `.deps/funasr-nano-mvp/`.
- Pin model archive `sherpa-onnx-funasr-nano-int8-2025-12-30.tar.bz2` to SHA-256 `eb43d7ccc2e86b243f6a03b7df361033dda66db9523d1a92bf6aca2b50c9476b`.
- Pin `silero_vad.onnx` to SHA-256 `9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6`.
- Use CPU inference, one persistent recognizer, temperature `1e-6`, top-p `0.8`, seed `42`, ITN enabled, automatic language, and no hotwords.
- VAD uses 16 kHz audio, threshold `0.3`, 500 ms end silence, 250 ms minimum speech, and 15 second maximum speech.
- Evaluation failures must not overwrite completed checkpoints or baseline output.

---

### Task 1: Pure transcript and checkpoint model

**Files:**
- Create: `tools/nano_mvp/nano_file_mvp.py`
- Create: `tools/nano_mvp/test_nano_file_mvp.py`

**Interfaces:**
- Produces: `Segment(start_ms: int, end_ms: int, text: str, inference_ms: int, error: str = "")`.
- Produces: `format_timestamp(milliseconds: int) -> str`.
- Produces: `write_outputs(output_dir: Path, segments: list[Segment], metrics: dict) -> None`.
- Produces: `load_checkpoint(path: Path, input_sha256: str, model_sha256: str) -> list[Segment]`.

- [ ] **Step 1: Write failing formatting and atomic-output tests**

```python
def test_format_timestamp_keeps_hours_and_milliseconds(self):
    self.assertEqual(format_timestamp(3_661_007), "01:01:01.007")

def test_write_outputs_preserves_failed_segment(self):
    write_outputs(self.root, [Segment(1000, 2000, "", 7, "decode failed")], {"rtf": 0.2})
    payload = json.loads((self.root / "transcript.nano.json").read_text())
    self.assertEqual(payload["segments"][0]["error"], "decode failed")
```

- [ ] **Step 2: Run the test and verify RED**

Run: `python3 -m unittest tools/nano_mvp/test_nano_file_mvp.py -v`

Expected: FAIL because `nano_file_mvp` and its interfaces do not exist.

- [ ] **Step 3: Implement the minimal dataclass, formatter, atomic JSON/Markdown writers, and fingerprint-checked checkpoint loader**

```python
@dataclass(frozen=True)
class Segment:
    start_ms: int
    end_ms: int
    text: str
    inference_ms: int
    error: str = ""

def format_timestamp(milliseconds: int) -> str:
    milliseconds = max(0, milliseconds)
    hours, remainder = divmod(milliseconds, 3_600_000)
    minutes, remainder = divmod(remainder, 60_000)
    seconds, millis = divmod(remainder, 1000)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d}.{millis:03d}"
```

Writers create sibling `.tmp` files, flush them, and replace the three final artifacts with `Path.replace()`.

- [ ] **Step 4: Run tests and verify GREEN**

Run: `python3 -m unittest tools/nano_mvp/test_nano_file_mvp.py -v`

Expected: all Task 1 tests PASS.

- [ ] **Step 5: Commit**

```bash
git add tools/nano_mvp/nano_file_mvp.py tools/nano_mvp/test_nano_file_mvp.py
git commit -m "test: define Nano MVP transcript artifacts"
```

### Task 2: Testable VAD and Nano orchestration

**Files:**
- Modify: `tools/nano_mvp/nano_file_mvp.py`
- Modify: `tools/nano_mvp/test_nano_file_mvp.py`

**Interfaces:**
- Consumes: Task 1 `Segment` and `write_outputs`.
- Produces: `decode_segments(vad_segments, recognizer, sample_rate, on_checkpoint) -> list[Segment]`.
- `vad_segments` yields objects with integer `start_sample` and float32 `samples`.
- `recognizer.transcribe(sample_rate: int, samples: numpy.ndarray) -> str`.

- [ ] **Step 1: Write failing orchestration tests**

```python
def test_decode_segments_uses_absolute_sample_offsets(self):
    chunks = [VadChunk(16_000, np.zeros(8_000, np.float32))]
    result = decode_segments(chunks, FakeRecognizer(["测试"]), 16_000, lambda _: None)
    self.assertEqual((result[0].start_ms, result[0].end_ms), (1000, 1500))

def test_decode_segments_records_error_and_continues(self):
    chunks = [VadChunk(0, np.zeros(8000, np.float32)), VadChunk(8000, np.zeros(8000, np.float32))]
    result = decode_segments(chunks, FailOnceRecognizer(), 16_000, lambda _: None)
    self.assertTrue(result[0].error)
    self.assertEqual(result[1].text, "恢复")
```

- [ ] **Step 2: Run the focused tests and verify RED**

Run: `python3 -m unittest tools.nano_mvp.test_nano_file_mvp.NanoMvpTests.test_decode_segments_uses_absolute_sample_offsets tools.nano_mvp.test_nano_file_mvp.NanoMvpTests.test_decode_segments_records_error_and_continues -v`

Expected: FAIL because `VadChunk` and `decode_segments` do not exist.

- [ ] **Step 3: Implement minimal orchestration and adapters**

`SherpaVad` wraps `sherpa_onnx.VoiceActivityDetector`; `SherpaNanoRecognizer` wraps one `OfflineRecognizer.from_funasr_nano`. Imports remain lazy so unit tests do not require downloaded dependencies. Measure each decode with `time.monotonic_ns()` and convert sample offsets to absolute milliseconds without accumulating rounded durations.

- [ ] **Step 4: Run the full unit suite and verify GREEN**

Run: `python3 -m unittest tools/nano_mvp/test_nano_file_mvp.py -v`

Expected: all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add tools/nano_mvp/nano_file_mvp.py tools/nano_mvp/test_nano_file_mvp.py
git commit -m "feat: orchestrate segmented Nano decoding"
```

### Task 3: Reproducible dependency bootstrap

**Files:**
- Create: `tools/nano_mvp/bootstrap.sh`
- Create: `tools/nano_mvp/assets.sha256`
- Create: `tools/nano_mvp/requirements.txt`
- Modify: `tools/nano_mvp/test_nano_file_mvp.py`

**Interfaces:**
- Produces: `.deps/funasr-nano-mvp/venv/bin/python` importing `sherpa_onnx==1.13.4`.
- Produces: `.deps/funasr-nano-mvp/models/sherpa-onnx-funasr-nano-int8-2025-12-30/` and `.deps/funasr-nano-mvp/models/silero_vad.onnx`.

- [ ] **Step 1: Add a failing manifest test**

```python
def test_asset_manifest_pins_official_hashes(self):
    text = Path("tools/nano_mvp/assets.sha256").read_text()
    self.assertIn("eb43d7ccc2e86b243f6a03b7df361033dda66db9523d1a92bf6aca2b50c9476b", text)
    self.assertIn("9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6", text)
```

- [ ] **Step 2: Run the manifest test and verify RED**

Run: `python3 -m unittest tools.nano_mvp.test_nano_file_mvp.NanoMvpTests.test_asset_manifest_pins_official_hashes -v`

Expected: FAIL because `assets.sha256` does not exist.

- [ ] **Step 3: Add pinned assets and idempotent bootstrap**

`requirements.txt` contains `sherpa-onnx==1.13.4`. `bootstrap.sh` resolves its own repository root, downloads with `curl -fL --retry 3`, verifies using `shasum -a 256 -c`, extracts into a temporary directory, atomically renames the model directory, creates the venv, installs the requirement, and verifies `sherpa_onnx.__version__ == "1.13.4"`.

```text
eb43d7ccc2e86b243f6a03b7df361033dda66db9523d1a92bf6aca2b50c9476b  sherpa-onnx-funasr-nano-int8-2025-12-30.tar.bz2
9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6  silero_vad.onnx
```

```bash
download() {
  local name="$1" url="$2"
  test -f "$DOWNLOADS/$name" || curl -fL --retry 3 -o "$DOWNLOADS/$name.part" "$url"
  test -f "$DOWNLOADS/$name" || mv "$DOWNLOADS/$name.part" "$DOWNLOADS/$name"
}
(cd "$DOWNLOADS" && shasum -a 256 -c "$ROOT/tools/nano_mvp/assets.sha256")
```

- [ ] **Step 4: Run unit tests and bootstrap**

Run: `python3 -m unittest tools/nano_mvp/test_nano_file_mvp.py -v`

Expected: PASS.

Run: `bash tools/nano_mvp/bootstrap.sh`

Expected: hash verification succeeds and the pinned wheel imports.

- [ ] **Step 5: Commit**

```bash
git add tools/nano_mvp/bootstrap.sh tools/nano_mvp/assets.sha256 tools/nano_mvp/requirements.txt tools/nano_mvp/test_nano_file_mvp.py
git commit -m "build: bootstrap pinned Nano MVP assets"
```

### Task 4: File CLI, resume checkpoint, and smoke test

**Files:**
- Modify: `tools/nano_mvp/nano_file_mvp.py`
- Modify: `tools/nano_mvp/test_nano_file_mvp.py`
- Create: `tools/nano_mvp/run.sh`

**Interfaces:**
- Produces CLI: `nano_file_mvp.py INPUT --output DIR [--threads N] [--limit-seconds N] [--resume]`.
- Produces runner: `bash tools/nano_mvp/run.sh INPUT OUTPUT_DIR`.

- [ ] **Step 1: Write failing CLI and resume tests**

Use an injected fake FFmpeg runner and fake recognizer to assert that a checkpoint with matching input/model hashes resumes after the last segment, while a mismatched fingerprint exits without modifying output.

```python
def test_matching_checkpoint_skips_completed_segment(self):
    save_checkpoint(self.checkpoint, "input-a", "model-a", [Segment(0, 500, "已有", 5)])
    recognizer = FakeRecognizer(["新增"])
    result = evaluate_chunks(
        [VadChunk(0, np.zeros(8000, np.float32)), VadChunk(8000, np.zeros(8000, np.float32))],
        recognizer,
        16_000,
        load_checkpoint(self.checkpoint, "input-a", "model-a"),
        lambda _: None,
    )
    self.assertEqual([item.text for item in result], ["已有", "新增"])
    self.assertEqual(recognizer.calls, 1)

def test_mismatched_checkpoint_is_rejected(self):
    save_checkpoint(self.checkpoint, "input-a", "model-a", [])
    with self.assertRaisesRegex(ValueError, "checkpoint fingerprint mismatch"):
        load_checkpoint(self.checkpoint, "input-b", "model-a")
```

- [ ] **Step 2: Run focused tests and verify RED**

Run: `python3 -m unittest tools/nano_mvp/test_nano_file_mvp.py -v`

Expected: new CLI/resume tests FAIL before implementation.

- [ ] **Step 3: Implement the minimal CLI**

Decode with:

```bash
ffmpeg -v error -y -i "$INPUT" -ac 1 -ar 16000 -c:a pcm_s16le "$WORK/input-16k.wav"
```

Read WAV frames incrementally, feed 512-sample windows into VAD, flush at EOF, checkpoint every 25 completed segments, and report audio duration, speech duration, model-load time, inference time, wall time, aggregate RTF, segment count, empty count, and failure count.

- [ ] **Step 4: Verify tests and a 60-second real-model smoke test**

Run: `python3 -m unittest tools/nano_mvp/test_nano_file_mvp.py -v`

Expected: PASS.

Run: `bash tools/nano_mvp/run.sh '/Users/luoruipu/Downloads/新录音 50(1).m4a' output/nano-smoke --limit-seconds 60`

Expected: `output/nano-smoke/transcript.nano.md`, JSON, and metrics exist with monotonic timestamps and at least one non-empty segment.

- [ ] **Step 5: Commit**

```bash
git add tools/nano_mvp/nano_file_mvp.py tools/nano_mvp/test_nano_file_mvp.py tools/nano_mvp/run.sh
git commit -m "feat: add resumable Nano file evaluator"
```

### Task 5: Full-file baseline and Nano comparison

**Files:**
- Runtime artifacts only: `output/paraformer-new-recording-50/`
- Runtime artifacts only: `output/nano-new-recording-50/`

**Interfaces:**
- Consumes the existing release binary and Task 4 evaluator.
- Produces two timestamped transcripts and measured inference reports for manual comparison.

- [ ] **Step 1: Run the current Paraformer baseline**

Run:

```bash
./out/build/macos-release/funasr transcribe '/Users/luoruipu/Downloads/新录音 50(1).m4a' --config config.json --output output/paraformer-new-recording-50 --no-speaker
```

Expected: baseline transcript files cover approximately `5,667,248` ms.

- [ ] **Step 2: Run the complete Nano evaluation with resume enabled**

Run:

```bash
bash tools/nano_mvp/run.sh '/Users/luoruipu/Downloads/新录音 50(1).m4a' output/nano-new-recording-50 --resume
```

Expected: all VAD segments finish or are explicitly marked failed; timestamps remain monotonic.

- [ ] **Step 3: Verify artifacts mechanically**

Run unit tests, `git diff --check`, parse both JSON files, and assert non-empty segments, increasing time ranges, input-duration coverage, reported RTF, and zero unrecorded decode failures.

- [ ] **Step 4: Inspect representative transcript windows**

Compare the first five minutes, a middle five-minute window, and the last five minutes for Chinese omissions, repeated fragments, English technical terms, punctuation, and hallucination. Report exact examples and both runtime metrics to the user.

- [ ] **Step 5: Do not commit generated audio/transcript artifacts**

Keep evaluation output under ignored `output/`; commit only source, tests, bootstrap metadata, and documentation.
