"""Small process and Pandoc-JSON helpers shared by report delivery."""

from __future__ import annotations

import json
import re
import subprocess
from pathlib import Path
from typing import Any


class QualificationError(RuntimeError):
    """Raised when a render qualification command or document is invalid."""


VISIBLE_TITLE_METADATA = ("title", "subtitle", "date", "scope")
REFERENCE_PATTERN = re.compile(
    r"\b(?:Figure|Table)\s+\d+\b|(?:图|圖|表)\s*\d+|(?:附录|Appendix)\s+[A-Z]\b",
    re.IGNORECASE,
)


def _walk_ast(value: Any):
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from _walk_ast(child)
    elif isinstance(value, list):
        for child in value:
            yield from _walk_ast(child)


def _reference_key(value: str) -> str:
    value = " ".join(value.split()).casefold()
    return re.sub(r"^(图|圖|表)\s*", r"\1 ", value)


def _reference_aliases(kind: str, number: int) -> tuple[str, ...]:
    labels = ("Figure", "图", "圖") if kind == "figure" else ("Table", "表")
    return tuple(_reference_key(f"{label} {number}") for label in labels)


def _run_command(
    executable: str | Path,
    arguments: list[str],
    *,
    cwd: Path,
    environment: dict[str, str],
    stderr_log: list[str] | None = None,
) -> str:
    try:
        completed = subprocess.run(
            [str(executable), *arguments],
            cwd=cwd,
            env=environment,
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="strict",
            shell=False,
            timeout=120,
        )
    except (OSError, subprocess.SubprocessError, UnicodeError) as exc:
        raise QualificationError(f"command could not run: {Path(executable).name}: {exc}") from exc
    if completed.returncode != 0:
        detail = (completed.stderr or completed.stdout).strip()
        raise QualificationError(
            f"command failed ({Path(executable).name}, exit {completed.returncode}): {detail}"
        )
    if completed.stderr.strip() and stderr_log is not None:
        stderr_log.append(f"{Path(executable).name}: {completed.stderr.strip()}")
    return completed.stdout


def _semantic_text(payload: str, *, include_title: bool = True) -> str:
    try:
        document = json.loads(payload)
    except json.JSONDecodeError as exc:
        raise QualificationError(f"Pandoc emitted invalid semantic JSON: {exc}") from exc
    parts: list[str] = []

    def visit(value: Any) -> None:
        if isinstance(value, dict):
            kind = value.get("t")
            content = value.get("c")
            if kind in {"RawBlock", "RawInline"}:
                return
            if kind == "Str" and isinstance(content, str):
                parts.append(content)
            elif kind in {"Space", "SoftBreak"}:
                parts.append(" ")
            elif kind == "LineBreak":
                parts.append("\n")
            elif kind in {"Code", "CodeBlock", "Math"}:
                if isinstance(content, list) and content and isinstance(content[-1], str):
                    parts.append(content[-1])
            elif kind == "MetaString" and isinstance(content, str):
                parts.append(content)
            else:
                visit(content)
            if kind in {"Header", "Para", "Plain", "CodeBlock"}:
                parts.append("\n")
        elif isinstance(value, list):
            for child in value:
                visit(child)

    if not isinstance(document, dict) or not isinstance(document.get("blocks"), list):
        raise QualificationError("Pandoc semantic JSON has no block list")
    if include_title:
        metadata = document.get("meta", {})
        for name in VISIBLE_TITLE_METADATA:
            if name in metadata:
                visit(metadata[name])
                parts.append("\n")
    visit(document["blocks"])
    lines = (" ".join(line.split()) for line in "".join(parts).splitlines())
    return "\n".join(line for line in lines if line)


def _title_block_payload(payload: str) -> str:
    """Move an initial Markdown title block into Pandoc's visible metadata."""
    document = json.loads(payload)
    blocks = document.get("blocks")
    metadata = document.get("meta")
    if not isinstance(blocks, list) or not isinstance(metadata, dict):
        raise QualificationError("Pandoc semantic JSON has no metadata or block list")

    def value_text(value: Any, *, preserve_lines: bool = False) -> str:
        parts: list[str] = []
        for item in _walk_ast(value):
            if item.get("t") in {"Str", "MetaString"}:
                parts.append(item.get("c", ""))
            elif item.get("t") == "Space":
                parts.append(" ")
            elif item.get("t") in {"SoftBreak", "LineBreak"}:
                parts.append("\n" if preserve_lines else " ")
        text = "".join(parts)
        if preserve_lines:
            return "\n".join(" ".join(line.split()) for line in text.splitlines())
        return " ".join(text.split())

    if (
        "title" in metadata
        and blocks
        and blocks[0].get("t") == "Header"
        and blocks[0].get("c", [None])[0] == 1
        and value_text(metadata["title"]) == value_text(blocks[0]["c"][2])
    ):
        blocks.pop(0)

    if (
        "title" not in metadata
        and blocks
        and blocks[0].get("t") == "Header"
        and blocks[0].get("c", [None])[0] == 1
    ):
        metadata["title"] = {"t": "MetaInlines", "c": blocks.pop(0)["c"][2]}

    if "title" in metadata:
        labels = {
            "subtitle": re.compile(r"^(?:副标题|副標題|subtitle)\s*[:：]", re.IGNORECASE | re.MULTILINE),
            "date": re.compile(
                r"^(?:日期|报告日期|報告日期|观察期|觀察期|date)\s*[:：]",
                re.IGNORECASE | re.MULTILINE,
            ),
            "scope": re.compile(
                r"^(?:范围|範圍|研究范围|研究範圍|scope)\s*[:：]",
                re.IGNORECASE | re.MULTILINE,
            ),
        }
        leading = []
        for index, block in enumerate(blocks):
            if block.get("t") == "Header":
                break
            if block.get("t") in {"Para", "Plain"}:
                leading.append((index, block, value_text(block, preserve_lines=True)))
        matched = {}
        claimed = set()
        for name, pattern in labels.items():
            if name in metadata:
                continue
            item = next(
                (item for item in leading if item[0] not in claimed and pattern.search(item[2])),
                None,
            )
            matched[name] = item
            if item is not None:
                claimed.add(item[0])
        first = leading[0] if leading else None
        if (
            "subtitle" not in metadata
            and first is not None
            and first[0] not in claimed
            and matched.get("subtitle") is None
            and any(matched.get(name) is not None for name in ("date", "scope"))
        ):
            matched["subtitle"] = first
        for name, item in matched.items():
            if item is not None:
                metadata[name] = {"t": "MetaInlines", "c": item[1]["c"]}
        removed = {item[0] for item in matched.values() if item is not None}
        document["blocks"] = [block for index, block in enumerate(blocks) if index not in removed]

    scope = metadata.pop("scope", None)
    if scope is not None:
        date = metadata.get("date")
        if date is None:
            metadata["date"] = scope
        elif date.get("t") == "MetaInlines" and scope.get("t") == "MetaInlines":
            date["c"].extend(({"t": "LineBreak"}, *scope["c"]))
        else:
            metadata["scope"] = scope
    return json.dumps(document, ensure_ascii=False)
