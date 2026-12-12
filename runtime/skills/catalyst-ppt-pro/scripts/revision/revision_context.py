#!/usr/bin/env python3
"""Capture and reuse only the visual context declared for a PPT revision.

Boundary: deterministic task-local PPT Pro revision context. It renders
declared source/reference pages and records hash-bound reuse evidence. It does
not choose relevant pages, interpret slide content, or own product state.
"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import posixpath
import shutil
import sys
import time
from typing import Any
import xml.etree.ElementTree as ET
import zipfile


SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts import process_control as PROCESS


SCHEMA = "catalyst.ppt-revision-context.v1"
TOOL_VERSION = "2026-08-10.1"
SOURCE_SUMMARY_SCHEMA = "catalyst.ppt-revision-source-summary.v1"
DRAWING_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
PRESENTATION_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
OFFICE_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
THEME_TOKENS = {
    "+mj-lt": ("major", "latin"),
    "+mj-ea": ("major", "east_asian"),
    "+mj-cs": ("major", "complex_script"),
    "+mn-lt": ("minor", "latin"),
    "+mn-ea": ("minor", "east_asian"),
    "+mn-cs": ("minor", "complex_script"),
}


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_object(path: Path, label: str) -> dict[str, Any]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"invalid {label}: {exc}") from exc
    if not isinstance(payload, dict):
        raise RuntimeError(f"{label} root must be an object")
    return payload


def write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)


def project_file(project: Path, value: object, label: str) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise RuntimeError(f"{label} path is missing")
    raw = Path(value)
    path = raw.resolve() if raw.is_absolute() else (project / raw).resolve()
    try:
        path.relative_to(project)
    except ValueError as exc:
        raise RuntimeError(f"{label} escapes the task project") from exc
    if not path.is_file():
        raise RuntimeError(f"{label} is missing: {path}")
    return path


def positive_pages(value: object, label: str) -> list[int]:
    if not isinstance(value, list) or any(
        not isinstance(item, int) or item < 1 for item in value
    ):
        raise RuntimeError(f"{label} must be an array of positive page numbers")
    if len(value) != len(set(value)):
        raise RuntimeError(f"{label} contains duplicate page numbers")
    return list(value)


def inspect_source(project: Path) -> dict[str, object]:
    """Cache a cheap whole-deck inventory before page scope is known.

    This is intentionally not the page Context capture. It gives the model a
    deterministic slide/text/material roster for manifest scoping without
    rendering every source page or asking it to inspect the PPTX package.
    """
    project = project.resolve()
    manifest = load_object(
        project / "analysis" / "revision_manifest.json",
        "revision manifest",
    )
    source = project_file(project, manifest.get("source"), "revision source")
    source_hash = sha256(source)
    output = project / "analysis" / "revision-context" / "source-summary.json"
    if output.is_file():
        prior = load_object(output, "revision source summary")
        if (
            prior.get("schema") == SOURCE_SUMMARY_SCHEMA
            and prior.get("source_sha256") == source_hash
            and prior.get("tool_version") == TOOL_VERSION
            and isinstance(prior.get("font_contract"), dict)
        ):
            return {"status": "reused", "summary": str(output)}

    try:
        with zipfile.ZipFile(source) as archive:
            slide_names = ordered_slide_parts(archive)
            slides: list[dict[str, object]] = []
            theme_contracts: dict[str, dict[str, object]] = {}
            for page, slide_name in enumerate(slide_names, start=1):
                root = ET.fromstring(archive.read(slide_name))
                texts = [
                    (node.text or "").strip()
                    for node in root.iter(f"{{{DRAWING_NS}}}t")
                    if (node.text or "").strip()
                ]
                rel_name = (
                    slide_name.rsplit("/", 1)[0]
                    + "/_rels/"
                    + slide_name.rsplit("/", 1)[1]
                    + ".rels"
                )
                relationships: list[dict[str, str]] = []
                if rel_name in archive.namelist():
                    rel_root = ET.fromstring(archive.read(rel_name))
                    relationships = [
                        {
                            "type": str(item.get("Type") or "").rsplit("/", 1)[-1],
                            "target": str(item.get("Target") or ""),
                        }
                        for item in rel_root.findall(f"{{{REL_NS}}}Relationship")
                    ]
                font_evidence = slide_font_evidence(archive, slide_name)
                theme_part = str(font_evidence["theme_part"] or "unavailable")
                theme_contracts[theme_part] = font_evidence["theme_contract"]
                slides.append({
                    "page": page,
                    "part": slide_name,
                    "shape_count": sum(1 for node in root.iter() if node.tag.endswith("}sp")),
                    "picture_count": sum(1 for node in root.iter() if node.tag.endswith("}pic")),
                    "text": texts,
                    "relationships": relationships,
                    "theme_part": theme_part,
                    "effective_fonts": font_evidence["runs"],
                })
    except (zipfile.BadZipFile, KeyError, ET.ParseError) as exc:
        raise RuntimeError(f"cannot inspect revision source PPTX: {exc}") from exc

    payload = {
        "schema": SOURCE_SUMMARY_SCHEMA,
        "tool_version": TOOL_VERSION,
        "captured_at_ns": time.time_ns(),
        "source": source.relative_to(project).as_posix(),
        "source_sha256": source_hash,
        "source_page_count": len(slides),
        "font_contract": (
            slides and theme_contracts[str(slides[0]["theme_part"])] or {}
        ),
        "theme_contracts": theme_contracts,
        "slides": slides,
    }
    write_json(output, payload)
    return {"status": "captured", "summary": str(output)}


def resolve_part(base_part: str, target: str) -> str:
    return posixpath.normpath(posixpath.join(posixpath.dirname(base_part), target))


def ordered_slide_parts(archive: zipfile.ZipFile) -> list[str]:
    try:
        presentation = ET.fromstring(archive.read("ppt/presentation.xml"))
        relationships = ET.fromstring(
            archive.read("ppt/_rels/presentation.xml.rels")
        )
    except (KeyError, ET.ParseError) as exc:
        raise RuntimeError(f"PPTX presentation order is unavailable: {exc}") from exc
    targets = {
        str(item.get("Id") or ""): resolve_part(
            "ppt/presentation.xml",
            str(item.get("Target") or ""),
        )
        for item in relationships.findall(f"{{{REL_NS}}}Relationship")
    }
    slide_list = presentation.find(f"{{{PRESENTATION_NS}}}sldIdLst")
    if slide_list is None:
        raise RuntimeError("PPTX presentation has no slide roster")
    ordered = [
        targets.get(str(item.get(f"{{{OFFICE_REL_NS}}}id") or ""))
        for item in slide_list.findall(f"{{{PRESENTATION_NS}}}sldId")
    ]
    if any(not isinstance(part, str) or part not in archive.namelist() for part in ordered):
        raise RuntimeError("PPTX presentation order contains a missing slide part")
    return [str(part) for part in ordered]


def slide_part_for_page(archive: zipfile.ZipFile, page: int) -> str:
    ordered = ordered_slide_parts(archive)
    if not 1 <= page <= len(ordered):
        raise RuntimeError(f"PPTX page {page} is outside the presentation roster")
    return ordered[page - 1]


def relationship_records(
    archive: zipfile.ZipFile,
    part: str,
) -> list[dict[str, str]]:
    rel_name = (
        posixpath.dirname(part)
        + "/_rels/"
        + posixpath.basename(part)
        + ".rels"
    )
    if rel_name not in archive.namelist():
        return []
    try:
        root = ET.fromstring(archive.read(rel_name))
    except ET.ParseError as exc:
        raise RuntimeError(f"invalid slide relationship part {rel_name}: {exc}") from exc
    return [
        {
            "id": str(item.get("Id") or ""),
            "type": str(item.get("Type") or "").rsplit("/", 1)[-1],
            "target": str(item.get("Target") or ""),
            "target_mode": str(item.get("TargetMode") or "Internal"),
            "resolved_target": (
                resolve_part(part, str(item.get("Target") or ""))
                if item.get("TargetMode") != "External"
                else str(item.get("Target") or "")
            ),
        }
        for item in root.findall(f"{{{REL_NS}}}Relationship")
    ]


def related_part(
    archive: zipfile.ZipFile,
    owner: str,
    relationship_role: str,
) -> str | None:
    for relationship in relationship_records(archive, owner):
        if (
            relationship["target_mode"] != "External"
            and relationship["type"] == relationship_role
        ):
            target = relationship["resolved_target"]
            return target if target in archive.namelist() else None
    return None


def theme_part_for_slide(archive: zipfile.ZipFile, slide_part: str) -> str:
    layout = related_part(archive, slide_part, "slideLayout")
    master = related_part(archive, layout, "slideMaster") if layout else None
    theme = related_part(archive, master, "theme") if master else None
    if theme is not None:
        return theme
    candidates = sorted(
        name
        for name in archive.namelist()
        if name.startswith("ppt/theme/theme") and name.endswith(".xml")
    )
    if not candidates:
        raise RuntimeError(f"PPTX slide has no resolvable theme: {slide_part}")
    return candidates[0]


def _font_collection(node: ET.Element | None) -> dict[str, object]:
    if node is None:
        return {
            "latin": "",
            "east_asian": "",
            "complex_script": "",
            "scripts": {},
        }
    direct = {
        "latin": node.find(f"{{{DRAWING_NS}}}latin"),
        "east_asian": node.find(f"{{{DRAWING_NS}}}ea"),
        "complex_script": node.find(f"{{{DRAWING_NS}}}cs"),
    }
    scripts = {
        str(item.get("script") or ""): str(item.get("typeface") or "")
        for item in node.findall(f"{{{DRAWING_NS}}}font")
        if item.get("script") and item.get("typeface")
    }
    return {
        key: str(element.get("typeface") or "") if element is not None else ""
        for key, element in direct.items()
    } | {"scripts": scripts}


def theme_font_contract(
    archive: zipfile.ZipFile,
    slide_part: str,
) -> dict[str, object]:
    theme_part = theme_part_for_slide(archive, slide_part)
    try:
        root = ET.fromstring(archive.read(theme_part))
    except (KeyError, ET.ParseError) as exc:
        raise RuntimeError(f"invalid PPTX theme part {theme_part}: {exc}") from exc
    scheme = root.find(f".//{{{DRAWING_NS}}}fontScheme")
    if scheme is None:
        raise RuntimeError(f"PPTX theme has no font scheme: {theme_part}")
    return {
        "theme_part": theme_part,
        "major": _font_collection(scheme.find(f"{{{DRAWING_NS}}}majorFont")),
        "minor": _font_collection(scheme.find(f"{{{DRAWING_NS}}}minorFont")),
    }


def text_script(text: str) -> tuple[str, str | None]:
    for character in text:
        codepoint = ord(character)
        if 0x4E00 <= codepoint <= 0x9FFF or 0x3400 <= codepoint <= 0x4DBF:
            return "east_asian", "Hans"
        if 0x3040 <= codepoint <= 0x30FF:
            return "east_asian", "Jpan"
        if 0xAC00 <= codepoint <= 0xD7AF:
            return "east_asian", "Hang"
        if 0x0590 <= codepoint <= 0x08FF:
            return "complex_script", None
    return "latin", None


def normalize_font_name(value: str) -> str:
    return " ".join(value.strip().strip("'\"").split()).casefold()


def resolved_theme_font(
    value: str,
    contract: dict[str, object],
    *,
    slot: str,
    script: str | None,
) -> str:
    token = THEME_TOKENS.get(value.casefold())
    if token is None and not value.startswith("+"):
        return value
    family = token[0] if token else "minor"
    token_slot = token[1] if token else slot
    collection = contract.get(family)
    if not isinstance(collection, dict):
        return value
    scripts = collection.get("scripts")
    if script and isinstance(scripts, dict) and isinstance(scripts.get(script), str):
        scripted = str(scripts[script]).strip()
        if scripted:
            return scripted
    resolved = collection.get(token_slot)
    if (not isinstance(resolved, str) or not resolved.strip()) and token_slot != "latin":
        resolved = collection.get("latin")
    return str(resolved or value)


def slide_font_evidence(
    archive: zipfile.ZipFile,
    slide_part: str,
) -> dict[str, object]:
    try:
        contract = theme_font_contract(archive, slide_part)
    except RuntimeError as exc:
        if "no resolvable theme" not in str(exc):
            raise
        contract = {
            "theme_part": None,
            "major": _font_collection(None),
            "minor": _font_collection(None),
        }
    try:
        root = ET.fromstring(archive.read(slide_part))
    except (KeyError, ET.ParseError) as exc:
        raise RuntimeError(f"invalid PPTX slide part {slide_part}: {exc}") from exc
    runs: list[dict[str, object]] = []
    run_index = 0
    for paragraph in root.iter(f"{{{DRAWING_NS}}}p"):
        paragraph_properties = paragraph.find(f"{{{DRAWING_NS}}}pPr")
        default_properties = (
            paragraph_properties.find(f"{{{DRAWING_NS}}}defRPr")
            if paragraph_properties is not None else None
        )
        paragraph_runs = list(paragraph.findall(f"{{{DRAWING_NS}}}r")) + list(
            paragraph.findall(f"{{{DRAWING_NS}}}fld")
        )
        for run in paragraph_runs:
            text_node = run.find(f"{{{DRAWING_NS}}}t")
            text = str(text_node.text or "") if text_node is not None else ""
            if not text:
                continue
            run_index += 1
            slot, script = text_script(text)
            properties = run.find(f"{{{DRAWING_NS}}}rPr")
            font_tag = {
                "latin": "latin",
                "east_asian": "ea",
                "complex_script": "cs",
            }[slot]
            explicit_node = (
                properties.find(f"{{{DRAWING_NS}}}{font_tag}")
                if properties is not None else None
            )
            source = "run-explicit"
            if explicit_node is None and default_properties is not None:
                explicit_node = default_properties.find(f"{{{DRAWING_NS}}}{font_tag}")
                source = "paragraph-default"
            explicit = (
                str(explicit_node.get("typeface") or "")
                if explicit_node is not None else ""
            )
            effective = resolved_theme_font(
                explicit or "+mn-" + {
                    "latin": "lt",
                    "east_asian": "ea",
                    "complex_script": "cs",
                }[slot],
                contract,
                slot=slot,
                script=script,
            )
            runs.append({
                "run": run_index,
                "text": text,
                "slot": slot,
                "script": script,
                "explicit": explicit or None,
                "effective": effective,
                "source": source if explicit else "theme-inherited",
            })
    return {
        "slide_part": slide_part,
        "theme_part": contract["theme_part"],
        "theme_contract": {
            "major": contract["major"],
            "minor": contract["minor"],
        },
        "runs": runs,
    }


def source_font_expectation(
    archive: zipfile.ZipFile,
    source_page: int,
) -> dict[str, object]:
    slide_part = slide_part_for_page(archive, source_page)
    evidence = slide_font_evidence(archive, slide_part)
    allowed: dict[str, set[str]] = {
        "latin": set(),
        "east_asian": set(),
        "complex_script": set(),
    }
    contract = evidence["theme_contract"]
    assert isinstance(contract, dict)
    for family in ("major", "minor"):
        collection = contract.get(family)
        if not isinstance(collection, dict):
            continue
        for slot in allowed:
            value = collection.get(slot)
            if isinstance(value, str) and value.strip():
                allowed[slot].add(normalize_font_name(value))
        scripts = collection.get("scripts")
        if isinstance(scripts, dict):
            for value in scripts.values():
                if isinstance(value, str) and value.strip():
                    allowed["east_asian"].add(normalize_font_name(value))
    for run in evidence["runs"]:
        if not isinstance(run, dict):
            continue
        slot = run.get("slot")
        effective = run.get("effective")
        if slot in allowed and isinstance(effective, str) and effective.strip():
            allowed[str(slot)].add(normalize_font_name(effective))
    if evidence.get("theme_part") is None and not any(allowed.values()):
        raise RuntimeError(f"PPTX slide has no resolvable theme: {slide_part}")
    return {
        "source_page": source_page,
        "source_part": slide_part,
        "theme_part": evidence["theme_part"],
        "theme_contract": contract,
        "source_effective_fonts": evidence["runs"],
        "allowed_fonts": {slot: sorted(values) for slot, values in allowed.items()},
    }


def validate_slide_fonts(
    archive: zipfile.ZipFile,
    slide_part: str,
    expectation: dict[str, object],
) -> dict[str, object]:
    evidence = slide_font_evidence(archive, slide_part)
    allowed = expectation.get("allowed_fonts")
    if not isinstance(allowed, dict):
        raise RuntimeError("revision source font expectation is invalid")
    issues: list[str] = []
    for run in evidence["runs"]:
        if not isinstance(run, dict):
            continue
        slot = str(run.get("slot") or "")
        effective = str(run.get("effective") or "")
        accepted = allowed.get(slot)
        if (
            effective
            and isinstance(accepted, list)
            and accepted
            and normalize_font_name(effective) not in accepted
        ):
            issues.append(
                f"run {run.get('run')} {slot} font {effective!r} is outside source contract "
                f"{accepted}"
            )
    return {
        "status": "passed" if not issues else "failed",
        "slide_part": slide_part,
        "source_page": expectation.get("source_page"),
        "source_part": expectation.get("source_part"),
        "theme_part": evidence["theme_part"],
        "allowed_fonts": allowed,
        "effective_fonts": evidence["runs"],
        "failures": issues,
    }


def extract_page_evidence(
    project: Path,
    item: dict[str, object],
) -> dict[str, object]:
    pptx = item["pptx"]
    output = item["output"]
    page = item["page"]
    assert isinstance(pptx, Path)
    assert isinstance(output, Path)
    assert isinstance(page, int)
    structure_path = output.with_suffix(".structure.json")
    materials_path = output.with_suffix(".materials.json")
    assets_root = output.parent / f"{output.stem}-assets"
    try:
        with zipfile.ZipFile(pptx) as archive:
            slide_part = slide_part_for_page(archive, page)
            slide_bytes = archive.read(slide_part)
            root = ET.fromstring(slide_bytes)
            relationships = relationship_records(archive, slide_part)
            font_evidence = slide_font_evidence(archive, slide_part)
            text = [
                (node.text or "").strip()
                for node in root.iter(f"{{{DRAWING_NS}}}t")
                if (node.text or "").strip()
            ]
            shapes = [
                {
                    "id": str(node.get("id") or ""),
                    "name": str(node.get("name") or ""),
                }
                for node in root.iter()
                if node.tag.endswith("}cNvPr")
            ]
            assets: list[dict[str, object]] = []
            for relationship in relationships:
                target = relationship["resolved_target"]
                if (
                    relationship["target_mode"] == "External"
                    or target not in archive.namelist()
                    or "/media/" not in target
                ):
                    continue
                content = archive.read(target)
                digest = hashlib.sha256(content).hexdigest()
                suffix = Path(target).suffix.lower()
                asset_path = assets_root / f"{digest}{suffix}"
                asset_path.parent.mkdir(parents=True, exist_ok=True)
                if not asset_path.is_file() or sha256(asset_path) != digest:
                    asset_path.write_bytes(content)
                assets.append({
                    "relationship_id": relationship["id"],
                    "relationship_type": relationship["type"],
                    "source_part": target,
                    "path": asset_path.relative_to(project).as_posix(),
                    "sha256": digest,
                })
    except (zipfile.BadZipFile, KeyError, ET.ParseError) as exc:
        raise RuntimeError(f"cannot extract revision page evidence: {exc}") from exc

    write_json(structure_path, {
        "schema": "catalyst.ppt-revision-page-structure.v1",
        "pptx": item["pptx_relative"],
        "pptx_sha256": item["pptx_sha256"],
        "page": page,
        "slide_part": slide_part,
        "slide_sha256": hashlib.sha256(slide_bytes).hexdigest(),
        "shape_count": len(shapes),
        "shapes": shapes,
        "text": text,
        "relationships": relationships,
        "theme_part": font_evidence["theme_part"],
        "theme_font_contract": font_evidence["theme_contract"],
        "effective_fonts": font_evidence["runs"],
    })
    write_json(materials_path, {
        "schema": "catalyst.ppt-revision-page-materials.v1",
        "pptx": item["pptx_relative"],
        "pptx_sha256": item["pptx_sha256"],
        "page": page,
        "assets": assets,
    })
    return {
        "structure_path": structure_path.relative_to(project).as_posix(),
        "structure_sha256": sha256(structure_path),
        "materials_path": materials_path.relative_to(project).as_posix(),
        "materials_sha256": sha256(materials_path),
        "assets": assets,
    }


def context_artifact_paths(project: Path) -> list[Path]:
    receipt = load_object(
        project / "analysis" / "revision-context" / "context.json",
        "revision context receipt",
    )
    paths: list[Path] = []
    renders = receipt.get("renders")
    if not isinstance(renders, list):
        raise RuntimeError("revision context renders must be an array")
    for index, item in enumerate(renders):
        if not isinstance(item, dict):
            raise RuntimeError(f"revision context render {index} is invalid")
        for field in ("path", "structure_path", "materials_path"):
            value = item.get(field)
            if not isinstance(value, str):
                raise RuntimeError(f"revision context render {index}.{field} is missing")
            paths.append(project / value)
        assets = item.get("assets", [])
        if not isinstance(assets, list):
            raise RuntimeError(f"revision context render {index}.assets is invalid")
        for asset in assets:
            if isinstance(asset, dict) and isinstance(asset.get("path"), str):
                paths.append(project / asset["path"])
    return paths


def render_receipt_is_fresh(project: Path, item: object) -> bool:
    if not isinstance(item, dict):
        return False
    for path_field, hash_field in (
        ("path", "sha256"),
        ("structure_path", "structure_sha256"),
        ("materials_path", "materials_sha256"),
    ):
        value = item.get(path_field)
        path = project / value if isinstance(value, str) else None
        if path is None or not path.is_file() or item.get(hash_field) != sha256(path):
            return False
    assets = item.get("assets")
    return isinstance(assets, list) and all(
        isinstance(asset, dict)
        and isinstance(asset.get("path"), str)
        and (project / asset["path"]).is_file()
        and asset.get("sha256") == sha256(project / asset["path"])
        for asset in assets
    )


def source_page_roster(manifest: dict[str, Any]) -> list[int]:
    pages: set[int] = set()
    for field in ("target_slides", "neighbor_slides", "dependent_slides"):
        pages.update(positive_pages(manifest.get(field, []), field))
    insertions = manifest.get("insertions", [])
    if not isinstance(insertions, list):
        raise RuntimeError("insertions must be an array")
    for index, insertion in enumerate(insertions):
        if not isinstance(insertion, dict):
            raise RuntimeError(f"insertions[{index}] must be an object")
        clone_source = insertion.get("clone_source_slide")
        if not isinstance(clone_source, int) or clone_source < 1:
            raise RuntimeError(f"insertions[{index}].clone_source_slide is invalid")
        pages.add(clone_source)
    return sorted(pages)


def render_requests(
    project: Path,
    manifest: dict[str, Any],
) -> tuple[list[dict[str, object]], dict[str, object]]:
    source = project_file(project, manifest.get("source"), "revision source")
    source_pages = source_page_roster(manifest)
    if not source_pages:
        raise RuntimeError("revision context has no declared source pages")
    source_count = manifest.get("source_page_count")
    if isinstance(source_count, int) and any(page > source_count for page in source_pages):
        raise RuntimeError("revision context references a page beyond the source deck")
    requests: list[dict[str, object]] = [
        {
            "role": "source",
            "pptx": source,
            "pptx_relative": source.relative_to(project).as_posix(),
            "pptx_sha256": sha256(source),
            "page": page,
            "output": project / "analysis" / "revision-context" / "source" / f"P{page:02d}.png",
        }
        for page in source_pages
    ]
    references = manifest.get("visual_context_sources", [])
    if not isinstance(references, list):
        raise RuntimeError("visual_context_sources must be an array")
    reference_summary: list[dict[str, object]] = []
    for index, item in enumerate(references, start=1):
        if not isinstance(item, dict):
            raise RuntimeError(f"visual_context_sources[{index - 1}] must be an object")
        pptx = project_file(
            project,
            item.get("pptx"),
            f"visual_context_sources[{index - 1}]",
        )
        pages = positive_pages(
            item.get("pages"),
            f"visual_context_sources[{index - 1}].pages",
        )
        purpose = item.get("purpose")
        if not isinstance(purpose, str) or not purpose.strip():
            raise RuntimeError(
                f"visual_context_sources[{index - 1}].purpose is required"
            )
        pptx_hash = sha256(pptx)
        reference_summary.append({
            "pptx": pptx.relative_to(project).as_posix(),
            "pptx_sha256": pptx_hash,
            "pages": pages,
            "purpose": purpose,
        })
        for page in pages:
            requests.append({
                "role": f"reference-{index:02d}",
                "pptx": pptx,
                "pptx_relative": pptx.relative_to(project).as_posix(),
                "pptx_sha256": pptx_hash,
                "page": page,
                "output": project
                / "analysis"
                / "revision-context"
                / f"reference-{index:02d}"
                / f"P{page:02d}.png",
            })
    return requests, {
        "source_pages": source_pages,
        "visual_context_sources": reference_summary,
    }


def capture(project: Path) -> dict[str, object]:
    project = project.resolve()
    manifest = load_object(
        project / "analysis" / "revision_manifest.json",
        "revision manifest",
    )
    requests, summary = render_requests(project, manifest)
    fingerprint_payload = {
        "tool_version": TOOL_VERSION,
        "requests": [
            {
                "role": item["role"],
                "pptx": item["pptx_relative"],
                "pptx_sha256": item["pptx_sha256"],
                "page": item["page"],
            }
            for item in requests
        ],
    }
    fingerprint = hashlib.sha256(
        json.dumps(fingerprint_payload, sort_keys=True).encode("utf-8")
    ).hexdigest()
    receipt_path = project / "analysis" / "revision-context" / "context.json"
    if receipt_path.is_file():
        prior = load_object(receipt_path, "revision context receipt")
        renders = prior.get("renders")
        if (
            prior.get("schema") == SCHEMA
            and prior.get("fingerprint") == fingerprint
            and isinstance(renders, list)
            and all(render_receipt_is_fresh(project, item) for item in renders)
        ):
            return {
                "status": "reused",
                "receipt": str(receipt_path),
                "render_count": len(renders),
            }
    officecli = shutil.which("officecli")
    if officecli is None:
        raise RuntimeError("qualified officecli runtime is unavailable")
    renders: list[dict[str, object]] = []
    for item in requests:
        output = item["output"]
        assert isinstance(output, Path)
        output.parent.mkdir(parents=True, exist_ok=True)
        PROCESS.run(
            [
                officecli,
                "view",
                str(item["pptx"]),
                "screenshot",
                "--page",
                str(item["page"]),
                "--screenshot-width",
                "1280",
                "--screenshot-height",
                "720",
                "--out",
                str(output),
            ],
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            category="office",
            label="revision-context-render",
            receipt_dir=project / "analysis" / "process-timeouts",
        )
        if not output.is_file() or output.stat().st_size == 0:
            raise RuntimeError(f"officecli did not render revision context page: {output}")
        renders.append({
            "role": item["role"],
            "pptx": item["pptx_relative"],
            "pptx_sha256": item["pptx_sha256"],
            "page": item["page"],
            "path": output.relative_to(project).as_posix(),
            "sha256": sha256(output),
            **extract_page_evidence(project, item),
        })
    payload = {
        "schema": SCHEMA,
        "tool_version": TOOL_VERSION,
        "captured_at_ns": time.time_ns(),
        "fingerprint": fingerprint,
        **summary,
        "renders": renders,
    }
    write_json(receipt_path, payload)
    return {
        "status": "captured",
        "receipt": str(receipt_path),
        "render_count": len(renders),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Capture relevant existing-deck pages once.")
    parser.add_argument("project", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        result = capture(args.project)
    except (OSError, RuntimeError, ValueError, json.JSONDecodeError, subprocess.CalledProcessError) as exc:
        result = {"status": "failed", "failures": [str(exc)]}
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst PPT revision context: {result['status']}")
        for failure in result.get("failures", []):
            print(f"ERROR: {failure}")
    return 0 if result["status"] in {"captured", "reused"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
