#!/usr/bin/env python3
"""Reject finance tokens that may wrap or truncate during PPTX export.

Boundary: standalone Skill deterministic SVG validator. It checks authoring
metadata and text geometry only; it does not write presentation content or
modify the frozen presentation conversion engine.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from xml.etree import ElementTree as ET


SCRIPTS_ROOT = Path(__file__).resolve().parents[1]
if str(SCRIPTS_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_ROOT))

from language_purity import (  # noqa: E402
    chinese_language_active,
    nonessential_english_metric_phrase,
    presentation_language as resolve_presentation_language,
)


SVG_NS = "{http://www.w3.org/2000/svg}"
NATIVE_RECORD_REF_ATTRIBUTE = "data-pptx-native-ref"
FINANCE_TOKEN_RE = re.compile(
    r"(?<![A-Za-z])(?:EBITDA|EBIT|FCF|ASP|CAGR|WACC|ROIC|ROE|ROA|MOIC|IRR|EV/EBITDA|EV/Revenue)(?![A-Za-z])",
    re.IGNORECASE,
)
ARROW_PERCENT_RE = re.compile(r"\d+(?:\.\d+)?%.*→.*\d+(?:\.\d+)?%")
COMPACT_ARROW_PERCENT_RE = re.compile(
    r"\d+(?:\.\d+)?%\s*(?:→|->)\s*\d+(?:\.\d+)?%"
)
CURRENCY_AMOUNT_RE = re.compile(
    r"(?:[$¥￥€£]\s*[-+]?\d[\d,]*(?:\.\d+)?(?:bn|mn|mm|m|b)?|"
    r"[-+]?\d[\d,]*(?:\.\d+)?\s*(?:亿元|万元|元|人民币|美元|港元|欧元|英镑))",
    re.IGNORECASE,
)
PERCENT_RE = re.compile(r"[-+]?\d[\d,]*(?:\.\d+)?\s*%")
MULTIPLE_RE = re.compile(r"[-+]?\d[\d,]*(?:\.\d+)?\s*(?:x|倍)", re.IGNORECASE)
LARGE_NUMBER_RE = re.compile(r"(?:\d{1,3}(?:,\d{3})+|\d{5,})(?:\.\d+)?")
CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
OPERATOR_RE = re.compile(r"[≤≥]")
OPERATOR_VALUE_RE = re.compile(
    r"[≤≥]\s*[-+]?\d[\d,]*(?:\.\d+)?(?:%|x|倍|亿元|万元|美元|nm|英寸)?",
    re.IGNORECASE,
)
LEGACY_CONCLUSION_RE = re.compile(r"^\s*SO\s+WHAT\s*$", re.IGNORECASE)
DECORATIVE_ENGLISH_LABELS = {
    "BUSINESS MODEL",
    "COMPANY OVERVIEW",
    "COMPANY PROFILE",
    "CORE INSIGHT",
    "CURRENT LOOP",
    "FLYWHEEL",
    "GROWTH FLYWHEEL",
    "INVESTMENT HIGHLIGHTS",
    "KEY TAKEAWAYS",
    "NOT YET VERIFIED",
    "PLATFORM EXPANSION",
    "VALUE CREATION PATH",
}
PRE_IPO_DECK_RE = re.compile(
    r"^PRE[-‑–—]IPO\s+INVESTMENT\s+DECK(?:\s*/\s*[0-9.]+)?$",
    re.IGNORECASE,
)
DECORATIVE_PROFILE_RE = re.compile(
    r"^[A-Z][A-Z0-9& ._-]{1,40}\s+PROFILE$",
)
DECORATIVE_PAGE_LABEL_RE = re.compile(
    r"^[A-Z][A-Z0-9& ._-]{1,40}\s*[·•]\s*\d{1,3}$",
)
VISIBLE_VERIFICATION_CAPTION_RE = re.compile(r"(?:核验|校验|验证)口径\s*[:：]", re.IGNORECASE)
RAW_NUMERIC_LIST_RE = re.compile(
    r"^\s*[-+]?\d[\d,]*(?:\.\d+)?%?"
    r"(?:\s*[;；]\s*[-+]?\d[\d,]*(?:\.\d+)?%?){2,}\s*$"
)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _text(element: ET.Element) -> str:
    return "".join(element.itertext()).strip()


def _language_purity_active(language: str | None) -> bool:
    return chinese_language_active(language)


def _decorative_english_failure_id(text: str) -> str | None:
    normalized = " ".join(text.split()).strip()
    upper = normalized.upper()
    if DECORATIVE_PAGE_LABEL_RE.fullmatch(normalized):
        return "decorative-english-page-label-in-zh"
    if (
        upper in DECORATIVE_ENGLISH_LABELS
        or PRE_IPO_DECK_RE.fullmatch(normalized)
        or DECORATIVE_PROFILE_RE.fullmatch(normalized)
    ):
        return "decorative-english-label-in-zh"
    return None


def _internal_fact_leakage_failure_id(text: str) -> str | None:
    """Identify machine-facing fact payloads accidentally authored as slide text."""
    normalized = " ".join(text.split()).strip()
    if VISIBLE_VERIFICATION_CAPTION_RE.search(normalized):
        return "internal-verification-caption-in-visible-text"
    if RAW_NUMERIC_LIST_RE.fullmatch(normalized):
        return "raw-numeric-anchor-list-in-visible-text"
    return None


def _in_title_block(element: ET.Element, parents: dict[ET.Element, ET.Element]) -> bool:
    current = element
    while current in parents:
        current = parents[current]
        if current.attrib.get("id") == "title-block":
            return True
    return False


def _font_size(element: ET.Element, parents: dict[ET.Element, ET.Element]) -> float:
    current = element
    while True:
        raw = current.attrib.get("font-size")
        if raw:
            try:
                return float(raw.removesuffix("px"))
            except ValueError:
                return 15.0
        if current not in parents:
            return 15.0
        current = parents[current]


def _estimated_width(text: str, font_size: float) -> float:
    units = 0.0
    for char in text:
        if CJK_RE.match(char):
            units += 1.0
        elif char.isspace():
            units += 0.32
        elif char in "|｜/—–-→≤≥%().,":
            units += 0.5
        else:
            units += 0.62
    return units * font_size * 1.05 + 6.0


def _protected_segments(text: str) -> list[str]:
    """Return only the compact tokens that must survive PPTX export unbroken."""
    segments = [match.group(0) for match in FINANCE_TOKEN_RE.finditer(text)]
    segments.extend(match.group(0) for match in COMPACT_ARROW_PERCENT_RE.finditer(text))
    segments.extend(match.group(0) for match in OPERATOR_VALUE_RE.finditer(text))
    segments.extend(match.group(0) for match in CURRENCY_AMOUNT_RE.finditer(text))
    segments.extend(match.group(0) for match in PERCENT_RE.finditer(text))
    segments.extend(match.group(0) for match in MULTIPLE_RE.finditer(text))
    segments.extend(match.group(0) for match in LARGE_NUMBER_RE.finditer(text))
    if segments:
        return list(dict.fromkeys(segments))
    return [text]


def _minimum_frame_width(text: str, font_size: float) -> float:
    return max(_estimated_width(segment, font_size) for segment in _protected_segments(text))


def _at_risk(text: str) -> bool:
    if ARROW_PERCENT_RE.search(text):
        return True
    if FINANCE_TOKEN_RE.search(text):
        return True
    if any(
        pattern.search(text)
        for pattern in (CURRENCY_AMOUNT_RE, PERCENT_RE, MULTIPLE_RE, LARGE_NUMBER_RE)
    ):
        return True
    return bool(OPERATOR_RE.search(text) and (CJK_RE.search(text) or re.search(r"[A-Za-z]", text)))


def validate_svg(path: Path, language: str | None = None) -> tuple[list[dict], list[dict]]:
    failures: list[dict] = []
    checked: list[dict] = []
    try:
        root = ET.parse(path).getroot()
    except (OSError, ET.ParseError) as exc:
        return [{"id": "invalid-svg", "file": path.name, "message": str(exc)}], []
    parents = {child: parent for parent in root.iter() for child in parent}
    for index, element in enumerate(root.iter(f"{SVG_NS}text"), start=1):
        text = _text(element)
        if not text:
            continue
        if _language_purity_active(language) and LEGACY_CONCLUSION_RE.match(text):
            exempt = element.attrib.get("data-conclusion-label-exempt") == "true"
            reason = element.attrib.get("data-conclusion-label-exemption-reason", "").strip()
            if exempt and not reason:
                failures.append(
                    {
                        "id": "missing-conclusion-label-exemption-reason",
                        "file": path.name,
                        "text_index": index,
                        "text": text,
                    }
                )
            elif not exempt:
                failures.append(
                    {
                        "id": "legacy-english-conclusion-label-in-zh",
                        "file": path.name,
                        "text_index": index,
                        "text": text,
                        "required_default": "核心结论",
                    }
                )
        if _language_purity_active(language):
            purity_failure_id = _decorative_english_failure_id(text)
            metric_phrase = nonessential_english_metric_phrase(text)
            if purity_failure_id or metric_phrase:
                exempt = element.attrib.get("data-language-purity-exempt") == "true"
                reason = element.attrib.get(
                    "data-language-purity-exemption-reason", ""
                ).strip()
                if exempt and not reason:
                    failures.append(
                        {
                            "id": "missing-language-purity-exemption-reason",
                            "file": path.name,
                            "text_index": index,
                            "text": text,
                        }
                    )
                elif not exempt:
                    failures.append(
                        {
                            "id": (
                                purity_failure_id
                                or "nonessential-english-metric-phrase-in-zh"
                            ),
                            "file": path.name,
                            "text_index": index,
                            "text": text,
                            "matched_phrase": metric_phrase,
                            "required_default": "使用中文期间、单位和指标说明，或删除无增量英文",
                        }
                    )
        leakage_failure_id = _internal_fact_leakage_failure_id(text)
        if leakage_failure_id:
            failures.append(
                {
                    "id": leakage_failure_id,
                    "file": path.name,
                    "text_index": index,
                    "text": text,
                    "required_default": (
                        "删除机器核验字段；将必要数字、单位和期间自然融入图表、标签或正文"
                    ),
                }
            )
        if _in_title_block(element, parents) or not _at_risk(text):
            continue
        # Record-backed template text already carries its authoritative PPTX
        # frame in the external native record.  Requiring (or synthesizing) the
        # same field inline violates the native payload contract and prevents
        # record hydration.  Language checks above still apply to its visible
        # text; only the inline-frame requirement is inapplicable.
        if element.attrib.get(NATIVE_RECORD_REF_ATTRIBUTE) is not None:
            continue
        checked.append({"file": path.name, "text_index": index, "text": text})
        raw_frame = element.attrib.get("data-pptx-frame", "")
        if not raw_frame:
            failures.append(
                {
                    "id": "financial-token-missing-explicit-frame",
                    "file": path.name,
                    "text_index": index,
                    "text": text,
                }
            )
            continue
        try:
            x, y, width, height = [float(item) for item in raw_frame.replace(",", " ").split()]
        except (ValueError, TypeError):
            failures.append(
                {
                    "id": "invalid-pptx-frame",
                    "file": path.name,
                    "text_index": index,
                    "text": text,
                    "frame": raw_frame,
                }
            )
            continue
        minimum = _minimum_frame_width(text, _font_size(element, parents))
        if width < minimum or height <= 0:
            failures.append(
                {
                    "id": "financial-token-frame-too-small",
                    "file": path.name,
                    "text_index": index,
                    "text": text,
                    "frame": [x, y, width, height],
                    "minimum_width": round(minimum, 2),
                }
            )
    return failures, checked


def presentation_language(spec_path: Path | None) -> str | None:
    if spec_path is None or not spec_path.is_file():
        return None
    try:
        payload = json.loads(spec_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(payload, dict):
        return None
    return resolve_presentation_language(payload)


def inferred_spec(source: Path) -> Path | None:
    if source.is_dir() and source.name in {"svg_output", "svg_final"}:
        return source.parent / "presentation_spec.json"
    return None


def validate(source: Path, spec_path: Path | None = None) -> dict:
    svg_files = sorted(source.glob("*.svg")) if source.is_dir() else [source]
    failures: list[dict] = []
    checked: list[dict] = []
    language = presentation_language(spec_path or inferred_spec(source))
    if not svg_files:
        failures.append({"id": "no-svg-files", "source": str(source)})
    for path in svg_files:
        page_failures, page_checked = validate_svg(path, language)
        failures.extend(page_failures)
        checked.extend(page_checked)
    return {
        "schema": "catalyst.finance-text-integrity.v1",
        "status": "passed" if not failures else "failed",
        "source": str(source.resolve()),
        "language": language,
        "source_fingerprint": {
            "file_count": len(svg_files),
            "files": [{"file": path.name, "sha256": sha256(path)} for path in svg_files],
        },
        "checked": checked,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate no-wrap finance token frames in authored SVG pages.")
    parser.add_argument("source", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--presentation-spec", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    report = validate(
        args.source.resolve(),
        args.presentation_spec.resolve() if args.presentation_spec else None,
    )
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"{report['status']}: {len(report['failures'])} failures, {len(report['checked'])} finance tokens checked")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main())
