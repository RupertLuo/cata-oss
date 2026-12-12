#!/usr/bin/env python3
"""Compose one review candidate from existing editable content and a target Layout.

Boundary: standalone Skill deterministic transformation. It only executes an
approved template-adaptation plan and writes under analysis/template-adaptation;
it never writes formal svg_output, chooses layouts, or authors business content.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import os
from pathlib import Path
from typing import Any
import xml.etree.ElementTree as ET


NS = "http://www.w3.org/2000/svg"
ET.register_namespace("", NS)
PLAN_SCHEMA = "catalyst.template-adaptation-plan.v1"


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_object(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"JSON root must be an object: {path}")
    return value


def element_by_id(root: ET.Element, element_id: str) -> ET.Element | None:
    return next((elem for elem in root.iter() if elem.get("id") == element_id), None)


def local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def rebase_hrefs(element: ET.Element, source_svg: Path, output: Path) -> None:
    for current in element.iter():
        href = current.get("href")
        if not href or href.startswith(("data:", "http://", "https://", "#")):
            continue
        source_asset = (source_svg.parent / href).resolve()
        current.set("href", os.path.relpath(source_asset, output.parent).replace(os.sep, "/"))


def flattened_text(element: ET.Element) -> str:
    return "".join(element.itertext()).strip()


def text_elements(element: ET.Element) -> list[ET.Element]:
    return [item for item in element.iter() if local(item.tag) == "text"]


def set_placeholder_text(root: ET.Element, placeholder: str, value: str) -> None:
    group = next(
        (elem for elem in root.iter() if elem.get("data-pptx-placeholder") == placeholder),
        None,
    )
    if group is None:
        raise ValueError(f"target placeholder is missing: {placeholder}")
    carrier = next(
        (elem for elem in group.iter() if elem.get("data-pptx-placeholder-carrier") == "true"),
        None,
    )
    if carrier is None:
        raise ValueError(f"target placeholder has no carrier: {placeholder}")
    text_nodes = [elem for elem in carrier.iter() if local(elem.tag) in {"text", "tspan"}]
    for elem in text_nodes:
        elem.text = ""
    target = next((elem for elem in text_nodes if local(elem.tag) == "tspan"), carrier)
    target.text = value


def compose_candidate(project: Path, page: str) -> Path:
    project = project.resolve()
    plan_path = project / "analysis" / "template_adaptation_plan.json"
    plan = load_object(plan_path)
    if plan.get("schema") != PLAN_SCHEMA or plan.get("status") != "passed":
        raise ValueError("template adaptation plan must be passed")
    page_plan = next(
        (item for item in plan.get("pages", []) if isinstance(item, dict) and item.get("page") == page),
        None,
    )
    if page_plan is None:
        raise ValueError(f"page is not in template adaptation plan: {page}")
    source_svg = project / page_plan["source_svg"]
    target_svg = project / page_plan["target_layout_svg"]
    if sha256(source_svg) != page_plan.get("source_svg_sha256"):
        raise ValueError(f"source SVG changed after planning: {page}")
    if sha256(target_svg) != page_plan.get("target_layout_svg_sha256"):
        raise ValueError(f"target Layout SVG changed after planning: {page}")
    source_root = ET.parse(source_svg).getroot()
    root = ET.parse(target_svg).getroot()
    output = project / "analysis" / "template-adaptation" / "candidates" / f"{page}.svg"
    output.parent.mkdir(parents=True, exist_ok=True)
    rebase_hrefs(root, target_svg, output)

    if page_plan.get("copy_layout_metadata") is True:
        for name, value in source_root.attrib.items():
            if name.startswith("data-layout-"):
                root.set(name, value)

    for binding in page_plan.get("placeholder_bindings", []):
        source_id = binding.get("source_id")
        if isinstance(source_id, str):
            source_element = element_by_id(source_root, source_id)
            if source_element is None:
                raise ValueError(f"binding source id disappeared: {source_id}")
            index = binding.get("text_index")
            if isinstance(index, int):
                available = text_elements(source_element)
                if index >= len(available):
                    raise ValueError(f"binding text index disappeared: {source_id}[{index}]")
                value = flattened_text(available[index])
            else:
                value = flattened_text(source_element)
        else:
            value = str(binding.get("value") or "")
        set_placeholder_text(root, str(binding["placeholder"]), value)

    for extract in page_plan.get("text_extracts", []):
        source_element = element_by_id(source_root, str(extract["source_id"]))
        if source_element is None:
            raise ValueError(f"text extract source id disappeared: {extract['source_id']}")
        available = text_elements(source_element)
        group = ET.Element(f"{{{NS}}}g", {
            "id": str(extract["output_id"]),
            "data-pptx-layer": "slide",
        })
        for index in extract.get("text_indices", []):
            clone = copy.deepcopy(available[index])
            for name, value in extract.get("attribute_overrides", {}).items():
                clone.set(name, value)
            group.append(clone)
        root.append(group)

    for content_id in page_plan.get("content_ids", []):
        source_element = element_by_id(source_root, content_id)
        if source_element is None:
            raise ValueError(f"content id disappeared: {content_id}")
        clone = copy.deepcopy(source_element)
        if clone.get("data-pptx-layer") is None:
            clone.set("data-pptx-layer", "slide")
        rebase_hrefs(clone, source_svg, output)
        root.append(clone)

    for fragment in page_plan.get("additional_fragments", []):
        fragment_svg = project / fragment["source_svg"]
        if sha256(fragment_svg) != fragment.get("sha256"):
            raise ValueError(f"additional fragment changed: {fragment_svg}")
        fragment_root = ET.parse(fragment_svg).getroot()
        for fragment_id in fragment.get("ids", []):
            source_element = element_by_id(fragment_root, fragment_id)
            if source_element is None:
                raise ValueError(f"fragment id disappeared: {fragment_id}")
            clone = copy.deepcopy(source_element)
            clone.set("data-pptx-layer", "slide")
            rebase_hrefs(clone, fragment_svg, output)
            root.append(clone)

    root.set("data-template-adaptation-page", page)
    root.set("data-template-adaptation-plan-sha256", sha256(plan_path))
    ET.ElementTree(root).write(output, encoding="utf-8", xml_declaration=False)
    return output


def main() -> int:
    parser = argparse.ArgumentParser(description="Compose one template adaptation candidate.")
    parser.add_argument("project", type=Path)
    parser.add_argument("page")
    args = parser.parse_args()
    try:
        output = compose_candidate(args.project, args.page)
    except (OSError, KeyError, ValueError, ET.ParseError, json.JSONDecodeError) as exc:
        print(json.dumps({"status": "failed", "error": str(exc)}, ensure_ascii=False))
        return 1
    print(json.dumps({"status": "passed", "page": args.page, "candidate": str(output)}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
