import json
import tempfile
import unittest
from pathlib import Path

import numpy as np

from tools.nano_mvp.nano_file_mvp import (
    Segment,
    SherpaNanoRecognizer,
    VadChunk,
    build_vad_config,
    decode_segments,
    evaluate_chunks,
    format_timestamp,
    load_checkpoint,
    save_checkpoint,
    write_outputs,
)


class FakeRecognizer:
    def __init__(self, results):
        self.results = iter(results)
        self.calls = 0

    def transcribe(self, sample_rate, samples):
        self.calls += 1
        result = next(self.results)
        if isinstance(result, Exception):
            raise result
        return result


class FakeNanoStream:
    def __init__(self):
        self.accepted = None
        self.result = type("Result", (), {"text": "  Nano 结果  "})()

    def accept_waveform(self, sample_rate, samples):
        self.accepted = (sample_rate, samples)


class FakeNanoBackend:
    def __init__(self):
        self.stream = FakeNanoStream()
        self.decoded = None

    def create_stream(self):
        return self.stream

    def decode_stream(self, stream):
        self.decoded = stream


class FakeSherpaModule:
    class OfflineRecognizer:
        kwargs = None
        backend = FakeNanoBackend()

        @classmethod
        def from_funasr_nano(cls, **kwargs):
            cls.kwargs = kwargs
            return cls.backend

    class VadModelConfig:
        def __init__(self):
            self.sample_rate = None
            self.num_threads = None
            self.debug = None
            self.silero_vad = type("Silero", (), {})()


class NanoMvpTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)

    def tearDown(self):
        self.temporary.cleanup()

    def test_format_timestamp_keeps_hours_and_milliseconds(self):
        self.assertEqual(format_timestamp(3_661_007), "01:01:01.007")

    def test_write_outputs_preserves_failed_segment(self):
        write_outputs(
            self.root,
            [Segment(1000, 2000, "", 7, "decode failed")],
            {"rtf": 0.2},
        )

        payload = json.loads(
            (self.root / "transcript.nano.json").read_text(encoding="utf-8")
        )
        self.assertEqual(payload["segments"][0]["error"], "decode failed")
        self.assertIn("00:00:01.000", (self.root / "transcript.nano.md").read_text())
        metrics = json.loads((self.root / "nano-metrics.json").read_text())
        self.assertEqual(metrics["rtf"], 0.2)

    def test_checkpoint_requires_matching_input_and_model(self):
        path = self.root / "checkpoint.json"
        segments = [Segment(0, 500, "已有", 5)]
        save_checkpoint(path, "input-a", "model-a", segments)

        self.assertEqual(load_checkpoint(path, "input-a", "model-a"), segments)
        with self.assertRaisesRegex(ValueError, "checkpoint fingerprint mismatch"):
            load_checkpoint(path, "input-b", "model-a")

    def test_decode_segments_uses_absolute_sample_offsets(self):
        chunks = [VadChunk(16_000, np.zeros(8_000, np.float32))]
        checkpoints = []

        result = decode_segments(
            chunks,
            FakeRecognizer(["测试"]),
            16_000,
            lambda segments: checkpoints.append(list(segments)),
        )

        self.assertEqual((result[0].start_ms, result[0].end_ms), (1000, 1500))
        self.assertEqual(result[0].text, "测试")
        self.assertEqual(checkpoints[-1], result)

    def test_decode_segments_records_error_and_continues(self):
        chunks = [
            VadChunk(0, np.zeros(8_000, np.float32)),
            VadChunk(8_000, np.zeros(8_000, np.float32)),
        ]

        result = decode_segments(
            chunks,
            FakeRecognizer([RuntimeError("decode failed"), "恢复"]),
            16_000,
            lambda _: None,
        )

        self.assertEqual(result[0].error, "decode failed")
        self.assertEqual(result[1].text, "恢复")

    def test_matching_checkpoint_skips_completed_vad_chunks(self):
        completed = [Segment(0, 500, "已有", 5)]
        recognizer = FakeRecognizer(["新增"])
        chunks = [
            VadChunk(0, np.zeros(8_000, np.float32)),
            VadChunk(8_000, np.zeros(8_000, np.float32)),
        ]

        result = evaluate_chunks(
            chunks, recognizer, 16_000, completed, lambda _: None
        )

        self.assertEqual([item.text for item in result], ["已有", "新增"])
        self.assertEqual(recognizer.calls, 1)

    def test_resume_rejects_changed_vad_boundaries(self):
        completed = [Segment(0, 500, "已有", 5)]
        chunks = [VadChunk(100, np.zeros(8_000, np.float32))]

        with self.assertRaisesRegex(ValueError, "VAD segments changed"):
            evaluate_chunks(
                chunks, FakeRecognizer([]), 16_000, completed, lambda _: None
            )

    def test_nano_adapter_pins_deterministic_options_and_reuses_backend(self):
        model = self.root / "model"
        recognizer = SherpaNanoRecognizer.create(FakeSherpaModule, model, 3)
        samples = np.zeros(1600, np.float32)

        self.assertEqual(recognizer.transcribe(16_000, samples), "Nano 结果")
        options = FakeSherpaModule.OfflineRecognizer.kwargs
        self.assertEqual(options["temperature"], 1e-6)
        self.assertEqual(options["top_p"], 0.8)
        self.assertEqual(options["seed"], 42)
        self.assertTrue(options["itn"])
        self.assertEqual(options["hotwords"], "")
        self.assertEqual(options["num_threads"], 3)
        self.assertIs(FakeSherpaModule.OfflineRecognizer.backend.decoded,
                      FakeSherpaModule.OfflineRecognizer.backend.stream)

    def test_vad_config_caps_segments_at_fifteen_seconds(self):
        path = self.root / "silero_vad.onnx"
        config = build_vad_config(FakeSherpaModule, path, 2)

        self.assertEqual(config.sample_rate, 16_000)
        self.assertEqual(config.num_threads, 2)
        self.assertEqual(config.silero_vad.model, str(path))
        self.assertEqual(config.silero_vad.threshold, 0.3)
        self.assertEqual(config.silero_vad.min_silence_duration, 0.5)
        self.assertEqual(config.silero_vad.min_speech_duration, 0.25)
        self.assertEqual(config.silero_vad.max_speech_duration, 15.0)
        self.assertEqual(config.silero_vad.window_size, 512)

    def test_asset_manifest_pins_official_hashes(self):
        manifest = Path("tools/nano_mvp/assets.sha256").read_text(encoding="utf-8")
        self.assertIn(
            "eb43d7ccc2e86b243f6a03b7df361033dda66db9523d1a92bf6aca2b50c9476b",
            manifest,
        )
        self.assertIn(
            "9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6",
            manifest,
        )

    def test_runtime_requirements_include_numpy(self):
        requirements = Path("tools/nano_mvp/requirements.txt").read_text(
            encoding="utf-8"
        )
        self.assertIn("numpy==", requirements)


if __name__ == "__main__":
    unittest.main()
