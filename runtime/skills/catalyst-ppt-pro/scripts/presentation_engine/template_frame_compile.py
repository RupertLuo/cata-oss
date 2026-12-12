#!/usr/bin/env python3
"""Compile one uploaded PPTX into a bounded reusable customer Frame Pack.

Boundary: deterministic PPT Pro Skill template compilation. This module owns
source inventory, narrow role-selection validation, clean Master/Layout frame
materialization, portable asset packaging, and hashes. It does not call a
model, access Catalyst product state, choose business content, or own runtime
threads.
"""

from __future__ import annotations

import argparse
from collections import Counter
import copy
import hashlib
from html import unescape
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import sys
import tempfile
import time
from typing import Any
from urllib.parse import unquote, urlsplit
from xml.etree import ElementTree as ET


TOOLS_DIR = Path(__file__).resolve().parent
SKILL_SCRIPTS = TOOLS_DIR.parent
for candidate in (TOOLS_DIR, SKILL_SCRIPTS):
    if str(candidate) not in sys.path:
        sys.path.insert(0, str(candidate))

import mirror_template_materialize as MIRROR  # noqa: E402
from pptx_to_svg import convert_pptx_to_svg  # noqa: E402
from pptx_to_svg.converter import ConvertOptions  # noqa: E402
from template_frame_pack import (  # noqa: E402
    MANIFEST_NAME,
    ROLE_NAMES,
    SCHEMA,
    area_attribute,
    validate_pack,
)
from template_import.manifest import build_manifest  # noqa: E402
from template_import.native_structure import build_native_structure  # noqa: E402
from ooxml_preflight import preflight_ooxml  # noqa: E402


INVENTORY_SCHEMA = "catalyst.ppt-template-frame-inventory.v1"
SELECTION_SCHEMA = "catalyst.ppt-template-role-selection.v1"
NATIVE_SCHEMA = "catalyst.ppt-template-frame-native.v1"
BRAND_SCHEMA = "catalyst.ppt-template-brand-profile.v1"
COMPILER_VERSION = "7"
INVENTORY_NAME = "role-selection-input.json"
SOURCE_MANIFEST_NAME = "source-manifest.json"
SOURCE_NATIVE_NAME = "source-native-structure.json"
SELECTION_NAME = "role-selection.json"
_SVG_HREF_RE = re.compile(r"\b(?:href|xlink:href)\s*=\s*[\"']([^\"']+)[\"']")
_TOC_KEYWORDS = ("目录", "议程", "agenda", "contents", "outline")
_ENDING_KEYWORDS = (
    "谢谢",
    "感谢",
    "致谢",
    "联系方式",
    "thank you",
    "thanks",
    "contact us",
    "q&a",
)
_CHAPTER_RE = re.compile(
    r"第\s*[一二三四五六七八九十百零〇0-9]+\s*[章节篇部]"
    r"|\b(?:chapter|part|section)\s*[0-9ivx一二三四五六七八九十]+\b",
    re.IGNORECASE,
)
_LEADING_SECTION_RE = re.compile(
    r"^\s*(?:[0-9]{1,2}|[一二三四五六七八九十]+)\s*[.、．]\s*\S+"
)
_PAGE_NUMBER_RE = re.compile(r"(?<![0-9])(?:[1-9]|[1-9][0-9]{1,2})(?![0-9])")
_STATIC_BRAND_LABEL = "data-catalyst-static-brand-label"


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _read_object(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"JSON root must be an object: {path}")
    return value


def _write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def selection_schema() -> dict[str, object]:
    role = {"anyOf": [{"type": "integer", "minimum": 1}, {"type": "null"}]}
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "Catalyst PPT customer-template frame roles",
        "type": "object",
        "required": ["schema", "roles"],
        "properties": {
            "schema": {"const": SELECTION_SCHEMA},
            "roles": {
                "type": "object",
                "required": list(ROLE_NAMES),
                "properties": {name: copy.deepcopy(role) for name in ROLE_NAMES},
                "additionalProperties": False,
            },
        },
        "additionalProperties": False,
    }


def _selection_issues(payload: object, slide_count: int) -> list[str]:
    if not isinstance(payload, dict):
        return ["$: selection must be an object"]
    issues: list[str] = []
    if set(payload) != {"schema", "roles"}:
        issues.append("$: only schema and roles are allowed")
    if payload.get("schema") != SELECTION_SCHEMA:
        issues.append(f"$.schema: requires {SELECTION_SCHEMA}")
    roles = payload.get("roles")
    if not isinstance(roles, dict):
        issues.append("$.roles: required object")
        return issues
    if set(roles) != set(ROLE_NAMES):
        issues.append("$.roles: requires exactly cover, body, toc, section, ending")
    used: set[int] = set()
    for role in ROLE_NAMES:
        value = roles.get(role)
        if value is None:
            if role in {"cover", "body"}:
                issues.append(f"$.roles.{role}: required source slide")
            continue
        if isinstance(value, bool) or not isinstance(value, int):
            issues.append(f"$.roles.{role}: requires a source slide integer or null")
            continue
        if not 1 <= value <= slide_count:
            issues.append(f"$.roles.{role}: source slide must be within 1..{slide_count}")
        elif value in used:
            issues.append(f"$.roles.{role}: source slide is already assigned")
        else:
            used.add(value)
    return issues


def _page_text_samples(page: dict[str, Any]) -> list[str]:
    return [
        str(value).strip()
        for value in page.get("text_samples", [])
        if str(value).strip()
    ]


def _page_text(page: dict[str, Any]) -> str:
    return " ".join(_page_text_samples(page)).casefold()


def _looks_like_toc(page: dict[str, Any]) -> bool:
    text = _page_text(page)
    compact_text = re.sub(r"\s+", "", text)
    if any(
        (keyword in compact_text if re.search(r"[\u3400-\u9fff]", keyword) else keyword in text)
        for keyword in _TOC_KEYWORDS
    ):
        return True
    chapter_mentions = len(_CHAPTER_RE.findall(text))
    page_numbers = len(_PAGE_NUMBER_RE.findall(text))
    return chapter_mentions >= 2 and page_numbers >= 2


def _looks_like_section(page: dict[str, Any]) -> bool:
    samples = _page_text_samples(page)
    if len(_CHAPTER_RE.findall(" ".join(samples))) == 1 and (
        len(samples) <= 4 or int(page.get("shape_count") or 0) <= 8
    ):
        return True
    return len(samples) <= 3 and any(_LEADING_SECTION_RE.search(value) for value in samples)


def _looks_like_ending(page: dict[str, Any]) -> bool:
    text = _page_text(page)
    return any(keyword in text for keyword in _ENDING_KEYWORDS)


def select_roles(inventory_payload: dict[str, Any]) -> dict[str, object]:
    """Choose the five bounded frame roles from indexed XML facts only."""
    pages = [page for page in inventory_payload.get("pages", []) if isinstance(page, dict)]
    slide_count = int(inventory_payload.get("slide_count") or 0)
    if slide_count < 2 or len(pages) != slide_count:
        raise ValueError("customer template requires at least two indexed slides")

    cover = 1
    ending = int(pages[-1]["index"]) if _looks_like_ending(pages[-1]) else None

    early_limit = min(slide_count, 12)
    toc = next(
        (
            int(page["index"])
            for page in pages[1:early_limit]
            if int(page["index"]) != ending and _looks_like_toc(page)
        ),
        None,
    )

    excluded = {cover, toc, ending}
    section = next(
        (
            int(page["index"])
            for page in pages[1:-1]
            if int(page["index"]) not in excluded and _looks_like_section(page)
        ),
        None,
    )
    excluded.add(section)

    body_start = section + 1 if section is not None else 2
    body = next(
        (
            int(page["index"])
            for page in pages[1:]
            if int(page["index"]) >= body_start
            and int(page["index"]) not in excluded
            and page.get("page_type_candidate") == "content_candidate"
        ),
        None,
    )
    if body is None:
        body = next(
            (
                int(page["index"])
                for page in pages[1:]
                if int(page["index"]) not in excluded
            ),
            None,
        )
    if body is None:
        raise ValueError("customer template has no distinct body slide")

    selection = {
        "schema": SELECTION_SCHEMA,
        "roles": {
            "cover": cover,
            "body": body,
            "toc": toc,
            "section": section,
            "ending": ending,
        },
    }
    issues = _selection_issues(selection, slide_count)
    if issues:
        raise ValueError("automatic role selection is invalid: " + " | ".join(issues))
    return selection


def _compact_page(slide: dict[str, Any]) -> dict[str, object]:
    return {
        "index": slide.get("index"),
        "page_type_candidate": slide.get("pageType"),
        "text_samples": slide.get("textSamples", []),
        "text_regions": slide.get("textRegions", []),
        "placeholders": [
            {
                key: item.get(key)
                for key in ("semanticRole", "geometry", "textSamples")
                if item.get(key) is not None
            }
            for item in slide.get("placeholders", [])
            if isinstance(item, dict)
        ],
        "shape_count": slide.get("shapeCount", 0),
        "layout_path": slide.get("layoutPath"),
        "master_path": slide.get("masterPath"),
    }


def inventory(source: Path, output: Path) -> dict[str, object]:
    """Scan the source once and publish compact role-selection facts."""
    source = source.resolve()
    output = output.resolve()
    if not source.is_file() or source.suffix.casefold() != ".pptx":
        raise ValueError(f"source must be a PPTX file: {source}")
    if output.exists() and (not output.is_dir() or any(output.iterdir())):
        raise ValueError(f"inventory output must be absent or empty: {output}")
    output.parent.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    staging_root = Path(
        tempfile.mkdtemp(prefix=f".{output.name}.inventory-", dir=output.parent)
    )
    staged = staging_root / "generated"
    staged.mkdir()
    try:
        manifest = build_manifest(source, staged, export_assets=False)
        native = build_native_structure(source, manifest)
        _write_json(staged / SOURCE_MANIFEST_NAME, manifest)
        _write_json(staged / SOURCE_NATIVE_NAME, native)
        elapsed = round((time.monotonic() - started) * 1000)
        payload = {
            "schema": INVENTORY_SCHEMA,
            "compiler_version": COMPILER_VERSION,
            "source_pptx": {
                "name": source.name,
                "sha256": _sha256(source),
                "size_bytes": source.stat().st_size,
            },
            "slide_size": manifest.get("slideSize"),
            "slide_count": len(manifest.get("slides", [])),
            "roles": {
                "required": ["cover", "body"],
                "optional": ["toc", "section", "ending"],
                "rule": "select at most one distinct source slide per role; use null only for absent optional roles",
            },
            "pages": [
                _compact_page(item)
                for item in manifest.get("slides", [])
                if isinstance(item, dict)
            ],
            "source_files": {
                "manifest": SOURCE_MANIFEST_NAME,
                "native_structure": SOURCE_NATIVE_NAME,
            },
            "source_fingerprints": {
                "manifest_sha256": _sha256(staged / SOURCE_MANIFEST_NAME),
                "native_structure_sha256": _sha256(staged / SOURCE_NATIVE_NAME),
            },
            "selection_schema": selection_schema(),
            "timings_ms": {"inventory": elapsed},
        }
        _write_json(staged / INVENTORY_NAME, payload)
        if output.exists():
            output.rmdir()
        staged.replace(output)
        return {
            "schema": "catalyst.ppt-template-frame-inventory-report.v1",
            "status": "awaiting-role-selection",
            "inventory": str(output / INVENTORY_NAME),
            "selection_output": str(output / SELECTION_NAME),
            "slide_count": payload["slide_count"],
            "timings_ms": payload["timings_ms"],
        }
    finally:
        shutil.rmtree(staging_root, ignore_errors=True)


def _geometry(value: object) -> dict[str, int] | None:
    if not isinstance(value, dict):
        return None
    try:
        area = {name: int(round(float(value[name]))) for name in ("x", "y", "width", "height")}
    except (KeyError, TypeError, ValueError):
        return None
    if area["x"] < 0 or area["y"] < 0 or area["width"] <= 0 or area["height"] <= 0:
        return None
    return area


def _placeholder_area(rows: list[dict[str, Any]], roles: set[str]) -> dict[str, int] | None:
    candidates = [
        area
        for row in rows
        if str(row.get("semanticRole") or "") in roles
        and (area := _geometry(row.get("geometry"))) is not None
    ]
    return max(candidates, key=lambda item: item["width"] * item["height"], default=None)


def _text_title_area(slide: dict[str, Any], width: int, height: int) -> dict[str, int] | None:
    candidates: list[tuple[float, dict[str, int]]] = []
    for row in slide.get("textRegions", []):
        if not isinstance(row, dict):
            continue
        area = _geometry(row.get("geometry"))
        if area is None or area["y"] > height * 0.45:
            continue
        font = row.get("maxFontPt")
        font_score = float(font) if isinstance(font, (int, float)) else 0.0
        top_score = max(0.0, height - area["y"]) / max(height, 1)
        candidates.append((font_score * 10 + top_score, area))
    if not candidates:
        return None
    return max(candidates, key=lambda item: item[0])[1]


def _cover_title_date_area(slide: dict[str, Any]) -> dict[str, int] | None:
    areas = [
        area
        for row in slide.get("textRegions", [])
        if isinstance(row, dict)
        and (area := _geometry(row.get("geometry"))) is not None
    ]
    if not areas:
        return None
    left = min(area["x"] for area in areas)
    top = min(area["y"] for area in areas)
    right = max(area["x"] + area["width"] for area in areas)
    bottom = max(area["y"] + area["height"] for area in areas)
    return {"x": left, "y": top, "width": right - left, "height": bottom - top}


def _safe_areas(
    role: str,
    slide: dict[str, Any],
    layout: dict[str, Any],
    master_manifest: dict[str, Any],
    width: int,
    height: int,
) -> tuple[dict[str, int], dict[str, int] | None]:
    placeholder_levels = [
        [item for item in source if isinstance(item, dict)]
        for source in (
            slide.get("placeholders", []),
            layout.get("placeholders", []),
            master_manifest.get("placeholders", []),
        )
    ]
    title = _cover_title_date_area(slide) if role == "cover" else None
    title = title or next(
        (
            area
            for rows in placeholder_levels
            if (area := _placeholder_area(rows, {"title"})) is not None
        ),
        None,
    )
    title = title or _text_title_area(slide, width, height)
    if title is None:
        title = {
            "x": round(width * 0.08),
            "y": round(height * (0.22 if role == "cover" else 0.07)),
            "width": round(width * 0.84),
            "height": round(height * (0.20 if role == "cover" else 0.12)),
        }
    title = {
        "x": max(0, min(title["x"], width - 1)),
        "y": max(0, min(title["y"], height - 1)),
        "width": max(1, min(title["width"], width - max(0, title["x"]))),
        "height": max(1, min(title["height"], height - max(0, title["y"]))),
    }
    content = None if role == "cover" else next(
        (
            area
            for rows in placeholder_levels
            if (
                area := _placeholder_area(
                    rows,
                    {"body", "object", "picture", "chart", "table"},
                )
            ) is not None
        ),
        None,
    )
    if content is None and role == "body":
        x = round(width * 0.06)
        y = max(round(height * 0.18), title["y"] + title["height"] + round(height * 0.035))
        content = {
            "x": x,
            "y": y,
            "width": max(1, width - 2 * x),
            "height": max(1, round(height * 0.92) - y),
        }
    return title, content


def _local_tag(node: ET.Element) -> str:
    return node.tag.rsplit("}", 1)[-1]


def _strip_text(
    node: ET.Element,
    *,
    preserve_static_brand: bool = False,
    _inside_static_brand: bool = False,
) -> None:
    """Remove source prose while retaining explicitly classified brand labels."""
    inside_static_brand = preserve_static_brand and (
        _inside_static_brand or node.get(_STATIC_BRAND_LABEL) == "true"
    )
    for child in list(node):
        child_inside_static_brand = preserve_static_brand and (
            inside_static_brand or child.get(_STATIC_BRAND_LABEL) == "true"
        )
        if (_local_tag(child) == "text" and not child_inside_static_brand) or (
            _local_tag(child) == "metadata"
            and child.get("data-pptx-part") == "txbody"
        ):
            node.remove(child)
            continue
        _strip_text(
            child,
            preserve_static_brand=preserve_static_brand,
            _inside_static_brand=child_inside_static_brand,
        )
    node.attrib.pop("data-pptx-text-sha256", None)


def _mark_static_brand_labels(
    root: ET.Element,
    *,
    role: str,
    title_area: dict[str, int],
    content_area: dict[str, int] | None,
    header_bottom: float,
    width: int,
    height: int,
) -> None:
    """Mark compact inherited brand lockups outside authoring safe areas.

    Customer templates sometimes render a legal name or business-unit label as
    text next to a logo or inside a small edge tab.  Those words are part of the
    reusable visual identity, not source-slide business content.  Classification
    is deliberately narrow and geometry based; no customer or template name is
    hard-coded here.
    """
    title_bottom = float(title_area["y"] + title_area["height"])
    content_bottom = (
        float(content_area["y"] + content_area["height"])
        if content_area is not None
        else height * 0.92
    )
    top_boundary = float(header_bottom) if role == "body" else title_bottom
    tolerance = height * 0.012
    decorative_tags = {"circle", "ellipse", "image", "line", "path", "polygon", "polyline", "rect", "use"}
    placeholder_prompts = {"page", "date", "footer", "title", "subtitle", "页码", "日期", "标题", "副标题"}

    for element in root.iter():
        if _local_tag(element) != "g" or element.get("data-pptx-object") != "group":
            continue
        scope = element.get("data-pptx-shape-scope") or element.get("data-pptx-layer")
        if scope not in {"master", "layout"}:
            continue
        descendants = list(element.iter())
        if any(
            item.get("data-ph-type") is not None
            or item.get("data-pptx-placeholder") is not None
            for item in descendants
        ):
            continue
        frame = _element_frame(element)
        if frame is None:
            continue
        x, y, frame_width, frame_height = frame
        if frame_width > width * 0.30 or frame_height > height * 0.18:
            continue
        near_outer_edge = x <= width * 0.22 or x + frame_width >= width * 0.78
        in_top_chrome = y + frame_height <= top_boundary + tolerance
        in_bottom_chrome = y >= content_bottom - tolerance
        if not near_outer_edge or not (in_top_chrome or in_bottom_chrome):
            continue
        if _intersection_ratio(frame, title_area) > 0.05:
            continue
        if content_area is not None and _intersection_ratio(frame, content_area) > 0.05:
            continue
        text = " ".join(
            "".join(item.itertext()).strip()
            for item in descendants
            if _local_tag(item) == "text" and "".join(item.itertext()).strip()
        ).strip()
        if not text or len(text) > 48 or text.casefold() in placeholder_prompts:
            continue
        if not any(
            _local_tag(item) in decorative_tags
            and item.get("data-pptx-part") != "geometry-detail"
            for item in descendants
            if item is not element
        ):
            continue
        element.set(_STATIC_BRAND_LABEL, "true")
        # The mirror composer intentionally flattens fixed inherited groups.
        # Mark visible text leaves as well so the classification survives that
        # structural normalization without coupling the shared composer to this
        # Frame Pack policy.
        for item in descendants:
            if _local_tag(item) == "text" and "".join(item.itertext()).strip():
                item.set(_STATIC_BRAND_LABEL, "true")


def _promote_slide_shell_to_layout(root: ET.Element) -> None:
    """Turn the bounded retained slide shell into an explicit Layout layer."""
    for child in list(root):
        if _local_tag(child) in {"defs", "style", "title", "desc", "metadata"}:
            continue
        if child.get("data-pptx-placeholder") is None:
            child.set("data-pptx-layer", "layout")
        for element in child.iter():
            if element.get("data-pptx-layer") == "slide":
                element.set("data-pptx-layer", "layout")
            if element.get("data-pptx-shape-scope") == "slide":
                element.set("data-pptx-shape-scope", "layout")


def _flatten_promoted_slide_shell(root: ET.Element, key: str) -> ET.Element:
    """Emit Layout-owned retained visuals as exporter-compatible root atoms."""
    flattened = ET.Element(root.tag, dict(root.attrib))
    flattened.text = root.text
    for child in list(root):
        if _local_tag(child) in {"defs", "style", "title", "desc", "metadata"}:
            flattened.append(copy.deepcopy(child))
    for atom in MIRROR._fixed_atoms(root, scope="layout", key=key):
        for element in atom.iter():
            for attribute in (
                "data-pptx-part",
                "data-pptx-preview-sha256",
                "visibility",
                "pointer-events",
            ):
                element.attrib.pop(attribute, None)
        flattened.append(atom)
    return flattened


def _sanitize_structural_atoms(root: ET.Element) -> None:
    """Remove converter-internal child markers from root Master/Layout atoms."""
    for child in list(root):
        if child.get("data-pptx-layer") not in {"master", "layout"}:
            continue
        for attribute in (
            "data-pptx-part",
            "data-pptx-preview-sha256",
            "visibility",
            "pointer-events",
        ):
            child.attrib.pop(attribute, None)


def _element_frame(node: ET.Element) -> tuple[float, float, float, float] | None:
    frame = MIRROR._frame(node)
    if frame is not None:
        return frame
    try:
        values = tuple(float(node.get(name, "")) for name in ("x", "y", "width", "height"))
    except ValueError:
        return None
    if values[2] <= 0 or values[3] <= 0:
        return None
    return values


def _intersection_ratio(
    frame: tuple[float, float, float, float],
    area: dict[str, int],
) -> float:
    x, y, width, height = frame
    overlap_width = max(0.0, min(x + width, area["x"] + area["width"]) - max(x, area["x"]))
    overlap_height = max(0.0, min(y + height, area["y"] + area["height"]) - max(y, area["y"]))
    return overlap_width * overlap_height / max(width * height, 1.0)


def _derive_header_bottom(
    title_area: dict[str, int],
    content_area: dict[str, int] | None,
    layout_root: ET.Element,
    master_root: ET.Element,
    width: int,
    height: int,
) -> float:
    """Resolve the body-header boundary from the title and inherited separator."""
    title_bottom = float(title_area["y"] + title_area["height"])
    content_top = float(content_area["y"]) if content_area is not None else height * 0.45
    tolerance = height * 0.015
    candidates: list[tuple[float, float]] = []
    for root in (layout_root, master_root):
        for element in root.iter():
            frame = _element_frame(element)
            if frame is None:
                continue
            _x, y, frame_width, frame_height = frame
            bottom = y + frame_height
            if (
                frame_width >= width * 0.50
                and frame_height <= height * 0.04
                and bottom >= title_bottom - tolerance
                and y < content_top
            ):
                candidates.append((abs(y - title_bottom), bottom))
    if not candidates:
        return title_bottom
    _distance, boundary = min(candidates, key=lambda item: (item[0], item[1]))
    return min(max(boundary, title_bottom), content_top)


def _rebase_body_content_area(
    content_area: dict[str, int],
    *,
    header_bottom: float,
    width: int,
    height: int,
) -> dict[str, int]:
    """Close stale template gaps while preserving the source body footprint.

    Source body placeholders often describe a sample slide rather than the
    reusable frame.  Once the compiler resolves and cleans the header band,
    that stale placeholder top must not keep authored content artificially low.
    Horizontal bounds and the original bottom remain template-owned; only an
    excessive vertical gap is collapsed with a canvas-relative allowance.
    """
    top = max(0, min(int(content_area["y"]), height - 1))
    bottom = max(top + 1, min(int(content_area["y"] + content_area["height"]), height))
    resolved_header = max(0, min(int(round(header_bottom)), height - 1))
    maximum_top = min(height - 1, int(round(header_bottom + height * 0.035)))
    top = max(resolved_header, min(top, maximum_top))
    if bottom <= top:
        bottom = min(height, top + 1)
    left = max(0, min(int(content_area["x"]), width - 1))
    return {
        "x": left,
        "y": top,
        "width": max(1, min(int(content_area["width"]), width - left)),
        "height": bottom - top,
    }


def _body_business_band_overlap(
    frame: tuple[float, float, float, float],
    *,
    header_bottom: float,
    content_area: dict[str, int] | None,
    height: int,
) -> bool:
    _x, y, _width, frame_height = frame
    business_bottom = (
        float(content_area["y"] + content_area["height"])
        if content_area is not None
        else height * 0.92
    )
    overlap = max(0.0, min(y + frame_height, business_bottom) - max(y, header_bottom))
    return header_bottom <= y < business_bottom or overlap / max(frame_height, 1.0) >= 0.20


def _slide_local_cleanliness_issues(
    root: ET.Element,
    *,
    header_bottom: float,
    content_area: dict[str, int] | None,
    width: int,
    height: int,
) -> list[str]:
    """Return retained Slide-local objects that still occupy the body business band."""
    issues: list[str] = []
    for child in list(root):
        if _local_tag(child) in {"defs", "style", "title", "desc", "metadata"}:
            continue
        inherited = child.get("data-pptx-layer") in {"master", "layout"} or child.get(
            "data-pptx-shape-scope"
        ) in {"master", "layout"}
        frame = _element_frame(child)
        if inherited or frame is None:
            continue
        _x, _y, frame_width, frame_height = frame
        background = frame_width >= width * 0.95 and frame_height >= height * 0.95
        if not background and _body_business_band_overlap(
            frame,
            header_bottom=header_bottom,
            content_area=content_area,
            height=height,
        ):
            issues.append(child.get("id") or _local_tag(child))
    return issues


def _clean_slide_local(
    source: ET.Element,
    *,
    role: str,
    title_area: dict[str, int],
    content_area: dict[str, int] | None,
    header_bottom: float,
    width: int,
    height: int,
) -> ET.Element:
    """Promote only deterministic visual framing from one selected source page."""
    root = copy.deepcopy(source)
    _strip_text(root)
    for child in list(root):
        if _local_tag(child) in {"defs", "style", "title", "desc", "metadata"}:
            continue
        if child.get("data-ph-type") is not None:
            root.remove(child)
            continue
        frame = _element_frame(child)
        if role != "body":
            continue
        if frame is None:
            root.remove(child)
            continue
        _x, _y, frame_width, frame_height = frame
        is_background = frame_width >= width * 0.95 and frame_height >= height * 0.95
        in_title_band = _intersection_ratio(frame, title_area) >= 0.20
        in_business_band = _body_business_band_overlap(
            frame,
            header_bottom=header_bottom,
            content_area=content_area,
            height=height,
        )
        inherited_structure = child.get("data-pptx-layer") in {"master", "layout"} or child.get(
            "data-pptx-shape-scope"
        ) in {"master", "layout"}
        if (
            not inherited_structure
            and not is_background
            and (in_title_band or in_business_band)
        ):
            root.remove(child)
    return root


def _derived_layout_key(source_key: object, role: str) -> str:
    suffix = f"-frame-{role}"
    base = re.sub(r"[^A-Za-z0-9._-]+", "-", str(source_key)).strip("-.") or "layout"
    return f"{base[:64 - len(suffix)]}{suffix}"


def _selected_native(native: dict[str, Any], roles: dict[str, int | None]) -> dict[str, object]:
    slide_by_index = {
        int(item["index"]): item
        for item in native.get("slides", [])
        if isinstance(item, dict) and isinstance(item.get("index"), int)
    }
    selected = [slide_by_index[index] for index in roles.values() if index is not None]
    layout_by_key = {
        str(item["key"]): item
        for item in native.get("layouts", []) if isinstance(item, dict)
    }
    master_keys = {str(item["masterKey"]) for item in selected}
    derived_layouts: list[dict[str, Any]] = []
    derived_slides: list[dict[str, Any]] = []
    role_rows: dict[str, object] = {}
    for role, index in roles.items():
        if index is None:
            role_rows[role] = None
            continue
        source_slide = slide_by_index[index]
        source_layout = layout_by_key[str(source_slide["layoutKey"])]
        derived_key = _derived_layout_key(source_layout["key"], role)
        derived_layout = copy.deepcopy(source_layout)
        derived_layout["key"] = derived_key
        derived_layout["name"] = f"{source_layout.get('name') or source_layout['key']} · {role}"
        derived_layout["usedBySlides"] = [index]
        derived_layouts.append(derived_layout)
        derived_slide = copy.deepcopy(source_slide)
        derived_slide["layoutKey"] = derived_key
        derived_slide["pageType"] = role
        derived_slides.append(derived_slide)
        role_rows[role] = {
            "sourceSlide": index,
            "masterKey": source_slide["masterKey"],
            "layoutKey": derived_key,
            "sourceLayoutKey": source_layout["key"],
        }
    selected_masters = [
        copy.deepcopy(item)
        for item in native.get("masters", [])
        if isinstance(item, dict) and str(item.get("key")) in master_keys
    ]
    for master in selected_masters:
        master["layoutKeys"] = [
            item["key"]
            for item in derived_layouts
            if item.get("masterKey") == master.get("key")
        ]
    return {
        "schema": native.get("schema", NATIVE_SCHEMA),
        "source": native.get("source"),
        "slideSize": native.get("slideSize"),
        "strategy": {
            "preservationEligible": True,
            "reusableStructureDetected": True,
            "recommendedMode": "template",
            "recommendationScope": "compiled-frame-pack",
            "templateOutputMode": "template",
            "downstreamTemplateAdherence": "structured-adaptive",
            "hasMultipleMasters": len(selected_masters) > 1,
            "reasonCodes": ["bounded-clean-derived-layouts"],
        },
        "masters": selected_masters,
        "layouts": derived_layouts,
        "slides": derived_slides,
        "roles": role_rows,
    }


def _effective_font_contract(
    source: Path,
    manifest: dict[str, Any],
    roles: dict[str, int | None],
) -> dict[str, object] | None:
    """Resolve title/body faces from the selected Slide/Layout before Theme defaults."""
    slides = {
        int(item["index"]): item
        for item in manifest.get("slides", [])
        if isinstance(item, dict) and isinstance(item.get("index"), int)
    }
    authority_role = next(
        (role for role in ("body", "section", "toc", "cover", "ending") if roles.get(role)),
        None,
    )
    if authority_role is None:
        return None
    source_slide = int(roles[authority_role])
    slide = slides.get(source_slide)
    if slide is None:
        return None
    parts = (slide.get("slidePath"), slide.get("layoutPath"))
    drawing_ns = "http://schemas.openxmlformats.org/drawingml/2006/main"
    presentation_ns = "http://schemas.openxmlformats.org/presentationml/2006/main"
    counts = {
        role: {slot: Counter() for slot in ("latin", "ea", "cs")}
        for role in ("major", "minor")
    }
    try:
        import zipfile

        with zipfile.ZipFile(source) as archive:
            for raw_part in parts:
                if not isinstance(raw_part, str) or raw_part not in archive.namelist():
                    continue
                root = ET.fromstring(archive.read(raw_part))
                for shape in root.iter(f"{{{presentation_ns}}}sp"):
                    placeholder = shape.find(f".//{{{presentation_ns}}}ph")
                    font_role = (
                        "major"
                        if placeholder is not None
                        and placeholder.get("type") in {"title", "ctrTitle"}
                        else "minor"
                    )
                    for slot, counter in counts[font_role].items():
                        for node in shape.iter(f"{{{drawing_ns}}}{slot}"):
                            face = (node.get("typeface") or "").strip()
                            if face and not face.startswith("+"):
                                counter[face] += 1
    except (OSError, zipfile.BadZipFile, ET.ParseError):
        return None

    theme = manifest.get("theme") if isinstance(manifest.get("theme"), dict) else {}
    theme_fonts = theme.get("fonts") if isinstance(theme.get("fonts"), dict) else {}

    def dominant(role: str, slot: str) -> str:
        counter = counts[role][slot]
        return counter.most_common(1)[0][0] if counter else ""

    def theme_face(role: str, slot: str) -> str:
        prefix = "major" if role == "major" else "minor"
        keys = {
            "latin": (f"{prefix}Latin",),
            "ea": (f"{prefix}EastAsia", f"{prefix}ScriptHans"),
            "cs": (f"{prefix}ComplexScript",),
        }[slot]
        return next(
            (
                str(theme_fonts.get(key, "")).strip()
                for key in keys
                if str(theme_fonts.get(key, "")).strip()
            ),
            "",
        )

    def role_face(role: str) -> dict[str, str]:
        other = "minor" if role == "major" else "major"
        latin = dominant(role, "latin") or theme_face(role, "latin") or dominant(other, "latin")
        east_asian = dominant(role, "ea") or theme_face(role, "ea") or dominant(other, "ea")
        complex_script = dominant(role, "cs") or theme_face(role, "cs") or latin
        return {"latin": latin, "east_asian": east_asian, "cs": complex_script}

    major = role_face("major")
    minor = role_face("minor")
    if not all((major["latin"], major["east_asian"], minor["latin"], minor["east_asian"])):
        return None
    return {
        "authority": "selected-slide-layout-role-fonts",
        "role": authority_role,
        "source_slide": source_slide,
        "major": major,
        "minor": minor,
    }


def _brand_profile(
    manifest: dict[str, Any],
    font_contract: dict[str, object] | None = None,
) -> dict[str, object]:
    theme = manifest.get("theme") if isinstance(manifest.get("theme"), dict) else {}
    colors = theme.get("colors") if isinstance(theme.get("colors"), dict) else {}
    background = colors.get("lt1") or colors.get("dk1") or "#FFFFFF"
    try:
        rgb = tuple(int(str(background).lstrip("#")[offset:offset + 2], 16) for offset in (0, 2, 4))
        mode = "light" if sum(rgb) / 3 >= 128 else "dark"
    except (TypeError, ValueError):
        mode = "light"
    profile = {
        "schema": BRAND_SCHEMA,
        "surface_mode": mode,
        "theme": theme,
    }
    if font_contract is not None:
        profile["font_contract"] = font_contract
    return profile


def _referenced_assets(root: ET.Element, conversion_root: Path) -> dict[str, Path]:
    """Collect and normalize converter-local assets for a Frame Pack root."""
    assets: dict[str, Path] = {}
    for element in root.iter():
        for attribute, raw in list(element.attrib.items()):
            if attribute.rsplit("}", 1)[-1] != "href":
                continue
            href = unescape(raw)
            parsed = urlsplit(href)
            if parsed.scheme or parsed.netloc:
                continue
            relative = PurePosixPath(unquote(parsed.path))
            parts = tuple(part for part in relative.parts if part not in {".", ""})
            if len(parts) == 3 and parts[:2] == ("..", "assets"):
                name = parts[2]
            elif len(parts) == 2 and parts[0] == "assets":
                name = parts[1]
            else:
                raise ValueError(f"frame SVG uses unsupported local asset path: {href}")
            if name in {".", ".."} or "/" in name or "\\" in name:
                raise ValueError(f"frame SVG uses unsafe asset basename: {href}")
            source = conversion_root / "assets" / name
            if not source.is_file() or source.is_symlink():
                raise FileNotFoundError(f"frame asset is missing: {source}")
            previous = assets.get(name)
            if previous is not None and _sha256(previous) != _sha256(source):
                raise ValueError(f"frame asset basename collision: {name}")
            assets[name] = source
            rewritten = f"../assets/{name}"
            if parsed.query:
                rewritten += f"?{parsed.query}"
            if parsed.fragment:
                rewritten += f"#{parsed.fragment}"
            element.set(attribute, rewritten)
    return assets


def _publish_output(staged: Path, output: Path) -> None:
    if output.exists():
        if not output.is_dir() or any(output.iterdir()):
            raise ValueError(f"Frame Pack output must be absent or empty: {output}")
        output.rmdir()
    staged.replace(output)


def compile_pack(
    source: Path,
    inventory_root: Path,
    selection_path: Path,
    output: Path,
    *,
    role_selection_ms: int = 0,
) -> dict[str, object]:
    """Validate role page numbers and compile one portable clean Frame Pack."""
    source = source.resolve()
    inventory_root = inventory_root.resolve()
    selection_path = selection_path.resolve()
    output = output.resolve()
    inventory_payload = _read_object(inventory_root / INVENTORY_NAME)
    manifest_path = inventory_root / SOURCE_MANIFEST_NAME
    native_path = inventory_root / SOURCE_NATIVE_NAME
    manifest = _read_object(manifest_path)
    native = _read_object(native_path)
    if inventory_payload.get("schema") != INVENTORY_SCHEMA:
        raise ValueError("inventory schema is invalid")
    expected_source = inventory_payload.get("source_pptx")
    if not isinstance(expected_source, dict) or expected_source.get("sha256") != _sha256(source):
        raise ValueError("inventory is stale for the source PPTX")
    fingerprints = inventory_payload.get("source_fingerprints")
    if not isinstance(fingerprints, dict) or (
        fingerprints.get("manifest_sha256") != _sha256(manifest_path)
        or fingerprints.get("native_structure_sha256") != _sha256(native_path)
    ):
        raise ValueError("inventory source facts have changed")
    selection = _read_object(selection_path)
    slide_count = int(inventory_payload.get("slide_count") or 0)
    issues = _selection_issues(selection, slide_count)
    if issues:
        raise ValueError("invalid role selection: " + " | ".join(issues))
    roles = {
        role: selection["roles"][role]
        for role in ROLE_NAMES
    }
    selected_indices = tuple(sorted(index for index in roles.values() if index is not None))
    started = time.monotonic()
    output.parent.mkdir(parents=True, exist_ok=True)
    staging_root = Path(tempfile.mkdtemp(prefix=f".{output.name}.compile-", dir=output.parent))
    staged = staging_root / "pack"
    conversion = staging_root / "conversion"
    staged.mkdir()
    try:
        result = convert_pptx_to_svg(
            source,
            conversion,
            ConvertOptions(
                media_subdir="assets",
                inheritance_mode="layered",
                asset_name_map=manifest.get("assets", {}).get("assetMap", {}),
                selected_slide_indices=selected_indices,
            ),
        )
        native_selected = _selected_native(native, roles)
        font_contract = _effective_font_contract(source, manifest, roles)
        if font_contract is not None:
            native_selected["fontContract"] = font_contract
        native_dir = staged / "native"
        profile_dir = staged / "profile"
        frames_dir = staged / "frames"
        native_dir.mkdir()
        profile_dir.mkdir()
        frames_dir.mkdir()
        _write_json(
            profile_dir / "brand_profile.json",
            _brand_profile(manifest, font_contract),
        )

        native_slides = {
            int(item["index"]): item
            for item in native_selected.get("slides", [])
            if isinstance(item, dict) and isinstance(item.get("index"), int)
        }
        native_masters = {
            str(item["key"]): copy.deepcopy(item)
            for item in native_selected.get("masters", []) if isinstance(item, dict)
        }
        native_layouts = {
            str(item["key"]): copy.deepcopy(item)
            for item in native_selected.get("layouts", []) if isinstance(item, dict)
        }
        manifest_masters = {
            str(item.get("path")): item
            for item in manifest.get("masters", []) if isinstance(item, dict)
        }
        for item in native_masters.values():
            source_row = manifest_masters.get(str(item.get("packagePart"))) or {}
            item["placeholders"] = source_row.get("placeholders", [])
        master_artifacts = {item.part_path: item for item in result.masters}
        layout_artifacts = {item.part_path: item for item in result.layouts}
        slide_artifacts = {item.index: item for item in result.slides}
        manifest_slides = {
            int(item["index"]): item
            for item in manifest.get("slides", [])
            if isinstance(item, dict) and isinstance(item.get("index"), int)
        }
        frame_rows: dict[str, object] = {}
        packaged_assets: dict[str, Path] = {}
        width = int(manifest["slideSize"]["width_px"])
        height = int(manifest["slideSize"]["height_px"])
        for role in ROLE_NAMES:
            index = roles[role]
            if index is None:
                frame_rows[role] = None
                continue
            slide = native_slides[index]
            master = native_masters[str(slide["masterKey"])]
            layout = native_layouts[str(slide["layoutKey"])]
            master_artifact = master_artifacts[str(master["packagePart"])]
            layout_artifact = layout_artifacts[str(layout["packagePart"])]
            master_root = ET.fromstring(master_artifact.svg)
            layout_root = ET.fromstring(layout_artifact.svg)
            title_area, content_area = _safe_areas(
                role,
                manifest_slides[index],
                layout,
                manifest_masters.get(str(master["packagePart"])) or {},
                width,
                height,
            )
            header_bottom = (
                round(
                    _derive_header_bottom(
                        title_area,
                        content_area,
                        layout_root,
                        master_root,
                        width,
                        height,
                    ),
                    3,
                )
                if role == "body"
                else None
            )
            if role == "body" and content_area is not None:
                content_area = _rebase_body_content_area(
                    content_area,
                    header_bottom=float(header_bottom),
                    width=width,
                    height=height,
                )
            for inherited_root in (master_root, layout_root):
                _mark_static_brand_labels(
                    inherited_root,
                    role=role,
                    title_area=title_area,
                    content_area=content_area,
                    header_bottom=header_bottom if header_bottom is not None else 0.0,
                    width=width,
                    height=height,
                )
                # Master and Layout XML can carry business text as well as
                # reusable brand chrome. Preserve only the narrow, explicitly
                # classified brand lockups and remove every encoded text body.
                _strip_text(inherited_root, preserve_static_brand=True)
            slide_root = _clean_slide_local(
                ET.fromstring(slide_artifacts[index].svg),
                role=role,
                title_area=title_area,
                content_area=content_area,
                header_bottom=header_bottom if header_bottom is not None else 0.0,
                width=width,
                height=height,
            )
            if role == "body":
                cleanliness_issues = _slide_local_cleanliness_issues(
                    slide_root,
                    header_bottom=float(header_bottom),
                    content_area=content_area,
                    width=width,
                    height=height,
                )
                if cleanliness_issues:
                    raise ValueError(
                        "body frame retained Slide-local objects below header_bottom: "
                        + ", ".join(cleanliness_issues)
                    )
            _promote_slide_shell_to_layout(slide_root)
            MIRROR._namespace_ids(master_root, f"m-{master['key']}-")
            MIRROR._namespace_ids(layout_root, f"l-{layout['key']}-")
            MIRROR._namespace_ids(slide_root, f"s-{index:03d}-")
            slide_root = _flatten_promoted_slide_shell(
                slide_root,
                f"{layout['key']}-frame-{role}",
            )
            slide["placeholders"] = []
            layout["placeholders"] = []
            clean_slide_contract = dict(slide)
            clean_slide_contract["placeholders"] = []
            frame_root = MIRROR._compose_template(
                native=native_selected,
                master=master,
                layout=layout,
                master_root=master_root,
                layout_root=layout_root,
                slide=clean_slide_contract,
                slide_root=slide_root,
                slot_plans=[],
            )
            _strip_text(frame_root, preserve_static_brand=True)
            _sanitize_structural_atoms(frame_root)
            frame_root.set("data-catalyst-frame-clean", "true")
            frame_root.set("data-catalyst-frame-role", role)
            frame_root.set("data-catalyst-title-safe-area", area_attribute(title_area))
            if content_area is not None:
                frame_root.set(
                    "data-catalyst-content-safe-area",
                    area_attribute(content_area),
                )
            else:
                frame_root.attrib.pop("data-catalyst-content-safe-area", None)
            if header_bottom is not None:
                frame_root.set(
                    "data-catalyst-header-bottom",
                    str(round(header_bottom, 3)).rstrip("0").rstrip("."),
                )
            else:
                frame_root.attrib.pop("data-catalyst-header-bottom", None)
            for element in frame_root.iter():
                if element.get("data-pptx-layer") == "slide":
                    element.set("data-pptx-layer", "layout")
                if element.get("data-pptx-shape-scope") == "slide":
                    element.set("data-pptx-shape-scope", "layout")
            assets = _referenced_assets(frame_root, conversion)
            layout["backgroundAsset"] = None
            layout["imageAssets"] = sorted(assets)
            layout["shapeImageAssets"] = sorted(assets)
            layout["drawableShapeCount"] = sum(
                1
                for element in list(frame_root)
                if _local_tag(element) not in {"defs", "style", "title", "desc", "metadata"}
                and element.get("data-pptx-layer") == "layout"
            )
            for name, path in assets.items():
                previous = packaged_assets.get(name)
                if previous is not None and _sha256(previous) != _sha256(path):
                    raise ValueError(f"frame asset basename collision: {name}")
                packaged_assets[name] = path
            frame_path = frames_dir / f"{role}.svg"
            frame_path.write_bytes(MIRROR._serialize_svg(frame_root))
            frame_rows[role] = {
                "source_slide": index,
                "master_key": master["key"],
                "layout_key": layout["key"],
                "prototype": f"frames/{role}.svg",
                "title_safe_area": title_area,
                "content_safe_area": content_area,
                "header_bottom": header_bottom,
                "protected_asset_sha256": sorted({_sha256(path) for path in assets.values()}),
            }
        if packaged_assets:
            asset_dir = staged / "assets"
            asset_dir.mkdir()
            for name, source_asset in sorted(packaged_assets.items()):
                shutil.copy2(source_asset, asset_dir / name)
        _write_json(native_dir / "native_structure.json", native_selected)

        files = [
            {
                "path": path.relative_to(staged).as_posix(),
                "sha256": _sha256(path),
                "size_bytes": path.stat().st_size,
            }
            for path in sorted(item for item in staged.rglob("*") if item.is_file())
        ]
        elapsed = round((time.monotonic() - started) * 1000)
        inventory_timing = inventory_payload.get("timings_ms")
        inventory_ms = (
            int(inventory_timing.get("inventory", 0))
            if isinstance(inventory_timing, dict)
            else 0
        )
        pack = {
            "schema": SCHEMA,
            "compiler_version": COMPILER_VERSION,
            "source_pptx": {
                "sha256": _sha256(source),
                "size_bytes": source.stat().st_size,
            },
            "slide_size": {"width_px": width, "height_px": height},
            "roles": frame_rows,
            "native_structure": "native/native_structure.json",
            "brand_profile": "profile/brand_profile.json",
            "files": files,
            "timings_ms": {
                "inventory": inventory_ms,
                "role_selection": role_selection_ms,
                "compile": elapsed,
            },
        }
        _write_json(staged / MANIFEST_NAME, pack)
        validation_issues = validate_pack(staged)
        if validation_issues:
            raise ValueError("compiled Frame Pack is invalid: " + " | ".join(validation_issues))
        _publish_output(staged, output)
        return {
            "schema": "catalyst.ppt-template-frame-compile-report.v1",
            "status": "compiled",
            "frame_pack": str(output),
            "roles": roles,
            "frame_count": len(selected_indices),
            "source_slide_count": slide_count,
            "timings_ms": pack["timings_ms"],
        }
    finally:
        shutil.rmtree(staging_root, ignore_errors=True)


def auto_compile(source: Path, inventory_root: Path, output: Path) -> dict[str, object]:
    """Inventory, select indexed roles, and compile a Frame Pack in one command."""
    inventory(source, inventory_root)
    payload = _read_object(inventory_root.resolve() / INVENTORY_NAME)
    started = time.monotonic()
    selection = select_roles(payload)
    role_selection_ms = round((time.monotonic() - started) * 1000)
    selection_path = inventory_root.resolve() / SELECTION_NAME
    _write_json(selection_path, selection)
    report = compile_pack(
        source,
        inventory_root,
        selection_path,
        output,
        role_selection_ms=role_selection_ms,
    )
    report["selection"] = str(selection_path)
    return report


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Compile a reusable Catalyst PPT Frame Pack.")
    subparsers = parser.add_subparsers(dest="action", required=True)
    inventory_parser = subparsers.add_parser("inventory")
    inventory_parser.add_argument("source", type=Path)
    inventory_parser.add_argument("-o", "--output", type=Path, required=True)
    compile_parser = subparsers.add_parser("compile")
    compile_parser.add_argument("source", type=Path)
    compile_parser.add_argument("--inventory", type=Path, required=True)
    compile_parser.add_argument("--selection", type=Path, required=True)
    compile_parser.add_argument("-o", "--output", type=Path, required=True)
    auto_parser = subparsers.add_parser("auto")
    auto_parser.add_argument("source", type=Path)
    auto_parser.add_argument("--inventory", type=Path, required=True)
    auto_parser.add_argument("-o", "--output", type=Path, required=True)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        preflight_ooxml(args.source, require_powerpoint=True)
        if args.action == "inventory":
            result = inventory(args.source, args.output)
        elif args.action == "auto":
            result = auto_compile(args.source, args.inventory, args.output)
        else:
            result = compile_pack(args.source, args.inventory, args.selection, args.output)
    except (OSError, ValueError, KeyError, json.JSONDecodeError, ET.ParseError) as exc:
        result = {
            "schema": "catalyst.ppt-template-frame-compile-report.v1",
            "status": "failed",
            "issues": [str(exc)],
        }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["status"] in {"awaiting-role-selection", "compiled"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
