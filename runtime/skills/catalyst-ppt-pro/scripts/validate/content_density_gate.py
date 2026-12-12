#!/usr/bin/env python3
"""Validate effective information density on an authored content slide.

Boundary: deterministic standalone Skill validation. It counts visible SVG
body text and traceable fact annotations; it does not author slides, invent
facts, or call Catalyst product services.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
from typing import Any
import unicodedata
from xml.etree import ElementTree as ET


SCHEMA = "catalyst.content-density-report.v1"
STRUCTURAL_ROLES = {
    "cover", "agenda", "section-divider", "section", "closing", "appendix-divider"
}
EXCLUDED_DENSITY_ROLES = {
    "title", "source", "footer", "page-number", "decorative", "confidential"
}
HARD_MIN = 600
TARGET_MIN = 700
TARGET_MAX = 900
QUANT_FACTS_MIN = 2
DENSITY_PROFILE_QUANT_FACTS_MIN = {
    "company-industry": 2,
    "investment-committee": 2,
    "capital-markets": 3,
    "valuation-comparables": 4,
    "execution-timeline": 1,
}
NUMBER_RE = re.compile(
    r"[-+]?\d[\d,]*(?:\.\d+)?(?:%|x|倍|亿元|万元|美元|家|项|nm|英寸)?",
    re.I,
)
ANCHOR_PERIOD_RE = re.compile(
    r"(?<![A-Za-z0-9])20\d{2}(?:H[12]|Q[1-4])(?![A-Za-z0-9])"
    r"|20\d{2}年(?:上半年|下半年|第?[一二三四]季度)",
    re.I,
)
TRANSLATE_RE = re.compile(
    r"translate\(\s*([-+]?\d+(?:\.\d+)?)"
    r"(?:[\s,]+([-+]?\d+(?:\.\d+)?))?\s*\)"
)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_object(path: Path, failures: list[str], label: str) -> dict[str, Any] | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        failures.append(f"cannot read {label}: {path}: {exc}")
        return None
    if not isinstance(value, dict):
        failures.append(f"{label} must be a JSON object")
        return None
    return value


def resolve_density_policy(
    spec: dict[str, Any] | None,
    slide: dict[str, Any] | None,
) -> tuple[str, int, list[str]]:
    """Return the shared finance-density profile and quantitative fact floor."""
    failures: list[str] = []
    budget = slide.get("density_budget") if isinstance(slide, dict) else None
    declared = budget.get("density_profile") if isinstance(budget, dict) else None
    if declared is None and isinstance(slide, dict):
        declared = slide.get("density_profile")
    if declared is not None:
        profile = str(declared).strip()
        if profile not in DENSITY_PROFILE_QUANT_FACTS_MIN:
            failures.append(
                "density_profile must be one of: "
                + ", ".join(sorted(DENSITY_PROFILE_QUANT_FACTS_MIN))
            )
            profile = "company-industry"
        return profile, DENSITY_PROFILE_QUANT_FACTS_MIN[profile], failures

    scenario = str((spec or {}).get("scenario") or "").lower()
    if any(token in scenario for token in ("估值", "可比", "valuation", "comparables")):
        profile = "valuation-comparables"
    elif any(token in scenario for token in ("资本市场", "ipo", "再融资", "capital markets")):
        profile = "capital-markets"
    elif any(token in scenario for token in ("时间表", "执行计划", "timeline", "roadmap")):
        profile = "execution-timeline"
    elif any(token in scenario for token in ("投委", "投资决策", "investment committee")):
        profile = "investment-committee"
    else:
        profile = "company-industry"
    return profile, DENSITY_PROFILE_QUANT_FACTS_MIN[profile], failures


def parse_box(raw: str | None) -> tuple[float, float, float, float] | None:
    if not raw:
        return None
    parts = [part for part in re.split(r"[\s,]+", raw.strip()) if part]
    if len(parts) != 4:
        return None
    try:
        x, y, width, height = (float(part) for part in parts)
    except ValueError:
        return None
    if width <= 0 or height <= 0:
        return None
    return x, y, width, height


def first_number(raw: str | None) -> float | None:
    if not raw:
        return None
    match = re.search(r"[-+]?\d+(?:\.\d+)?", raw)
    return float(match.group(0)) if match else None


def ancestor_chain(
    element: ET.Element,
    parents: dict[ET.Element, ET.Element],
) -> list[ET.Element]:
    chain = [element]
    while chain[-1] in parents:
        chain.append(parents[chain[-1]])
    return chain


def excluded_from_density(chain: list[ET.Element]) -> bool:
    for element in chain:
        role = str(element.get("data-density-role") or "").strip().lower()
        if role in EXCLUDED_DENSITY_ROLES:
            return True
        if str(element.get("data-density-exclude") or "").lower() == "true":
            return True
        if element.get("data-pptx-layer") in {"master", "layout"}:
            return True
        style = str(element.get("style") or "").replace(" ", "").lower()
        if "display:none" in style or "visibility:hidden" in style:
            return True
        if str(element.get("display") or "").lower() == "none":
            return True
        if str(element.get("visibility") or "").lower() == "hidden":
            return True
        opacity = element.get("opacity")
        try:
            if opacity is not None and float(opacity) <= 0:
                return True
        except ValueError:
            pass
    return False


def translated_coordinate(
    element: ET.Element,
    parents: dict[ET.Element, ET.Element],
    axis: str,
) -> float | None:
    value = first_number(element.get(axis))
    if value is None:
        return None
    offset = 0.0
    for ancestor in ancestor_chain(element, parents):
        for match in TRANSLATE_RE.finditer(str(ancestor.get("transform") or "")):
            if axis == "x":
                offset += float(match.group(1))
            elif match.group(2) is not None:
                offset += float(match.group(2))
    return value + offset


def normalized_text(element: ET.Element) -> str:
    return re.sub(r"\s+", "", "".join(element.itertext()))


def split_fact_ids(raw: str | None) -> set[str]:
    if not raw:
        return set()
    return {
        item for item in re.split(r"[\s,;|]+", raw.strip())
        if re.fullmatch(r"[A-Za-z][A-Za-z0-9_.:-]*", item)
    }


def comparable_token(value: object) -> str:
    """Normalize harmless display formatting without changing semantic tokens."""
    text = unicodedata.normalize("NFKC", str(value)).casefold()
    return re.sub(r"[\s,，]", "", text)


DISPLAY_NUMBER_UNIT_RE = re.compile(
    r"^([-+]?\d[\d.]*)((?:%|x|倍|亿元|万元|美元|家|项|nm|英寸))$",
    re.I,
)


def numeric_anchor_token_visible(expected: str, visible: str) -> bool:
    """Accept a display number and its unit when typography splits the nodes.

    Finance slides commonly place the value in a large text node and a shared
    unit in a nearby label.  Requiring the exact concatenated token would force
    authors to duplicate reader-visible units solely to satisfy validation.
    """
    if expected in visible:
        return True
    match = DISPLAY_NUMBER_UNIT_RE.fullmatch(expected)
    if match is None:
        return False
    number, unit = match.groups()
    return number in visible and comparable_token(unit) in visible


def numeric_anchor_tokens(anchor: dict[str, Any], fact: dict[str, Any]) -> list[str]:
    """Resolve reader-facing tokens for one numeric anchor.

    An anchor's explicit fields or label describe the subset intended for this
    page.  Falling back to the complete fact payload is legal only when the
    anchor supplies neither; otherwise one fact reused by several anchors would
    force its machine-facing value/unit/period bundle into every visual carrier.
    """
    tokens: list[str] = []
    explicit = False
    for field in ("value", "currency", "unit", "period", "as_of"):
        value = anchor.get(field)
        if isinstance(value, (str, int, float)) and str(value).strip():
            explicit = True
            tokens.append(comparable_token(value))
    if explicit:
        return list(dict.fromkeys(item for item in tokens if item))

    label = anchor.get("label")
    if isinstance(label, str) and label.strip():
        masked = label
        for match in reversed(list(ANCHOR_PERIOD_RE.finditer(label))):
            tokens.append(comparable_token(match.group(0)))
            masked = (
                masked[: match.start()]
                + " " * (match.end() - match.start())
                + masked[match.end() :]
            )
        tokens.extend(comparable_token(item) for item in NUMBER_RE.findall(masked))
        return list(dict.fromkeys(item for item in tokens if item))

    for field in ("value", "currency", "unit", "period", "as_of"):
        value = fact.get(field)
        if isinstance(value, (str, int, float)) and str(value).strip():
            tokens.append(comparable_token(value))
    if not tokens:
        claim = str(fact.get("claim") or "")
        tokens.extend(comparable_token(item) for item in NUMBER_RE.findall(claim))
        for currency in re.findall(r"[$¥￥€£]", claim):
            tokens.append(comparable_token(currency))
    return list(dict.fromkeys(item for item in tokens if item))


def svg_density(svg_path: Path) -> dict[str, Any]:
    root = ET.parse(svg_path).getroot()
    content_box = parse_box(root.get("data-layout-content-box"))
    if content_box is None:
        raise ValueError("content SVG needs a valid data-layout-content-box")
    box_x, box_y, box_width, box_height = content_box
    right = box_x + box_width
    bottom = box_y + box_height
    parents = {child: parent for parent in root.iter() for child in parent}
    raw_texts: list[str] = []
    visible_fact_text: dict[str, list[str]] = {}
    included_nodes: list[str] = []
    excluded_nodes: list[str] = []
    for element in root.iter():
        if element.tag.rsplit("}", 1)[-1] != "text":
            continue
        text = normalized_text(element)
        if not text:
            continue
        chain = ancestor_chain(element, parents)
        x = translated_coordinate(element, parents, "x")
        y = translated_coordinate(element, parents, "y")
        inside = x is not None and y is not None and box_x <= x <= right and box_y <= y <= bottom
        identifier = str(element.get("id") or "<text>")
        if not inside or excluded_from_density(chain):
            excluded_nodes.append(identifier)
            continue
        raw_texts.append(text)
        included_nodes.append(identifier)
        for node in chain:
            for fact_id in split_fact_ids(node.get("data-density-fact-id")):
                visible_fact_text.setdefault(fact_id, []).append(text)
    unique_texts = list(dict.fromkeys(raw_texts))
    fact_ids: set[str] = set()
    for element in root.iter():
        chain = ancestor_chain(element, parents)
        if excluded_from_density(chain):
            continue
        fact_ids.update(split_fact_ids(element.get("data-density-fact-id")))
    joined = "".join(unique_texts)
    numeric_tokens = sorted(set(NUMBER_RE.findall(" ".join(unique_texts))))
    return {
        "content_box": [box_x, box_y, box_width, box_height],
        "raw_nonspace_chars": sum(len(item) for item in raw_texts),
        "effective_unique_nonspace_chars": len(joined),
        "included_text_nodes": included_nodes,
        "excluded_text_nodes": excluded_nodes,
        "unique_numeric_tokens": numeric_tokens,
        "traceable_fact_ids": sorted(fact_ids),
        "visible_fact_text": {
            fact_id: list(dict.fromkeys(values))
            for fact_id, values in sorted(visible_fact_text.items())
        },
    }


def usable_fact_ids(project: Path) -> set[str]:
    try:
        facts = json.loads((project / "facts.json").read_text(encoding="utf-8"))
        evidence = json.loads((project / "evidence_map.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return set()
    verified = {
        str(item.get("id"))
        for item in facts.get("facts", [])
        if isinstance(item, dict)
        and item.get("status") in {"verified", "qualified"}
        and item.get("id")
    }
    mapped = {
        str(item.get("fact_id"))
        for item in evidence.get("mappings", [])
        if isinstance(item, dict) and item.get("fact_id")
    }
    return verified & mapped


def fact_records(project: Path) -> dict[str, dict[str, Any]]:
    try:
        payload = json.loads((project / "facts.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    facts = payload.get("facts") if isinstance(payload, dict) else None
    if not isinstance(facts, list):
        return {}
    return {
        str(item["id"]): item
        for item in facts if isinstance(item, dict) and item.get("id")
    }


def choose_slide(plan: dict[str, Any], requested_page: str | None) -> dict[str, Any] | None:
    slides = plan.get("slides")
    if not isinstance(slides, list):
        return None
    if requested_page:
        try:
            number = int(requested_page.removeprefix("P"))
        except ValueError:
            return None
        return next(
            (item for item in slides if isinstance(item, dict) and item.get("slide_number") == number),
            None,
        )
    return next(
        (
            item for item in slides
            if isinstance(item, dict)
            and str(item.get("role") or "") not in STRUCTURAL_ROLES
        ),
        None,
    )


def validate_project(project: Path, requested_page: str | None = None) -> dict[str, Any]:
    project = project.resolve()
    failures: list[str] = []
    warnings: list[str] = []
    spec = load_object(project / "presentation_spec.json", failures, "presentation_spec")
    plan = load_object(project / "deck_plan.json", failures, "deck_plan")
    slide = choose_slide(plan or {}, requested_page)
    if slide is None:
        failures.append("deck_plan has no matching content page")
        page = requested_page
    else:
        page = f"P{int(slide.get('slide_number')):02d}"
    density = spec.get("information_density") if spec else None
    if density != "finance-dense" and not failures:
        return {
            "schema": SCHEMA,
            "status": "not-applicable",
            "project": str(project),
            "page": page,
            "density": density,
            "reason": "page-specific body-density budgets apply to finance-dense pages",
            "failures": [],
            "warnings": [],
        }

    return_route: str | None = None
    budget = slide.get("density_budget") if slide else None
    if not isinstance(budget, dict):
        failures.append("content page has no density_budget")
        budget = {}
        return_route = "plan_thin"
    def threshold(key: str, default: int) -> int:
        value = budget.get(key, default)
        if isinstance(value, int) and value > 0:
            return value
        failures.append(f"density_budget.{key} must be a positive integer")
        nonlocal return_route
        return_route = return_route or "plan_thin"
        return default

    hard_min = threshold("effective_body_chars_hard_min", HARD_MIN)
    target_min = threshold("effective_body_chars_target_min", TARGET_MIN)
    target_max = threshold("effective_body_chars_target_max", TARGET_MAX)
    density_profile, profile_quant_min, policy_failures = resolve_density_policy(spec, slide)
    failures.extend(policy_failures)
    if policy_failures:
        return_route = return_route or "plan_thin"
    declared_quant_min = threshold("quantitative_facts_min", profile_quant_min)
    quant_min = max(declared_quant_min, profile_quant_min)
    if declared_quant_min < profile_quant_min:
        failures.append(
            "density_budget.quantitative_facts_min must be at least "
            f"{profile_quant_min} for density_profile={density_profile}"
        )
        return_route = return_route or "plan_thin"
    planned_ids = set(
        item for item in budget.get("quantitative_fact_ids", [])
        if isinstance(item, str) and item.strip()
    )
    usable = usable_fact_ids(project)
    if len(usable) < quant_min:
        failures.append(
            f"context has only {len(usable)} usable sourced facts; at least {quant_min} are required"
        )
        return_route = "context_thin"
    elif len(planned_ids & usable) < quant_min:
        failures.append(
            f"page plan allocates only {len(planned_ids & usable)} usable quantitative facts; at least {quant_min} are required"
        )
        return_route = "plan_thin"

    svg_path = project / "svg_output" / f"{page}.svg" if page else Path()
    metrics: dict[str, Any] = {}
    if not svg_path.is_file():
        failures.append(f"authored SVG is missing: {svg_path}")
        return_route = return_route or "render_thin"
    else:
        try:
            metrics = svg_density(svg_path)
        except (OSError, ET.ParseError, ValueError) as exc:
            failures.append(f"cannot measure authored SVG density: {exc}")
            return_route = return_route or "render_thin"
        if metrics:
            chars = metrics["effective_unique_nonspace_chars"]
            if chars < hard_min:
                failures.append(
                    f"effective body text is {chars} characters, below hard minimum {hard_min}"
                )
                return_route = return_route or "render_thin"
            elif chars < target_min:
                warnings.append(
                    f"effective body text is {chars} characters, below target minimum {target_min}; review page-type fit and legibility"
                )
            elif chars > target_max:
                warnings.append(
                    f"effective body text is {chars} characters, above target maximum {target_max}; review legibility"
                )
            actual_ids = set(metrics["traceable_fact_ids"])
            missing_ids = sorted(planned_ids - actual_ids)
            if len(actual_ids & planned_ids) < quant_min:
                failures.append(
                    f"SVG exposes only {len(actual_ids & planned_ids)} planned fact annotations; at least {quant_min} are required"
                )
                return_route = return_route or "render_thin"
            if missing_ids:
                failures.append(
                    "SVG is missing planned data-density-fact-id annotations: "
                    + ", ".join(missing_ids)
                )
                return_route = return_route or "render_thin"
            content_surface = slide.get("content_surface") if isinstance(slide, dict) else None
            numeric_anchors = (
                content_surface.get("numeric_anchors")
                if isinstance(content_surface, dict)
                else None
            )
            anchor_checks: list[dict[str, object]] = []
            if isinstance(numeric_anchors, list):
                facts_by_id = fact_records(project)
                visible_by_fact = metrics.get("visible_fact_text", {})
                for anchor_index, anchor in enumerate(numeric_anchors, start=1):
                    if not isinstance(anchor, dict):
                        continue
                    anchor_id = str(anchor.get("anchor_id") or f"anchor-{anchor_index}")
                    anchor_fact_ids = split_fact_ids(
                        " ".join(
                            str(item)
                            for item in anchor.get("fact_ids", [])
                            if isinstance(item, str)
                        )
                    )
                    for fact_id in sorted(anchor_fact_ids):
                        fact = facts_by_id.get(fact_id)
                        if fact is None:
                            failures.append(
                                f"numeric anchor {anchor_id} references missing fact {fact_id}"
                            )
                            return_route = return_route or "plan_thin"
                            continue
                        expected_tokens = numeric_anchor_tokens(anchor, fact)
                        visible_text = "".join(
                            visible_by_fact.get(fact_id, [])
                            if isinstance(visible_by_fact, dict)
                            else []
                        )
                        comparable_visible = comparable_token(visible_text)
                        missing_tokens = [
                            token
                            for token in expected_tokens
                            if not numeric_anchor_token_visible(token, comparable_visible)
                        ]
                        anchor_checks.append(
                            {
                                "anchor_id": anchor_id,
                                "fact_id": fact_id,
                                "expected_tokens": expected_tokens,
                                "missing_tokens": missing_tokens,
                                "classification": (
                                    "numeric" if expected_tokens else "qualitative"
                                ),
                            }
                        )
                        if not expected_tokens:
                            warnings.append(
                                f"numeric anchor {anchor_id} fact {fact_id} has no checkable "
                                "numeric value and was treated as qualitative"
                            )
                        elif missing_tokens:
                            failures.append(
                                f"numeric anchor {anchor_id} fact {fact_id} is missing visible "
                                "number/currency/unit/period tokens: "
                                + ", ".join(missing_tokens)
                            )
                            return_route = return_route or "render_thin"
            metrics["numeric_anchor_checks"] = anchor_checks

    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "page": page,
        "density": density,
        "thresholds": {
            "density_profile": density_profile,
            "effective_body_chars_hard_min": hard_min,
            "effective_body_chars_target_min": target_min,
            "effective_body_chars_target_max": target_max,
            "quantitative_facts_min": quant_min,
        },
        "return_route": return_route,
        "svg_path": str(svg_path) if svg_path else None,
        "svg_sha256": sha256(svg_path) if svg_path.is_file() else None,
        "metrics": metrics,
        "failures": failures,
        "warnings": warnings,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Validate effective density on the first or selected content page."
    )
    parser.add_argument("project", type=Path)
    parser.add_argument("--page")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    report = validate_project(args.project, args.page)
    output = args.output or (
        args.project / "analysis" / "content_density_first_content_report.json"
    )
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["status"] in {"passed", "not-applicable"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
