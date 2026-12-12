#!/usr/bin/env python3
"""Count Chinese characters and English words in a Markdown body range."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path


TARGET = 200_000
HAN = re.compile("[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002fa1f]")
ENGLISH_WORD = re.compile(r"[A-Za-z]+")
HEADING = re.compile(r"^(#{1,6})\s+\S")


def _one_heading(lines: list[str], heading: str) -> int:
    matches = [index for index, line in enumerate(lines) if line.rstrip("\r\n") == heading]
    if len(matches) != 1:
        raise ValueError(f"heading must occur exactly once: {heading!r}")
    return matches[0]


def body_range(markdown: str, start_heading: str, end_heading: str) -> str:
    lines = markdown.splitlines(keepends=True)
    start = _one_heading(lines, start_heading)
    end = _one_heading(lines, end_heading)
    if start > end:
        raise ValueError("body start heading follows body end heading")
    match = HEADING.match(end_heading)
    if match is None:
        raise ValueError("body end must be a Markdown heading")
    end_level = len(match.group(1))
    stop = len(lines)
    for index in range(end + 1, len(lines)):
        next_heading = HEADING.match(lines[index])
        if next_heading and len(next_heading.group(1)) <= end_level:
            stop = index
            break
    return "".join(lines[start:stop])


def count_units(text: str) -> int:
    return len(HAN.findall(text)) + len(ENGLISH_WORD.findall(text))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manuscript", type=Path)
    parser.add_argument("--start-heading", required=True)
    parser.add_argument("--end-heading", required=True)
    args = parser.parse_args(argv)
    try:
        markdown = args.manuscript.read_text(encoding="utf-8")
        actual = count_units(body_range(markdown, args.start_heading, args.end_heading))
    except (OSError, UnicodeError, ValueError) as exc:
        parser.error(str(exc))
    result = {
        "actual": actual,
        "body_end_heading": args.end_heading,
        "body_start_heading": args.start_heading,
        "meets_target": actual >= TARGET,
        "target": TARGET,
    }
    sys.stdout.buffer.write(
        (json.dumps(result, ensure_ascii=False, sort_keys=True) + "\n").encode("utf-8")
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
