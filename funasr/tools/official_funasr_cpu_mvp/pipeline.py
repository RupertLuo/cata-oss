"""Artifact normalization for the official FunASR CPU file experiment."""

from __future__ import annotations

import json
import os
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence


@dataclass(frozen=True)
class TranscriptLine:
    start_ms: int
    end_ms: int
    speaker: str
    text: str


def format_timestamp(milliseconds: int) -> str:
    if milliseconds < 0:
        raise ValueError("timestamp cannot be negative")
    hours, remainder = divmod(milliseconds, 3_600_000)
    minutes, remainder = divmod(remainder, 60_000)
    seconds, millis = divmod(remainder, 1000)
    return f"{hours:02}:{minutes:02}:{seconds:02}.{millis:03}"


def _speaker(value: Any) -> str:
    if isinstance(value, bool):
        raise ValueError("speaker identifier must be numeric")
    text = str(value).strip()
    if text.startswith("SPK"):
        text = text[3:]
    if not text.isdigit():
        raise ValueError("speaker identifier must be numeric")
    return f"SPK{int(text)}"


def normalize_response(response: Sequence[Mapping[str, Any]]) -> list[TranscriptLine]:
    indexed: list[tuple[int, TranscriptLine]] = []
    sequence = 0
    for result in response:
        sentence_info = result.get("sentence_info")
        if not isinstance(sentence_info, Iterable) or isinstance(
            sentence_info, (str, bytes, Mapping)
        ):
            continue
        for sentence in sentence_info:
            if not isinstance(sentence, Mapping):
                raise ValueError("sentence_info entry must be an object")
            start_ms = int(sentence["start"])
            end_ms = int(sentence["end"])
            if start_ms < 0 or end_ms < start_ms:
                raise ValueError("sentence timestamp range is invalid")
            text = str(sentence.get("sentence", sentence.get("text", ""))).strip()
            if not text:
                raise ValueError("sentence text cannot be empty")
            indexed.append(
                (
                    sequence,
                    TranscriptLine(
                        start_ms=start_ms,
                        end_ms=end_ms,
                        speaker=_speaker(sentence["spk"]),
                        text=text,
                    ),
                )
            )
            sequence += 1
    if not indexed:
        raise ValueError("official FunASR response has no sentence_info")
    indexed.sort(key=lambda item: (item[1].start_ms, item[0]))
    return [line for _, line in indexed]


def _write_durable(path: Path, content: str) -> None:
    with path.open("w", encoding="utf-8", newline="\n") as output:
        output.write(content)
        output.flush()
        os.fsync(output.fileno())


def write_artifacts(
    output_dir: Path,
    response: Sequence[Mapping[str, Any]],
    lines: Sequence[TranscriptLine],
    metrics: Mapping[str, Any],
) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    publishing = output_dir / ".publishing"
    if publishing.exists():
        shutil.rmtree(publishing)
    publishing.mkdir()
    raw_json = json.dumps(response, ensure_ascii=False, indent=2) + "\n"
    metrics_json = json.dumps(metrics, ensure_ascii=False, indent=2) + "\n"
    transcript = "".join(
        f"[{format_timestamp(line.start_ms)} - {format_timestamp(line.end_ms)}] "
        f"{line.speaker} {line.text}\n"
        for line in lines
    )
    files = {
        "result.raw.json": raw_json,
        "transcript.txt": transcript,
        "metrics.json": metrics_json,
    }
    try:
        for name, content in files.items():
            _write_durable(publishing / name, content)
        for name in files:
            (publishing / name).replace(output_dir / name)
    finally:
        shutil.rmtree(publishing, ignore_errors=True)
