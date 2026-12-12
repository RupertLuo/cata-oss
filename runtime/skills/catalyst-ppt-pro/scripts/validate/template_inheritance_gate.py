#!/usr/bin/env python3
"""Validate native Master/Layout inheritance for uploaded PPTX templates.

Boundary: deterministic standalone Skill validation. It checks template plans,
structured SVG declarations, and exported OOXML relationships; it does not
author slides, redesign templates, or mutate Catalyst product state.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import posixpath
import re
from typing import Any
from xml.etree import ElementTree as ET
import zipfile


SCHEMA = "catalyst.template-inheritance-report.v1"
PLAN_SCHEMA = "catalyst.template-inheritance-plan.v1"
STRUCTURED_POLICIES = {"strict", "brand-recompose"}
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
IMAGE_REL_SUFFIX = "/image"


def _load_plan_builder():
    path = Path(__file__).resolve().parents[1] / "plan" / "template_inheritance_plan.py"
    spec = importlib.util.spec_from_file_location(
        "catalyst_template_inheritance_plan_for_gate", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load template inheritance planner: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


PLAN_BUILDER = _load_plan_builder()


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_json(path: Path, failures: list[str], label: str) -> dict[str, Any] | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        failures.append(f"invalid {label}: {path}: {exc}")
        return None
    if not isinstance(value, dict):
        failures.append(f"{label} root must be an object: {path}")
        return None
    return value


def parse_lock(path: Path) -> dict[str, dict[str, str]]:
    sections: dict[str, dict[str, str]] = {}
    current: str | None = None
    for raw in path.read_text(encoding="utf-8").splitlines():
        if raw.startswith("## "):
            current = raw[3:].strip()
            sections.setdefault(current, {})
            continue
        if current is None:
            continue
        match = re.match(r"^-\s+([A-Za-z0-9_.-]+)\s*:\s*(.*?)\s*$", raw)
        if match:
            sections[current][match.group(1)] = match.group(2)
    return sections


def validate_lock(plan: dict[str, Any], lock_path: Path, failures: list[str]) -> None:
    if not lock_path.is_file():
        failures.append(f"missing structured spec lock: {lock_path}")
        return
    lock = parse_lock(lock_path)
    structure = lock.get("pptx_structure", {})
    application = plan.get("application")
    if not isinstance(application, dict):
        failures.append("template inheritance plan has no application contract")
        return
    if structure.get("mode") != "structured":
        failures.append("uploaded PPTX template requires pptx_structure.mode=structured")
    expected_scope = application.get("template_reuse_scope")
    if structure.get("template_reuse_scope") != expected_scope:
        failures.append(
            "spec lock template_reuse_scope does not match native inheritance plan"
        )
    expected_adherence = application.get("exporter_template_adherence")
    if structure.get("template_adherence") != expected_adherence:
        failures.append(
            "spec lock template_adherence does not match native inheritance plan"
        )

    masters = lock.get("pptx_masters", {})
    layouts = lock.get("pptx_layouts", {})
    page_layouts = lock.get("page_pptx_layouts", {})
    prototypes = lock.get("page_layouts", {})
    graph_policy = application.get("template_graph_policy")
    expected_masters = {
        str(item.get("key")): str(item.get("name") or "")
        for item in plan.get("masters", [])
        if isinstance(item, dict) and item.get("key")
    }
    expected_layouts = {
        str(item.get("key")): item
        for item in plan.get("layouts", [])
        if isinstance(item, dict) and item.get("key")
    }
    if graph_policy == "preserve-complete":
        if set(masters) != set(expected_masters):
            failures.append("spec lock does not preserve the complete source Master roster")
        if set(layouts) != set(expected_layouts):
            failures.append("spec lock does not preserve the complete source Layout roster")
    for key, name in expected_masters.items():
        if key in masters and masters[key] != name:
            failures.append(f"Master picker name drift for {key}")
    for key, item in expected_layouts.items():
        if key not in layouts:
            continue
        fields = [part.strip() for part in layouts[key].split("|")]
        if len(fields) != 3:
            failures.append(f"malformed pptx_layouts row for {key}")
            continue
        if fields[0] != str(item.get("master_key") or ""):
            failures.append(f"Layout parent Master drift for {key}")
        if fields[1] != str(item.get("name") or ""):
            failures.append(f"Layout picker name drift for {key}")

    pages = [item for item in plan.get("pages", []) if isinstance(item, dict)]
    expected_page_ids = {str(item.get("page")) for item in pages}
    if set(page_layouts) != expected_page_ids:
        failures.append("page_pptx_layouts must assign every planned page exactly once")
    if set(prototypes) != expected_page_ids:
        failures.append("page_layouts must select one materialized prototype per page")
    for item in pages:
        page = str(item.get("page"))
        if page_layouts.get(page) != item.get("layout_key"):
            failures.append(f"{page} native Layout assignment drift")
        if prototypes.get(page) != item.get("materialized_prototype"):
            failures.append(f"{page} materialized prototype assignment drift")


def rels_part(part: str) -> str:
    parent, name = posixpath.split(part)
    return posixpath.join(parent, "_rels", f"{name}.rels")


def normalize_target(part: str, target: str) -> str:
    return posixpath.normpath(posixpath.join(posixpath.dirname(part), target))


def relationships(package: zipfile.ZipFile, part: str) -> list[dict[str, str]]:
    path = rels_part(part)
    try:
        root = ET.fromstring(package.read(path))
    except KeyError:
        return []
    rows: list[dict[str, str]] = []
    for item in root.findall(f"{{{REL_NS}}}Relationship"):
        target = item.get("Target")
        if not target:
            continue
        rows.append({
            "id": item.get("Id", ""),
            "type": item.get("Type", ""),
            "target": normalize_target(part, target),
        })
    return rows


def related_part(
    package: zipfile.ZipFile,
    part: str,
    relationship_suffix: str,
) -> str | None:
    matches = [
        item["target"]
        for item in relationships(package, part)
        if item["type"].endswith(relationship_suffix)
    ]
    return matches[0] if len(matches) == 1 else None


def c_sld_name(package: zipfile.ZipFile, part: str) -> str:
    try:
        root = ET.fromstring(package.read(part))
    except (KeyError, ET.ParseError):
        return ""
    c_sld = root.find(f"{{{P_NS}}}cSld")
    return c_sld.get("name", "") if c_sld is not None else ""


def visible_shape_count(package: zipfile.ZipFile, part: str) -> int:
    try:
        root = ET.fromstring(package.read(part))
    except (KeyError, ET.ParseError):
        return 0
    tags = {"sp", "pic", "graphicFrame", "cxnSp", "contentPart"}
    return sum(node.tag.rsplit("}", 1)[-1] in tags for node in root.iter())


def media_hashes(package: zipfile.ZipFile, part: str) -> set[str]:
    hashes: set[str] = set()
    try:
        root = ET.fromstring(package.read(part))
    except (KeyError, ET.ParseError):
        return hashes
    used_relationship_ids = {
        value
        for node in root.iter()
        for attribute, value in node.attrib.items()
        if attribute.startswith(f"{{{R_NS}}}") and value
    }
    for item in relationships(package, part):
        if (
            not item["type"].endswith(IMAGE_REL_SUFFIX)
            or item["id"] not in used_relationship_ids
        ):
            continue
        try:
            hashes.add(sha256_bytes(package.read(item["target"])))
        except KeyError:
            continue
    return hashes


def part_number(path: str) -> int:
    match = re.search(r"(\d+)\.xml$", path)
    return int(match.group(1)) if match else 0


def inspect_pptx(path: Path, failures: list[str]) -> dict[str, Any] | None:
    try:
        package = zipfile.ZipFile(path)
    except (OSError, zipfile.BadZipFile) as exc:
        failures.append(f"invalid exported PPTX: {path}: {exc}")
        return None
    with package:
        corrupt = package.testzip()
        if corrupt:
            failures.append(f"corrupt exported PPTX member: {corrupt}")
        names = set(package.namelist())
        master_parts = sorted(
            (
                name for name in names
                if re.fullmatch(r"ppt/slideMasters/slideMaster\d+\.xml", name)
            ),
            key=part_number,
        )
        layout_parts = sorted(
            (
                name for name in names
                if re.fullmatch(r"ppt/slideLayouts/slideLayout\d+\.xml", name)
            ),
            key=part_number,
        )
        slide_parts = sorted(
            (
                name for name in names
                if re.fullmatch(r"ppt/slides/slide\d+\.xml", name)
            ),
            key=part_number,
        )
        masters = {
            part: {
                "name": c_sld_name(package, part),
                "shape_count": visible_shape_count(package, part),
                "theme": related_part(package, part, "/theme"),
                "media_hashes": sorted(media_hashes(package, part)),
            }
            for part in master_parts
        }
        layouts: dict[str, dict[str, Any]] = {}
        for part in layout_parts:
            master_part = related_part(package, part, "/slideMaster")
            layouts[part] = {
                "name": c_sld_name(package, part),
                "master_part": master_part,
                "master_name": masters.get(master_part or "", {}).get("name", ""),
                "shape_count": visible_shape_count(package, part),
                "media_hashes": sorted(media_hashes(package, part)),
            }
        slides: list[dict[str, Any]] = []
        for part in slide_parts:
            layout_part = related_part(package, part, "/slideLayout")
            layout = layouts.get(layout_part or "", {})
            slides.append({
                "part": part,
                "layout_part": layout_part,
                "layout_name": layout.get("name", ""),
                "master_name": layout.get("master_name", ""),
                "media_hashes": sorted(media_hashes(package, part)),
            })
        return {
            "master_count": len(master_parts),
            "layout_count": len(layout_parts),
            "slide_count": len(slide_parts),
            "masters": masters,
            "layouts": layouts,
            "slides": slides,
        }


def validate_export(
    plan: dict[str, Any],
    pptx: Path,
    failures: list[str],
) -> dict[str, Any] | None:
    package = inspect_pptx(pptx, failures)
    if package is None:
        return None
    application = plan.get("application")
    source = plan.get("source")
    if not isinstance(application, dict) or not isinstance(source, dict):
        failures.append("template inheritance plan is missing source/application data")
        return package
    if application.get("template_graph_policy") == "preserve-complete":
        if package["master_count"] != source.get("master_count"):
            failures.append(
                "exported PPTX Master count does not preserve the uploaded template graph"
            )
        if package["layout_count"] != source.get("layout_count"):
            failures.append(
                "exported PPTX Layout count does not preserve the uploaded template graph"
            )

    master_names = {str(item.get("name") or "") for item in plan.get("masters", []) if isinstance(item, dict)}
    output_master_names = {str(item.get("name") or "") for item in package["masters"].values()}
    if application.get("template_graph_policy") == "preserve-complete" and not master_names.issubset(output_master_names):
        failures.append("exported PPTX is missing source Master picker names")

    output_masters_by_name = {
        str(item.get("name") or ""): item
        for item in package["masters"].values()
    }
    for master in plan.get("masters", []):
        if not isinstance(master, dict):
            continue
        name = str(master.get("name") or "")
        output_master = output_masters_by_name.get(name)
        if output_master is None:
            continue
        minimum = master.get("drawable_shape_count", 0)
        if isinstance(minimum, int) and output_master.get("shape_count", 0) < minimum:
            failures.append(
                f"source Master {name!r} lost protected shapes "
                f"({output_master.get('shape_count', 0)} < {minimum})"
            )
        required_hashes = {
            str(item.get("sha256"))
            for item in master.get("assets", [])
            if isinstance(item, dict) and isinstance(item.get("sha256"), str)
        }
        missing_assets = required_hashes - set(output_master.get("media_hashes", []))
        if missing_assets:
            failures.append(
                f"source Master {name!r} lost {len(missing_assets)} protected assets"
            )

    pages = [item for item in plan.get("pages", []) if isinstance(item, dict)]
    if len(package["slides"]) != len(pages):
        failures.append("exported PPTX slide count does not match template inheritance plan")
    output_layout_rows = list(package["layouts"].values())
    for index, page in enumerate(pages):
        if index >= len(package["slides"]):
            break
        slide = package["slides"][index]
        expected_layout_name = str(page.get("layout_name") or "")
        expected_master_name = str(page.get("master_name") or "")
        if slide.get("layout_name") != expected_layout_name:
            failures.append(
                f"{page.get('page')} references {slide.get('layout_name')!r}, "
                f"expected source Layout {expected_layout_name!r}"
            )
        if slide.get("master_name") != expected_master_name:
            failures.append(
                f"{page.get('page')} does not inherit the expected source Master"
            )
        layout_part = slide.get("layout_part")
        output_layout = package["layouts"].get(layout_part or "", {})
        protected = page.get("protected_contract")
        if not isinstance(protected, dict):
            failures.append(f"{page.get('page')} has no protected template contract")
            continue
        minimum = protected.get("minimum_drawable_shapes", 0)
        if isinstance(minimum, int) and output_layout.get("shape_count", 0) < minimum:
            failures.append(
                f"{page.get('page')} inherited Layout lost protected shapes "
                f"({output_layout.get('shape_count', 0)} < {minimum})"
            )
        required_hashes = {
            str(item.get("sha256"))
            for item in protected.get("layout_assets", [])
            if isinstance(item, dict) and isinstance(item.get("sha256"), str)
        }
        output_layout_hashes = set(output_layout.get("media_hashes", []))
        missing_assets = sorted(required_hashes - output_layout_hashes)
        if missing_assets:
            failures.append(
                f"{page.get('page')} inherited Layout lost {len(missing_assets)} protected assets"
            )
        duplicate_assets = required_hashes & set(slide.get("media_hashes", []))
        master_minimum = protected.get("minimum_master_drawable_shapes", 0)
        inherited_master = output_masters_by_name.get(expected_master_name, {})
        if (
            isinstance(master_minimum, int)
            and inherited_master.get("shape_count", 0) < master_minimum
        ):
            failures.append(
                f"{page.get('page')} inherited Master lost protected shapes "
                f"({inherited_master.get('shape_count', 0)} < {master_minimum})"
            )
        master_hashes = {
            str(item.get("sha256"))
            for item in protected.get("master_assets", [])
            if isinstance(item, dict) and isinstance(item.get("sha256"), str)
        }
        missing_master_assets = master_hashes - set(
            inherited_master.get("media_hashes", [])
        )
        if missing_master_assets:
            failures.append(
                f"{page.get('page')} inherited Master lost "
                f"{len(missing_master_assets)} protected assets"
            )
        duplicate_assets |= master_hashes & set(slide.get("media_hashes", []))
        if duplicate_assets:
            failures.append(
                f"{page.get('page')} duplicates inherited template assets at Slide level"
            )

    if application.get("template_graph_policy") == "preserve-complete":
        expected_layout_pairs = {
            (str(item.get("name") or ""), str(item.get("master_key") or ""))
            for item in plan.get("layouts", [])
            if isinstance(item, dict)
        }
        master_name_by_key = {
            str(item.get("key")): str(item.get("name") or "")
            for item in plan.get("masters", [])
            if isinstance(item, dict)
        }
        expected_named_pairs = {
            (layout_name, master_name_by_key.get(master_key, ""))
            for layout_name, master_key in expected_layout_pairs
        }
        output_named_pairs = {
            (str(item.get("name") or ""), str(item.get("master_name") or ""))
            for item in output_layout_rows
        }
        if not expected_named_pairs.issubset(output_named_pairs):
            failures.append("exported PPTX is missing source Layout-to-Master relationships")
        output_layouts_by_pair = {
            (str(item.get("name") or ""), str(item.get("master_name") or "")): item
            for item in output_layout_rows
        }
        for layout in plan.get("layouts", []):
            if not isinstance(layout, dict):
                continue
            master_name = master_name_by_key.get(str(layout.get("master_key") or ""), "")
            pair = (str(layout.get("name") or ""), master_name)
            output_layout = output_layouts_by_pair.get(pair)
            if output_layout is None:
                continue
            minimum = layout.get("drawable_shape_count", 0)
            if isinstance(minimum, int) and output_layout.get("shape_count", 0) < minimum:
                failures.append(
                    f"source Layout {pair[0]!r} under Master {master_name!r} "
                    "lost protected shapes"
                )
            required_hashes = {
                str(item.get("sha256"))
                for item in layout.get("assets", [])
                if isinstance(item, dict) and isinstance(item.get("sha256"), str)
            }
            missing_assets = required_hashes - set(output_layout.get("media_hashes", []))
            if missing_assets:
                failures.append(
                    f"source Layout {pair[0]!r} under Master {master_name!r} "
                    f"lost {len(missing_assets)} protected assets"
                )
    return package


def svg_contract_evidence(
    project: Path,
    plan: dict[str, Any],
    failures: list[str],
    phase: str,
) -> list[dict[str, Any]]:
    pages = [item for item in plan.get("pages", []) if isinstance(item, dict)]
    expected_names = [f"{item.get('page')}.svg" for item in pages]
    planned_order = {name: index for index, name in enumerate(expected_names)}
    svg_files = sorted(
        (project / "svg_output").glob("*.svg"),
        key=lambda item: (planned_order.get(item.name, len(expected_names)), item.name),
    )
    actual_names = [item.name for item in svg_files]
    if phase == "plan":
        expected_prefix = expected_names[:len(actual_names)]
        if actual_names != expected_prefix:
            failures.append(
                "structured SVG pages must form a contiguous planned prefix "
                "starting at the first page"
            )
    elif phase == "post-export" and actual_names != expected_names:
        failures.append(
            "post-export structured SVG page roster does not match the complete "
            "inheritance plan"
        )

    page_by_filename = {
        f"{item.get('page')}.svg": item
        for item in pages
    }
    evidence: list[dict[str, Any]] = []
    for svg in svg_files:
        try:
            root = ET.fromstring(svg.read_text(encoding="utf-8"))
        except (OSError, ET.ParseError) as exc:
            failures.append(f"invalid structured SVG {svg}: {exc}")
            continue
        expected = page_by_filename.get(svg.name, {})
        actual_master = root.get("data-pptx-master")
        actual_layout = root.get("data-pptx-layout")
        if actual_master != expected.get("master_key"):
            failures.append(f"{expected.get('page', svg.name)} SVG Master identity drift")
        if actual_layout != expected.get("layout_key"):
            failures.append(f"{expected.get('page', svg.name)} SVG Layout identity drift")
        if root.get("data-pptx-page-role") is not None:
            failures.append(f"{svg.name} mixes flat page-role metadata into structured mode")
        evidence.append({
            "file": svg.name,
            "sha256": sha256(svg),
            "master_key": actual_master,
            "layout_key": actual_layout,
        })
    return evidence


def latest_pptx(project: Path) -> Path | None:
    receipt_path = project / "exports" / "current_export_receipt.json"
    try:
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        output = receipt.get("output")
        if not isinstance(output, dict):
            return None
        candidate = Path(str(output.get("path", "")))
        candidate = candidate if candidate.is_absolute() else project / candidate
        candidate = candidate.resolve()
        candidate.relative_to(project.resolve())
        if not candidate.is_file() or output.get("sha256") != sha256(candidate):
            return None
        return candidate
    except (OSError, ValueError, json.JSONDecodeError):
        return None


def validate_project(
    project: Path,
    pptx: Path | None = None,
    phase: str = "plan",
) -> dict[str, Any]:
    project = project.resolve()
    failures: list[str] = []
    spec = read_json(project / "presentation_spec.json", failures, "presentation_spec")
    policy = spec.get("template_adherence") if spec else None
    if policy not in STRUCTURED_POLICIES:
        return {
            "schema": SCHEMA,
            "status": "not-applicable",
            "phase": phase,
            "project": str(project),
            "template_policy": policy,
            "failures": failures,
        }

    plan_path = project / "analysis" / "template_inheritance_plan.json"
    stored = read_json(plan_path, failures, "template inheritance plan")
    recomputed = PLAN_BUILDER.build_plan(project)
    if recomputed.get("status") != "passed":
        failures.extend(
            f"template plan: {item}" for item in recomputed.get("failures", [])
        )
    if stored is not None:
        if stored.get("schema") != PLAN_SCHEMA or stored.get("status") != "passed":
            failures.append("stored template inheritance plan did not pass")
        for key in (
            "source_fingerprints",
            "application",
            "source",
            "masters",
            "layouts",
            "pages",
        ):
            if stored.get(key) != recomputed.get(key):
                failures.append(f"template inheritance plan is stale for {key}")
    # A stale stored plan remains a hard failure, but current-state checks must
    # use the freshly recomputed contract. Otherwise obsolete hashes or graph
    # policies create misleading downstream failures.
    plan = recomputed
    validate_lock(plan, project / "spec_lock.md", failures)
    svg_evidence = svg_contract_evidence(project, plan, failures, phase)

    selected_pptx: Path | None = None
    package_evidence = None
    if phase == "post-export":
        selected_pptx = pptx.resolve() if pptx else latest_pptx(project)
        if selected_pptx is None or not selected_pptx.is_file():
            failures.append("post-export template gate requires an exported PPTX")
        else:
            package_evidence = validate_export(plan, selected_pptx, failures)
    elif phase != "plan":
        failures.append(f"unknown template inheritance gate phase: {phase}")

    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "phase": phase,
        "project": str(project),
        "template_policy": policy,
        "plan": str(plan_path),
        "pptx": str(selected_pptx) if selected_pptx else None,
        "source_fingerprints": {
            "plan": sha256(plan_path) if plan_path.is_file() else None,
            "pptx": sha256(selected_pptx) if selected_pptx and selected_pptx.is_file() else None,
        },
        "svg_contract": svg_evidence,
        "package": package_evidence,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Validate native template inheritance before authoring or after export."
    )
    parser.add_argument("project", type=Path)
    parser.add_argument("--phase", choices=("plan", "post-export"), default="plan")
    parser.add_argument("--pptx", type=Path)
    parser.add_argument(
        "--output",
        type=Path,
        help="Default: <project>/analysis/template_inheritance_report.json",
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    result = validate_project(project, args.pptx, args.phase)
    output = (
        args.output.resolve()
        if args.output
        else project / "analysis" / "template_inheritance_report.json"
    )
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(
        json.dumps(result, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst template inheritance gate: {result['status']}")
        print(f"- phase: {result['phase']}")
        print(f"- report: {output}")
        for failure in result.get("failures", []):
            print(f"ERROR: {failure}")
    return 0 if result["status"] in {"passed", "not-applicable"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
