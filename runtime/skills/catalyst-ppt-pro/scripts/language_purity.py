#!/usr/bin/env python3
"""Boundary: shared deterministic PPT Pro language classification.

Owns narrow language inference and detection of translatable English metric
phrases. It does not translate, rewrite, research, or author presentation text.
"""

from __future__ import annotations

import re
from typing import Any


CJK_RE = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff]")
_BILINGUAL_RE = re.compile(r"(?:bilingual|双语|中英)", re.IGNORECASE)
_TRANSLATABLE_METRIC_PATTERNS = (
    re.compile(r"\bapproximately\b", re.IGNORECASE),
    re.compile(r"\bmonthly\b", re.IGNORECASE),
    re.compile(r"\bshipped\b", re.IGNORECASE),
    re.compile(r"\bequivalent\s+wafers?\b", re.IGNORECASE),
    re.compile(r"\bof\s+(?:total\s+)?revenue\b", re.IGNORECASE),
    re.compile(r"\bwafer\s+revenue\b", re.IGNORECASE),
    re.compile(r"\bglobal\s+foundry\s+revenue\b", re.IGNORECASE),
    re.compile(r"\bqualitative\s+comparison\b", re.IGNORECASE),
    re.compile(
        r"\bcompan(?:y|ies)\s*(?:,|and)?\s*RMB\s+bn"
        r"(?:\s+and\s+percent)?\b",
        re.IGNORECASE,
    ),
    re.compile(r"\bapplications?\s+and\s+percent\b", re.IGNORECASE),
    re.compile(r"\bYTD\s+(?:to|through)\s+\d{1,2}\s+[A-Za-z]{3}\s+20\d{2}\b", re.IGNORECASE),
)


def presentation_language(spec: dict[str, Any] | None) -> str | None:
    """Return an explicit language or conservatively infer Chinese from the brief."""
    if not isinstance(spec, dict):
        return None
    direct = spec.get("language")
    if isinstance(direct, str) and direct.strip():
        return direct.strip()
    derivations = spec.get("strategist_derivations")
    if isinstance(derivations, dict):
        value = derivations.get("language")
        if isinstance(value, str) and value.strip():
            return value.strip()
    brief = " ".join(
        str(spec.get(field) or "")
        for field in ("user_request", "scenario", "core_request", "visual_style")
    )
    if len(CJK_RE.findall(brief)) < 4:
        return None
    return "zh-CN bilingual" if _BILINGUAL_RE.search(brief) else "zh-CN"


def chinese_language_active(language: str | None) -> bool:
    if not language:
        return False
    normalized = language.strip().lower()
    if not (normalized.startswith("zh") or "中文" in normalized):
        return False
    return _BILINGUAL_RE.search(normalized) is None


def nonessential_english_metric_phrase(text: object) -> str | None:
    """Return the matched translatable metric phrase, if any.

    The detector intentionally leaves official names, acronyms, formulas,
    currencies, and compact units alone. It only covers ordinary English that
    carries no extra meaning on an otherwise Chinese information surface.
    """
    if not isinstance(text, str) or not text.strip():
        return None
    for pattern in _TRANSLATABLE_METRIC_PATTERNS:
        match = pattern.search(text)
        if match:
            return match.group(0)
    return None
