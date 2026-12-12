#!/usr/bin/env python3

import argparse
import hashlib
import json
import subprocess
import sys
import time
import wave
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, Iterator, List, Optional, Sequence

import numpy as np


@dataclass(frozen=True)
class Segment:
    start_ms: int
    end_ms: int
    text: str
    inference_ms: int
    error: str = ""


@dataclass(frozen=True)
class VadChunk:
    start_sample: int
    samples: np.ndarray


class SherpaNanoRecognizer:
    def __init__(self, backend: Any):
        self._backend = backend

    @classmethod
    def create(
        cls, sherpa_module: Any, model_dir: Path, num_threads: int
    ) -> "SherpaNanoRecognizer":
        backend = sherpa_module.OfflineRecognizer.from_funasr_nano(
            encoder_adaptor=str(model_dir / "encoder_adaptor.int8.onnx"),
            llm=str(model_dir / "llm.int8.onnx"),
            embedding=str(model_dir / "embedding.int8.onnx"),
            tokenizer=str(model_dir / "Qwen3-0.6B"),
            num_threads=num_threads,
            provider="cpu",
            debug=False,
            system_prompt="You are a helpful assistant.",
            user_prompt="语音转写:",
            max_new_tokens=512,
            temperature=1e-6,
            top_p=0.8,
            seed=42,
            language="",
            itn=True,
            hotwords="",
        )
        return cls(backend)

    def transcribe(self, sample_rate: int, samples: np.ndarray) -> str:
        stream = self._backend.create_stream()
        stream.accept_waveform(sample_rate, samples)
        self._backend.decode_stream(stream)
        return stream.result.text.strip()


def build_vad_config(sherpa_module: Any, model_path: Path, num_threads: int) -> Any:
    config = sherpa_module.VadModelConfig()
    config.sample_rate = 16_000
    config.num_threads = num_threads
    config.debug = False
    config.silero_vad.model = str(model_path)
    config.silero_vad.threshold = 0.3
    config.silero_vad.min_silence_duration = 0.5
    config.silero_vad.min_speech_duration = 0.25
    config.silero_vad.max_speech_duration = 15.0
    config.silero_vad.window_size = 512
    return config


def format_timestamp(milliseconds: int) -> str:
    milliseconds = max(0, milliseconds)
    hours, remainder = divmod(milliseconds, 3_600_000)
    minutes, remainder = divmod(remainder, 60_000)
    seconds, millis = divmod(remainder, 1000)
    return f"{hours:02d}:{minutes:02d}:{seconds:02d}.{millis:03d}"


def _atomic_write(path: Path, contents: str) -> None:
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(contents, encoding="utf-8")
    temporary.replace(path)


def write_outputs(
    output_dir: Path, segments: List[Segment], metrics: Dict[str, Any]
) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    payload = {
        "schema_version": 1,
        "complete": not any(segment.error for segment in segments),
        "segments": [asdict(segment) for segment in segments],
    }
    markdown = ["# Fun-ASR-Nano Transcript", ""]
    for segment in segments:
        line = (
            f"- [{format_timestamp(segment.start_ms)} - "
            f"{format_timestamp(segment.end_ms)}] {segment.text}"
        )
        if segment.error:
            line += f" `[error: {segment.error}]`"
        markdown.append(line)
    markdown.append("")

    _atomic_write(
        output_dir / "transcript.nano.json",
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
    )
    _atomic_write(output_dir / "transcript.nano.md", "\n".join(markdown))
    _atomic_write(
        output_dir / "nano-metrics.json",
        json.dumps(metrics, ensure_ascii=False, indent=2) + "\n",
    )


def save_checkpoint(
    path: Path,
    input_sha256: str,
    model_sha256: str,
    segments: List[Segment],
) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "input_sha256": input_sha256,
        "model_sha256": model_sha256,
        "segments": [asdict(segment) for segment in segments],
    }
    _atomic_write(path, json.dumps(payload, ensure_ascii=False, indent=2) + "\n")


def load_checkpoint(
    path: Path, input_sha256: str, model_sha256: str
) -> List[Segment]:
    payload = json.loads(path.read_text(encoding="utf-8"))
    if (
        payload.get("input_sha256") != input_sha256
        or payload.get("model_sha256") != model_sha256
    ):
        raise ValueError("checkpoint fingerprint mismatch")
    return [Segment(**segment) for segment in payload.get("segments", [])]


def decode_segments(
    vad_segments: Iterable[VadChunk],
    recognizer: Any,
    sample_rate: int,
    on_checkpoint: Callable[[List[Segment]], None],
) -> List[Segment]:
    results: List[Segment] = []
    for chunk in vad_segments:
        started = time.monotonic_ns()
        text = ""
        error = ""
        try:
            text = recognizer.transcribe(sample_rate, chunk.samples).strip()
        except Exception as exception:  # Preserve the failed time range and continue.
            error = str(exception)
        inference_ms = (time.monotonic_ns() - started) // 1_000_000
        start_ms = chunk.start_sample * 1000 // sample_rate
        end_ms = (chunk.start_sample + len(chunk.samples)) * 1000 // sample_rate
        results.append(Segment(start_ms, end_ms, text, inference_ms, error))
        on_checkpoint(results)
    return results


def evaluate_chunks(
    vad_segments: Iterable[VadChunk],
    recognizer: Any,
    sample_rate: int,
    completed: List[Segment],
    on_checkpoint: Callable[[List[Segment]], None],
) -> List[Segment]:
    """Resume by verifying and skipping the already decoded VAD prefix."""
    chunks = iter(vad_segments)
    results = list(completed)
    for previous in completed:
        try:
            chunk = next(chunks)
        except StopIteration as exception:
            raise ValueError("VAD segments changed: checkpoint is longer") from exception
        start_ms = chunk.start_sample * 1000 // sample_rate
        end_ms = (chunk.start_sample + len(chunk.samples)) * 1000 // sample_rate
        if (start_ms, end_ms) != (previous.start_ms, previous.end_ms):
            raise ValueError("VAD segments changed: checkpoint prefix mismatch")

    for chunk in chunks:
        decoded = decode_segments(
            [chunk], recognizer, sample_rate, lambda _: None
        )[0]
        results.append(decoded)
        on_checkpoint(results)
        status = decoded.error or decoded.text or "(empty)"
        print(
            f"[{format_timestamp(decoded.start_ms)} - "
            f"{format_timestamp(decoded.end_ms)}] {status}",
            flush=True,
        )
    return results


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def model_fingerprint(model_dir: Path) -> str:
    digest = hashlib.sha256()
    for name in ("encoder_adaptor.int8.onnx", "llm.int8.onnx", "embedding.int8.onnx"):
        digest.update(name.encode("utf-8"))
        digest.update(sha256_file(model_dir / name).encode("ascii"))
    return digest.hexdigest()


def convert_to_wav(
    input_path: Path,
    wav_path: Path,
    limit_seconds: Optional[float],
) -> None:
    wav_path.parent.mkdir(parents=True, exist_ok=True)
    command = [
        "ffmpeg", "-v", "error", "-y", "-i", str(input_path),
    ]
    if limit_seconds is not None:
        command.extend(["-t", str(limit_seconds)])
    command.extend(["-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(wav_path)])
    subprocess.run(command, check=True)


def vad_chunks_from_wav(wav_path: Path, sherpa_module: Any, config: Any) -> Iterator[VadChunk]:
    vad = sherpa_module.VoiceActivityDetector(config, buffer_size_in_seconds=100)
    window_size = config.silero_vad.window_size
    pending = np.empty(0, dtype=np.float32)

    with wave.open(str(wav_path), "rb") as source:
        if source.getnchannels() != 1 or source.getsampwidth() != 2:
            raise ValueError("expected mono 16-bit PCM WAV")
        if source.getframerate() != config.sample_rate:
            raise ValueError("expected 16 kHz WAV")
        while True:
            data = source.readframes(window_size * 64)
            if not data:
                break
            samples = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0
            pending = np.concatenate((pending, samples))
            while len(pending) >= window_size:
                vad.accept_waveform(pending[:window_size])
                pending = pending[window_size:]
                while not vad.empty():
                    yield VadChunk(vad.front.start, np.asarray(vad.front.samples, dtype=np.float32))
                    vad.pop()

    if len(pending):
        vad.accept_waveform(pending)
    vad.flush()
    while not vad.empty():
        yield VadChunk(vad.front.start, np.asarray(vad.front.samples, dtype=np.float32))
        vad.pop()


def wav_duration_seconds(path: Path) -> float:
    with wave.open(str(path), "rb") as source:
        return source.getnframes() / source.getframerate()


def parse_args(argv: Optional[Sequence[str]] = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Evaluate Fun-ASR-Nano on an audio file")
    parser.add_argument("input", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--limit-seconds", type=float)
    parser.add_argument("--resume", action="store_true")
    return parser.parse_args(argv)


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = parse_args(argv)
    root = Path(__file__).resolve().parents[2]
    dependency_root = root / ".deps" / "funasr-nano-mvp"
    model_dir = dependency_root / "models" / "sherpa-onnx-funasr-nano-int8-2025-12-30"
    vad_model = dependency_root / "models" / "silero_vad.onnx"
    checkpoint = args.output / "checkpoint.nano.json"
    wav_path = args.output / "work" / "input-16k.wav"

    if not args.input.is_file():
        raise FileNotFoundError(args.input)
    input_hash = sha256_file(args.input)
    model_hash = model_fingerprint(model_dir)
    completed: List[Segment] = []
    if args.resume and checkpoint.exists():
        completed = load_checkpoint(checkpoint, input_hash, model_hash)

    wall_started = time.monotonic()
    convert_to_wav(args.input, wav_path, args.limit_seconds)
    audio_duration = wav_duration_seconds(wav_path)

    import sherpa_onnx

    load_started = time.monotonic()
    vad_config = build_vad_config(sherpa_onnx, vad_model, args.threads)
    recognizer = SherpaNanoRecognizer.create(sherpa_onnx, model_dir, args.threads)
    model_load_seconds = time.monotonic() - load_started

    def checkpoint_progress(segments: List[Segment]) -> None:
        if len(segments) % 25 == 0:
            save_checkpoint(checkpoint, input_hash, model_hash, segments)

    segments = evaluate_chunks(
        vad_chunks_from_wav(wav_path, sherpa_onnx, vad_config),
        recognizer,
        16_000,
        completed,
        checkpoint_progress,
    )
    save_checkpoint(checkpoint, input_hash, model_hash, segments)

    inference_seconds = sum(item.inference_ms for item in segments) / 1000.0
    speech_seconds = sum(item.end_ms - item.start_ms for item in segments) / 1000.0
    metrics = {
        "input": str(args.input.resolve()),
        "audio_duration_seconds": audio_duration,
        "speech_duration_seconds": speech_seconds,
        "model_load_seconds": model_load_seconds,
        "inference_seconds": inference_seconds,
        "wall_seconds": time.monotonic() - wall_started,
        "rtf_audio": inference_seconds / audio_duration if audio_duration else 0,
        "rtf_speech": inference_seconds / speech_seconds if speech_seconds else 0,
        "segment_count": len(segments),
        "empty_count": sum(not item.text for item in segments),
        "failure_count": sum(bool(item.error) for item in segments),
        "resumed_segment_count": len(completed),
    }
    write_outputs(args.output, segments, metrics)
    print(json.dumps(metrics, ensure_ascii=False, indent=2), flush=True)
    return 0 if not metrics["failure_count"] else 2


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exception:
        print(f"Nano MVP failed: {exception}", file=sys.stderr)
        raise
