#!/usr/bin/env python3
"""Verify unchanged-slide semantics and final package integrity after revision.

Boundary: deterministic standalone Skill revision validation. It compares
project-local PPTX packages and writes evidence; it does not edit presentations,
render slides, make professional judgments, or write Catalyst product state.
"""

from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import posixpath
import sys
from typing import Any
import xml.etree.ElementTree as ET
import zipfile


SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts.revision import revision_context as REVISION_CONTEXT


SCHEMA = "catalyst.ppt-revision-integrity-report.v1"
PRESENTATION_NS = "http://schemas.openxmlformats.org/presentationml/2006/main"
DRAWING_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"
RELATIONSHIP_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
OFFICE_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
ROSTER_PREFIXES = {
    "theme": "ppt/theme/",
    "slide_master": "ppt/slideMasters/",
    "slide_layout": "ppt/slideLayouts/",
    "notes_master": "ppt/notesMasters/",
}


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)


def load_manifest_gate():
    path = Path(__file__).resolve().parents[1] / "validate" / "revision_manifest_gate.py"
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "catalyst_revision_manifest_for_integrity", path
    )
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load revision manifest gate: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


MANIFEST = load_manifest_gate()


def load_object(path: Path, label: str) -> dict[str, Any]:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"invalid {label}: {exc}") from exc
    if not isinstance(payload, dict):
        raise RuntimeError(f"{label} root must be an object")
    return payload


def project_artifact(project: Path, value: object, label: str) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise RuntimeError(f"{label} path is missing")
    raw = Path(value)
    if raw.is_absolute():
        resolved = raw.resolve()
    else:
        working_directory_candidate = raw.resolve()
        try:
            working_directory_candidate.relative_to(project)
            candidate_is_project_local = True
        except ValueError:
            candidate_is_project_local = False
        resolved = working_directory_candidate if (
            candidate_is_project_local and working_directory_candidate.is_file()
        ) else (project / raw).resolve()
    try:
        resolved.relative_to(project)
    except ValueError as exc:
        raise RuntimeError(f"{label} escapes the task project") from exc
    if not resolved.is_file():
        raise RuntimeError(f"{label} is missing: {resolved}")
    return resolved


def local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def meaningful_text(value: str | None) -> str | None:
    if value is None or not value.strip():
        return None
    return value


def element_signature(element: ET.Element) -> object:
    return (
        element.tag,
        tuple(sorted(element.attrib.items())),
        meaningful_text(element.text),
        tuple(element_signature(child) for child in element),
        meaningful_text(element.tail),
    )


def xml_signature(value: bytes) -> object:
    return element_signature(ET.fromstring(value))


def semantic_sha256(value: bytes) -> str:
    encoded = json.dumps(
        xml_signature(value),
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return sha256_bytes(encoded)


def relationship_semantic_sha256(value: bytes) -> str:
    root = ET.fromstring(value)
    relationships = [
        tuple(sorted(element.attrib.items()))
        for element in root.findall(f"{{{RELATIONSHIP_NS}}}Relationship")
    ]
    encoded = json.dumps(
        {
            "root": root.tag,
            "attributes": sorted(root.attrib.items()),
            "relationships": sorted(relationships),
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return sha256_bytes(encoded)


def semantic_part_fingerprint(name: str, value: bytes) -> str:
    if name.endswith(".rels"):
        return "rels:" + relationship_semantic_sha256(value)
    if name.endswith(".xml"):
        return "xml:" + semantic_sha256(value)
    return "raw:" + sha256_bytes(value)


def part_bytes(archive: zipfile.ZipFile, part: str) -> bytes:
    try:
        return archive.read(part)
    except KeyError as exc:
        raise RuntimeError(f"PPTX part is missing: {part}") from exc


def content_fingerprint(archive: zipfile.ZipFile, part: str) -> str:
    value = part_bytes(archive, part)
    if part.endswith((".xml", ".rels")):
        try:
            return "xml:" + semantic_sha256(value)
        except ET.ParseError as exc:
            raise RuntimeError(f"invalid XML part {part}: {exc}") from exc
    return "raw:" + sha256_bytes(value)


def rels_part(owner: str) -> str:
    directory, name = posixpath.split(owner)
    return posixpath.join(directory, "_rels", name + ".rels")


def resolve_target(owner: str, target: str) -> str:
    if target.startswith("/"):
        return target.lstrip("/")
    return posixpath.normpath(posixpath.join(posixpath.dirname(owner), target))


def relationship_items(archive: zipfile.ZipFile, owner: str) -> list[dict[str, str]]:
    path = rels_part(owner)
    if path not in archive.namelist():
        return []
    try:
        root = ET.fromstring(archive.read(path))
    except ET.ParseError as exc:
        raise RuntimeError(f"invalid relationship part {path}: {exc}") from exc
    items: list[dict[str, str]] = []
    for relationship in root.findall(f"{{{RELATIONSHIP_NS}}}Relationship"):
        items.append({
            "id": str(relationship.get("Id") or ""),
            "type": str(relationship.get("Type") or ""),
            "target": str(relationship.get("Target") or ""),
            "target_mode": str(relationship.get("TargetMode") or "Internal"),
        })
    return items


def one_hop_relationships(archive: zipfile.ZipFile, owner: str) -> list[dict[str, str]]:
    normalized: list[dict[str, str]] = []
    for item in relationship_items(archive, owner):
        role = item["type"].rsplit("/", 1)[-1]
        if role in {"slide", "notesSlide"}:
            continue
        record = {"role": role, "target_mode": item["target_mode"]}
        if item["target_mode"] == "External":
            record["target"] = item["target"]
        else:
            target = resolve_target(owner, item["target"])
            record["target_fingerprint"] = content_fingerprint(archive, target)
        normalized.append(record)
    return sorted(normalized, key=lambda item: json.dumps(item, sort_keys=True))


def target_fingerprint(archive: zipfile.ZipFile, part: str) -> dict[str, object]:
    return {
        "content": content_fingerprint(archive, part),
        "relationships": one_hop_relationships(archive, part),
    }


def normalized_slide_relationships(
    archive: zipfile.ZipFile,
    slide_part: str,
) -> list[dict[str, object]]:
    normalized: list[dict[str, object]] = []
    for item in relationship_items(archive, slide_part):
        role = item["type"].rsplit("/", 1)[-1]
        record: dict[str, object] = {
            "role": role,
            "target_mode": item["target_mode"],
        }
        if item["target_mode"] == "External":
            record["target"] = item["target"]
        elif role == "notesSlide":
            record["target_kind"] = "notesSlide"
        else:
            target = resolve_target(slide_part, item["target"])
            record["target"] = target_fingerprint(archive, target)
        normalized.append(record)
    return sorted(normalized, key=lambda item: json.dumps(item, sort_keys=True))


def notes_part(archive: zipfile.ZipFile, slide_part: str) -> str | None:
    for item in relationship_items(archive, slide_part):
        if item["type"].rsplit("/", 1)[-1] == "notesSlide":
            return resolve_target(slide_part, item["target"])
    return None


def text_nodes(value: bytes) -> list[str]:
    root = ET.fromstring(value)
    return [str(element.text or "") for element in root.iter(f"{{{DRAWING_NS}}}t")]


def shape_identities(value: bytes) -> list[dict[str, str]]:
    root = ET.fromstring(value)
    return [
        {
            "id": str(element.get("id") or ""),
            "name": str(element.get("name") or ""),
        }
        for element in root.iter(f"{{{PRESENTATION_NS}}}cNvPr")
    ]


def feature_signature(value: bytes, name: str) -> object | None:
    root = ET.fromstring(value)
    for element in root.iter():
        if local_name(element.tag) == name:
            return element_signature(element)
    return None


def notes_evidence(
    source: zipfile.ZipFile,
    output: zipfile.ZipFile,
    source_slide: str,
    output_slide: str,
) -> dict[str, object]:
    source_part = notes_part(source, source_slide)
    output_part = notes_part(output, output_slide)
    source_text = text_nodes(part_bytes(source, source_part)) if source_part else []
    output_text = text_nodes(part_bytes(output, output_part)) if output_part else []
    return {
        "source_part": source_part,
        "output_part": output_part,
        "source_text": source_text,
        "output_text": output_text,
        "match": source_part is None and output_part is None or source_text == output_text,
    }


def presentation_order(archive: zipfile.ZipFile) -> list[str]:
    presentation = ET.fromstring(part_bytes(archive, "ppt/presentation.xml"))
    relationships = {
        item["id"]: resolve_target("ppt/presentation.xml", item["target"])
        for item in relationship_items(archive, "ppt/presentation.xml")
        if item["target_mode"] != "External"
    }
    order: list[str] = []
    slide_list = presentation.find(f"{{{PRESENTATION_NS}}}sldIdLst")
    if slide_list is None:
        raise RuntimeError("ppt/presentation.xml has no slide list")
    for slide in slide_list.findall(f"{{{PRESENTATION_NS}}}sldId"):
        relationship_id = slide.get(f"{{{OFFICE_REL_NS}}}id")
        part = relationships.get(str(relationship_id or ""))
        if part is None:
            raise RuntimeError("presentation slide order references a missing relationship")
        order.append(part)
    return order


def insertion_positions(manifest: dict[str, Any], output_count: int) -> list[int]:
    insertions = manifest.get("insertions")
    if not isinstance(insertions, list):
        raise RuntimeError("revision manifest insertions must be an array")
    positions: list[int] = []
    for index, insertion in enumerate(insertions):
        if not isinstance(insertion, dict):
            raise RuntimeError(f"insertions[{index}] must be an object")
        output_slide = insertion.get("output_slide")
        after_source = insertion.get("after_source_slide")
        if not isinstance(output_slide, int) or not 1 <= output_slide <= output_count:
            raise RuntimeError(f"insertions[{index}].output_slide is invalid")
        if not isinstance(after_source, int) or after_source < 0:
            raise RuntimeError(f"insertions[{index}].after_source_slide is invalid")
        positions.append(output_slide)
    if len(positions) != len(set(positions)):
        raise RuntimeError("revision insertion output positions contain duplicates")
    return positions


def source_to_output_mapping(
    manifest: dict[str, Any],
    source_count: int,
    output_count: int,
) -> dict[int, int]:
    positions = set(insertion_positions(manifest, output_count))
    remaining = [number for number in range(1, output_count + 1) if number not in positions]
    if len(remaining) != source_count:
        raise RuntimeError("output page roster does not preserve every source slide in order")
    mapping = {number: remaining[number - 1] for number in range(1, source_count + 1)}
    for index, insertion in enumerate(manifest.get("insertions", [])):
        after_source = insertion["after_source_slide"]
        output_slide = insertion["output_slide"]
        lower = mapping.get(after_source, 0)
        upper = mapping.get(after_source + 1, output_count + 1)
        if not lower < output_slide < upper:
            raise RuntimeError(
                f"insertions[{index}] output position is inconsistent with after_source_slide"
            )
    return mapping


def affected_font_results(
    source_path: Path,
    output_path: Path,
    manifest: dict[str, Any],
) -> list[dict[str, object]]:
    """Validate only real mutations/insertions against their source font contract."""
    results: list[dict[str, object]] = []
    with zipfile.ZipFile(source_path) as source, zipfile.ZipFile(output_path) as output:
        source_order = presentation_order(source)
        output_order = presentation_order(output)
        mapping = source_to_output_mapping(manifest, len(source_order), len(output_order))
        targets = manifest.get("target_slides")
        if not isinstance(targets, list):
            raise RuntimeError("revision manifest target_slides must be an array")
        checks: list[tuple[str, int, int]] = []
        for source_page in targets:
            if not isinstance(source_page, int) or source_page not in mapping:
                raise RuntimeError("revision target page is outside the source roster")
            checks.append(("source-edit", source_page, mapping[source_page]))
        insertions = manifest.get("insertions")
        if not isinstance(insertions, list):
            raise RuntimeError("revision manifest insertions must be an array")
        for index, insertion in enumerate(insertions):
            if not isinstance(insertion, dict):
                raise RuntimeError(f"insertions[{index}] must be an object")
            source_page = insertion.get("clone_source_slide")
            output_page = insertion.get("output_slide")
            if (
                not isinstance(source_page, int)
                or not 1 <= source_page <= len(source_order)
                or not isinstance(output_page, int)
                or not 1 <= output_page <= len(output_order)
            ):
                raise RuntimeError(f"insertions[{index}] font binding is invalid")
            checks.append(("insertion", source_page, output_page))
        for kind, source_page, output_page in checks:
            output_part = output_order[output_page - 1]
            try:
                expectation = REVISION_CONTEXT.source_font_expectation(
                    source,
                    source_page,
                )
                result = REVISION_CONTEXT.validate_slide_fonts(
                    output,
                    output_part,
                    expectation,
                )
            except RuntimeError as exc:
                if "no resolvable theme" not in str(exc):
                    raise
                result = {
                    "status": "not-applicable",
                    "source_page": source_page,
                    "source_part": source_order[source_page - 1],
                    "output_part": output_part,
                    "allowed_fonts": {},
                    "effective_fonts": [],
                    "failures": [],
                    "advisory": str(exc),
                }
            result.update({
                "kind": kind,
                "source_page": source_page,
                "output_slide": output_page,
                "output_part": output_part,
            })
            results.append(result)
    return results


def roster(
    archive: zipfile.ZipFile,
    prefix: str,
    *,
    semantic: bool = False,
) -> dict[str, str]:
    return {
        name: (
            semantic_part_fingerprint(name, archive.read(name))
            if semantic
            else sha256_bytes(archive.read(name))
        )
        for name in sorted(archive.namelist())
        if name.startswith(prefix) and not name.endswith("/")
    }


def global_rosters(
    source: zipfile.ZipFile,
    output: zipfile.ZipFile,
    failures: list[str],
    advisories: list[str],
) -> dict[str, object]:
    report: dict[str, object] = {}
    for label, prefix in ROSTER_PREFIXES.items():
        source_raw_roster = roster(source, prefix)
        output_raw_roster = roster(output, prefix)
        source_roster = roster(source, prefix, semantic=True)
        output_roster = roster(output, prefix, semantic=True)
        match = source_roster == output_roster
        report[label] = {
            "source_count": len(source_roster),
            "output_count": len(output_roster),
            "match": match,
            "semantic_match": match,
            "raw_match": source_raw_roster == output_raw_roster,
        }
        if not match:
            failures.append(f"global {label} roster changed")
        elif source_raw_roster != output_raw_roster:
            advisories.append(
                f"global {label} serialization-only difference"
            )
    source_media = Counter(roster(source, "ppt/media/").values())
    output_media = Counter(roster(output, "ppt/media/").values())
    source_media_preserved = all(output_media[digest] >= count for digest, count in source_media.items())
    report["media"] = {
        "source_count": sum(source_media.values()),
        "output_count": sum(output_media.values()),
        "source_media_preserved": source_media_preserved,
    }
    if not source_media_preserved:
        failures.append("one or more source media assets are missing or changed")
    return report


def allowed_surfaces_for_slide(
    manifest: dict[str, Any],
    source_slide: int,
) -> list[dict[str, object]]:
    values = manifest.get("allowed_surfaces", [])
    if not isinstance(values, list):
        return []
    return [
        item
        for item in values
        if isinstance(item, dict) and item.get("source_slide") == source_slide
    ]


def masked_slide_evidence(
    value: bytes,
    surfaces: list[dict[str, object]],
) -> tuple[object, list[str], list[dict[str, object]]]:
    root = ET.fromstring(value)
    applied: list[dict[str, object]] = []
    for surface in surfaces:
        expected_id = surface.get("shape_id")
        expected_name = surface.get("shape_name")
        matched = False
        for shape in root.iter(f"{{{PRESENTATION_NS}}}sp"):
            identity = shape.find(
                f".//{{{PRESENTATION_NS}}}cNvPr"
            )
            if identity is None:
                continue
            if expected_id and identity.get("id") != expected_id:
                continue
            if expected_name and identity.get("name") != expected_name:
                continue
            for text in shape.iter(f"{{{DRAWING_NS}}}t"):
                text.text = "__CATALYST_ALLOWED_TEXT_SURFACE__"
            matched = True
        applied.append({
            "surface": surface,
            "matched": matched,
        })
    return (
        element_signature(root),
        [str(element.text or "") for element in root.iter(f"{{{DRAWING_NS}}}t")],
        applied,
    )


def build_report(project: Path, output_pptx: Path) -> dict[str, object]:
    project = project.resolve()
    failures: list[str] = []
    advisories: list[str] = []
    manifest_path = project / "analysis" / "revision_manifest.json"
    manifest = load_object(manifest_path, "revision manifest")
    manifest_report = MANIFEST.validate(project)
    if manifest_report.get("status") != "passed":
        failures.extend(
            f"revision manifest: {item}"
            for item in manifest_report.get("failures", [])
        )
    source_path = project_artifact(project, manifest.get("source"), "revision source")
    output_path = project_artifact(project, str(output_pptx), "revision output")
    source_hash = sha256(source_path)
    if manifest.get("source_sha256") != source_hash:
        failures.append("revision source hash changed after manifest creation")

    immutable_results: list[dict[str, object]] = []
    mapping: dict[int, int] = {}
    source_order: list[str] = []
    output_order: list[str] = []
    rosters: dict[str, object] = {}
    font_results: list[dict[str, object]] = []
    try:
        with zipfile.ZipFile(source_path) as source, zipfile.ZipFile(output_path) as output:
            source_bad = source.testzip()
            output_bad = output.testzip()
            if source_bad:
                failures.append(f"revision source ZIP is corrupt at {source_bad}")
            if output_bad:
                failures.append(f"revision output ZIP is corrupt at {output_bad}")
            source_order = presentation_order(source)
            output_order = presentation_order(output)
            source_count = len(source_order)
            output_count = len(output_order)
            if manifest.get("source_page_count") != source_count:
                failures.append("revision manifest source_page_count is stale")
            expected_output_count = source_count + len(manifest.get("insertions", []))
            if output_count != expected_output_count:
                failures.append("final PPTX page count does not match declared insertions")
            mapping = source_to_output_mapping(
                manifest,
                source_count,
                output_count,
            )
            immutable = manifest.get("immutable_slides")
            if not isinstance(immutable, list):
                immutable = []
            for source_number in immutable:
                output_number = mapping[source_number]
                source_part = source_order[source_number - 1]
                output_part = output_order[output_number - 1]
                source_xml = part_bytes(source, source_part)
                output_xml = part_bytes(output, output_part)
                surfaces = allowed_surfaces_for_slide(manifest, source_number)
                source_masked, source_text, source_surface_evidence = masked_slide_evidence(
                    source_xml,
                    surfaces,
                )
                output_masked, output_text, output_surface_evidence = masked_slide_evidence(
                    output_xml,
                    surfaces,
                )
                surfaces_resolved = all(
                    item["matched"]
                    for item in source_surface_evidence + output_surface_evidence
                )
                source_relationships = normalized_slide_relationships(source, source_part)
                output_relationships = normalized_slide_relationships(output, output_part)
                notes = notes_evidence(source, output, source_part, output_part)
                checks = {
                    "allowed_surfaces_resolved": surfaces_resolved,
                    "semantic_tree_match": source_masked == output_masked,
                    "text_nodes_match": source_text == output_text,
                    "shape_ids_and_names_match": (
                        shape_identities(source_xml) == shape_identities(output_xml)
                    ),
                    "relationships_match": source_relationships == output_relationships,
                    "transition_match": (
                        feature_signature(source_xml, "transition")
                        == feature_signature(output_xml, "transition")
                    ),
                    "timing_match": (
                        feature_signature(source_xml, "timing")
                        == feature_signature(output_xml, "timing")
                    ),
                    "speaker_notes_match": notes["match"],
                }
                slide_failures = [name for name, passed in checks.items() if not passed]
                if slide_failures:
                    failures.append(
                        f"immutable source slide {source_number} changed: {slide_failures}"
                    )
                immutable_results.append({
                    "source_slide": source_number,
                    "output_slide": output_number,
                    "source_part": source_part,
                    "output_part": output_part,
                    "checks": checks,
                    "source_semantic_sha256": semantic_sha256(source_xml),
                    "output_semantic_sha256": semantic_sha256(output_xml),
                    "speaker_notes": notes,
                    "allowed_surfaces": {
                        "source": source_surface_evidence,
                        "output": output_surface_evidence,
                    },
                })
            rosters = global_rosters(source, output, failures, advisories)
        font_results = affected_font_results(source_path, output_path, manifest)
        for result in font_results:
            if result.get("status") == "failed":
                for issue in result.get("failures", []):
                    failures.append(
                        f"affected output slide {result.get('output_slide')} font contract: {issue}"
                    )
            elif result.get("status") == "not-applicable" and result.get("advisory"):
                advisories.append(str(result["advisory"]))
    except (KeyError, RuntimeError, ValueError, ET.ParseError, zipfile.BadZipFile) as exc:
        failures.append(str(exc))

    return {
        "schema": SCHEMA,
        "status": "passed" if not failures else "failed",
        "project": str(project),
        "source": {
            "path": source_path.relative_to(project).as_posix(),
            "expected_sha256": manifest.get("source_sha256"),
            "actual_sha256": source_hash,
            "source_page_count": len(source_order),
            "slide_parts_in_order": source_order,
        },
        "output": {
            "path": output_path.relative_to(project).as_posix(),
            "sha256": sha256(output_path),
            "page_count": len(output_order),
            "slide_parts_in_order": output_order,
        },
        "revision_scope": {
            "target_slides": manifest.get("target_slides"),
            "immutable_slides": manifest.get("immutable_slides"),
            "insertions": manifest.get("insertions"),
            "allowed_surfaces": manifest.get("allowed_surfaces", []),
            "immutable_source_to_output": {
                str(source): output for source, output in sorted(mapping.items())
            },
        },
        "immutable_slide_results": immutable_results,
        "affected_font_results": font_results,
        "global_rosters": rosters,
        "advisories": advisories,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Verify unchanged slides and final package integrity after revision."
    )
    parser.add_argument("project", type=Path)
    parser.add_argument("output_pptx", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    project = args.project.resolve()
    try:
        report = build_report(project, args.output_pptx)
    except (OSError, RuntimeError, ValueError, json.JSONDecodeError) as exc:
        report = {
            "schema": SCHEMA,
            "status": "failed",
            "project": str(project),
            "failures": [str(exc)],
        }
    report_path = (
        args.output or project / "analysis" / "revision_integrity_report.json"
    ).resolve()
    write_json(report_path, report)
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst PPT revision integrity: {report['status']}")
        print(f"- report: {report_path}")
        for failure in report.get("failures", []):
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
