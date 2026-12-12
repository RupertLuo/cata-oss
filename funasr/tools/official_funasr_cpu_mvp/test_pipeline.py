import json
import tempfile
import unittest
from pathlib import Path

from tools.official_funasr_cpu_mvp.pipeline import (
    format_timestamp,
    normalize_response,
    write_artifacts,
)
from tools.official_funasr_cpu_mvp.run_gguf_pipeline import build_command


class PipelineTests(unittest.TestCase):
    def test_gguf_command_uses_vad_and_q5_decoder(self):
        command = build_command(Path("/runtime"), Path("/models"), Path("/audio.wav"))

        self.assertEqual(command[0], "/runtime/llama-funasr-cli")
        self.assertIn("/models/funasr-encoder-f16.gguf", command)
        self.assertIn("/models/qwen3-0.6b-q5km.gguf", command)
        self.assertEqual(command[-2:], ["--vad", "/models/fsmn-vad.gguf"])

    def test_normalizes_official_sentence_info(self):
        response = [
            {
                "sentence_info": [
                    {
                        "start": 1250,
                        "end": 2780,
                        "spk": 2,
                        "sentence": " 你好。 ",
                    },
                    {
                        "start": 3000,
                        "end": 4500,
                        "spk": "1",
                        "text": "第二句",
                    },
                ]
            }
        ]

        lines = normalize_response(response)

        self.assertEqual(lines[0].speaker, "SPK2")
        self.assertEqual(lines[0].text, "你好。")
        self.assertEqual(lines[1].speaker, "SPK1")
        self.assertEqual(format_timestamp(3_661_007), "01:01:01.007")

    def test_writes_raw_transcript_and_metrics(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            response = [
                {
                    "sentence_info": [
                        {
                            "start": 0,
                            "end": 1000,
                            "spk": 0,
                            "sentence": "测试",
                        }
                    ]
                }
            ]
            lines = normalize_response(response)

            write_artifacts(output, response, lines, {"status": "completed"})

            self.assertTrue((output / "result.raw.json").is_file())
            self.assertIn(
                "SPK0 测试", (output / "transcript.txt").read_text(encoding="utf-8")
            )
            self.assertEqual(
                json.loads(
                    (output / "metrics.json").read_text(encoding="utf-8")
                )["status"],
                "completed",
            )

if __name__ == "__main__":
    unittest.main()
