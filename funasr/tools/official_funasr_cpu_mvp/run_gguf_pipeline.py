#!/usr/bin/env python3
"""Run the official Fun-ASR-Nano llama.cpp/GGUF CPU pipeline."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import resource
import subprocess
import sys
import time
from pathlib import Path

EXPECTED_SHA256 = {
    "funasr-encoder-f16.gguf": "f92f91d01a24fbed6c863495b2ee8c6a6788144a02858b75743f0946668de8a2",
    "qwen3-0.6b-q5km.gguf": "dc2e6e195c534cbaea208c030d3ab55be4d3385ae4b726966cff8639a69aa2a2",
    "fsmn-vad.gguf": "1270f2559c495f4e7b6e739541151027d360761a3fda43fc147034f5719f5479",
}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(8 * 1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def probe_duration_ms(path: Path) -> int:
    completed = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        check=True,
        capture_output=True,
        text=True,
    )
    return round(float(completed.stdout.strip()) * 1000)


def build_command(runtime: Path, models: Path, audio: Path) -> list[str]:
    return [
        str(runtime / "llama-funasr-cli"),
        "--enc",
        str(models / "funasr-encoder-f16.gguf"),
        "-m",
        str(models / "qwen3-0.6b-q5km.gguf"),
        "-a",
        str(audio),
        "--vad",
        str(models / "fsmn-vad.gguf"),
    ]


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--dependency-root", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    root = args.dependency_root.resolve(strict=True)
    source = args.input.resolve(strict=True)
    output = args.output.resolve(strict=False)
    if root not in output.parents:
        raise SystemExit("output must remain below dependency root")
    runtime = root / "runtime"
    models = root / "models"
    binary = runtime / "llama-funasr-cli"
    if not binary.is_file() or not os.access(binary, os.X_OK):
        raise SystemExit("official GGUF runtime is missing or not executable")
    for name, expected in EXPECTED_SHA256.items():
        model = models / name
        if not model.is_file() or sha256(model) != expected:
            raise SystemExit(f"model checksum mismatch: {name}")

    output.mkdir(parents=True, exist_ok=True)
    wav = output / "input-16k-mono.wav"
    if source != wav:
        subprocess.run(
            [
                "ffmpeg",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                "-i",
                str(source),
                "-ac",
                "1",
                "-ar",
                "16000",
                "-c:a",
                "pcm_s16le",
                str(wav),
            ],
            check=True,
        )

    duration_ms = probe_duration_ms(wav)
    command = build_command(runtime, models, wav)
    started = time.perf_counter()
    with (output / "transcript.raw.txt").open("w", encoding="utf-8") as stdout, (
        output / "runtime.log"
    ).open("w", encoding="utf-8") as stderr:
        completed = subprocess.run(command, stdout=stdout, stderr=stderr)
    elapsed_ms = round((time.perf_counter() - started) * 1000)
    child_usage = resource.getrusage(resource.RUSAGE_CHILDREN)
    peak_rss = int(child_usage.ru_maxrss)
    if sys.platform != "darwin":
        peak_rss *= 1024
    metrics = {
        "status": "completed" if completed.returncode == 0 else "failed",
        "exit_code": completed.returncode,
        "input": str(source),
        "prepared_audio": str(wav),
        "input_duration_ms": duration_ms,
        "inference_ms": elapsed_ms,
        "rtf": elapsed_ms / duration_ms if duration_ms else None,
        "realtime_multiple": duration_ms / elapsed_ms if elapsed_ms else None,
        "peak_rss_bytes": peak_rss,
        "platform": platform.platform(),
        "runtime": "FunAudioLLM/Fun-ASR runtime-llamacpp-v0.1.4",
        "models": {
            "encoder": "funasr-encoder-f16.gguf",
            "decoder": "qwen3-0.6b-q5km.gguf",
            "vad": "fsmn-vad.gguf",
        },
        "command": command,
    }
    (output / "metrics.json").write_text(
        json.dumps(metrics, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    return completed.returncode


if __name__ == "__main__":
    raise SystemExit(main())
