#!/usr/bin/env python3
"""Validate declared finance-slide grid anchors, baselines, and occupancy.

Boundary: deterministic standalone Skill validation. It reads SVG geometry and
explicit ``data-layout-*`` metadata; it does not choose layouts, change slide
content, infer financial meaning, or modify Catalyst product state.

Metadata contract (SVG root and elements):

* ``data-layout-content-box="x,y,width,height"`` declares the effective body.
* ``data-layout-min-occupancy="0.75"`` sets the minimum occupied body ratio.
* ``data-layout-min-content-width-ratio="0.88"`` prevents a narrow centered
  body island from hiding usable horizontal space.
* ``data-layout-max-side-margin-ratio="0.08"`` caps each unused outer side
  band relative to the full canvas.
* ``data-layout-min-content-bottom-ratio="0.9"`` prevents an artificially
  shortened body box from hiding lower-page whitespace.
* ``data-layout-max-bottom-gap-ratio="0.03"`` limits the blank band between
  the final evidence zone and the body safe-area bottom.
* ``data-layout-align-x="token"`` groups elements that must share an x anchor.
* ``data-layout-anchor-x="left|center|right"`` selects the x anchor (left).
* ``data-layout-align-y="token"`` groups elements that must share a y anchor.
* ``data-layout-anchor-y="top|center|bottom|baseline"`` selects the y anchor.
* ``data-layout-occupancy-zone="true"`` counts a group bbox as an evidence zone.
* ``data-layout-ignore-occupancy="true"`` excludes an element subtree.
* ``data-layout-contract-version="2"`` and
  ``data-layout-container-check="required"`` enable module-internal checks.
* ``data-layout-container="stable-id"`` marks a card, chart panel, axis panel,
  timeline band, or conclusion band. ``data-layout-safe-box="x,y,w,h"``
  declares its local text-safe area.
* ``data-layout-obstacle="true"`` marks a line, path, marker, or connector that
  must not intersect text in the same declared container.
* ``data-layout-container-exempt="true"`` permits a deliberate exception only
  with ``data-layout-container-exemption-reason``.
* Visible ``<text>`` elements must not overlap, including across nested groups
  and across adjacent baselines.
* ``data-layout-text-overlap-exempt="true"`` allows a deliberate overlap only
  when ``data-layout-text-overlap-exemption-reason`` is also present.
* ``data-layout-geometry-exempt="cover|section|signoff"`` skips only an allowed
  low-density page role and requires ``data-layout-exemption-reason``.
* ``data-layout-whitespace-reason`` records a deliberate, semantically useful
  horizontal negative-space exception for an otherwise ordinary content page.
* ``data-catalyst-title-safe-area="x,y,width,height"`` carries the compiled
  template title boundary. An ordinary body-page semantic title must stay on
  one visible line and must not migrate into the body.

Multiple alignment tokens may be comma-separated. The gate intentionally
checks declared relationships rather than guessing which whitespace is useful.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable
from xml.etree import ElementTree as ET


NUMBER_RE = re.compile(r"[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?")
TRANSFORM_RE = re.compile(r"([A-Za-z]+)\s*\(([^)]*)\)")
ALLOWED_EXEMPTIONS = {"cover", "section", "signoff"}
SKILL_ROOT = Path(__file__).resolve().parents[2]
TEMPLATE_ROOT = (
    SKILL_ROOT / "assets" / "templates"
    if (SKILL_ROOT / "assets" / "templates").is_dir()
    else SKILL_ROOT / "templates"
)
DEFAULTS_PATH = TEMPLATE_ROOT / "finance-defaults.json"
LAYOUT_CONTRACT_VERSION = 2


@dataclass(frozen=True)
class Box:
    x: float
    y: float
    width: float
    height: float

    @property
    def right(self) -> float:
        return self.x + self.width

    @property
    def bottom(self) -> float:
        return self.y + self.height

    @property
    def area(self) -> float:
        return self.width * self.height

    def clipped(self, other: "Box") -> "Box | None":
        left = max(self.x, other.x)
        top = max(self.y, other.y)
        right = min(self.right, other.right)
        bottom = min(self.bottom, other.bottom)
        if right <= left or bottom <= top:
            return None
        return Box(left, top, right - left, bottom - top)


@dataclass(frozen=True)
class Transform:
    a: float = 1.0
    b: float = 0.0
    c: float = 0.0
    d: float = 1.0
    e: float = 0.0
    f: float = 0.0

    def apply(self, x: float, y: float) -> tuple[float, float]:
        return (
            self.a * x + self.c * y + self.e,
            self.b * x + self.d * y + self.f,
        )

    def then(self, child: "Transform") -> "Transform":
        return Transform(
            a=self.a * child.a + self.c * child.b,
            b=self.b * child.a + self.d * child.b,
            c=self.a * child.c + self.c * child.d,
            d=self.b * child.c + self.d * child.d,
            e=self.a * child.e + self.c * child.f + self.e,
            f=self.b * child.e + self.d * child.f + self.f,
        )


@dataclass(frozen=True)
class TextRecord:
    element: str
    text: str
    baseline: float
    font_size: float
    box: Box
    overlap_exempt: bool = False


@dataclass(frozen=True)
class ElementRecord:
    element: str
    box: Box


def local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def number(raw: str | None, default: float = 0.0) -> float:
    if raw is None:
        return default
    match = NUMBER_RE.search(raw)
    return default if match is None else float(match.group(0))


def number_list(raw: str | None) -> list[float]:
    return [] if raw is None else [float(item) for item in NUMBER_RE.findall(raw)]


def geometry_visible_text(raw: str | None) -> str:
    """Return only characters that can contribute visible SVG geometry.

    Template placeholder carriers may contain Unicode format controls such as
    ZERO WIDTH SPACE (U+200B) to preserve an otherwise empty native text
    placeholder.  They have no glyph advance and must not become synthetic
    overlap boxes.  The same rule applies when a format control appears inside
    visible text; the surrounding glyphs remain measurable.
    """
    return "".join(
        character
        for character in (raw or "")
        if unicodedata.category(character) != "Cf"
    ).strip()


def estimated_text_width(text: str, size: float) -> float:
    """Return a deterministic conservative glyph-width estimate in SVG units."""
    ems = 0.0
    for character in text:
        if unicodedata.category(character) == "Cf":
            continue
        if unicodedata.combining(character):
            continue
        if character.isspace():
            ems += 0.33
            continue
        if unicodedata.east_asian_width(character) in {"W", "F"}:
            ems += 1.0
            continue
        if character in ".,:;!|iIl1'`":
            ems += 0.28
        elif character in "MW@#%&":
            ems += 0.85
        elif character.isdigit():
            ems += 0.56
        elif character.isupper():
            ems += 0.62
        elif character.islower():
            ems += 0.52
        else:
            ems += 0.55
    return 0.0 if ems <= 0 else max(ems * size, size * 0.5)


def relative_text_length(raw: str | None, font_size: float) -> float:
    """Resolve the first SVG text offset, including common font-relative units."""
    if raw is None:
        return 0.0
    value = number(raw)
    normalized = raw.strip().lower()
    if normalized.endswith("em"):
        return value * font_size
    if normalized.endswith("ex"):
        return value * font_size * 0.5
    if normalized.endswith("%"):
        return value * font_size / 100.0
    return value


TEXT_STYLE_ATTRIBUTES = (
    "font-family",
    "font-size",
    "font-weight",
    "fill",
    "text-anchor",
    "display",
    "visibility",
    "opacity",
    "fill-opacity",
)


def computed_text_style(
    element: ET.Element,
    inherited_style: dict[str, str] | None = None,
) -> dict[str, str]:
    """Resolve inherited presentation attributes plus inline CSS style."""
    style = dict(inherited_style or {})
    local_style: dict[str, str] = {}
    for attribute in TEXT_STYLE_ATTRIBUTES:
        value = element.get(attribute)
        if isinstance(value, str) and value.strip():
            local_style[attribute] = value.strip()
    inline_style = element.get("style") or ""
    for declaration in inline_style.split(";"):
        name, separator, value = declaration.partition(":")
        normalized_name = name.strip().casefold()
        if separator and normalized_name in TEXT_STYLE_ATTRIBUTES and value.strip():
            normalized_value = re.sub(
                r"\s*!important\s*$",
                "",
                value.strip(),
                flags=re.IGNORECASE,
            )
            if normalized_value:
                local_style[normalized_name] = normalized_value
    style.update(local_style)
    inherited_display_hidden = style.get("__display-hidden") == "true"
    style["__display-hidden"] = (
        "true"
        if inherited_display_hidden or local_style.get("display", "").casefold() == "none"
        else "false"
    )
    inherited_opacity = number(style.get("__effective-opacity"), 1.0)
    local_opacity_raw = local_style.get("opacity")
    local_opacity = number(local_opacity_raw, 1.0)
    if local_opacity_raw and local_opacity_raw.strip().endswith("%"):
        local_opacity /= 100.0
    style["__effective-opacity"] = str(
        max(0.0, inherited_opacity) * max(0.0, min(local_opacity, 1.0))
    )
    return style


def text_style_is_visible(style: dict[str, str]) -> bool:
    if style.get("__display-hidden") == "true":
        return False
    if style.get("visibility", "visible").strip().casefold() in {"hidden", "collapse"}:
        return False
    if style.get("fill", "").strip().casefold() == "none":
        return False
    if number(style.get("__effective-opacity"), 1.0) <= 1e-6:
        return False
    fill_opacity = style.get("fill-opacity")
    if fill_opacity is not None:
        value = number(fill_opacity, 1.0)
        if fill_opacity.strip().endswith("%"):
            value /= 100.0
        if value <= 1e-6:
            return False
    return True


def local_text_records(
    element: ET.Element,
    element_label: str,
    *,
    overlap_exempt: bool = False,
    inherited_style: dict[str, str] | None = None,
) -> list[TextRecord]:
    """Project one SVG ``text`` element into independently positioned runs.

    A ``text`` node can contain several ``tspan`` children with their own
    ``x``/``y``/``dx``/``dy`` coordinates.  Concatenating ``itertext()`` turns
    those visual lines into one fictitious long line, which creates false
    overlap and overflow reports.  This projection follows the common authored
    SVG subset used by the presentation pipeline and keeps every positioned
    run separately measurable.
    """
    parent_style = (
        dict(inherited_style)
        if inherited_style is not None
        else computed_text_style(element)
    )
    parent_size = max(number(parent_style.get("font-size"), 16.0), 1.0)
    parent_anchor = parent_style.get("text-anchor", "start")
    cursor_x = number(element.get("x"))
    baseline = number(element.get("y"))
    records: list[TextRecord] = []
    chunk: list[TextRecord] = []
    chunk_anchor = parent_anchor
    chunk_anchor_x = cursor_x

    def finish_chunk() -> None:
        nonlocal chunk
        if not chunk:
            return
        advance = max(record.box.right for record in chunk) - chunk_anchor_x
        shift = advance / 2 if chunk_anchor == "middle" else advance if chunk_anchor == "end" else 0.0
        for record in chunk:
            records.append(
                TextRecord(
                    element=record.element,
                    text=record.text,
                    baseline=record.baseline,
                    font_size=record.font_size,
                    box=Box(
                        record.box.x - shift,
                        record.box.y,
                        record.box.width,
                        record.box.height,
                    ),
                    overlap_exempt=record.overlap_exempt,
                )
            )
        chunk = []

    def append_segment(
        raw_text: str | None,
        carrier: ET.Element,
        *,
        use_positioning: bool,
    ) -> None:
        nonlocal cursor_x, baseline, chunk_anchor, chunk_anchor_x
        text = geometry_visible_text(raw_text)
        if not text:
            return
        carrier_style = (
            parent_style
            if carrier is element
            else computed_text_style(carrier, parent_style)
        )
        if not text_style_is_visible(carrier_style):
            return
        size = max(number(carrier_style.get("font-size"), parent_size), 1.0)
        dy = relative_text_length(carrier.get("dy"), size) if use_positioning else 0.0
        starts_new_chunk = bool(chunk) and use_positioning and (
            carrier.get("x") is not None
            or carrier.get("y") is not None
            or abs(dy) > 1e-9
        )
        if starts_new_chunk:
            finish_chunk()
        if use_positioning:
            if carrier.get("x") is not None:
                cursor_x = number(carrier.get("x"))
            if carrier.get("y") is not None:
                baseline = number(carrier.get("y"))
            cursor_x += relative_text_length(carrier.get("dx"), size)
            baseline += dy
        anchor = carrier_style.get("text-anchor", parent_anchor)
        if not chunk:
            chunk_anchor = anchor
            chunk_anchor_x = cursor_x
        width = estimated_text_width(text, size)
        suffix = f"/run[{len(records) + len(chunk) + 1}]"
        chunk.append(
            TextRecord(
                element=element_label + suffix,
                text=text,
                baseline=baseline,
                font_size=size,
                box=Box(cursor_x, baseline - size, width, size * 1.2),
                overlap_exempt=overlap_exempt,
            )
        )
        cursor_x += width

    append_segment(element.text, element, use_positioning=False)
    for child in element:
        if local_name(child.tag) == "tspan":
            append_segment("".join(child.itertext()), child, use_positioning=True)
        if child.tail and child.tail.strip():
            append_segment(child.tail, element, use_positioning=False)

    finish_chunk()
    if len(records) == 1:
        only = records[0]
        records[0] = TextRecord(
            element=element_label,
            text=only.text,
            baseline=only.baseline,
            font_size=only.font_size,
            box=only.box,
            overlap_exempt=only.overlap_exempt,
        )
    return records


def transformed_text_records(
    element: ET.Element,
    transform: Transform,
    element_label: str,
    *,
    overlap_exempt: bool = False,
    inherited_style: dict[str, str] | None = None,
) -> list[TextRecord]:
    """Return positioned text runs in the SVG's transformed coordinate space."""
    records: list[TextRecord] = []
    for local in local_text_records(
        element,
        element_label,
        overlap_exempt=overlap_exempt,
        inherited_style=inherited_style,
    ):
        records.append(
            TextRecord(
                element=local.element,
                text=local.text,
                baseline=transform.apply(local.box.x, local.baseline)[1],
                font_size=local.font_size,
                box=transform_box(local.box, transform),
                overlap_exempt=local.overlap_exempt,
            )
        )
    return records


def parse_transform(raw: str | None) -> tuple[Transform, list[str]]:
    transform = Transform()
    warnings: list[str] = []
    if not raw:
        return transform, warnings
    for name, arguments in TRANSFORM_RE.findall(raw):
        values = number_list(arguments)
        name = name.lower()
        if name == "translate" and values:
            operation = Transform(e=values[0], f=values[1] if len(values) > 1 else 0.0)
        elif name == "scale" and values:
            operation = Transform(a=values[0], d=values[1] if len(values) > 1 else values[0])
        elif name == "matrix" and len(values) == 6:
            operation = Transform(*values)
        else:
            warnings.append(f"unsupported transform '{name}' in '{raw}'")
            continue
        transform = transform.then(operation)
    return transform, warnings


def transform_box(box: Box, transform: Transform) -> Box:
    points = [
        transform.apply(box.x, box.y),
        transform.apply(box.right, box.y),
        transform.apply(box.x, box.bottom),
        transform.apply(box.right, box.bottom),
    ]
    xs = [point[0] for point in points]
    ys = [point[1] for point in points]
    return Box(min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))


def union_boxes(boxes: Iterable[Box]) -> Box | None:
    boxes = list(boxes)
    if not boxes:
        return None
    left = min(box.x for box in boxes)
    top = min(box.y for box in boxes)
    right = max(box.right for box in boxes)
    bottom = max(box.bottom for box in boxes)
    return Box(left, top, right - left, bottom - top)


def raw_element_box(element: ET.Element) -> Box | None:
    tag = local_name(element.tag)
    stroke = max(number(element.get("stroke-width"), 1.0), 1.0)
    if tag in {"rect", "image", "foreignObject"}:
        return Box(
            number(element.get("x")),
            number(element.get("y")),
            max(number(element.get("width")), 0.0),
            max(number(element.get("height")), 0.0),
        )
    if tag == "circle":
        radius = max(number(element.get("r")), 0.0)
        return Box(number(element.get("cx")) - radius, number(element.get("cy")) - radius, 2 * radius, 2 * radius)
    if tag == "ellipse":
        rx = max(number(element.get("rx")), 0.0)
        ry = max(number(element.get("ry")), 0.0)
        return Box(number(element.get("cx")) - rx, number(element.get("cy")) - ry, 2 * rx, 2 * ry)
    if tag == "line":
        x1, y1 = number(element.get("x1")), number(element.get("y1"))
        x2, y2 = number(element.get("x2")), number(element.get("y2"))
        return Box(min(x1, x2) - stroke / 2, min(y1, y2) - stroke / 2, abs(x2 - x1) + stroke, abs(y2 - y1) + stroke)
    if tag in {"polygon", "polyline"}:
        values = number_list(element.get("points"))
        points = list(zip(values[0::2], values[1::2]))
        if not points:
            return None
        xs = [point[0] for point in points]
        ys = [point[1] for point in points]
        return Box(min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys))
    if tag == "path":
        values = number_list(element.get("d"))
        points = list(zip(values[0::2], values[1::2]))
        if not points:
            return None
        xs = [point[0] for point in points]
        ys = [point[1] for point in points]
        return Box(
            min(xs) - stroke / 2,
            min(ys) - stroke / 2,
            max(xs) - min(xs) + stroke,
            max(ys) - min(ys) + stroke,
        )
    if tag == "text":
        return union_boxes(
            record.box
            for record in local_text_records(element, element.get("id") or "text")
        )
    return None


def text_overlaps(root: ET.Element) -> tuple[list[dict], list[dict]]:
    """Detect unintended text collisions across the complete visible SVG tree."""
    failures: list[dict] = []
    warnings: list[dict] = []
    records: list[TextRecord] = []

    def visit(
        element: ET.Element,
        parent_transform: Transform,
        ancestor_exempt: bool = False,
    ) -> None:
        local_transform, transform_warnings = parse_transform(element.get("transform"))
        for message in transform_warnings:
            warnings.append({"id": "transform-warning", "message": message})
        transform = parent_transform.then(local_transform)
        hidden = (
            element.get("display") == "none"
            or element.get("visibility") == "hidden"
            or number(element.get("opacity"), 1.0) <= 0
        )
        if hidden:
            return

        local_exempt = element.get("data-layout-text-overlap-exempt") == "true"
        local_reason = (
            element.get("data-layout-text-overlap-exemption-reason") or ""
        ).strip()
        if local_exempt and not local_reason:
            failures.append(
                {
                    "id": "missing-text-overlap-exemption-reason",
                    "element": element.get("id") or local_name(element.tag),
                }
            )
        effective_exempt = ancestor_exempt or local_exempt

        if local_name(element.tag) == "text":
            records.extend(
                transformed_text_records(
                    element,
                    transform,
                    element.get("id") or f"text[{len(records)}]",
                    overlap_exempt=effective_exempt,
                )
            )
            return

        for child in element:
            visit(child, transform, effective_exempt)

    visit(root, Transform())
    for left_index, left in enumerate(records):
        for right in records[left_index + 1 :]:
            if left.overlap_exempt or right.overlap_exempt:
                continue
            horizontal_overlap = min(left.box.right, right.box.right) - max(
                left.box.x, right.box.x
            )
            minimum_horizontal = max(
                1.0, min(left.font_size, right.font_size) * 0.08
            )
            if horizontal_overlap <= minimum_horizontal:
                continue
            baseline_delta = abs(left.baseline - right.baseline)
            baseline_tolerance = max(
                1.5, min(left.font_size, right.font_size) * 0.12
            )
            vertical_overlap = min(left.box.bottom, right.box.bottom) - max(
                left.box.y, right.box.y
            )
            if baseline_delta <= baseline_tolerance:
                failure_id = "same-line-text-overlap"
            else:
                minimum_vertical = max(
                    1.0, min(left.font_size, right.font_size) * 0.20
                )
                if vertical_overlap <= minimum_vertical:
                    continue
                failure_id = "text-box-overlap"
            failures.append(
                {
                    "id": failure_id,
                    "left": {
                        "element": left.element,
                        "locator": element_locator(left.element),
                        "text": left.text,
                        "box": box_payload(left.box),
                    },
                    "right": {
                        "element": right.element,
                        "locator": element_locator(right.element),
                        "text": right.text,
                        "box": box_payload(right.box),
                    },
                    "baseline_delta": round(baseline_delta, 3),
                    "horizontal_overlap": round(horizontal_overlap, 3),
                    "vertical_overlap": round(vertical_overlap, 3),
                    "repair": overlap_repair_hint(
                        left,
                        right,
                        horizontal_overlap,
                        vertical_overlap,
                        failure_id,
                    ),
                }
            )
    return failures, warnings


def _font_family_tokens(value: object) -> list[str]:
    return [
        token.strip().strip("\"'").casefold()
        for token in str(value or "").split(",")
        if token.strip()
    ]


def title_safe_area_failures(
    root: ET.Element,
    title_contract: dict[str, object] | None = None,
) -> list[dict]:
    """Enforce the planner-owned semantic title and title-bar boundary."""
    contract = title_contract if isinstance(title_contract, dict) else {}
    raw = root.get("data-catalyst-title-safe-area")
    area_value = contract.get("title_area") if contract.get("title_area") is not None else raw
    require_title = bool(contract.get("require_semantic_title")) or raw is not None
    if area_value is None and not require_title:
        return []
    values = (
        [float(value) for value in area_value]
        if isinstance(area_value, list)
        else number_list(str(area_value))
    )
    if area_value is not None and (len(values) != 4 or values[2] <= 0 or values[3] <= 0):
        return [
            {
                "id": "invalid-template-title-safe-area",
                "actual": area_value,
            }
        ]
    safe_area = Box(values[0], values[1], values[2], values[3]) if values else None
    title_elements: list[tuple[ET.Element, Transform, dict[str, str]]] = []
    title_rule_elements: list[tuple[ET.Element, Transform, dict[str, str]]] = []
    other_records: list[TextRecord] = []
    rule_id_prefix = str(contract.get("rule_id_prefix") or "")
    native_title_locator = (
        contract.get("semantic_locator") == "native-title-or-pptx-title-id"
        or contract.get("mode") == "native-title-placeholder"
    )

    def visit(
        element: ET.Element,
        parent_transform: Transform,
        inherited_style: dict[str, str],
        semantic_title: bool = False,
    ) -> None:
        local_transform, _warnings = parse_transform(element.get("transform"))
        transform = parent_transform.then(local_transform)
        style = computed_text_style(element, inherited_style)
        element_id = element.get("id") or ""
        if rule_id_prefix and element_id.startswith(rule_id_prefix):
            title_rule_elements.append((element, transform, style))
        is_title = (
            semantic_title
            or (
                native_title_locator
                and element.get("data-pptx-placeholder") == "title"
            )
            or element.get("data-pptx-role") == "title"
            or element_id.startswith("pptx-title-")
        )
        if local_name(element.tag) == "text":
            if is_title:
                title_elements.append((element, transform, style))
            elif safe_area is not None:
                other_records.extend(
                    transformed_text_records(
                        element,
                        transform,
                        element_id or "text",
                        inherited_style=style,
                    )
                )
            return
        for child in element:
            visit(child, transform, style, is_title)

    visit(root, Transform(), {})
    if not title_elements:
        return [
            {
                "id": "missing-semantic-title",
                "safe_area": box_payload(safe_area) if safe_area is not None else None,
                "message": (
                    "This page requires exactly one editable semantic title text."
                ),
            }
        ]
    if len(title_elements) != 1:
        return [
            {
                "id": "multiple-semantic-titles",
                "actual": len(title_elements),
                "expected": 1,
                "message": "Use one main title text only; remove subtitle or eyebrow title carriers.",
            }
        ]
    title_element, title_transform, title_style = title_elements[0]
    title_id = title_element.get("id") or ""
    if (
        contract.get("semantic_locator") == "pptx-title-id-prefix"
        and not title_id.startswith(str(contract.get("title_id_prefix") or "pptx-title-"))
    ):
        return [
            {
                "id": "invalid-semantic-title-id",
                "actual": title_id,
                "expected_prefix": str(contract.get("title_id_prefix") or "pptx-title-"),
            }
        ]
    records = transformed_text_records(
        title_element,
        title_transform,
        title_id or "semantic-title",
        inherited_style=title_style,
    )
    failures: list[dict] = []
    if not records:
        failures.append(
            {
                "id": "empty-semantic-title",
                "element": title_id or "semantic-title",
                "message": "The semantic title must contain visible editable text.",
            }
        )
    title_box = union_boxes(record.box for record in records)
    if safe_area is not None and title_box is not None and not box_inside(title_box, safe_area):
        failures.append({
                "id": "title-outside-template-safe-area",
                "element": records[0].element.split("/run[", 1)[0],
                "title_box": box_payload(title_box),
                "safe_area": box_payload(safe_area),
                "repair": {
                    "operation": "fit-title-safe-area",
                    "preferred_target": element_locator(
                        records[0].element.split("/run[", 1)[0]
                    ),
                    "instruction": (
                        "Shorten the title wording while preserving its core assertion so it "
                        "stays on one visible line inside the declared safe area. Keep the "
                        "locked title font and never move the title into the body."
                    ),
                },
            })
    line_count = 0
    previous_baseline: float | None = None
    for baseline in sorted(record.baseline for record in records):
        if previous_baseline is None or baseline - previous_baseline > 1.5:
            line_count += 1
            previous_baseline = baseline
    maximum_lines = contract.get("max_lines")
    if isinstance(maximum_lines, int) and line_count > maximum_lines:
        failures.append(
            {
                "id": "title-too-many-lines",
                "actual": line_count,
                "maximum": maximum_lines,
            }
        )
    expected_anchor = contract.get("title_anchor")
    if isinstance(expected_anchor, list) and len(expected_anchor) == 2:
        actual_anchor = [number(title_element.get("x")), number(title_element.get("y"))]
        if any(abs(actual_anchor[index] - float(expected_anchor[index])) > 1.0 for index in range(2)):
            failures.append(
                {
                    "id": "title-anchor-mismatch",
                    "actual": actual_anchor,
                    "expected": expected_anchor,
                }
            )
    expected_family = contract.get("font_family")
    if isinstance(expected_family, str) and _font_family_tokens(title_style.get("font-family")) != _font_family_tokens(expected_family):
        failures.append(
            {
                "id": "title-font-family-mismatch",
                "actual": title_style.get("font-family"),
                "expected": expected_family,
            }
        )
    expected_size = contract.get("font_size")
    if isinstance(expected_size, (int, float)) and any(abs(record.font_size - float(expected_size)) > 0.1 for record in records):
        failures.append(
            {
                "id": "title-font-size-mismatch",
                "actual": sorted({round(record.font_size, 3) for record in records}),
                "expected": float(expected_size),
            }
        )
    expected_weight = contract.get("font_weight")
    if expected_weight is not None and str(title_style.get("font-weight") or "").casefold() not in {
        str(expected_weight).casefold(),
        "bold" if str(expected_weight) == "700" else str(expected_weight).casefold(),
    }:
        failures.append(
            {
                "id": "title-font-weight-mismatch",
                "actual": title_style.get("font-weight"),
                "expected": expected_weight,
            }
        )
    expected_color = contract.get("color")
    if isinstance(expected_color, str) and str(title_style.get("fill") or "").casefold() != expected_color.casefold():
        failures.append(
            {
                "id": "title-color-mismatch",
                "actual": title_style.get("fill"),
                "expected": expected_color,
            }
        )
    if safe_area is not None and contract.get("forbid_other_title_zone_text") is True:
        intruders = [
            record
            for record in other_records
            if record.box.clipped(safe_area) is not None
        ]
        if intruders:
            failures.append(
                {
                    "id": "non-title-text-in-title-zone",
                    "elements": [record.element for record in intruders[:8]],
                    "message": "The title zone permits the main title only.",
                }
            )
    if rule_id_prefix:
        if not title_rule_elements:
            failures.append(
                {
                    "id": "missing-title-rule",
                    "expected_prefix": rule_id_prefix,
                    "message": "Every ordinary content page must use the Planning-owned title rule.",
                }
            )
        elif len(title_rule_elements) != 1:
            failures.append(
                {
                    "id": "multiple-title-rules",
                    "actual": len(title_rule_elements),
                    "expected": 1,
                }
            )
        else:
            rule_element, rule_transform, rule_style = title_rule_elements[0]
            expected_shape = str(contract.get("rule_shape") or "")
            actual_shape = local_name(rule_element.tag)
            if expected_shape and actual_shape != expected_shape:
                failures.append(
                    {
                        "id": "title-rule-shape-mismatch",
                        "actual": actual_shape,
                        "expected": expected_shape,
                    }
                )
            expected_geometry = contract.get("rule_geometry")
            if actual_shape == "rect" and isinstance(expected_geometry, list) and len(expected_geometry) == 4:
                x = number(rule_element.get("x"))
                y = number(rule_element.get("y"))
                width = number(rule_element.get("width"))
                height = number(rule_element.get("height"))
                corners = [
                    rule_transform.apply(x, y),
                    rule_transform.apply(x + width, y),
                    rule_transform.apply(x, y + height),
                    rule_transform.apply(x + width, y + height),
                ]
                left = min(point[0] for point in corners)
                top = min(point[1] for point in corners)
                actual_geometry = [
                    left,
                    top,
                    max(point[0] for point in corners) - left,
                    max(point[1] for point in corners) - top,
                ]
                if any(
                    abs(actual_geometry[index] - float(expected_geometry[index])) > 0.5
                    for index in range(4)
                ):
                    failures.append(
                        {
                            "id": "title-rule-geometry-mismatch",
                            "actual": [round(value, 3) for value in actual_geometry],
                            "expected": expected_geometry,
                        }
                    )
            expected_rule_color = contract.get("rule_color")
            if (
                isinstance(expected_rule_color, str)
                and str(rule_style.get("fill") or "").casefold()
                != expected_rule_color.casefold()
            ):
                failures.append(
                    {
                        "id": "title-rule-color-mismatch",
                        "actual": rule_style.get("fill"),
                        "expected": expected_rule_color,
                    }
                )
    return failures


def box_payload(box: Box) -> list[float]:
    return [
        round(box.x, 3),
        round(box.y, 3),
        round(box.width, 3),
        round(box.height, 3),
    ]


def box_inside(inner: Box, outer: Box, tolerance: float = 0.5) -> bool:
    return (
        inner.x >= outer.x - tolerance
        and inner.y >= outer.y - tolerance
        and inner.right <= outer.right + tolerance
        and inner.bottom <= outer.bottom + tolerance
    )


def boxes_intersect(left: Box, right: Box, clearance: float) -> bool:
    expanded = Box(
        right.x - clearance,
        right.y - clearance,
        right.width + 2 * clearance,
        right.height + 2 * clearance,
    )
    return left.clipped(expanded) is not None


def element_locator(element: str) -> dict[str, str]:
    """Return a stable-first locator without pretending positional labels are IDs."""
    run = re.fullmatch(r"(.+)/run\[(\d+)\]", element)
    if run is not None:
        root, index = run.groups()
        if root and not re.fullmatch(r"(?:text|g|path|line)(?:\[\d+\])?", root):
            return {
                "element_id": root,
                "run_index": index,
                "fallback": f"#{root}",
            }
    if element and not re.fullmatch(r"(?:text|g|path|line)(?:\[\d+\])?", element):
        return {"element_id": element, "fallback": f"#{element}"}
    return {"element_ref": element}


def overlap_repair_hint(
    left: TextRecord,
    right: TextRecord,
    horizontal_overlap: float,
    vertical_overlap: float,
    failure_id: str,
) -> dict[str, object]:
    clearance = max(3.0, min(left.font_size, right.font_size) * 0.2)
    left_owner = left.element.split("/run[", 1)[0]
    right_owner = right.element.split("/run[", 1)[0]
    if left_owner == right_owner:
        return {
            "operation": "reflow-text-object",
            "scope": "shared-text-object",
            "preferred_target": element_locator(left_owner),
            "instruction": (
                "Reflow, merge, or compress all positioned runs in this text object "
                "together; do not move one run independently."
            ),
        }
    if failure_id == "same-line-text-overlap":
        delta = horizontal_overlap + clearance
        return {
            "operation": "move-one-element",
            "scope": "local-overlap-cluster",
            "preferred_target": element_locator(right.element),
            "axis": "x",
            "direction": "right",
            "minimum_delta": round(delta, 3),
            "alternative": {
                "target": element_locator(left.element),
                "direction": "left",
                "minimum_delta": round(delta, 3),
            },
        }
    delta = vertical_overlap + clearance
    return {
        "operation": "move-one-element",
        "scope": "local-overlap-cluster",
        "preferred_target": element_locator(right.element),
        "axis": "y",
        "direction": "down",
        "minimum_delta": round(delta, 3),
        "alternative": {
            "target": element_locator(left.element),
            "direction": "up",
            "minimum_delta": round(delta, 3),
        },
    }


def load_container_defaults() -> tuple[int, float, bool]:
    payload = json.loads(DEFAULTS_PATH.read_text(encoding="utf-8"))
    visual = payload["visual"]
    return (
        int(visual["layout_contract_version"]),
        float(visual["container_text_clearance_px"]),
        bool(visual["container_integrity_required"]),
    )


def container_integrity(root: ET.Element) -> tuple[list[dict], list[dict], int]:
    """Check explicit module safe areas and text/connector collisions."""
    failures: list[dict] = []
    warnings: list[dict] = []
    required_version, default_clearance, container_required = load_container_defaults()
    declared_version = int(number(root.get("data-layout-contract-version"), 0))
    check_mode = (root.get("data-layout-container-check") or "").strip()
    required = container_required and check_mode == "required"
    if declared_version < required_version:
        failures.append(
            {
                "id": "stale-layout-contract-version",
                "actual": declared_version,
                "minimum": required_version,
            }
        )
    if check_mode != "required":
        failures.append(
            {
                "id": "container-check-not-required",
                "actual": check_mode or None,
                "expected": "required",
            }
        )

    container_count = 0

    def collect_descendants(
        element: ET.Element,
        parent_transform: Transform,
        texts: list[TextRecord],
        obstacles: list[ElementRecord],
    ) -> None:
        local_transform, transform_warnings = parse_transform(element.get("transform"))
        for message in transform_warnings:
            warnings.append({"id": "transform-warning", "message": message})
        transform = parent_transform.then(local_transform)
        hidden = (
            element.get("display") == "none"
            or element.get("visibility") == "hidden"
            or number(element.get("opacity"), 1.0) <= 0
        )
        if hidden:
            return
        tag = local_name(element.tag)
        raw_box = raw_element_box(element)
        box = transform_box(raw_box, transform) if raw_box is not None else None
        if tag == "text":
            texts.extend(
                transformed_text_records(
                    element,
                    transform,
                    element.get("id") or "text",
                )
            )
        if element.get("data-layout-obstacle") == "true" and box is not None:
            obstacles.append(
                ElementRecord(
                    element=element.get("id") or tag,
                    box=box,
                )
            )
        for child in element:
            collect_descendants(child, transform, texts, obstacles)

    def visit(element: ET.Element, parent_transform: Transform) -> None:
        nonlocal container_count
        local_transform, transform_warnings = parse_transform(element.get("transform"))
        for message in transform_warnings:
            warnings.append({"id": "transform-warning", "message": message})
        transform = parent_transform.then(local_transform)
        container_id = (element.get("data-layout-container") or "").strip()
        if (
            required
            and local_name(element.tag) == "g"
            and element.get("data-layout-occupancy-zone") == "true"
            and not container_id
        ):
            failures.append(
                {
                    "id": "occupancy-zone-missing-container",
                    "element": element.get("id") or "g",
                    "message": "Every grouped evidence zone must declare its own text-safe container.",
                }
            )
        if container_id:
            container_count += 1
            safe_values = number_list(element.get("data-layout-safe-box"))
            if len(safe_values) != 4 or safe_values[2] <= 0 or safe_values[3] <= 0:
                failures.append(
                    {
                        "id": "missing-container-safe-box",
                        "container": container_id,
                    }
                )
            else:
                safe_box = transform_box(
                    Box(safe_values[0], safe_values[1], safe_values[2], safe_values[3]),
                    transform,
                )
                texts: list[TextRecord] = []
                obstacles: list[ElementRecord] = []
                for child in element:
                    collect_descendants(child, transform, texts, obstacles)
                clearance = max(
                    number(element.get("data-layout-container-clearance"), default_clearance),
                    0.0,
                )
                for text in texts:
                    text_owner = text.element.split("/run[", 1)[0]
                    text_element = next(
                        (
                            item
                            for item in element.iter()
                            if item.get("id") == text_owner
                        ),
                        None,
                    )
                    exempt = bool(
                        text_element is not None
                        and text_element.get("data-layout-container-exempt") == "true"
                    )
                    reason = (
                        (text_element.get("data-layout-container-exemption-reason") or "").strip()
                        if text_element is not None
                        else ""
                    )
                    if exempt and not reason:
                        failures.append(
                            {
                                "id": "missing-container-exemption-reason",
                                "container": container_id,
                                "element": text.element,
                            }
                        )
                    if exempt:
                        continue
                    if not box_inside(text.box, safe_box):
                        warnings.append(
                            {
                                "id": "container-text-overflow",
                                "container": container_id,
                                "element": text.element,
                                "text": text.text,
                                "text_box": box_payload(text.box),
                                "safe_box": box_payload(safe_box),
                            }
                        )
                    for obstacle in obstacles:
                        if boxes_intersect(text.box, obstacle.box, clearance):
                            warnings.append(
                                {
                                    "id": "container-text-obstacle-collision",
                                    "container": container_id,
                                    "element": text.element,
                                    "text": text.text,
                                    "obstacle": obstacle.element,
                                    "text_box": box_payload(text.box),
                                    "obstacle_box": box_payload(obstacle.box),
                                    "clearance": clearance,
                                }
                            )
        for child in element:
            visit(child, transform)

    visit(root, Transform())
    if required and container_count == 0:
        failures.append(
            {
                "id": "missing-layout-container",
                "message": "Declare text-safe containers for content modules.",
            }
        )
    return failures, warnings, container_count


def element_boxes(
    element: ET.Element,
    parent_transform: Transform,
    transform_warnings: list[str],
) -> tuple[Box | None, list[Box]]:
    local_transform, warnings = parse_transform(element.get("transform"))
    transform_warnings.extend(warnings)
    transform = parent_transform.then(local_transform)
    ignore = element.get("data-layout-ignore-occupancy") == "true"
    role = element.get("data-pptx-role", "")
    element_id = element.get("id", "")
    inherited_layer = element.get("data-pptx-layer") in {"master", "layout"}
    inherited_read_only = element.get("data-pptx-editable", "false") != "true"
    if (
        role in {"background", "footer"}
        or element_id == "background"
        or (inherited_layer and inherited_read_only)
    ):
        ignore = True

    own_raw = raw_element_box(element)
    own_box = None if own_raw is None else transform_box(own_raw, transform)
    child_all: list[Box] = []
    child_occupancy: list[Box] = []
    for child in element:
        child_box, child_leaves = element_boxes(child, transform, transform_warnings)
        if child_box is not None:
            child_all.append(child_box)
        child_occupancy.extend(child_leaves)

    combined = union_boxes(([own_box] if own_box is not None else []) + child_all)
    if ignore:
        return combined, []
    if element.get("data-layout-occupancy-zone") == "true" and combined is not None:
        evidence_boxes = occupancy_zone_evidence_boxes(
            element,
            parent_transform,
            transform_warnings,
        )
        evidence_box = union_boxes(evidence_boxes)
        return combined, [evidence_box] if evidence_box is not None else []
    if own_box is not None and local_name(element.tag) not in {"svg", "g"}:
        child_occupancy.append(own_box)
    return combined, child_occupancy


def occupancy_zone_evidence_boxes(
    zone: ET.Element,
    parent_transform: Transform,
    transform_warnings: list[str],
) -> list[Box]:
    """Return visible evidence geometry without a surrounding panel surface.

    Evidence zones still count their semantic bounding field rather than every
    painted pixel. A rectangle that merely encloses all other evidence is
    always removed, even when metadata calls it evidence. This keeps chart
    bars, table cells, and dense text fields measurable while preventing a
    card background from manufacturing a full-zone occupancy score through
    metadata-only relabelling.
    """

    records: list[tuple[ET.Element, Box]] = []

    def collect(element: ET.Element, transform: Transform) -> None:
        local_transform, warnings = parse_transform(element.get("transform"))
        transform_warnings.extend(warnings)
        current = transform.then(local_transform)
        hidden = (
            element.get("display") == "none"
            or element.get("visibility") == "hidden"
            or number(element.get("opacity"), 1.0) <= 0
        )
        role = element.get("data-pptx-role", "")
        density_role = element.get("data-density-role", "")
        if (
            hidden
            or element.get("data-layout-ignore-occupancy") == "true"
            or element.get("data-density-exclude") == "true"
            or role in {"background", "footer"}
            or density_role == "decorative"
        ):
            return
        raw_box = raw_element_box(element)
        if raw_box is not None and local_name(element.tag) not in {"svg", "g"}:
            records.append((element, transform_box(raw_box, current)))
        for child in element:
            collect(child, current)

    collect(zone, parent_transform)
    if len(records) < 2:
        return [box for _, box in records]

    filtered: list[Box] = []
    for index, (element, box) in enumerate(records):
        if local_name(element.tag) == "rect":
            other_union = union_boxes(
                candidate_box
                for other_index, (_, candidate_box) in enumerate(records)
                if other_index != index
            )
            if (
                other_union is not None
                and box_inside(other_union, box, tolerance=1.0)
                and box.area >= other_union.area * 1.05
            ):
                continue
        filtered.append(box)
    return filtered


def split_tokens(raw: str | None) -> list[str]:
    if not raw:
        return []
    return [token.strip() for token in raw.split(",") if token.strip()]


def anchor_value(
    box: Box,
    axis: str,
    anchor: str,
    element: ET.Element,
    transform: Transform,
) -> float:
    if axis == "x":
        if anchor == "right":
            return box.right
        if anchor == "center":
            return box.x + box.width / 2
        return box.x
    if anchor == "baseline" and local_name(element.tag) == "text":
        return transform.apply(number(element.get("x")), number(element.get("y")))[1]
    if anchor == "bottom":
        return box.bottom
    if anchor == "center":
        return box.y + box.height / 2
    return box.y


def parse_content_box(root: ET.Element) -> Box | None:
    values = number_list(root.get("data-layout-content-box"))
    if len(values) != 4:
        return None
    return Box(values[0], values[1], max(values[2], 0.0), max(values[3], 0.0))


def parse_template_content_safe_area(root: ET.Element) -> Box | None:
    values = number_list(root.get("data-catalyst-content-safe-area"))
    if len(values) != 4 or values[2] <= 0 or values[3] <= 0:
        return None
    return Box(values[0], values[1], values[2], values[3])


def parse_canvas_box(root: ET.Element) -> Box | None:
    values = number_list(root.get("viewBox"))
    if len(values) != 4 or values[2] <= 0 or values[3] <= 0:
        return None
    return Box(values[0], values[1], values[2], values[3])


def load_space_defaults() -> tuple[float, float, float, float]:
    payload = json.loads(DEFAULTS_PATH.read_text(encoding="utf-8"))
    visual = payload["visual"]
    return (
        float(visual["content_box_width_min_ratio"]),
        float(visual["content_box_side_margin_max_ratio"]),
        float(visual["content_box_bottom_min_ratio"]),
        float(visual["bottom_dead_zone_max_ratio"]),
    )


def occupancy_ratio(content_box: Box, boxes: list[Box], columns: int = 80, rows: int = 45) -> float:
    occupied = 0
    usable_boxes = [box.clipped(content_box) for box in boxes]
    usable_boxes = [box for box in usable_boxes if box is not None]
    if not usable_boxes:
        return 0.0
    cell_width = content_box.width / columns
    cell_height = content_box.height / rows
    for row in range(rows):
        cy = content_box.y + (row + 0.5) * cell_height
        for column in range(columns):
            cx = content_box.x + (column + 0.5) * cell_width
            if any(box.x <= cx <= box.right and box.y <= cy <= box.bottom for box in usable_boxes):
                occupied += 1
    return occupied / (columns * rows)


def validate_svg(
    path: Path,
    tolerance: float,
    allow_missing_metadata: bool,
    title_contract: dict[str, object] | None = None,
) -> dict:
    failures: list[dict] = []
    warnings: list[dict] = []
    root = ET.parse(path).getroot()
    transform_warnings: list[str] = []
    text_overlap_failures, text_overlap_warnings = text_overlaps(root)
    failures.extend(text_overlap_failures)
    warnings.extend(text_overlap_warnings)
    failures.extend(title_safe_area_failures(root, title_contract))

    exemption = (root.get("data-layout-geometry-exempt") or "").strip()
    exemption_reason = (root.get("data-layout-exemption-reason") or "").strip()
    container_failures: list[dict] = []
    container_count = 0
    if not exemption:
        container_failures, container_warnings, container_count = container_integrity(root)
        if allow_missing_metadata:
            compatibility_ids = {
                "stale-layout-contract-version",
                "container-check-not-required",
                "missing-layout-container",
            }
            compatibility_warnings = [
                item for item in container_failures if item.get("id") in compatibility_ids
            ]
            container_failures = [
                item for item in container_failures if item.get("id") not in compatibility_ids
            ]
            container_warnings.extend(compatibility_warnings)
        failures.extend(container_failures)
        warnings.extend(container_warnings)
    if exemption:
        if exemption not in ALLOWED_EXEMPTIONS:
            failures.append(
                {
                    "id": "invalid-geometry-exemption",
                    "actual": exemption,
                    "allowed": sorted(ALLOWED_EXEMPTIONS),
                }
            )
        if not exemption_reason:
            failures.append(
                {
                    "id": "missing-geometry-exemption-reason",
                    "exemption": exemption,
                }
            )
        return {
            "file": str(path.resolve()),
            "sha256": sha256(path),
            "status": "skipped" if not failures else "failed",
            "metadata_present": True,
            "exemption": exemption,
            "exemption_reason": exemption_reason,
            "tolerance": tolerance,
            "text_overlap_count": len(text_overlap_failures),
            "container_count": container_count,
            "container_integrity_failure_count": len(container_failures),
            "alignments": {"x": [], "y": []},
            "occupancy": None,
            "warnings": warnings,
            "failures": failures,
        }

    content_box = parse_content_box(root)
    canvas_box = parse_canvas_box(root)
    structured_body = root.get("data-catalyst-frame-role") == "body"
    template_safe_area_attribute = (
        root.get("data-catalyst-content-safe-area") if structured_body else None
    )
    template_safe_area = (
        parse_template_content_safe_area(root) if structured_body else None
    )
    declared_tolerance = number(root.get("data-layout-tolerance"), tolerance)
    min_occupancy = number(root.get("data-layout-min-occupancy"), 0.75)
    (
        default_min_content_width_ratio,
        default_max_side_margin_ratio,
        default_min_content_bottom_ratio,
        default_max_bottom_gap_ratio,
    ) = load_space_defaults()
    min_content_width_ratio = max(
        number(
            root.get("data-layout-min-content-width-ratio"),
            default_min_content_width_ratio,
        ),
        default_min_content_width_ratio,
    )
    max_side_margin_ratio = min(
        number(
            root.get("data-layout-max-side-margin-ratio"),
            default_max_side_margin_ratio,
        ),
        default_max_side_margin_ratio,
    )
    min_content_bottom_ratio = max(
        number(root.get("data-layout-min-content-bottom-ratio"), default_min_content_bottom_ratio),
        default_min_content_bottom_ratio,
    )
    max_bottom_gap_ratio = min(
        number(root.get("data-layout-max-bottom-gap-ratio"), default_max_bottom_gap_ratio),
        default_max_bottom_gap_ratio,
    )
    metadata_present = content_box is not None
    whitespace_reason = (root.get("data-layout-whitespace-reason") or "").strip()

    if content_box is None:
        item = {"id": "missing-content-box", "message": "SVG root must declare data-layout-content-box='x,y,width,height'."}
        (warnings if allow_missing_metadata else failures).append(item)
    if template_safe_area_attribute is not None and template_safe_area is None:
        failures.append(
            {
                "id": "invalid-template-content-safe-area",
                "severity": "hard",
                "actual": template_safe_area_attribute,
                "message": "Compiled template content safe area must contain four finite positive geometry values.",
            }
        )
    if content_box is not None and template_safe_area is not None:
        deltas = {
            "x": abs(content_box.x - template_safe_area.x),
            "y": abs(content_box.y - template_safe_area.y),
            "width": abs(content_box.width - template_safe_area.width),
            "height": abs(content_box.height - template_safe_area.height),
        }
        if any(delta > declared_tolerance for delta in deltas.values()):
            failures.append(
                {
                    "id": "structured-content-box-mismatch",
                    "severity": "hard",
                    "expected": box_payload(template_safe_area),
                    "actual": box_payload(content_box),
                    "tolerance": declared_tolerance,
                    "deltas": {key: round(value, 3) for key, value in deltas.items()},
                    "message": (
                        "Structured body pages must use the full compiled content safe area "
                        "as data-layout-content-box; do not inset it to hide unused space."
                    ),
                }
            )

    alignments: dict[str, dict[str, list[dict]]] = {"x": {}, "y": {}}
    occupancy_boxes: list[Box] = []

    def visit(element: ET.Element, parent_transform: Transform) -> Box | None:
        local_transform, local_warnings = parse_transform(element.get("transform"))
        transform_warnings.extend(local_warnings)
        transform = parent_transform.then(local_transform)
        own_raw = raw_element_box(element)
        own_box = None if own_raw is None else transform_box(own_raw, transform)
        child_boxes = [box for child in element if (box := visit(child, transform)) is not None]
        box = union_boxes(([own_box] if own_box is not None else []) + child_boxes)
        if box is not None:
            for axis in ("x", "y"):
                token_attribute = f"data-layout-align-{axis}"
                anchor_attribute = f"data-layout-anchor-{axis}"
                default_anchor = "left" if axis == "x" else "top"
                anchor = element.get(anchor_attribute, default_anchor)
                for token in split_tokens(element.get(token_attribute)):
                    alignments[axis].setdefault(token, []).append(
                        {
                            "element": element.get("id") or local_name(element.tag),
                            "anchor": anchor,
                            "value": anchor_value(box, axis, anchor, element, transform),
                        }
                    )
        return box

    visit(root, Transform())
    _, occupancy_boxes = element_boxes(root, Transform(), transform_warnings)
    for message in sorted(set(transform_warnings)):
        warnings.append({"id": "transform-warning", "message": message})

    alignment_reports: dict[str, list[dict]] = {"x": [], "y": []}
    declared_relationships = 0
    for axis in ("x", "y"):
        for token, anchors in sorted(alignments[axis].items()):
            values = [float(anchor["value"]) for anchor in anchors]
            span = max(values) - min(values) if values else math.inf
            status = "passed" if len(values) >= 2 and span <= declared_tolerance else "failed"
            report = {
                "token": token,
                "anchors": anchors,
                "span": round(span, 3),
                "tolerance": declared_tolerance,
                "status": status,
            }
            alignment_reports[axis].append(report)
            if len(values) < 2:
                warnings.append({"id": "orphan-alignment-token", "axis": axis, "token": token})
            else:
                declared_relationships += 1
                if span > declared_tolerance:
                    ordered_anchors = sorted(
                        anchors,
                        key=lambda item: float(item["value"]),
                    )
                    low = ordered_anchors[0]
                    high = ordered_anchors[-1]
                    repair_axis = "x" if axis == "x" else "y"
                    repair_direction = "left" if axis == "x" else "up"
                    failures.append(
                        {
                            "id": f"{axis}-alignment-drift",
                            "token": token,
                            "span": round(span, 3),
                            "tolerance": declared_tolerance,
                            "anchors": anchors,
                            "repair": {
                                "operation": "align-anchor",
                                "axis": repair_axis,
                                "preferred_target": element_locator(
                                    str(high["element"])
                                ),
                                "reference_target": element_locator(
                                    str(low["element"])
                                ),
                                "direction": repair_direction,
                                "minimum_delta": round(
                                    span - declared_tolerance,
                                    3,
                                ),
                                "exact_delta_to_match": round(span, 3),
                            },
                        }
                    )

    if declared_relationships == 0:
        item = {"id": "missing-alignment-relationships", "message": "Declare at least one shared data-layout-align-x/y token."}
        (warnings if allow_missing_metadata else failures).append(item)

    occupancy: dict | None = None
    horizontal_utilization: dict | None = None
    vertical_utilization: dict | None = None
    if content_box is not None:
        ratio = occupancy_ratio(content_box, occupancy_boxes)
        occupancy = {
            "content_box": [content_box.x, content_box.y, content_box.width, content_box.height],
            "ratio": round(ratio, 4),
            "minimum": min_occupancy,
            "status": "passed" if ratio >= min_occupancy else "advisory",
        }
        if ratio < min_occupancy:
            warnings.append(
                {
                    "id": "content-under-occupied",
                    "severity": "advisory",
                    "actual": round(ratio, 4),
                    "minimum": min_occupancy,
                    "message": (
                        "Review the rendered page for visibly excessive empty space; "
                        "the numeric occupancy target alone does not block delivery."
                    ),
                }
            )

        utilization_reference = template_safe_area or canvas_box
        if utilization_reference is not None:
            reference_kind = (
                "template-content-safe-area"
                if template_safe_area is not None
                else "slide-canvas"
            )
            width_ratio = content_box.width / utilization_reference.width
            left_margin_ratio = (
                max(content_box.x - utilization_reference.x, 0.0)
                / utilization_reference.width
            )
            right_margin_ratio = (
                max(utilization_reference.right - content_box.right, 0.0)
                / utilization_reference.width
            )
            width_status = "passed" if width_ratio >= min_content_width_ratio else "failed"
            side_status = (
                "passed"
                if max(left_margin_ratio, right_margin_ratio) <= max_side_margin_ratio
                else "failed"
            )
            if whitespace_reason and (width_status == "failed" or side_status == "failed"):
                horizontal_status = "exempt"
            else:
                horizontal_status = (
                    "passed" if width_status == side_status == "passed" else "failed"
                )
            horizontal_utilization = {
                "reference_kind": reference_kind,
                "reference_width": utilization_reference.width,
                "content_box_width": round(content_box.width, 3),
                "content_width_ratio": round(width_ratio, 4),
                "minimum_content_width_ratio": min_content_width_ratio,
                "left_margin_ratio": round(left_margin_ratio, 4),
                "right_margin_ratio": round(right_margin_ratio, 4),
                "maximum_side_margin_ratio": max_side_margin_ratio,
                "whitespace_reason": whitespace_reason or None,
                "width_status": width_status,
                "side_status": side_status,
                "status": horizontal_status,
            }
            if horizontal_status == "failed" and width_status == "failed":
                warnings.append(
                    {
                        "id": "content-box-too-narrow",
                        "severity": "advisory",
                        "actual": round(width_ratio, 4),
                        "minimum": min_content_width_ratio,
                        "message": "Review the rendered page for a visibly narrow content island.",
                    }
                )
            if horizontal_status == "failed" and side_status == "failed":
                warnings.append(
                    {
                        "id": "side-dead-zone",
                        "severity": "advisory",
                        "left": round(left_margin_ratio, 4),
                        "right": round(right_margin_ratio, 4),
                        "maximum": max_side_margin_ratio,
                        "message": "Review the rendered page for visibly excessive side whitespace.",
                    }
                )

            minimum_content_bottom = (
                utilization_reference.y
                + utilization_reference.height * min_content_bottom_ratio
            )
            clipped_occupancy = [box.clipped(content_box) for box in occupancy_boxes]
            clipped_occupancy = [box for box in clipped_occupancy if box is not None]
            final_evidence_bottom = max((box.bottom for box in clipped_occupancy), default=content_box.y)
            bottom_gap = max(content_box.bottom - final_evidence_bottom, 0.0)
            maximum_bottom_gap = utilization_reference.height * max_bottom_gap_ratio
            content_box_status = "passed" if content_box.bottom >= minimum_content_bottom else "failed"
            evidence_status = "passed" if bottom_gap <= maximum_bottom_gap else "failed"
            vertical_utilization = {
                "reference_kind": reference_kind,
                "reference_height": utilization_reference.height,
                "content_box_bottom": round(content_box.bottom, 3),
                "minimum_content_box_bottom": round(minimum_content_bottom, 3),
                "final_evidence_bottom": round(final_evidence_bottom, 3),
                "bottom_gap": round(bottom_gap, 3),
                "maximum_bottom_gap": round(maximum_bottom_gap, 3),
                "content_box_status": content_box_status,
                "evidence_status": evidence_status,
                "status": "passed" if content_box_status == evidence_status == "passed" else "failed",
            }
            if content_box_status == "failed":
                failures.append(
                    {
                        "id": "content-box-ends-too-early",
                        "severity": "hard",
                        "actual": round(content_box.bottom, 3),
                        "minimum": round(minimum_content_bottom, 3),
                        "message": (
                            "Extend the effective body through the usable lower-page area; "
                            "do not hide blank space by shortening data-layout-content-box."
                        ),
                    }
                )
            if evidence_status == "failed":
                failures.append(
                    {
                        "id": "bottom-dead-zone",
                        "severity": "hard",
                        "actual": round(bottom_gap, 3),
                        "maximum": round(maximum_bottom_gap, 3),
                        "message": (
                            "Move or expand the final evidence/source zone toward the body "
                            "bottom; ordinary content pages cannot ship with this blank band."
                        ),
                    }
                )

    return {
        "file": str(path.resolve()),
        "sha256": sha256(path),
        "status": "passed" if not failures else "failed",
        "metadata_present": metadata_present,
        "tolerance": declared_tolerance,
        "text_overlap_count": len(text_overlap_failures),
        "container_count": container_count,
        "container_integrity_failure_count": len(container_failures),
        "alignments": alignment_reports,
        "occupancy": occupancy,
        "horizontal_utilization": horizontal_utilization,
        "vertical_utilization": vertical_utilization,
        "warnings": warnings,
        "failures": failures,
    }


def svg_files(target: Path) -> list[Path]:
    if target.is_file():
        return [target]
    svg_dir = target / "svg_output" if (target / "svg_output").is_dir() else target
    return sorted(svg_dir.glob("*.svg"))


def validate_target(
    target: Path,
    tolerance: float = 8.0,
    allow_missing_metadata: bool = False,
    title_contract: dict[str, object] | None = None,
) -> dict:
    files = svg_files(target)
    if not files:
        return {
            "schema_version": 1,
            "layout_contract_version": LAYOUT_CONTRACT_VERSION,
            "status": "failed",
            "target": str(target.resolve()),
            "pages": [],
            "warnings": [],
            "failures": [{"id": "no-svg-files", "message": "No SVG files found."}],
        }
    pages = [
        validate_svg(path, tolerance, allow_missing_metadata, title_contract)
        for path in files
    ]
    failures = [failure for page in pages for failure in page["failures"]]
    warnings = [warning for page in pages for warning in page["warnings"]]
    return {
        "schema_version": 1,
        "layout_contract_version": LAYOUT_CONTRACT_VERSION,
        "status": "passed" if not failures else "failed",
        "target": str(target.resolve()),
        "page_count": len(pages),
        "source_fingerprint": {
            "file_count": len(files),
            "files": [{"file": path.name, "sha256": sha256(path)} for path in files],
        },
        "pages": pages,
        "warnings": warnings,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate finance-slide SVG grid alignment and space use.")
    parser.add_argument("target", type=Path, help="SVG file, SVG directory, or project directory containing svg_output/")
    parser.add_argument("--tolerance", type=float, default=8.0, help="Maximum shared-anchor drift in SVG units (default: 8)")
    parser.add_argument("--allow-missing-metadata", action="store_true", help="Warn instead of fail when an SVG lacks layout metadata")
    parser.add_argument("--output", type=Path, help="Optional JSON report path")
    parser.add_argument("--json", action="store_true", help="Print full JSON report")
    args = parser.parse_args()

    report = validate_target(args.target.resolve(), args.tolerance, args.allow_missing_metadata)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst PPT layout geometry gate: {report['status']}")
        for page in report["pages"]:
            occupancy = page.get("occupancy") or {}
            vertical = page.get("vertical_utilization") or {}
            ratio = occupancy.get("ratio")
            ratio_text = "n/a" if ratio is None else f"{ratio:.1%}"
            gap = vertical.get("bottom_gap")
            gap_text = "n/a" if gap is None else f"{gap:g}px"
            exemption = page.get("exemption")
            suffix = f"; exempt {exemption}" if exemption else f"; occupancy {ratio_text}; bottom gap {gap_text}"
            print(f"- {Path(page['file']).name}: {page['status']}{suffix}")
        for warning in report["warnings"]:
            print(f"WARNING: {warning}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main())
