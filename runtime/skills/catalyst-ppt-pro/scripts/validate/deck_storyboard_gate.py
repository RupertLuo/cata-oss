#!/usr/bin/env python3
"""Validate the human-readable storyboard and its explicit user approval.

Boundary: deterministic standalone Skill validation. It checks storyboard
readability, page-plan alignment, approval evidence, and source freshness; it
does not write presentation content, infer approval, render UI, or author slides.
"""

from __future__ import annotations

import argparse
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
from typing import Any


SCHEMA = "catalyst.deck-storyboard-approval-report.v2"
APPROVAL_SCHEMA = "catalyst.deck-storyboard-approval.v2"
PAGE_HEADING = re.compile(r"^##\s+P(\d{2,})\s*[·|｜-]\s*(.+?)\s*$", re.MULTILINE)
REQUIRED_PAGE_LABELS = (
    "页面任务",
    "核心观点",
    "证据与图表",
    "本页结论",
    "请确认",
)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_object(path: Path, failures: list[str], label: str) -> dict[str, Any] | None:
    if not path.is_file():
        failures.append(f"missing {label}: {path}")
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        failures.append(f"invalid {label}: {exc}")
        return None
    if not isinstance(value, dict):
        failures.append(f"{label} root must be an object")
        return None
    return value


def nonempty(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def parse_timestamp(value: object) -> datetime | None:
    if not nonempty(value):
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else None


def valid_timestamp(value: object) -> bool:
    return parse_timestamp(value) is not None


def normalized_title(value: object) -> str:
    return re.sub(r"\s+", " ", str(value or "").strip())


def approval_fingerprint(project: Path) -> str:
    """Bind approval to visible Storyboard semantics and model Planning input."""
    project = project.resolve()
    storyboard = project / "deck_storyboard.md"
    plan_path = project / "deck_plan.json"
    semantic = project / "analysis" / "planning_semantic_input.json"
    try:
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        plan = {}
    slides = plan.get("slides") if isinstance(plan, dict) else None
    visible_pages = []
    for index, slide in enumerate(slides if isinstance(slides, list) else [], start=1):
        if not isinstance(slide, dict):
            continue
        visible_pages.append(
            {
                "page": f"P{index:02d}",
                "title": normalized_title(slide.get("title")),
                "key_message": normalized_title(slide.get("key_message")),
                "page_necessity": normalized_title(slide.get("page_necessity")),
            }
        )
    subject = {
        "storyboard_sha256": sha256(storyboard) if storyboard.is_file() else None,
        "planning_semantic_sha256": sha256(semantic) if semantic.is_file() else None,
        "visible_pages": visible_pages,
    }
    return hashlib.sha256(
        json.dumps(subject, ensure_ascii=False, sort_keys=True).encode("utf-8")
    ).hexdigest()


def page_records(markdown: str) -> list[dict[str, object]]:
    matches = list(PAGE_HEADING.finditer(markdown))
    records: list[dict[str, object]] = []
    for index, match in enumerate(matches):
        end = matches[index + 1].start() if index + 1 < len(matches) else len(markdown)
        records.append(
            {
                "page": f"P{int(match.group(1)):02d}",
                "number": int(match.group(1)),
                "title": normalized_title(match.group(2)),
                "body": markdown[match.end():end],
            }
        )
    return records


def validate_project(project: Path, *, require_approval: bool = True) -> dict[str, Any]:
    project = project.resolve()
    failures: list[str] = []
    warnings: list[str] = []
    paths = {
        "deck_plan": project / "deck_plan.json",
        "storyboard": project / "deck_storyboard.md",
        "strategist_decision": project / "analysis" / "strategist_decision.json",
        "approval": project / "analysis" / "storyboard_approval.json",
    }
    plan = load_object(paths["deck_plan"], failures, "deck plan")
    decision = load_object(paths["strategist_decision"], failures, "strategist decision")

    markdown = ""
    if not paths["storyboard"].is_file():
        failures.append(f"missing human-readable storyboard: {paths['storyboard']}")
    else:
        markdown = paths["storyboard"].read_text(encoding="utf-8").strip()
        if not markdown:
            failures.append("deck_storyboard.md must not be empty")
        if not re.search(r"^#\s+逐页内容方案\s*$", markdown, re.MULTILINE):
            failures.append("storyboard needs the title '# 逐页内容方案'")
        if not re.search(r"^##\s+汇报概览\s*$", markdown, re.MULTILINE):
            failures.append("storyboard needs a user-readable '## 汇报概览' section")

    records = page_records(markdown)
    slides = plan.get("slides") if plan else None
    if not isinstance(slides, list) or not slides:
        failures.append("deck_plan slides must be a non-empty array")
        slides = []

    expected_pages = [f"P{index:02d}" for index in range(1, len(slides) + 1)]
    actual_pages = [str(record["page"]) for record in records]
    if actual_pages != expected_pages:
        failures.append(
            "storyboard page headings must match deck_plan exactly and in order: "
            f"expected {expected_pages}, got {actual_pages}"
        )

    page_results: list[dict[str, object]] = []
    for index, slide in enumerate(slides, start=1):
        page = f"P{index:02d}"
        page_failures: list[str] = []
        if not isinstance(slide, dict):
            page_failures.append("deck_plan slide must be an object")
        elif slide.get("slide_number") != index:
            page_failures.append("deck_plan slide_number must be sequential")
        if index <= len(records):
            record = records[index - 1]
            expected_title = normalized_title(slide.get("title") if isinstance(slide, dict) else "")
            if not expected_title or record["title"] != expected_title:
                page_failures.append(
                    f"storyboard title must equal deck_plan title '{expected_title}'"
                )
            body = str(record["body"])
            for label in REQUIRED_PAGE_LABELS:
                if not re.search(rf"\*\*{re.escape(label)}\*\*\s*[：:]\s*\S", body):
                    page_failures.append(f"missing readable field: {label}")
            key_message = normalized_title(
                slide.get("key_message") if isinstance(slide, dict) else ""
            )
            core_match = re.search(
                r"\*\*核心观点\*\*\s*[：:]\s*([^\n]+)",
                body,
            )
            if (
                not key_message
                or core_match is None
                or key_message not in normalized_title(core_match.group(1))
            ):
                page_failures.append(
                    "核心观点 must include the current deck_plan key_message"
                )
            if len(re.sub(r"\s+", "", body)) < 80:
                page_failures.append("page card is too brief for meaningful user confirmation")
        if page_failures:
            failures.extend(f"{page}: {item}" for item in page_failures)
        page_results.append(
            {
                "page": page,
                "status": "failed" if page_failures else "passed",
                "failures": page_failures,
            }
        )

    approval = None
    if require_approval:
        approval = load_object(paths["approval"], failures, "storyboard approval")
        if approval is not None:
            if approval.get("schema") != APPROVAL_SCHEMA:
                failures.append("storyboard approval schema is invalid")
            if approval.get("status") != "approved":
                failures.append("storyboard approval status must be approved")
            if approval.get("approved_by") != "user":
                failures.append("storyboard approval must be explicitly attributed to user")
            if approval.get("approval_source") != "conversation":
                failures.append("storyboard approval source must be conversation")
            approved_at = parse_timestamp(approval.get("approved_at"))
            if approved_at is None:
                failures.append("storyboard approval needs a timezone-aware ISO 8601 timestamp")
            if not nonempty(approval.get("user_response")):
                failures.append("storyboard approval must retain the user's confirmation text")
            if approval.get("user_response_scope") != "current-storyboard":
                failures.append(
                    "storyboard approval must identify the response scope as current-storyboard"
                )
            response_received_at = parse_timestamp(
                approval.get("user_response_received_at")
            )
            if response_received_at is None:
                failures.append(
                    "storyboard approval needs a timezone-aware user_response_received_at"
                )
            presentation = approval.get("conversation_presentation")
            presented_at = None
            if not isinstance(presentation, dict):
                failures.append("storyboard approval lacks conversation presentation evidence")
            else:
                if presentation.get("format") != "markdown":
                    failures.append("storyboard must be presented as Markdown in the conversation")
                presented_at = parse_timestamp(presentation.get("presented_at"))
                if presented_at is None:
                    failures.append(
                        "storyboard conversation presentation needs a timezone-aware presented_at"
                    )
                if (
                    paths["storyboard"].is_file()
                    and presentation.get("storyboard_sha256") != sha256(paths["storyboard"])
                ):
                    failures.append("conversation presentation is stale for deck_storyboard.md")
            if (
                presented_at is not None
                and response_received_at is not None
                and response_received_at <= presented_at
            ):
                failures.append(
                    "storyboard approval must come from a new user response after the current "
                    "storyboard was presented"
                )
            if (
                approved_at is not None
                and response_received_at is not None
                and approved_at < response_received_at
            ):
                failures.append(
                    "storyboard approved_at cannot precede user_response_received_at"
                )
            current_storyboard = (
                sha256(paths["storyboard"])
                if paths["storyboard"].is_file()
                else None
            )
            if approval.get("storyboard_sha256") != current_storyboard:
                failures.append("storyboard approval is stale for deck_storyboard.md")
            if approval.get("approved_pages") != expected_pages:
                failures.append("storyboard approval must cover the complete current page roster")
            if approval.get("approval_fingerprint") != approval_fingerprint(project):
                failures.append(
                    "storyboard approval fingerprint is stale for current Planning semantics"
                )

    fingerprints = {
        key: sha256(path) if path.is_file() else None
        for key, path in paths.items()
    }
    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "mode": "approval" if require_approval else "draft-readability",
        "project": str(project),
        "page_count": len(slides),
        "pages": page_results,
        "approval_loaded": approval is not None,
        "approval_fingerprint": approval_fingerprint(project),
        "source_fingerprints": fingerprints,
        "warnings": warnings,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Validate the user-readable deck storyboard and approval."
    )
    parser.add_argument("project", type=Path)
    parser.add_argument(
        "--draft-only",
        action="store_true",
        help="Validate readability and deck-plan alignment before asking the user.",
    )
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    report = validate_project(project, require_approval=not args.draft_only)
    default_name = (
        "storyboard_draft_report.json"
        if args.draft_only
        else "storyboard_approval_report.json"
    )
    output = (args.output or project / "analysis" / default_name).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst deck storyboard gate: {report['status']}")
        print(f"- mode: {report['mode']}")
        print(f"- report: {output}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
