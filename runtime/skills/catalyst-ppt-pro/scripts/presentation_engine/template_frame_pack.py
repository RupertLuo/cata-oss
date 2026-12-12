#!/usr/bin/env python3
"""Validate one portable reusable customer-template Frame Pack.

Boundary: deterministic PPT template-package validation. This module validates paths, hashes,
geometry, role bounds, and clean SVG identity; it does not select semantic roles, author slide
content, access Catalyst product state, or invoke a model/runtime.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import re
import stat
import sys
from typing import Any
from xml.etree import ElementTree as ET


SCHEMA = "catalyst.ppt-template-frame-pack.v1"
MANIFEST_NAME = "frame-pack.json"
ROLE_NAMES = ("cover", "body", "toc", "section", "ending")
REQUIRED_ROLES = ("cover", "body")
SHA256 = re.compile(r"^[0-9a-f]{64}$")
SVG_NAMESPACE = "http://www.w3.org/2000/svg"
ROOT_FIELDS = {
    "schema",
    "compiler_version",
    "source_pptx",
    "slide_size",
    "roles",
    "native_structure",
    "brand_profile",
    "files",
    "timings_ms",
}
FRAME_FIELDS = {
    "source_slide",
    "master_key",
    "layout_key",
    "prototype",
    "title_safe_area",
    "content_safe_area",
    "header_bottom",
    "protected_asset_sha256",
}
AREA_FIELDS = {"x", "y", "width", "height"}


def _compact_number(value: float | int) -> str:
    number = float(value)
    return str(int(number)) if number.is_integer() else f"{number:.3f}".rstrip("0").rstrip(".")


def area_attribute(area: dict[str, float | int]) -> str:
    """Encode one safe area as a stable SVG-root attribute."""
    return ",".join(_compact_number(area[field]) for field in ("x", "y", "width", "height"))


def parse_area_attribute(value: str | None) -> dict[str, float] | None:
    """Decode a safe-area SVG attribute without accepting partial geometry."""
    if value is None:
        return None
    try:
        values = [float(item.strip()) for item in value.split(",")]
    except ValueError:
        return None
    if len(values) != 4 or values[0] < 0 or values[1] < 0 or values[2] <= 0 or values[3] <= 0:
        return None
    return dict(zip(("x", "y", "width", "height"), values, strict=True))


def frame_geometry_from_svg(path: Path) -> dict[str, object]:
    """Read the compiler-owned safe geometry carried by a frame root."""
    root = ET.parse(path).getroot()
    title = parse_area_attribute(root.get("data-catalyst-title-safe-area"))
    content = parse_area_attribute(root.get("data-catalyst-content-safe-area"))
    raw_header = root.get("data-catalyst-header-bottom")
    try:
        header = float(raw_header) if raw_header is not None else None
    except ValueError:
        header = None
    attributes = {
        key: value
        for key, value in {
            "data-catalyst-title-safe-area": root.get("data-catalyst-title-safe-area"),
            "data-catalyst-content-safe-area": root.get("data-catalyst-content-safe-area"),
            "data-catalyst-header-bottom": root.get("data-catalyst-header-bottom"),
        }.items()
        if value is not None
    }
    return {
        "frame_role": root.get("data-catalyst-frame-role"),
        "title_safe_area": title,
        "content_safe_area": content,
        "header_bottom": header,
        "root_attributes": attributes,
    }


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _object(value: object, label: str, issues: list[str]) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        issues.append(f"{label}: must be an object")
        return None
    return value


def _exact_fields(
    value: dict[str, Any], allowed: set[str], required: set[str], label: str, issues: list[str]
) -> None:
    for field in sorted(set(value) - allowed):
        issues.append(f"{label}.{field}: unexpected field")
    for field in sorted(required - set(value)):
        issues.append(f"{label}.{field}: required field is missing")


def _nonempty(value: object) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _portable_path(value: object, label: str, issues: list[str]) -> PurePosixPath | None:
    if not _nonempty(value):
        issues.append(f"{label}: requires a non-empty relative path")
        return None
    text = str(value)
    candidate = PurePosixPath(text)
    if (
        "\\" in text
        or candidate.is_absolute()
        or text != candidate.as_posix()
        or any(part in {"", ".", ".."} for part in candidate.parts)
    ):
        issues.append(f"{label}: must be a normalized forward-slash relative path")
        return None
    return candidate


def _area(
    value: object,
    label: str,
    slide_width: int | None,
    slide_height: int | None,
    issues: list[str],
) -> dict[str, int] | None:
    if value is None:
        return None
    area = _object(value, label, issues)
    if area is None:
        return None
    _exact_fields(area, AREA_FIELDS, AREA_FIELDS, label, issues)
    if any(not isinstance(area.get(field), int) for field in AREA_FIELDS):
        issues.append(f"{label}: x, y, width, and height must be integers")
        return None
    x, y = int(area["x"]), int(area["y"])
    width, height = int(area["width"]), int(area["height"])
    if x < 0 or y < 0 or width <= 0 or height <= 0:
        issues.append(f"{label}: geometry must be positive and start inside the slide")
    if slide_width is not None and x + width > slide_width:
        issues.append(f"{label}: exceeds slide width")
    if slide_height is not None and y + height > slide_height:
        issues.append(f"{label}: exceeds slide height")
    return {"x": x, "y": y, "width": width, "height": height}


def _validate_svg(
    root: Path,
    relative: PurePosixPath,
    role: str,
    frame: dict[str, Any],
    issues: list[str],
) -> None:
    path = root.joinpath(*relative.parts)
    try:
        node = ET.parse(path).getroot()
    except (OSError, ET.ParseError) as exc:
        issues.append(f"roles.{role}.prototype: invalid SVG ({exc})")
        return
    if node.tag not in {"svg", f"{{{SVG_NAMESPACE}}}svg"}:
        issues.append(f"roles.{role}.prototype: root element must be svg")
    expected = {
        "data-catalyst-frame-clean": "true",
        "data-catalyst-frame-role": role,
        "data-pptx-master": frame.get("master_key"),
        "data-pptx-layout": frame.get("layout_key"),
    }
    for attribute, value in expected.items():
        if node.get(attribute) != value:
            issues.append(
                f"roles.{role}.prototype: {attribute} must equal {json.dumps(value)}"
            )
    geometry = frame_geometry_from_svg(path)
    for field, attribute in (
        ("title_safe_area", "data-catalyst-title-safe-area"),
        ("content_safe_area", "data-catalyst-content-safe-area"),
    ):
        expected_area = frame.get(field)
        actual_area = geometry[field]
        normalized_expected = (
            {key: float(value) for key, value in expected_area.items()}
            if isinstance(expected_area, dict)
            else None
        )
        if actual_area != normalized_expected:
            issues.append(
                f"roles.{role}.prototype: {attribute} must match roles.{role}.{field}"
            )
    expected_header = frame.get("header_bottom")
    actual_header = geometry["header_bottom"]
    if (
        (expected_header is None) != (actual_header is None)
        or expected_header is not None
        and actual_header is not None
        and abs(float(expected_header) - actual_header) > 0.001
    ):
        issues.append(
            f"roles.{role}.prototype: data-catalyst-header-bottom must match "
            f"roles.{role}.header_bottom"
        )
    if any(
        child.get("data-pptx-layer") == "slide"
        or child.get("data-pptx-shape-scope") == "slide"
        for child in node.iter()
    ):
        issues.append(
            f"roles.{role}.prototype: clean frame must not contain Slide-local layers"
        )
    if any(
        child.tag.rsplit("}", 1)[-1] == "metadata"
        and child.get("data-pptx-part") == "txbody"
        for child in node.iter()
    ):
        issues.append(
            f"roles.{role}.prototype: clean frame must not contain encoded source text"
        )
    if any(child.get("data-pptx-part") is not None for child in node.iter()):
        issues.append(
            f"roles.{role}.prototype: clean frame must not contain internal conversion metadata"
        )
    unapproved_text = False
    invalid_brand_label = False

    def inspect_text(element: ET.Element, inside_brand_label: bool = False) -> None:
        nonlocal unapproved_text, invalid_brand_label
        marker = element.get("data-catalyst-static-brand-label")
        valid_marker = False
        if marker is not None:
            descendants = list(element.iter())
            label_text = " ".join(
                "".join(item.itertext()).strip()
                for item in descendants
                if item.tag.rsplit("}", 1)[-1] == "text"
                and "".join(item.itertext()).strip()
            ).strip()
            scope = element.get("data-pptx-shape-scope") or element.get("data-pptx-layer")
            local_tag = element.tag.rsplit("}", 1)[-1]
            common_valid = (
                marker == "true"
                and scope in {"master", "layout"}
                and 0 < len(label_text) <= 48
                and not any(
                    item.get("data-ph-type") is not None
                    or item.get("data-pptx-placeholder") is not None
                    for item in descendants
                )
            )
            valid_marker = common_valid and (
                (
                    local_tag == "g"
                    and element.get("data-pptx-object") == "group"
                    and any(
                        item.tag.rsplit("}", 1)[-1]
                        in {"circle", "ellipse", "image", "line", "path", "polygon", "polyline", "rect", "use"}
                        for item in descendants
                        if item is not element
                    )
                )
                or local_tag == "text"
            )
            if not valid_marker:
                invalid_brand_label = True
        allowed = inside_brand_label or valid_marker
        if element.tag.rsplit("}", 1)[-1] == "text":
            if bool("".join(element.itertext()).strip()) and not allowed:
                unapproved_text = True
            return
        for child in list(element):
            inspect_text(child, allowed)

    inspect_text(node)
    if invalid_brand_label:
        issues.append(
            f"roles.{role}.prototype: static brand label marker is invalid"
        )
    if unapproved_text:
        issues.append(
            f"roles.{role}.prototype: clean frame must not contain source text"
        )


def validate_pack(root: Path) -> list[str]:
    """Return stable validation issues; an empty list means the pack is valid."""
    root = root.resolve()
    manifest_path = root / MANIFEST_NAME
    try:
        payload = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        return [f"{MANIFEST_NAME}: cannot read manifest ({exc})"]
    issues: list[str] = []
    manifest = _object(payload, "$", issues)
    if manifest is None:
        return issues
    _exact_fields(manifest, ROOT_FIELDS, ROOT_FIELDS, "$", issues)
    if manifest.get("schema") != SCHEMA:
        issues.append(f"$.schema: requires {SCHEMA}")
    if not _nonempty(manifest.get("compiler_version")):
        issues.append("$.compiler_version: requires non-empty text")

    source = _object(manifest.get("source_pptx"), "$.source_pptx", issues)
    if source is not None:
        _exact_fields(source, {"sha256", "size_bytes"}, {"sha256", "size_bytes"}, "$.source_pptx", issues)
        if not isinstance(source.get("sha256"), str) or SHA256.fullmatch(source["sha256"]) is None:
            issues.append("$.source_pptx.sha256: requires lowercase SHA-256")
        if not isinstance(source.get("size_bytes"), int) or source["size_bytes"] <= 0:
            issues.append("$.source_pptx.size_bytes: requires a positive integer")

    slide_size = _object(manifest.get("slide_size"), "$.slide_size", issues)
    slide_width: int | None = None
    slide_height: int | None = None
    if slide_size is not None:
        _exact_fields(slide_size, {"width_px", "height_px"}, {"width_px", "height_px"}, "$.slide_size", issues)
        width = slide_size.get("width_px")
        height = slide_size.get("height_px")
        if not isinstance(width, int) or width <= 0:
            issues.append("$.slide_size.width_px: requires a positive integer")
        else:
            slide_width = width
        if not isinstance(height, int) or height <= 0:
            issues.append("$.slide_size.height_px: requires a positive integer")
        else:
            slide_height = height

    file_rows = manifest.get("files")
    declared: dict[PurePosixPath, dict[str, Any]] = {}
    if not isinstance(file_rows, list) or not file_rows:
        issues.append("$.files: requires one or more file rows")
    else:
        for index, value in enumerate(file_rows):
            label = f"$.files[{index}]"
            row = _object(value, label, issues)
            if row is None:
                continue
            _exact_fields(row, {"path", "sha256", "size_bytes"}, {"path", "sha256", "size_bytes"}, label, issues)
            relative = _portable_path(row.get("path"), f"{label}.path", issues)
            digest = row.get("sha256")
            size = row.get("size_bytes")
            if not isinstance(digest, str) or SHA256.fullmatch(digest) is None:
                issues.append(f"{label}.sha256: requires lowercase SHA-256")
            if not isinstance(size, int) or size <= 0:
                issues.append(f"{label}.size_bytes: requires a positive integer")
            if relative is None:
                continue
            if relative in declared:
                issues.append(f"{label}.path: duplicate declared path")
                continue
            declared[relative] = row
            path = root.joinpath(*relative.parts)
            try:
                metadata = path.lstat()
            except OSError:
                issues.append(f"{label}.path: declared file is missing")
                continue
            if path.is_symlink() or not stat.S_ISREG(metadata.st_mode):
                issues.append(f"{label}.path: must resolve to a regular non-symlink file")
                continue
            if isinstance(size, int) and metadata.st_size != size:
                issues.append(f"{label}.size_bytes: does not match the file")
            if isinstance(digest, str) and SHA256.fullmatch(digest) and _sha256(path) != digest:
                issues.append(f"{label}.sha256: does not match the file")

    roles = _object(manifest.get("roles"), "$.roles", issues)
    used_source_slides: set[int] = set()
    if roles is not None:
        _exact_fields(roles, set(ROLE_NAMES), set(ROLE_NAMES), "$.roles", issues)
        for role in ROLE_NAMES:
            value = roles.get(role)
            if value is None:
                if role in REQUIRED_ROLES:
                    issues.append(f"$.roles.{role}: required frame is missing")
                continue
            label = f"$.roles.{role}"
            frame = _object(value, label, issues)
            if frame is None:
                continue
            _exact_fields(frame, FRAME_FIELDS, FRAME_FIELDS, label, issues)
            source_slide = frame.get("source_slide")
            if not isinstance(source_slide, int) or source_slide <= 0:
                issues.append(f"{label}.source_slide: requires a positive integer")
            elif source_slide in used_source_slides:
                issues.append(f"{label}.source_slide: source slide is assigned to another role")
            else:
                used_source_slides.add(source_slide)
            for key in ("master_key", "layout_key"):
                if not _nonempty(frame.get(key)):
                    issues.append(f"{label}.{key}: requires non-empty text")
            prototype = _portable_path(frame.get("prototype"), f"{label}.prototype", issues)
            if prototype is not None:
                if prototype.suffix.casefold() != ".svg":
                    issues.append(f"{label}.prototype: requires an SVG file")
                if prototype not in declared:
                    issues.append(f"{label}.prototype: file is not declared in $.files")
                elif root.joinpath(*prototype.parts).is_file():
                    _validate_svg(root, prototype, role, frame, issues)
            title_area = _area(frame.get("title_safe_area"), f"{label}.title_safe_area", slide_width, slide_height, issues)
            content_area = _area(frame.get("content_safe_area"), f"{label}.content_safe_area", slide_width, slide_height, issues)
            header_bottom = frame.get("header_bottom")
            if header_bottom is not None and (
                not isinstance(header_bottom, (int, float))
                or isinstance(header_bottom, bool)
            ):
                issues.append(f"{label}.header_bottom: requires a number or null")
                header_bottom = None
            if role == "cover" and title_area is None:
                issues.append(f"{label}.title_safe_area: cover requires a title safe area")
            if role == "body" and (title_area is None or content_area is None):
                issues.append(f"{label}: body requires title and content safe areas")
            if role == "body" and header_bottom is None:
                issues.append(f"{label}.header_bottom: body requires a header boundary")
            elif role == "body" and title_area is not None and content_area is not None:
                title_bottom = title_area["y"] + title_area["height"]
                if not title_bottom <= float(header_bottom) <= content_area["y"]:
                    issues.append(
                        f"{label}.header_bottom: must fall between the title bottom and content top"
                    )
            elif role != "body" and header_bottom is not None:
                issues.append(f"{label}.header_bottom: only body frames declare a header boundary")
            if role not in {"cover", "body"} and title_area is None and content_area is None:
                issues.append(f"{label}: requires at least one safe area")
            assets = frame.get("protected_asset_sha256")
            if not isinstance(assets, list) or any(
                not isinstance(item, str) or SHA256.fullmatch(item) is None for item in assets
            ):
                issues.append(f"{label}.protected_asset_sha256: requires lowercase SHA-256 values")
            elif len(assets) != len(set(assets)):
                issues.append(f"{label}.protected_asset_sha256: duplicate hash")

    for field in ("native_structure", "brand_profile"):
        relative = _portable_path(manifest.get(field), f"$.{field}", issues)
        if relative is not None and relative not in declared:
            issues.append(f"$.{field}: file is not declared in $.files")

    timings = _object(manifest.get("timings_ms"), "$.timings_ms", issues)
    if timings is not None:
        if not timings:
            issues.append("$.timings_ms: requires at least one stage")
        for stage, duration in timings.items():
            if not _nonempty(stage) or not isinstance(duration, int) or duration < 0:
                issues.append(f"$.timings_ms.{stage}: requires a non-negative integer")

    actual_files = {
        path.relative_to(root).as_posix()
        for path in root.rglob("*")
        if path.is_file() and path != manifest_path
    }
    declared_files = {path.as_posix() for path in declared}
    for path in sorted(actual_files - declared_files):
        issues.append(f"$.files: undeclared file {path}")
    return issues


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Validate a Catalyst PPT template Frame Pack.")
    parser.add_argument("root", type=Path, help="Frame Pack root containing frame-pack.json")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    issues = validate_pack(args.root)
    result = {
        "schema": "catalyst.ppt-template-frame-pack-validation.v1",
        "status": "passed" if not issues else "failed",
        "root": str(args.root.resolve()),
        "issues": issues,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if not issues else 1


if __name__ == "__main__":
    raise SystemExit(main())
