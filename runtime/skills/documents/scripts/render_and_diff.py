#!/usr/bin/env python3
"""Compare two DOCX files by visible text and OOXML package structure."""

from __future__ import annotations

import argparse
import difflib
import hashlib
import json
import zipfile
from pathlib import Path

from lxml import etree


W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
NS = {"w": W_NS}


def extract_text(archive: zipfile.ZipFile) -> str:
    root = etree.fromstring(archive.read("word/document.xml"))
    paragraphs = []
    for paragraph in root.xpath(".//w:p", namespaces=NS):
        text = "".join(paragraph.xpath(".//w:t/text()", namespaces=NS))
        if text:
            paragraphs.append(text)
    return "\n".join(paragraphs) + "\n"


def inventory(path: Path) -> tuple[set[str], str]:
    with zipfile.ZipFile(path) as archive:
        return set(archive.namelist()), extract_text(archive)


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("a_docx", type=Path)
    parser.add_argument("b_docx", type=Path)
    parser.add_argument("--outdir", required=True, type=Path)
    args = parser.parse_args()

    parts_a, text_a = inventory(args.a_docx)
    parts_b, text_b = inventory(args.b_docx)
    text_diff = "".join(
        difflib.unified_diff(
            text_a.splitlines(keepends=True),
            text_b.splitlines(keepends=True),
            fromfile=str(args.a_docx),
            tofile=str(args.b_docx),
        )
    )

    args.outdir.mkdir(parents=True, exist_ok=True)
    (args.outdir / "text_a.txt").write_text(text_a, encoding="utf-8")
    (args.outdir / "text_b.txt").write_text(text_b, encoding="utf-8")
    (args.outdir / "text_diff.txt").write_text(text_diff, encoding="utf-8")
    summary = {
        "schema_version": 1,
        "a_docx": str(args.a_docx.resolve()),
        "b_docx": str(args.b_docx.resolve()),
        "a_sha256": digest(args.a_docx),
        "b_sha256": digest(args.b_docx),
        "text_changed": text_a != text_b,
        "parts_added": sorted(parts_b - parts_a),
        "parts_removed": sorted(parts_a - parts_b),
    }
    (args.outdir / "summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
