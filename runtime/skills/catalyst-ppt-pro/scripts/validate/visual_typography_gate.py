#!/usr/bin/env python3
# Boundary: Standalone Skill deterministic PPTX/font-layout validator; reads exported artifacts and must not own presentation content or Catalyst runtime behavior.

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import statistics
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET


SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts.engine_paths import resolve_engine_paths
from scripts.validate.typography_contract import (
    DEFAULT_LATIN_FONT,
    MIN_BODY_MEDIAN_PX,
    MIN_TITLE_PX,
    TARGET_BODY_MEDIAN_PX,
    TARGET_TITLE_PX,
    default_east_asian_font,
)


ENGINE_SCRIPTS = resolve_engine_paths(SKILL_ROOT).scripts
if str(ENGINE_SCRIPTS) not in sys.path:
    sys.path.insert(0, str(ENGINE_SCRIPTS))

from svg_to_pptx.drawingml.theme_fonts import (  # noqa: E402
    ThemeFontError,
    load_pptx_theme_font_spec,
    load_theme_font_spec,
)


NS = {
    "a": "http://schemas.openxmlformats.org/drawingml/2006/main",
    "p": "http://schemas.openxmlformats.org/presentationml/2006/main",
}
REPORT_SCHEMA = "catalyst.visual-typography-report.v3"
LAYOUT_EVIDENCE_SCHEMA = "catalyst.pptx-layout-evidence.v1"
THEME_TOKENS = {
    "latin": {"+mj-lt", "+mn-lt"},
    "ea": {"+mj-ea", "+mn-ea"},
    "cs": {"+mj-cs", "+mn-cs"},
}
CJK_RE = re.compile(r"[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]")
LATIN_OR_DIGIT_RE = re.compile(r"[A-Za-z0-9]")


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _atomic_write_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    os.replace(temporary, path)


def _slide_size(archive: zipfile.ZipFile) -> tuple[int, int]:
    root = ET.fromstring(archive.read("ppt/presentation.xml"))
    size = root.find("p:sldSz", NS)
    if size is None:
        raise ValueError("exported PPTX has no presentation slide size")
    width = int(size.attrib.get("cx", "0"))
    height = int(size.attrib.get("cy", "0"))
    if width <= 0 or height <= 0:
        raise ValueError("exported PPTX has an invalid presentation slide size")
    return width, height


def _shape_bbox(shape: ET.Element, width: int, height: int) -> list[float] | None:
    transform = shape.find("p:spPr/a:xfrm", NS)
    if transform is None:
        transform = shape.find("p:xfrm", NS)
    if transform is None:
        return None
    offset = transform.find("a:off", NS)
    extent = transform.find("a:ext", NS)
    if offset is None or extent is None:
        return None
    try:
        x = int(offset.attrib["x"])
        y = int(offset.attrib["y"])
        cx = int(extent.attrib["cx"])
        cy = int(extent.attrib["cy"])
    except (KeyError, ValueError):
        return None
    return [
        round(x * 1280 / width, 3),
        round(y * 720 / height, 3),
        round(cx * 1280 / width, 3),
        round(cy * 720 / height, 3),
    ]


def _font_size_px(properties: ET.Element | None) -> float | None:
    if properties is None:
        return None
    try:
        points = int(properties.attrib.get("sz", "0")) / 100
    except ValueError:
        return None
    return round(points * 96 / 72, 3) if points > 0 else None


def _paragraph_layout(paragraph: ET.Element) -> dict:
    paragraph_properties = paragraph.find("a:pPr/a:defRPr", NS)
    default_size = _font_size_px(paragraph_properties)
    runs: list[dict] = []
    for run in paragraph.findall("a:r", NS):
        text = run.find("a:t", NS)
        value = "" if text is None else (text.text or "")
        size = _font_size_px(run.find("a:rPr", NS)) or default_size
        item: dict[str, object] = {"text": value}
        if size is not None:
            item["fontSize"] = size
        runs.append(item)
    field_runs = paragraph.findall("a:fld", NS)
    for field in field_runs:
        text = field.find("a:t", NS)
        value = "" if text is None else (text.text or "")
        size = _font_size_px(field.find("a:rPr", NS)) or default_size
        item = {"text": value}
        if size is not None:
            item["fontSize"] = size
        runs.append(item)
    if not runs:
        text = paragraph.find("a:t", NS)
        value = "" if text is None else (text.text or "")
        size = _font_size_px(paragraph.find("a:endParaRPr", NS)) or default_size
        if value:
            item = {"text": value}
            if size is not None:
                item["fontSize"] = size
            runs.append(item)
    resolved = next(
        (run["fontSize"] for run in runs if isinstance(run.get("fontSize"), float)),
        default_size,
    )
    result: dict[str, object] = {"runs": runs}
    if resolved is not None:
        result["resolvedTextStyle"] = {"fontSize": resolved}
    return result


def _slide_layout(root: ET.Element, number: int, width: int, height: int) -> dict:
    elements: list[dict] = []
    for shape in [*root.findall(".//p:sp", NS), *root.findall(".//p:graphicFrame", NS)]:
        paragraphs = [_paragraph_layout(item) for item in shape.findall(".//a:p", NS)]
        text = "\n".join(
            "".join(str(run.get("text") or "") for run in paragraph["runs"])
            for paragraph in paragraphs
        ).strip()
        bbox = _shape_bbox(shape, width, height)
        if text and bbox is not None:
            elements.append({"text": text, "bbox": bbox, "paragraphs": paragraphs})
    return {
        "schema": LAYOUT_EVIDENCE_SCHEMA,
        "slide": {"slide": number, "width": 1280, "height": 720},
        "elements": elements,
    }


def generate_layout_evidence(project: Path, pptx: Path) -> dict:
    """Extract exported text geometry and bind it to the current formal export receipt."""
    project = project.resolve()
    pptx = pptx.resolve()
    receipt_path = project / "exports" / "current_export_receipt.json"
    if _receipt_bound_pptx(project) != pptx:
        raise ValueError("layout evidence requires the current receipt-bound PPTX")
    layouts_dir = project / "analysis" / "pptx-layouts"
    layouts_dir.mkdir(parents=True, exist_ok=True)
    records: list[dict] = []
    with zipfile.ZipFile(pptx) as archive:
        width, height = _slide_size(archive)
        slide_parts = sorted(
            (
                (int(match.group(1)), name)
                for name in archive.namelist()
                if (match := re.fullmatch(r"ppt/slides/slide(\d+)\.xml", name))
            ),
            key=lambda item: item[0],
        )
        if not slide_parts:
            raise ValueError("exported PPTX has no slides")
        expected_files: set[str] = set()
        for number, name in slide_parts:
            layout = _slide_layout(ET.fromstring(archive.read(name)), number, width, height)
            filename = f"P{number:02d}.layout.json"
            expected_files.add(filename)
            path = layouts_dir / filename
            _atomic_write_json(path, layout)
            records.append(
                {
                    "slide": number,
                    "file": filename,
                    "sha256": _sha256(path),
                    "element_count": len(layout["elements"]),
                }
            )
    for stale in layouts_dir.glob("*.layout.json"):
        if stale.name not in expected_files:
            stale.unlink()
    manifest = {
        "schema": LAYOUT_EVIDENCE_SCHEMA,
        "status": "passed",
        "project": str(project),
        "pptx": str(pptx.relative_to(project)),
        "pptx_sha256": _sha256(pptx),
        "export_receipt": str(receipt_path.relative_to(project)),
        "export_receipt_sha256": _sha256(receipt_path),
        "coordinate_space": {"width": 1280, "height": 720},
        "slides": records,
    }
    _atomic_write_json(layouts_dir / "manifest.json", manifest)
    return manifest


def _layout_evidence_failures(
    project: Path | None,
    pptx: Path,
    layouts_dir: Path | None,
    layout_paths: list[Path],
) -> list[dict]:
    if project is None or layouts_dir is None:
        return []
    manifest_path = layouts_dir / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return [{"id": "missing-layout-evidence-manifest", "message": str(exc)}]
    receipt_path = project / "exports" / "current_export_receipt.json"
    failures: list[dict] = []
    if manifest.get("pptx_sha256") != _sha256(pptx):
        failures.append({"id": "stale-layout-evidence-pptx"})
    if not receipt_path.is_file() or manifest.get("export_receipt_sha256") != _sha256(receipt_path):
        failures.append({"id": "stale-layout-evidence-receipt"})
    declared = manifest.get("slides")
    declared_hashes = {
        str(item.get("file")): str(item.get("sha256"))
        for item in declared if isinstance(item, dict)
    } if isinstance(declared, list) else {}
    actual_names = {path.name for path in layout_paths}
    if actual_names != set(declared_hashes):
        failures.append({"id": "stale-layout-evidence-files"})
    for path in layout_paths:
        if declared_hashes.get(path.name) != _sha256(path):
            failures.append({"id": "stale-layout-evidence-file", "file": path.name})
    return failures


def _font_pair(theme_root: ET.Element, role: str) -> tuple[str, str]:
    node = theme_root.find(f".//a:fontScheme/a:{role}Font", NS)
    if node is None:
        return "", ""
    latin = node.find("a:latin", NS)
    east_asian = node.find("a:ea", NS)
    return (
        "" if latin is None else latin.attrib.get("typeface", ""),
        "" if east_asian is None else east_asian.attrib.get("typeface", ""),
    )


def _theme_fonts_from_pptx(path: Path, failures: list[dict], label: str) -> dict[str, dict[str, str]]:
    try:
        spec = load_pptx_theme_font_spec(path)
    except ThemeFontError as exc:
        failures.append(
            {"id": "invalid-theme-package", "source": label, "message": str(exc)}
        )
        return {}
    return {
        "major": {
            "latin": spec.major.latin,
            "east_asian": spec.major.ea,
            "cs": spec.major.cs,
        },
        "minor": {
            "latin": spec.minor.latin,
            "east_asian": spec.minor.ea,
            "cs": spec.minor.cs,
        },
    }


def _theme_fonts_from_native(
    path: Path,
    failures: list[dict],
) -> dict[str, dict[str, str]]:
    try:
        native = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        failures.append(
            {"id": "invalid-template-font-contract", "path": str(path), "message": str(exc)}
        )
        return {}
    contract = native.get("fontContract") if isinstance(native, dict) else None
    if isinstance(contract, dict):
        def face(role: str) -> dict[str, str]:
            value = contract.get(role)
            if not isinstance(value, dict):
                return {"latin": "", "east_asian": "", "cs": ""}
            return {
                "latin": str(value.get("latin") or "").strip(),
                "east_asian": str(value.get("east_asian") or "").strip(),
                "cs": str(value.get("cs") or "").strip(),
            }

        return {"major": face("major"), "minor": face("minor")}
    masters = native.get("masters") if isinstance(native, dict) else None
    primary = masters[0] if isinstance(masters, list) and masters else None
    theme = primary.get("theme") if isinstance(primary, dict) else None
    fonts = theme.get("fonts") if isinstance(theme, dict) else None
    if not isinstance(fonts, dict):
        failures.append(
            {
                "id": "invalid-template-font-contract",
                "path": str(path),
                "message": "Frame Pack primary Master has no Theme font contract.",
            }
        )
        return {}

    def slot(name: str) -> str:
        value = fonts.get(name, "")
        return value.strip() if isinstance(value, str) else ""

    return {
        "major": {
            "latin": slot("majorLatin"),
            "east_asian": slot("majorEastAsia") or slot("majorScriptHans"),
            "cs": slot("majorComplexScript"),
        },
        "minor": {
            "latin": slot("minorLatin"),
            "east_asian": slot("minorEastAsia") or slot("minorScriptHans"),
            "cs": slot("minorComplexScript"),
        },
    }


def _template_font_contract(
    project: Path,
    failures: list[dict],
) -> tuple[dict[str, dict[str, str]], Path | None, Path | None]:
    project = project.resolve()
    plan_path = project / "analysis" / "template_inheritance_plan.json"
    if not plan_path.is_file():
        return {}, None, None
    try:
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        failures.append(
            {"id": "invalid-template-font-contract", "message": str(exc)}
        )
        return {}, plan_path, None
    application = plan.get("application")
    if not isinstance(application, dict) or application.get("theme_policy") != "preserve-source":
        return {}, plan_path, None
    source = plan.get("source")
    if application.get("source_graph_policy") == "compiled-frame-pack":
        raw_native_path = source.get("native_structure") if isinstance(source, dict) else None
        if not isinstance(raw_native_path, str) or not raw_native_path.strip():
            failures.append(
                {
                    "id": "missing-template-font-source",
                    "message": "Frame Pack plan has no native structure font source.",
                }
            )
            return {}, plan_path, None
        candidate = Path(raw_native_path)
        native_path = candidate if candidate.is_absolute() else project / candidate
        native_path = native_path.resolve()
        try:
            native_path.relative_to(project)
        except ValueError:
            failures.append(
                {"id": "template-font-source-escapes-project", "path": str(native_path)}
            )
            return {}, plan_path, native_path
        if not native_path.is_file():
            failures.append(
                {"id": "missing-template-font-source", "path": str(native_path)}
            )
            return {}, plan_path, native_path
        fingerprints = plan.get("source_fingerprints")
        expected_hash = (
            fingerprints.get("native_structure")
            if isinstance(fingerprints, dict)
            else None
        )
        actual_hash = _sha256(native_path)
        if expected_hash and expected_hash != actual_hash:
            failures.append(
                {
                    "id": "stale-template-font-source",
                    "expected": expected_hash,
                    "actual": actual_hash,
                }
            )
        return _theme_fonts_from_native(native_path, failures), plan_path, native_path

    raw_path = source.get("pptx") if isinstance(source, dict) else None
    if not isinstance(raw_path, str) or not raw_path.strip():
        failures.append(
            {"id": "missing-template-font-source", "message": "Template plan has no source PPTX."}
        )
        return {}, plan_path, None
    candidate = Path(raw_path)
    source_path = candidate if candidate.is_absolute() else project / candidate
    source_path = source_path.resolve()
    try:
        source_path.relative_to(project)
    except ValueError:
        failures.append(
            {"id": "template-font-source-escapes-project", "path": str(source_path)}
        )
        return {}, plan_path, source_path
    if not source_path.is_file():
        failures.append(
            {"id": "missing-template-font-source", "path": str(source_path)}
        )
        return {}, plan_path, source_path
    expected_hash = source.get("sha256") if isinstance(source, dict) else None
    actual_hash = _sha256(source_path)
    if expected_hash and expected_hash != actual_hash:
        failures.append(
            {
                "id": "stale-template-font-source",
                "expected": expected_hash,
                "actual": actual_hash,
            }
        )
    return _theme_fonts_from_pptx(source_path, failures, "source-template"), plan_path, source_path


def _run_sizes(element: dict) -> list[float]:
    sizes: list[float] = []
    for paragraph in element.get("paragraphs") or []:
        paragraph_size = (paragraph.get("resolvedTextStyle") or {}).get("fontSize")
        runs = paragraph.get("runs") or []
        if runs:
            for run in runs:
                value = run.get("fontSize", paragraph_size)
                if isinstance(value, (int, float)) and value > 0:
                    sizes.append(float(value))
        elif isinstance(paragraph_size, (int, float)) and paragraph_size > 0:
            sizes.append(float(paragraph_size))
    return sizes


def _parse_csv_numbers(raw: str) -> set[int]:
    if not raw.strip():
        return set()
    return {int(item.strip()) for item in raw.split(",") if item.strip()}


def _semantic_cover_slides(project: Path | None) -> set[int]:
    """Return only pages explicitly planned as non-content cover pages."""
    if project is None:
        return set()
    plan_path = project / "deck_plan.json"
    try:
        payload = json.loads(plan_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return set()
    slides = payload.get("slides") if isinstance(payload, dict) else None
    if not isinstance(slides, list):
        return set()
    return {
        int(item["slide_number"])
        for item in slides
        if isinstance(item, dict)
        and item.get("role") == "cover"
        and isinstance(item.get("slide_number"), int)
        and item["slide_number"] > 0
    }


def _normalized_visible_text(value: object) -> str:
    return re.sub(r"\s+", "", str(value or "")).strip()


def _semantic_title_texts(project: Path | None, slide_number: int) -> list[str]:
    """Read author-declared title identity instead of guessing from page Y position."""
    if project is None:
        return []
    filename = f"P{slide_number:02d}.svg"
    source = next(
        (
            candidate
            for candidate in (
                project / "svg_output" / filename,
                project / "svg_final" / filename,
            )
            if candidate.is_file()
        ),
        None,
    )
    if source is None:
        return []
    try:
        root = ET.parse(source).getroot()
    except (OSError, ET.ParseError):
        return []
    values: list[str] = []
    for element in root.iter():
        element_id = element.get("id") or ""
        if element.get("data-pptx-role") != "title" and not element_id.startswith(
            "pptx-title-"
        ):
            continue
        text = _normalized_visible_text("".join(element.itertext()))
        if text and text not in values:
            values.append(text)
    return values


def _run_typeface(run: ET.Element, slot: str) -> str:
    properties = run.find("a:rPr", NS)
    if properties is None:
        return ""
    node = properties.find(f"a:{slot}", NS)
    return "" if node is None else node.attrib.get("typeface", "")


def _explicit_font_slots(properties: ET.Element) -> dict[str, tuple[bool, str]]:
    """Return presence and value for three direct DrawingML font slots."""
    slots: dict[str, tuple[bool, str]] = {}
    for slot in ("latin", "ea", "cs"):
        node = properties.find(f"a:{slot}", NS)
        slots[slot] = (
            node is not None,
            "" if node is None else node.attrib.get("typeface", ""),
        )
    return slots


def _explicit_run_font_slots(run: ET.Element) -> dict[str, tuple[bool, str]]:
    properties = run.find("a:rPr", NS)
    return {} if properties is None else _explicit_font_slots(properties)


def _expected_font_contract(
    args: argparse.Namespace,
    failures: list[dict],
) -> tuple[dict[str, dict[str, str]], Path | None]:
    project_raw = getattr(args, "project", None)
    if not project_raw:
        pair = {
            "latin": args.latin_font,
            "east_asian": args.chinese_font,
            "cs": args.latin_font,
        }
        return {"major": dict(pair), "minor": dict(pair)}, None

    project = Path(project_raw).resolve()
    lock_path = project / "spec_lock.md"
    try:
        spec = load_theme_font_spec(project)
    except ThemeFontError as exc:
        failures.append({"id": "invalid-font-contract", "message": str(exc)})
        return {}, lock_path
    if spec is None:
        failures.append(
            {
                "id": "missing-font-contract",
                "message": "spec_lock.md has no complete typography font family contract",
            }
        )
        return {}, lock_path
    return {
        "major": {
            "latin": spec.major.latin,
            "east_asian": spec.major.ea,
            "cs": spec.major.cs,
        },
        "minor": {
            "latin": spec.minor.latin,
            "east_asian": spec.minor.ea,
            "cs": spec.minor.cs,
        },
    }, lock_path


def validate(args: argparse.Namespace) -> dict:
    failures: list[dict] = []
    warnings: list[dict] = []
    theme_fonts: dict[str, dict[str, str]] = {}
    expected_fonts, lock_path = _expected_font_contract(args, failures)
    template_fonts: dict[str, dict[str, str]] = {}
    template_plan_path: Path | None = None
    template_source_path: Path | None = None
    if getattr(args, "project", None):
        template_fonts, template_plan_path, template_source_path = _template_font_contract(
            Path(args.project).resolve(),
            failures,
        )
    allowed_latin = {
        pair["latin"] for pair in expected_fonts.values() if pair.get("latin")
    }
    allowed_east_asian = {
        pair["east_asian"]
        for pair in expected_fonts.values()
        if pair.get("east_asian")
    }
    allowed_cs = {
        pair["cs"] for pair in expected_fonts.values() if pair.get("cs")
    }

    pptx_slide_numbers: set[int] = set()
    with zipfile.ZipFile(args.pptx) as archive:
        theme_name = "ppt/theme/theme1.xml"
        if theme_name not in archive.namelist():
            failures.append({"id": "missing-theme", "message": f"Missing {theme_name}"})
        else:
            theme_root = ET.fromstring(archive.read(theme_name))
            for role in ("major", "minor"):
                latin, east_asian = _font_pair(theme_root, role)
                node = theme_root.find(f".//a:fontScheme/a:{role}Font", NS)
                cs_node = None if node is None else node.find("a:cs", NS)
                cs = "" if cs_node is None else cs_node.attrib.get("typeface", "")
                theme_fonts[role] = {
                    "latin": latin,
                    "east_asian": east_asian,
                    "cs": cs,
                }
                expected = expected_fonts.get(role)
                if expected and latin != expected["latin"]:
                    failures.append({"id": "latin-theme-font", "role": role, "expected": expected["latin"], "actual": latin})
                if expected and east_asian != expected["east_asian"]:
                    failures.append({"id": "east-asian-theme-font", "role": role, "expected": expected["east_asian"], "actual": east_asian})
                if expected and cs != expected["cs"]:
                    failures.append({"id": "complex-script-theme-font", "role": role, "expected": expected["cs"], "actual": cs})

        for role in ("major", "minor"):
            source_pair = template_fonts.get(role)
            expected_pair = expected_fonts.get(role)
            actual_pair = theme_fonts.get(role)
            if source_pair and expected_pair:
                for slot in ("latin", "east_asian"):
                    if source_pair.get(slot) != expected_pair.get(slot):
                        failures.append(
                            {
                                "id": "spec-template-font-drift",
                                "role": role,
                                "slot": slot,
                                "source_template": source_pair.get(slot),
                                "spec_lock": expected_pair.get(slot),
                            }
                        )
            if source_pair and actual_pair:
                for slot in ("latin", "east_asian", "cs"):
                    if source_pair.get(slot) != actual_pair.get(slot):
                        failures.append(
                            {
                                "id": "template-theme-font-drift",
                                "role": role,
                                "slot": slot,
                                "source_template": source_pair.get(slot),
                                "exported_pptx": actual_pair.get(slot),
                            }
                        )

        for name in archive.namelist():
            if not name.startswith("ppt/slides/slide") or not name.endswith(".xml"):
                continue
            match = re.fullmatch(r"ppt/slides/slide(\d+)\.xml", name)
            if match:
                pptx_slide_numbers.add(int(match.group(1)))
            root = ET.fromstring(archive.read(name))
            for tag in ("latin", "ea", "cs"):
                for node in root.findall(f".//a:{tag}", NS):
                    actual = node.attrib.get("typeface", "")
                    if actual.startswith("+") and actual not in THEME_TOKENS[tag]:
                        failures.append(
                            {
                                "id": "theme-token-slot-mismatch",
                                "part": name,
                                "slot": tag,
                                "allowed": sorted(THEME_TOKENS[tag]),
                                "actual": actual,
                            }
                        )

            for property_tag in ("rPr", "defRPr", "endParaRPr"):
                for property_index, properties in enumerate(
                    root.findall(f".//a:{property_tag}", NS),
                    start=1,
                ):
                    slots = _explicit_font_slots(properties)
                    if not any(present for present, _value in slots.values()):
                        continue
                    for slot in ("latin", "ea", "cs"):
                        present, _value = slots[slot]
                        if not present:
                            failures.append(
                                {
                                    "id": "missing-drawingml-font-slot",
                                    "part": name,
                                    "property": property_tag,
                                    "property_index": property_index,
                                    "slot": slot,
                                    "message": (
                                        "An explicitly styled DrawingML text property "
                                        "must write the full a:latin / a:ea / a:cs "
                                        "font-slot contract."
                                    ),
                                }
                            )

            for run_index, run in enumerate(root.findall(".//a:r", NS), start=1):
                text_node = run.find("a:t", NS)
                text = "" if text_node is None else (text_node.text or "")
                slots = _explicit_run_font_slots(run)
                if text.strip() and slots.get("cs", (False, ""))[0]:
                    actual_cs = slots["cs"][1]
                    if actual_cs and actual_cs not in {*allowed_cs, "+mj-cs", "+mn-cs"}:
                        failures.append(
                            {
                                "id": "complex-script-run-font",
                                "part": name,
                                "run": run_index,
                                "expected": sorted(allowed_cs),
                                "actual": actual_cs,
                                "text": text,
                            }
                        )
                has_cjk = bool(CJK_RE.search(text))
                has_latin_or_digit = bool(LATIN_OR_DIGIT_RE.search(text))
                if has_cjk and has_latin_or_digit:
                    failures.append(
                        {
                            "id": "mixed-script-unsegmented",
                            "part": name,
                            "run": run_index,
                            "text": text,
                            "message": "Chinese and Latin/digits must be split into script-specific runs.",
                        }
                    )
                    continue

                if has_cjk:
                    actual = _run_typeface(run, "ea")
                    if actual and actual not in {*allowed_east_asian, "+mj-ea", "+mn-ea"}:
                        failures.append(
                            {
                                "id": "chinese-run-font",
                                "part": name,
                                "run": run_index,
                                "expected": sorted(allowed_east_asian),
                                "actual": actual,
                                "text": text,
                            }
                        )
                elif has_latin_or_digit:
                    actual = _run_typeface(run, "latin")
                    if actual and actual not in {*allowed_latin, "+mj-lt", "+mn-lt"}:
                        failures.append(
                            {
                                "id": "latin-run-font",
                                "part": name,
                                "run": run_index,
                                "expected": sorted(allowed_latin),
                                "actual": actual,
                                "text": text,
                            }
                        )

    project_path = (
        Path(args.project).resolve()
        if getattr(args, "project", None)
        else None
    )
    cover_slides = _parse_csv_numbers(args.cover_slides)
    if not cover_slides:
        cover_slides = _semantic_cover_slides(project_path)
    title_exceptions = _parse_csv_numbers(args.title_exceptions)
    slide_reports: list[dict] = []
    layouts_dir = Path(args.layouts_dir) if getattr(args, "layouts_dir", None) else None
    layout_paths = (
        sorted(layouts_dir.glob("*.layout.json"))
        if getattr(args, "layouts_dir", None)
        else []
    )
    failures.extend(
        _layout_evidence_failures(
            project_path,
            Path(args.pptx).resolve(),
            layouts_dir,
            layout_paths,
        )
    )
    layouts_by_slide: dict[int, tuple[Path, dict]] = {}
    for layout_path in layout_paths:
        layout = json.loads(layout_path.read_text(encoding="utf-8"))
        slide_number = int((layout.get("slide") or {}).get("slide", len(layouts_by_slide) + 1))
        if slide_number in layouts_by_slide:
            failures.append(
                {
                    "id": "duplicate-slide-layout-evidence",
                    "slide": slide_number,
                    "files": [layouts_by_slide[slide_number][0].name, layout_path.name],
                }
            )
            continue
        layouts_by_slide[slide_number] = (layout_path, layout)

    if not pptx_slide_numbers:
        failures.append(
            {
                "id": "missing-pptx-slides",
                "message": "Typography validation requires at least one exported slide.",
            }
        )
    missing_layouts = sorted(pptx_slide_numbers - set(layouts_by_slide))
    if missing_layouts:
        failures.append(
            {
                "id": "missing-slide-layout-evidence",
                "slides": missing_layouts,
                "message": "Every exported slide requires non-empty typography layout evidence.",
            }
        )

    for slide_number in sorted(pptx_slide_numbers & set(layouts_by_slide)):
        _layout_path, layout = layouts_by_slide[slide_number]
        if slide_number in cover_slides:
            slide_reports.append({"slide": slide_number, "role": "cover", "status": "skipped"})
            continue

        elements = [element for element in layout.get("elements", []) if str(element.get("text", "")).strip()]
        semantic_title_texts = _semantic_title_texts(project_path, slide_number)
        if semantic_title_texts:
            semantic_set = set(semantic_title_texts)
            title_candidates = [
                element
                for element in elements
                if _normalized_visible_text(element.get("text")) in semantic_set
            ]
            title_detection = "semantic-source-match"
        else:
            title_candidates = [element for element in elements if (element.get("bbox") or [0, 999])[1] < 90]
            title_detection = "legacy-top-band"
        semantic_title_missing = bool(semantic_title_texts and not title_candidates)
        if semantic_title_missing:
            failures.append(
                {
                    "id": "semantic-title-missing-from-export",
                    "slide": slide_number,
                    "expected_text": semantic_title_texts,
                    "message": (
                        "The source SVG declares a semantic title, but the exported PPTX "
                        "layout evidence does not contain matching title text."
                    ),
                }
            )
        title_size = max((size for element in title_candidates for size in _run_sizes(element)), default=0.0)
        body_sizes = [
            size
            for element in elements
            if element not in title_candidates
            and 90 <= (element.get("bbox") or [0, 999])[1] < 650
            for size in _run_sizes(element)
        ]
        median_body = statistics.median(body_sizes) if body_sizes else 0.0
        slide_report = {
            "slide": slide_number,
            "title_px": title_size,
            "median_body_px": median_body,
            "title_detection": title_detection,
        }

        if (
            slide_number not in title_exceptions
            and not semantic_title_missing
            and title_size < args.min_title_px
        ):
            failures.append({"id": "title-too-small", "slide": slide_number, "minimum": args.min_title_px, "actual": title_size})
        elif title_size < args.target_title_px:
            warnings.append({"id": "title-below-target", "slide": slide_number, "target": args.target_title_px, "actual": title_size})
        minimum_body = float(args.min_body_median_px)
        target_body = float(
            getattr(args, "target_body_median_px", TARGET_BODY_MEDIAN_PX)
        )
        if median_body and median_body < minimum_body:
            failures.append(
                {
                    "id": "body-too-small",
                    "slide": slide_number,
                    "minimum_median": minimum_body,
                    "actual": median_body,
                }
            )
        elif median_body and median_body < target_body:
            warnings.append(
                {
                    "id": "body-below-target",
                    "slide": slide_number,
                    "target_median": target_body,
                    "actual": median_body,
                }
            )

        slide_report["status"] = "passed" if not any(item.get("slide") == slide_number for item in failures) else "failed"
        slide_reports.append(slide_report)

    return {
        "schema": REPORT_SCHEMA,
        "schema_version": 3,
        "status": "passed" if not failures else "failed",
        "pptx": str(Path(args.pptx).resolve()),
        "project": (
            str(Path(args.project).resolve())
            if getattr(args, "project", None)
            else None
        ),
        "source_fingerprint": {
            "algorithm": "sha256",
            "pptx_sha256": _sha256(Path(args.pptx)),
            "spec_lock_sha256": (
                _sha256(lock_path) if lock_path is not None and lock_path.is_file() else None
            ),
            "template_inheritance_plan_sha256": (
                _sha256(template_plan_path)
                if template_plan_path is not None and template_plan_path.is_file()
                else None
            ),
            "source_template_sha256": (
                _sha256(template_source_path)
                if template_source_path is not None
                and template_source_path.is_file()
                and template_source_path.suffix.casefold() == ".pptx"
                else None
            ),
            "native_template_structure_sha256": (
                _sha256(template_source_path)
                if template_source_path is not None
                and template_source_path.is_file()
                and template_source_path.suffix.casefold() == ".json"
                else None
            ),
            "layouts": [
                {"file": path.name, "sha256": _sha256(path)}
                for path in layout_paths
            ],
        },
        "expected_fonts": expected_fonts,
        "template_fonts": template_fonts,
        "theme_fonts": theme_fonts,
        "thresholds": {
            "minimum_body_median_px": float(args.min_body_median_px),
            "target_body_median_px": float(
                getattr(args, "target_body_median_px", TARGET_BODY_MEDIAN_PX)
            ),
        },
        "slides": slide_reports,
        "warnings": warnings,
        "failures": failures,
    }


def validate_project(project: Path, pptx: Path) -> dict:
    """Recompute the production typography contract for one exported deck."""
    project = project.resolve()
    return validate(
        argparse.Namespace(
            pptx=str(pptx.resolve()),
            layouts_dir=str(project / "analysis" / "pptx-layouts"),
            project=str(project),
            chinese_font=default_east_asian_font(),
            latin_font=DEFAULT_LATIN_FONT,
            min_title_px=MIN_TITLE_PX,
            target_title_px=TARGET_TITLE_PX,
            min_body_median_px=MIN_BODY_MEDIAN_PX,
            target_body_median_px=TARGET_BODY_MEDIAN_PX,
            cover_slides="",
            title_exceptions="",
        )
    )


def _receipt_bound_pptx(project: Path) -> Path:
    project = project.resolve()
    receipt_path = project / "exports" / "current_export_receipt.json"
    try:
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
        if receipt.get("status") != "passed":
            raise ValueError("export receipt status is not passed")
        output = receipt["output"]
        raw_path = Path(str(output["path"]))
        expected_sha256 = str(output["sha256"])
    except (OSError, KeyError, TypeError, json.JSONDecodeError) as exc:
        raise ValueError(f"invalid export receipt {receipt_path}: {exc}") from exc
    pptx = raw_path if raw_path.is_absolute() else project / raw_path
    pptx = pptx.resolve()
    try:
        pptx.relative_to(project)
    except ValueError as exc:
        raise ValueError("export receipt PPTX escapes the project directory") from exc
    if not pptx.is_file() or _sha256(pptx) != expected_sha256:
        raise ValueError("export receipt PPTX is missing or has a stale SHA-256")
    return pptx


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate Catalyst finance-PPT font routing and readable type sizes.")
    parser.add_argument("pptx", nargs="?")
    parser.add_argument("layouts_dir", nargs="?")
    parser.add_argument("--project")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--chinese-font", default=default_east_asian_font())
    parser.add_argument("--latin-font", default=DEFAULT_LATIN_FONT)
    parser.add_argument("--min-title-px", type=float, default=MIN_TITLE_PX)
    parser.add_argument("--target-title-px", type=float, default=TARGET_TITLE_PX)
    parser.add_argument(
        "--min-body-median-px",
        type=float,
        default=MIN_BODY_MEDIAN_PX,
    )
    parser.add_argument(
        "--target-body-median-px",
        type=float,
        default=TARGET_BODY_MEDIAN_PX,
    )
    parser.add_argument("--cover-slides", default="")
    parser.add_argument("--title-exceptions", default="")
    parser.add_argument("--prepare-layout-evidence", action="store_true")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    if args.pptx is None:
        if not args.project:
            parser.error("pptx is required unless --project resolves current_export_receipt.json")
        try:
            args.pptx = str(_receipt_bound_pptx(Path(args.project).resolve()))
        except ValueError as exc:
            parser.error(str(exc))
    if args.layouts_dir is None and args.project:
        args.layouts_dir = str(Path(args.project).resolve() / "analysis" / "pptx-layouts")
    if args.prepare_layout_evidence:
        if not args.project:
            parser.error("--prepare-layout-evidence requires --project")
        try:
            manifest = generate_layout_evidence(
                Path(args.project).resolve(),
                Path(args.pptx).resolve(),
            )
        except (OSError, ValueError, zipfile.BadZipFile, ET.ParseError) as exc:
            parser.error(str(exc))
        print(
            json.dumps(manifest, ensure_ascii=False, indent=2)
            if args.json
            else f"passed: generated {len(manifest['slides'])} slide layout evidence files"
        )
        return 0
    report = validate(args)
    if args.output is not None:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"{report['status']}: {len(report['failures'])} failures, {len(report['warnings'])} warnings")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main())
