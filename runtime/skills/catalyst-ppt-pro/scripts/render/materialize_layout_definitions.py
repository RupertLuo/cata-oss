#!/usr/bin/env python3
"""Create isolated SVG definitions for every imported PowerPoint Layout.

Boundary: deterministic standalone Skill template preprocessing. It extracts
only declared Master/Layout atoms and placeholder groups from materialized
prototype SVGs; it does not author presentation content, make design choices,
or modify Catalyst product/runtime state.
"""

from __future__ import annotations

import argparse
import copy
import json
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET


SCHEMA = "catalyst.template-layout-definition-report.v1"
STRUCTURAL_LAYERS = {"master", "layout"}
PASS_THROUGH_TAGS = {"defs", "title", "desc", "metadata"}


def local_tag(node: ET.Element) -> str:
    return node.tag.rsplit("}", 1)[-1]


def read_json(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"JSON root must be an object: {path}")
    return value


def source_workspace(project: Path) -> Path:
    canonical = project / "template_source"
    return canonical if (canonical / "template_manifest.json").is_file() else project / "templates"


def keep_root_child(node: ET.Element) -> bool:
    return (
        local_tag(node) in PASS_THROUGH_TAGS
        or node.get("data-pptx-layer") in STRUCTURAL_LAYERS
        or node.get("data-pptx-placeholder") is not None
    )


def isolated_svg(source: Path) -> tuple[ET.ElementTree, int]:
    tree = ET.parse(source)
    root = tree.getroot()
    isolated = ET.Element(root.tag, dict(root.attrib))
    kept = 0
    for child in list(root):
        if keep_root_child(child):
            isolated.append(copy.deepcopy(child))
            if local_tag(child) not in PASS_THROUGH_TAGS:
                kept += 1
    return ET.ElementTree(isolated), kept


def materialize(project: Path) -> dict[str, Any]:
    project = project.resolve()
    template_dir = project / "templates"
    manifest_path = template_dir / "template_execution_manifest.json"
    native_path = source_workspace(project) / "import" / "native_structure.json"
    failures: list[str] = []
    try:
        manifest = read_json(manifest_path)
        native = read_json(native_path)
    except (OSError, json.JSONDecodeError, ValueError) as exc:
        return {"schema": SCHEMA, "status": "failed", "failures": [str(exc)]}

    rows = [row for row in manifest.get("templates", []) if isinstance(row, dict)]
    layouts = [row for row in native.get("layouts", []) if isinstance(row, dict)]
    masters = {
        str(row.get("key")): str(row.get("name") or "")
        for row in native.get("masters", []) if isinstance(row, dict)
    }
    output_rows: list[dict[str, Any]] = []
    output_names: set[str] = set()
    output_payloads: dict[Path, bytes] = {}
    for layout in layouts:
        layout_key = str(layout.get("key") or "")
        candidates = [row for row in rows if row.get("layout") == layout_key]
        candidates.sort(key=lambda row: not str(row.get("prototype") or "").startswith("layout_"))
        source = None
        source_row = None
        for row in candidates:
            candidate = template_dir / str(row.get("prototype") or "")
            if candidate.is_file():
                source, source_row = candidate, row
                break
        if source is None or source_row is None:
            failures.append(f"no materialized prototype can define {layout_key}")
            continue
        output_name = f"layout_{layout_key}.svg"
        output = template_dir / output_name
        try:
            tree, kept = isolated_svg(source)
            output_payloads[output] = ET.tostring(
                tree.getroot(), encoding="utf-8", xml_declaration=False
            )
        except (OSError, ET.ParseError) as exc:
            failures.append(f"cannot isolate {layout_key}: {exc}")
            continue
        output_names.add(output_name)
        output_rows.append({
            "prototype": output_name,
            "page_type": "layout-definition",
            "viewBox": source_row.get("viewBox", "0 0 1280 720"),
            "master": layout.get("masterKey"),
            "master_name": masters.get(str(layout.get("masterKey") or ""), ""),
            "layout": layout_key,
            "layout_name": layout.get("name"),
            "structural_root_child_count": kept,
        })

    retained = [row for row in rows if str(row.get("prototype") or "") not in output_names]
    manifest["templates"] = retained + output_rows
    manifest["template_count"] = len(manifest["templates"])
    if not failures:
        for output, payload in output_payloads.items():
            output.write_bytes(payload)
        manifest_path.write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "layout_count": len(layouts),
        "definition_count": len(output_rows),
        "definitions": output_rows,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Isolate one SVG definition per PPTX Layout.")
    parser.add_argument("project", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    report = materialize(project)
    output = (args.output or project / "analysis" / "template_layout_definition_report.json").resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst template Layout definitions: {report['status']}")
        print(f"- report: {output}")
        for failure in report.get("failures", []):
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
