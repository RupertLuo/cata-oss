#!/usr/bin/env python3
# Boundary: deterministic PPT Pro page lifecycle and receipts; never owns Catalyst server, UI, or authored slide content.
"""Open and close a single Catalyst slide-authoring lease.

Boundary: deterministic standalone Skill authoring control. It records one-page
leases and receipts and may normalize non-visible SVG contract metadata, but it
never creates or edits visible slide content.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import secrets
import shutil
import sys
import time
from xml.etree import ElementTree as ET


LEASE_SCHEMA = "catalyst.page-authoring-lease.v2"
RECEIPT_SCHEMA = "catalyst.page-authoring-receipt.v2"
FREEZE_SCHEMA = "catalyst.page-authoring-freeze.v1"
REVIEW_SCHEMA = "catalyst.page-authoring-review.v1"
LEGACY_LEASE_SCHEMA = "catalyst.page-authoring-lease.v1"
LEGACY_RECEIPT_SCHEMA = "catalyst.page-authoring-receipt.v1"
STRUCTURAL_ROLES = {
    "cover", "agenda", "section-divider", "section", "closing", "appendix-divider"
}
CREATE_ROUTES = {"direct-create", "full-create"}
SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts.validate import evidence_contracts as EVIDENCE
from scripts.validate import content_density_gate as CONTENT_DENSITY_GATE
from scripts.validate import financial_text_integrity_gate as FINANCIAL_TEXT_GATE
from scripts.author.deterministic_failure_receipt import require_mutation_allowed
from scripts.engine_paths import engine_environment, resolve_engine_paths
from scripts.presentation_engine import native_payloads as NATIVE_PAYLOADS
from scripts.presentation_engine.atomic_publish import write_json_atomically
from scripts import process_control as PROCESS


ENGINE_PATHS = resolve_engine_paths(SKILL_ROOT)
QUALITY_CHECKER = ENGINE_PATHS.scripts / "svg_quality_checker.py"
GEOMETRY_CHECKER = SKILL_ROOT / "scripts" / "validate" / "layout_geometry_gate.py"
RENDER_SCRIPT = SKILL_ROOT / "scripts" / "presentation_engine" / "visual_review.py"
REPAIR_TARGET_KEYS = (
    "id",
    "file",
    "element",
    "container",
    "obstacle",
    "axis",
    "token",
    "text_index",
    "message",
)


def require_no_terminal_deterministic_failure(project: Path, operation: str) -> None:
    """Compatibility alias for the shared fail-closed mutation guard."""
    require_mutation_allowed(project, operation)


def load_geometry_gate():
    path = GEOMETRY_CHECKER
    spec = importlib.util.spec_from_file_location("catalyst_page_geometry_gate", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load page geometry gate: {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


GEOMETRY_GATE = load_geometry_gate()


def page_title_contract(
    project: Path,
    page: str,
    *,
    candidate: bool,
) -> dict[str, object] | None:
    """Load the exact Planning/scaffold title contract for one gate run."""
    suffix = "candidate-scaffold" if candidate else "scaffold"
    path = project / "analysis" / "layout-geometry" / f"{page}.{suffix}.json"
    if not path.is_file():
        return None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"invalid page scaffold evidence for {page}: {exc}") from exc
    contract = payload.get("contract") if isinstance(payload, dict) else None
    title_contract = contract.get("content_header") if isinstance(contract, dict) else None
    if title_contract is None:
        return None
    if not isinstance(title_contract, dict):
        raise RuntimeError(f"invalid content-header contract for {page}")
    return title_contract


def _first_svg_number(raw: str | None) -> float | None:
    if not isinstance(raw, str):
        return None
    token = raw.replace(",", " ").split()
    if not token:
        return None
    try:
        return float(token[0])
    except ValueError:
        return None


def _inherited_svg_attribute(
    element: ET.Element,
    parents: dict[ET.Element, ET.Element],
    name: str,
    default: str,
) -> str:
    current: ET.Element | None = element
    while current is not None:
        value = current.attrib.get(name)
        if isinstance(value, str) and value.strip():
            return value.strip()
        current = parents.get(current)
    return default


def _svg_number(value: float) -> str:
    return f"{value:.3f}".rstrip("0").rstrip(".")


def _subtree_geometry(
    element: ET.Element,
    parent_transform: GEOMETRY_GATE.Transform,
    records: list[
        tuple[ET.Element, ET.Element | None, GEOMETRY_GATE.Box]
    ],
    parent: ET.Element | None = None,
) -> GEOMETRY_GATE.Box | None:
    """Return the same transformed union box used by the geometry gate."""
    local_transform, _warnings = GEOMETRY_GATE.parse_transform(element.get("transform"))
    transform = parent_transform.then(local_transform)
    raw = GEOMETRY_GATE.raw_element_box(element)
    own = None if raw is None else GEOMETRY_GATE.transform_box(raw, transform)
    children = [
        box
        for child in element
        if (box := _subtree_geometry(child, transform, records, element)) is not None
    ]
    box = GEOMETRY_GATE.union_boxes(([own] if own is not None else []) + children)
    if box is not None:
        records.append((element, parent, box))
    return box


def _local_descendant_box(element: ET.Element) -> GEOMETRY_GATE.Box | None:
    boxes: list[GEOMETRY_GATE.Box] = []
    for child in element:
        records: list[
            tuple[ET.Element, ET.Element | None, GEOMETRY_GATE.Box]
        ] = []
        box = _subtree_geometry(child, GEOMETRY_GATE.Transform(), records)
        if box is not None:
            boxes.append(box)
    return GEOMETRY_GATE.union_boxes(boxes)


def _append_token(element: ET.Element, attribute: str, token: str) -> None:
    existing = [value for value in (element.get(attribute) or "").split() if value]
    if token not in existing:
        element.set(attribute, " ".join([*existing, token]))


def _is_inherited_template_structure(
    element: ET.Element,
    parents: dict[ET.Element, ET.Element],
) -> bool:
    """Return whether mechanical layout metadata must leave this subtree alone."""
    current: ET.Element | None = element
    while current is not None:
        if GEOMETRY_GATE.local_name(current.tag) == "defs":
            return True
        if current.get("data-pptx-layer") in {"master", "layout"}:
            return True
        if current.get("data-pptx-placeholder") is not None:
            return True
        current = parents.get(current)
    return False


def _plain_path_mislabeled_as_connector(
    element: ET.Element,
    parents: dict[ET.Element, ET.Element],
) -> bool:
    """Return whether connector metadata can be removed without visual change.

    Ordinary author-drawn lines, axes, gridlines, and separators are already
    natively editable as SVG line/path geometry.  Treating them as PowerPoint
    connectors without a preset or preserved custom geometry makes export fail
    without adding any connection semantics.
    """
    if element.get("data-pptx-object") != "connector":
        return False
    if GEOMETRY_GATE.local_name(element.tag) not in {"line", "path", "polyline"}:
        return False
    if _is_inherited_template_structure(element, parents):
        return False
    if element.get(NATIVE_PAYLOADS.NATIVE_RECORD_REF_ATTRIBUTE) is not None:
        return False
    if element.get("data-pptx-prst") is not None:
        return False
    if element.get("data-pptx-geometry-kind") == "custom":
        return False
    if any(
        element.get(attribute) is not None
        for attribute in (
            "data-pptx-custgeom",
            "data-pptx-custgeom-ref",
            "data-pptx-start-shape-id",
            "data-pptx-start-site",
            "data-pptx-end-shape-id",
            "data-pptx-end-site",
        )
    ):
        return False
    return True


def repair_candidate_mechanical_metadata(path: Path) -> list[dict[str, object]]:
    """Add inferable IDs, frames, safe boxes, and anchors without visual changes.

    The native exporter already derives an editable text box from the same
    baseline, anchor, and font-size inputs. Persisting that box as
    ``data-pptx-frame`` makes the no-wrap contract explicit and prevents a model
    from redrawing a page merely to add mechanical metadata. Ambiguous text
    without numeric x/y coordinates remains untouched and is returned by the
    normal validator for model repair.
    """
    tree = ET.parse(path)
    root = tree.getroot()
    parents = {child: parent for parent in root.iter() for child in parent}
    repairs: list[dict[str, object]] = []
    for index, element in enumerate(root.iter(), start=1):
        if not _plain_path_mislabeled_as_connector(element, parents):
            continue
        element.attrib.pop("data-pptx-object", None)
        repairs.append(
            {
                "id": "plain-path-mislabeled-as-connector",
                "element": element.get("id") or f"{GEOMETRY_GATE.local_name(element.tag)}[{index}]",
                "repair": "removed data-pptx-object=connector; retained editable path geometry",
            }
        )
    existing_ids = {
        value.strip()
        for element in root.iter()
        if isinstance((value := element.attrib.get("id")), str) and value.strip()
    }
    role_counters: dict[str, int] = {}
    for element in root.iter():
        role = (element.attrib.get("data-pptx-role") or "").strip().lower()
        if not role or (element.attrib.get("id") or "").strip():
            continue
        token = re.sub(r"[^a-z0-9-]+", "-", role).strip("-") or "role"
        role_counters[token] = role_counters.get(token, 0) + 1
        sequence = role_counters[token]
        candidate = f"pptx-{token}-{sequence:02d}"
        while candidate in existing_ids:
            sequence += 1
            candidate = f"pptx-{token}-{sequence:02d}"
        role_counters[token] = sequence
        element.set("id", candidate)
        existing_ids.add(candidate)
        repairs.append(
            {
                "id": "semantic-role-missing-stable-id",
                "element": candidate,
                "role": role,
            }
        )
    container_sequence = 0
    for element in root.iter():
        if (
            GEOMETRY_GATE.local_name(element.tag) == "g"
            and element.get("data-layout-occupancy-zone") == "true"
            and not (element.get("data-layout-container") or "").strip()
        ):
            container_sequence += 1
            stem = re.sub(
                r"[^a-z0-9-]+",
                "-",
                (element.get("id") or f"zone-{container_sequence}").lower(),
            ).strip("-")
            container_id = f"{stem or 'zone'}-container"
            element.set("data-layout-container", container_id)
            repairs.append(
                {
                    "id": "occupancy-zone-missing-container",
                    "element": element.get("id") or "g",
                    "container": container_id,
                }
            )
    for element in root.iter():
        container_id = (element.get("data-layout-container") or "").strip()
        values = GEOMETRY_GATE.number_list(element.get("data-layout-safe-box"))
        if not container_id or (len(values) == 4 and values[2] > 0 and values[3] > 0):
            continue
        box = _local_descendant_box(element)
        if box is None or box.width <= 0 or box.height <= 0:
            continue
        safe_box = " ".join(
            _svg_number(value) for value in (box.x, box.y, box.width, box.height)
        )
        element.set("data-layout-safe-box", safe_box)
        repairs.append(
            {
                "id": "missing-container-safe-box",
                "container": container_id,
                "safe_box": safe_box,
            }
        )
    records: list[
        tuple[ET.Element, ET.Element | None, GEOMETRY_GATE.Box]
    ] = []
    _subtree_geometry(root, GEOMETRY_GATE.Transform(), records)
    for element in root.iter():
        if not _is_inherited_template_structure(element, parents):
            continue
        for axis in ("x", "y"):
            attribute = f"data-layout-align-{axis}"
            tokens = GEOMETRY_GATE.split_tokens(element.get(attribute))
            retained = [token for token in tokens if not token.startswith(f"auto-{axis}-")]
            if retained == tokens:
                continue
            if retained:
                element.set(attribute, ",".join(retained))
            else:
                element.attrib.pop(attribute, None)
            repairs.append(
                {
                    "id": "inherited-template-auto-alignment",
                    "element": element.get("id") or GEOMETRY_GATE.local_name(element.tag),
                    "axis": axis,
                }
            )
    token_counts: dict[tuple[str, str], int] = {}
    for element, _parent, _box in records:
        if _is_inherited_template_structure(element, parents):
            continue
        for axis in ("x", "y"):
            for token in GEOMETRY_GATE.split_tokens(
                element.get(f"data-layout-align-{axis}")
            ):
                token_counts[(axis, token)] = token_counts.get((axis, token), 0) + 1
    if not any(count >= 2 for count in token_counts.values()):
        ordered = list(reversed(records))
        for axis in ("x", "y"):
            by_parent: dict[
                int, list[tuple[ET.Element, GEOMETRY_GATE.Box]]
            ] = {}
            for element, parent, box in ordered:
                if (
                    parent is None
                    or element is root
                    or _is_inherited_template_structure(element, parents)
                ):
                    continue
                by_parent.setdefault(id(parent), []).append((element, box))
            token_number = 0
            for siblings in by_parent.values():
                remaining = list(siblings)
                while remaining:
                    element, box = remaining.pop(0)
                    value = box.x if axis == "x" else box.y
                    aligned = [(element, box)]
                    rest: list[tuple[ET.Element, GEOMETRY_GATE.Box]] = []
                    for candidate, candidate_box in remaining:
                        candidate_value = (
                            candidate_box.x if axis == "x" else candidate_box.y
                        )
                        if abs(candidate_value - value) <= 0.5:
                            aligned.append((candidate, candidate_box))
                        else:
                            rest.append((candidate, candidate_box))
                    remaining = rest
                    if len(aligned) < 2:
                        continue
                    token_number += 1
                    token = f"auto-{axis}-{token_number:02d}"
                    attribute = f"data-layout-align-{axis}"
                    for candidate, _candidate_box in aligned:
                        _append_token(candidate, attribute, token)
                    repairs.append(
                        {
                            "id": "missing-alignment-relationships",
                            "axis": axis,
                            "token": token,
                            "elements": [
                                candidate.get("id")
                                or GEOMETRY_GATE.local_name(candidate.tag)
                                for candidate, _candidate_box in aligned
                            ],
                        }
                    )
    text_tag = "{http://www.w3.org/2000/svg}text"
    for index, element in enumerate(root.iter(text_tag), start=1):
        if element.get(NATIVE_PAYLOADS.NATIVE_RECORD_REF_ATTRIBUTE) is not None:
            # A compact native record is the sole authority for native PPTX
            # attributes.  Older mechanical repair runs could duplicate the
            # record-backed frame inline, which makes hydration fail before the
            # quality gate can inspect the page.  Remove only the field this
            # helper owns and never synthesize another inline native frame.
            if element.attrib.pop("data-pptx-frame", None) is not None:
                repairs.append(
                    {
                        "id": "native-record-duplicate-financial-frame",
                        "element": element.attrib.get("id") or f"text[{index}]",
                    }
                )
            continue
        text = FINANCIAL_TEXT_GATE._text(element)
        if (
            not text
            or FINANCIAL_TEXT_GATE._in_title_block(element, parents)
            or not FINANCIAL_TEXT_GATE._at_risk(text)
            or element.attrib.get("data-pptx-frame")
        ):
            continue
        x = _first_svg_number(element.attrib.get("x"))
        y = _first_svg_number(element.attrib.get("y"))
        if x is None or y is None:
            continue
        font_size = FINANCIAL_TEXT_GATE._font_size(element, parents)
        padding = max(1.0, font_size * 0.08)
        width = max(
            FINANCIAL_TEXT_GATE._minimum_frame_width(text, font_size),
            FINANCIAL_TEXT_GATE._estimated_width(text, font_size),
        ) + padding * 2
        height = font_size * 1.5 + padding
        anchor = _inherited_svg_attribute(
            element,
            parents,
            "text-anchor",
            "start",
        )
        frame_x = x - padding
        if anchor == "middle":
            frame_x = x - width / 2
        elif anchor == "end":
            frame_x = x - width + padding
        frame_y = y - font_size * 0.85
        frame = " ".join(
            _svg_number(value) for value in (frame_x, frame_y, width, height)
        )
        element.set("data-pptx-frame", frame)
        repairs.append(
            {
                "id": "financial-token-missing-explicit-frame",
                "element": element.attrib.get("id") or f"text[{index}]",
                "text_index": index,
                "frame": frame,
            }
        )
    if repairs:
        ET.register_namespace("", "http://www.w3.org/2000/svg")
        temporary = path.with_suffix(path.suffix + ".metadata.part")
        tree.write(temporary, encoding="utf-8", xml_declaration=False)
        temporary.replace(path)
    return repairs


def require_precomplete_financial_text(project: Path, page: str, svg: Path) -> Path:
    """Fail before receipt creation when finance text lacks a safe native frame."""
    report = (
        project
        / "analysis"
        / "page-authoring"
        / f"{page}.precomplete-financial-text.json"
    )
    spec = project / "presentation_spec.json"
    payload = FINANCIAL_TEXT_GATE.validate(svg, spec if spec.is_file() else None)
    write_json(report, payload)
    failures = payload.get("failures")
    if payload.get("status") != "passed" or not isinstance(failures, list) or failures:
        messages: list[str] = []
        if isinstance(failures, list):
            for item in failures[:4]:
                if not isinstance(item, dict):
                    continue
                identifier = str(item.get("id") or "financial-text-failure")
                text = str(item.get("text") or "").strip()
                messages.append(f"{identifier}: {text}" if text else identifier)
        detail = " | ".join(messages) if messages else "invalid financial text report"
        raise RuntimeError(
            f"cannot complete {page}: pre-complete financial text gate failed; "
            f"the authoring lease remains active. {detail}"
        )
    return report


def load_execution_journal():
    path = Path(__file__).with_name("execution_journal.py")
    spec = importlib.util.spec_from_file_location("catalyst_live_execution_journal", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load execution journal control: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


EXECUTION_JOURNAL = load_execution_journal()


def load_workflow_timing():
    path = Path(__file__).with_name("workflow_timing.py")
    spec = importlib.util.spec_from_file_location("catalyst_page_workflow_timing", path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load workflow timing control: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


WORKFLOW_TIMING = load_workflow_timing()


def sha256(path: Path) -> str:
    return EVIDENCE.sha256_file(path)


def json_sha256(payload: object) -> str:
    encoded = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def write_json(path: Path, payload: object) -> None:
    write_json_atomically(path, payload)


def structured_prototype_seed(project: Path, page: str) -> Path | None:
    """Resolve the planner-owned native prototype for a structured page."""
    plan_path = project / "analysis" / "template_inheritance_plan.json"
    if not plan_path.is_file():
        return None
    payload = json.loads(plan_path.read_text(encoding="utf-8"))
    pages = payload.get("pages") if isinstance(payload, dict) else None
    matches = [
        item
        for item in pages
        if isinstance(item, dict) and item.get("page") == page
    ] if isinstance(pages, list) else []
    if len(matches) != 1:
        raise RuntimeError(f"cannot seed {page}: template inheritance mapping is missing")
    prototype = matches[0].get("materialized_prototype")
    if not isinstance(prototype, str) or re.fullmatch(r"[A-Za-z0-9_.-]+", prototype) is None:
        raise RuntimeError(f"cannot seed {page}: invalid materialized prototype")
    source = (project / "templates" / f"{Path(prototype).stem}.svg").resolve()
    try:
        source.relative_to((project / "templates").resolve())
    except ValueError as exc:
        raise RuntimeError(f"cannot seed {page}: prototype escapes templates/") from exc
    if not source.is_file():
        raise RuntimeError(f"cannot seed {page}: prototype is missing: {source}")
    return source


def current_render_artifact(project: Path, page: str) -> Path | None:
    """Return the current hash-bound render, or None when it must be regenerated."""
    svg = project / "svg_output" / f"{page}.svg"
    render = project / "analysis" / "renders" / f"{page}.png"
    manifest_path = render.parent / "manifest.json"
    if not svg.is_file() or not render.is_file() or not manifest_path.is_file():
        return None
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    pages = manifest.get("pages") if isinstance(manifest, dict) else None
    record = pages.get(f"{page}.svg") if isinstance(pages, dict) else None
    if not isinstance(record, dict):
        return None
    source_record = str(record.get("source") or "").replace("\\", "/")
    render_record = str(record.get("render") or "").replace("\\", "/")
    if (
        source_record != f"svg_output/{page}.svg"
        or record.get("source_sha256") != sha256(svg)
        or render_record != f"analysis/renders/{page}.png"
        or record.get("render_sha256") != sha256(render)
    ):
        return None
    return render


def invalidate_current_render(project: Path, page: str) -> None:
    """Invalidate only the canonical render binding for one changed page."""
    render_root = project / "analysis" / "renders"
    (render_root / f"{page}.png").unlink(missing_ok=True)
    (render_root / "contact-sheet.png").unlink(missing_ok=True)
    manifest_path = render_root / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        manifest_path.unlink(missing_ok=True)
        return
    pages = manifest.get("pages") if isinstance(manifest, dict) else None
    if not isinstance(pages, dict):
        manifest_path.unlink(missing_ok=True)
        return
    pages.pop(f"{page}.svg", None)
    write_json(manifest_path, manifest)


def invalidate_page_dependents(project: Path, page: str, history_dir: Path) -> None:
    """Retire stale page and closeout evidence after a formal page reopen."""
    authoring_dir = project / "analysis" / "page-authoring"
    for suffix in (
        "review.json",
        "precomplete-quality.json",
        "precomplete-financial-text.json",
        "precomplete-geometry.json",
        "precomplete-density.json",
    ):
        (authoring_dir / f"{page}.{suffix}").unlink(missing_ok=True)
    density_report = project / "analysis" / "content_density_first_content_report.json"
    try:
        density_payload = json.loads(density_report.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        density_payload = None
    if isinstance(density_payload, dict) and density_payload.get("page") == page:
        density_report.unlink(missing_ok=True)
    invalidate_current_render(project, page)

    downstream = [
        project / "analysis" / "refinement_closeout_report.json",
        project / "analysis" / "visible_acceptance_report.json",
        project / "analysis" / "export_visible_acceptance_report.json",
        project / "analysis" / "export_visible_acceptance_gate_report.json",
        project / "exports" / "current_export_receipt.json",
        project / "exports" / "generation_route_proof.json",
        project / "analysis" / "workflow-control" / "deterministic_failure.json",
        project / "analysis" / "workflow-control" / "closeout_step_recovery.json",
    ]
    downstream.extend(
        sorted((project / "analysis" / "refinement-closeout").glob("*.json"))
    )
    archive_root = history_dir / "invalidated-downstream"
    for path in downstream:
        if not path.is_file():
            continue
        relative = path.relative_to(project)
        target = archive_root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(path, target)
    export_renders = project / "analysis" / "export-renders"
    if export_renders.is_dir():
        target = archive_root / "analysis" / "export-renders"
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(export_renders, target)

    workflow_state_path = project / "analysis" / "workflow-control" / "state.json"
    try:
        workflow_state = json.loads(workflow_state_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        workflow_state = None
    if isinstance(workflow_state, dict):
        changed = False
        for key in ("closeout_quality_blocker", "closeout_quality_warning"):
            if key in workflow_state:
                workflow_state.pop(key)
                changed = True
        if changed:
            workflow_state["updated_at_ns"] = time.time_ns()
            write_json(workflow_state_path, workflow_state)


def render_current_page(
    project: Path,
    page: str,
    *,
    backend: str = "officecli",
) -> Path:
    """Render one frozen page through the canonical review surface."""
    project = project.resolve()
    existing = current_render_artifact(project, page)
    if existing is not None:
        return existing
    if backend not in {"officecli", "engine"}:
        raise ValueError(f"unsupported page render backend: {backend}")
    if not RENDER_SCRIPT.is_file():
        raise RuntimeError(f"page render entry is missing: {RENDER_SCRIPT}")
    for attempt in range(1, 3):
        process = PROCESS.run(
            [
                sys.executable,
                str(RENDER_SCRIPT),
                str(project),
                "--pages",
                page,
                "--backend",
                backend,
            ],
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=engine_environment(ENGINE_PATHS),
            category="render",
            label="page-review-render",
            receipt_dir=project / "analysis" / "process-timeouts",
        )
        if process.returncode != 0:
            detail = (process.stderr or process.stdout).strip()
            raise RuntimeError(
                f"cannot render {page}: {detail or f'renderer exited with {process.returncode}'}"
            )
        rendered = current_render_artifact(project, page)
        if rendered is not None:
            return rendered
        invalidate_current_render(project, page)
    raise RuntimeError(
        f"cannot render {page}: canonical-render-incomplete after 2 attempts; "
        "SVG exists but canonical PNG/manifest/hash binding is missing or stale"
    )


def structured_pptx_project(project: Path) -> bool:
    """Return whether the execution lock declares native structured output."""
    path = project / "spec_lock.md"
    if not path.is_file():
        return False
    in_structure = False
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if line.startswith("## "):
            in_structure = line[3:].strip().casefold() == "pptx_structure"
            continue
        if in_structure and line.casefold() == "- mode: structured":
            return True
    return False


def run_svg_quality_check(svg: Path, report: Path) -> tuple[dict[str, object], list[str]]:
    """Run the existing SVG/PPTX compatibility checker for one authored file."""
    if not QUALITY_CHECKER.is_file():
        raise RuntimeError(f"SVG quality checker is missing: {QUALITY_CHECKER}")
    process = PROCESS.run(
        [
            sys.executable,
            str(QUALITY_CHECKER),
            str(svg),
            "--json-output",
            str(report),
        ],
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=engine_environment(ENGINE_PATHS),
        category="validator",
        label="svg-quality-check",
        receipt_dir=report.parent / "process-timeouts",
    )
    payload: dict[str, object] | None = None
    if report.is_file():
        try:
            candidate = json.loads(report.read_text(encoding="utf-8"))
            if isinstance(candidate, dict):
                payload = candidate
        except (OSError, UnicodeError, json.JSONDecodeError):
            payload = None
    output = ((process.stdout or "") + "\n" + (process.stderr or "")).strip()
    if payload is None:
        detail = output[-2000:] if output else "quality report is missing or invalid"
        raise RuntimeError(
            f"SVG quality checker did not produce a valid JSON object"
            f" (exit={process.returncode}): {detail}"
        )
    if (
        payload.get("schema") not in EVIDENCE.QUALITY_REPORT_SCHEMAS
        or payload.get("stage") != "final"
        or not isinstance(payload.get("summary"), dict)
        or not isinstance(payload.get("source_fingerprint"), dict)
    ):
        raise RuntimeError("SVG quality checker produced an invalid report contract")
    failures = (
        EVIDENCE.quality_report_failures(
            payload,
            expected_stage="final",
            expected_files=[svg],
            require_zero_warnings=False,
        )
        if payload is not None
        else []
    )
    if process.returncode != 0 and not failures:
        failures.append(f"SVG quality checker exited with status {process.returncode}")
    if failures:
        messages: list[str] = []
        categories = payload.get("categories") if payload is not None else None
        blocking = categories.get("blocking") if isinstance(categories, dict) else None
        issues = blocking.get("issues") if isinstance(blocking, dict) else None
        if isinstance(issues, list):
            for item in issues[:4]:
                if isinstance(item, dict) and item.get("message"):
                    messages.append(str(item["message"]))
        if not messages:
            if output:
                messages.append(output[-2000:])
        messages.extend(failures[:4])
        failures = list(dict.fromkeys(messages))
    return payload or {}, failures


def minimal_repair_targets(
    gate: str,
    failures: object,
) -> list[dict[str, object]]:
    """Return every element-level Hard target without inventing a fix."""
    targets: list[dict[str, object]] = []
    if not isinstance(failures, list):
        return targets
    for failure in failures:
        if isinstance(failure, dict):
            target = {
                key: failure[key]
                for key in REPAIR_TARGET_KEYS
                if key in failure and failure[key] not in (None, "", [])
            }
        else:
            target = {"message": " ".join(str(failure).split())}
        if target:
            targets.append({"gate": gate, **target})
    return targets


def repair_failure_context(
    report: Path,
    gate: str,
    failures: object,
) -> str:
    targets = minimal_repair_targets(gate, failures)
    return (
        f"report={report}; repair_targets="
        + json.dumps(targets, ensure_ascii=False, separators=(",", ":"))
    )


def require_precomplete_quality(project: Path, page: str, svg: Path) -> Path:
    """Fail before freeze when SVG syntax cannot survive editable PPTX export."""
    report = (
        project
        / "analysis"
        / "page-authoring"
        / f"{page}.precomplete-quality.json"
    )
    payload, failures = run_svg_quality_check(svg, report)
    if failures:
        detail = " | ".join(failures[:6])
        categories = payload.get("categories")
        blocking = categories.get("blocking") if isinstance(categories, dict) else None
        issues = blocking.get("issues") if isinstance(blocking, dict) else None
        targets = issues if isinstance(issues, list) and issues else failures
        raise RuntimeError(
            f"cannot complete {page}: pre-complete SVG quality gate failed; "
            f"the authoring lease remains active. "
            f"{repair_failure_context(report, 'quality', targets)}. {detail}"
        )
    return report


def require_precomplete_geometry(project: Path, page: str, svg: Path) -> Path:
    """Run the real layout gate before a page can be frozen."""
    report = project / "analysis" / "page-authoring" / f"{page}.precomplete-geometry.json"
    payload = GEOMETRY_GATE.validate_target(
        svg,
        title_contract=page_title_contract(project, page, candidate=False),
    )
    write_json(report, payload)
    failures = payload.get("failures")
    if payload.get("status") != "passed" or not isinstance(failures, list) or failures:
        detail = " | ".join(
            str(item.get("message") or item.get("id") or item)
            for item in failures[:4]
            if isinstance(item, dict)
        ) if isinstance(failures, list) else "invalid geometry report"
        raise RuntimeError(
            f"cannot freeze {page}: pre-freeze geometry gate failed; "
            f"the authoring lease remains active. "
            f"{repair_failure_context(report, 'geometry', failures)}. {detail}"
        )
    return report


def require_precomplete_density(project: Path, page: str, svg: Path) -> Path | None:
    """Run first-content density before freeze so failures share one repair pass."""
    try:
        first_content = first_content_page_number(project)
    except RuntimeError:
        return None
    if page_number(page) != first_content:
        return None
    report = (
        project
        / "analysis"
        / "page-authoring"
        / f"{page}.precomplete-density.json"
    )
    payload = CONTENT_DENSITY_GATE.validate_project(project, page)
    write_json(report, payload)
    write_json(
        project / "analysis" / "content_density_first_content_report.json",
        payload,
    )
    failures = payload.get("failures")
    if payload.get("status") == "failed" or (
        not isinstance(failures, list) and payload.get("status") != "not-applicable"
    ):
        detail = " | ".join(str(item) for item in (failures or [])[:4])
        raise RuntimeError(
            f"cannot freeze {page}: pre-freeze content density gate failed; "
            f"the authoring lease remains active. "
            f"{repair_failure_context(report, 'density', failures)}. "
            f"{detail or 'invalid density report'}"
        )
    return report


def require_precomplete_reports(
    project: Path,
    page: str,
    svg: Path,
) -> dict[str, Path | None]:
    """Run every existing precomplete gate once before returning any Hard failure."""
    validators = (
        ("financial-text", require_precomplete_financial_text),
        ("quality", require_precomplete_quality),
        ("geometry", require_precomplete_geometry),
        ("density", require_precomplete_density),
    )
    reports: dict[str, Path | None] = {}
    failures: list[str] = []
    for family, validator in validators:
        try:
            reports[family] = validator(project, page, svg)
        except RuntimeError as exc:
            reports[family] = None
            failures.append(f"{family}: {exc}")
    if failures:
        raise RuntimeError(
            f"cannot freeze {page}: pre-complete gates failed in one pass; "
            + " || ".join(failures)
        )
    return reports


def require_first_page_gate(project: Path, number: int) -> Path | None:
    """Require a current P01 report with no blocking errors before later pages."""
    if number <= 1:
        return None
    svg = project / "svg_output" / "P01.svg"
    if not svg.is_file():
        raise RuntimeError(f"cannot begin P{number:02d}: P01 SVG is missing")
    report_path = (
        project / "analysis" / "page-authoring" / "P01.precomplete-quality.json"
    )
    if not report_path.is_file():
        raise RuntimeError(f"cannot begin P{number:02d}: first-page gate has not run")
    _, failures = EVIDENCE.validate_quality_report_path(
        report_path,
        expected_stage="final",
        expected_files=[svg],
        require_zero_warnings=False,
    )
    if failures:
        raise RuntimeError(
            f"cannot begin P{number:02d}: first-page gate has not passed: "
            + " | ".join(failures[:4])
        )
    return report_path


def page_number(page: str) -> int:
    if len(page) != 3 or not page.startswith("P") or not page[1:].isdigit():
        raise ValueError("page must use PNN form, for example P01")
    number = int(page[1:])
    if number < 1:
        raise ValueError("page number must be positive")
    return number


def workflow_route(project: Path) -> str | None:
    spec_path = project / "presentation_spec.json"
    if not spec_path.is_file():
        return None
    try:
        spec = json.loads(spec_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"cannot determine workflow route: {exc}") from exc
    route = spec.get("workflow_route") if isinstance(spec, dict) else None
    return route if isinstance(route, str) else None


def expected_page_count(project: Path) -> int:
    """Resolve the locked create page count from the spec and deck plan."""
    counts: list[int] = []
    spec_path = project / "presentation_spec.json"
    if spec_path.is_file():
        spec = json.loads(spec_path.read_text(encoding="utf-8"))
        length = spec.get("length") if isinstance(spec, dict) else None
        slides = length.get("slides") if isinstance(length, dict) else None
        if isinstance(slides, int) and slides > 0:
            counts.append(slides)
    plan_path = project / "deck_plan.json"
    if plan_path.is_file():
        plan = json.loads(plan_path.read_text(encoding="utf-8"))
        slides = plan.get("slides") if isinstance(plan, dict) else None
        if isinstance(slides, list) and slides:
            counts.append(len(slides))
    if not counts:
        raise RuntimeError("cannot determine the locked create page count")
    if len(set(counts)) != 1:
        raise RuntimeError(f"create page count mismatch between locked artifacts: {counts}")
    return counts[0]


def requires_page_candidate(project: Path, page: str) -> bool:
    route = workflow_route(project)
    if route == "direct-create" and expected_page_count(project) <= 2:
        return False
    return route in CREATE_ROUTES and page_number(page) > 1


def normalize_repair_reason(reason: str | None) -> str:
    normalized = " ".join((reason or "").split())
    if not normalized:
        raise RuntimeError("page suffix repair requires a non-empty repair reason")
    if len(normalized) > 300:
        raise RuntimeError("page suffix repair reason must be 300 characters or fewer")
    return normalized


def authored_pages(project: Path) -> list[str]:
    svg_dir = project / "svg_output"
    return sorted(path.name for path in svg_dir.glob("P*.svg")) if svg_dir.is_dir() else []


def repair_source_evidence(
    project: Path,
    lease: dict[str, object],
) -> dict[str, str] | None:
    source_value = lease.get("repair_source")
    source_hash = lease.get("repair_source_sha256")
    reason = lease.get("repair_reason")
    if source_value is None and source_hash is None and reason is None:
        return None
    source = EVIDENCE.project_file(project, source_value)
    if (
        source is None
        or not source.is_file()
        or not isinstance(source_hash, str)
        or source_hash != sha256(source)
        or not isinstance(reason, str)
        or not reason.strip()
    ):
        raise RuntimeError("page repair source evidence is missing or stale")
    expected_history = project / "analysis" / "page-authoring" / "history"
    try:
        source.relative_to(expected_history)
    except ValueError as exc:
        raise RuntimeError("page repair source must stay under authoring history") from exc
    return {
        "path": str(source.relative_to(project)),
        "sha256": source_hash,
        "reason": reason,
    }


def transition_lease_to_repair(
    lease: dict[str, object],
    *,
    source: str,
    source_sha256: str,
    reason: str,
) -> None:
    """Rewrite live repair provenance while the archived lease keeps candidate history."""
    lease["candidate_sources_at_begin"] = []
    lease["repair_source"] = source
    lease["repair_source_sha256"] = source_sha256
    lease["repair_reason"] = reason


def first_content_page_number(project: Path) -> int:
    try:
        plan = json.loads((project / "deck_plan.json").read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"cannot determine first content page: {exc}") from exc
    slides = plan.get("slides") if isinstance(plan, dict) else None
    if not isinstance(slides, list):
        raise RuntimeError("cannot determine first content page: deck_plan slides are invalid")
    for slide in slides:
        if not isinstance(slide, dict):
            continue
        number = slide.get("slide_number")
        role = str(slide.get("role") or "")
        if isinstance(number, int) and number > 0 and role not in STRUCTURAL_ROLES:
            return number
    raise RuntimeError("cannot determine first content page: deck_plan has no content page")


def require_first_content_density_gate(project: Path, number: int) -> Path | None:
    if number <= 1:
        return None
    first_content = first_content_page_number(project)
    if number <= first_content:
        return None
    report_path = project / "analysis" / "content_density_first_content_report.json"
    if not report_path.is_file():
        raise RuntimeError(
            f"cannot begin P{number:02d}: first-content density gate has not run"
        )
    try:
        report = json.loads(report_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(
            f"cannot begin P{number:02d}: first-content density report is invalid: {exc}"
        ) from exc
    expected_page = f"P{first_content:02d}"
    if report.get("schema") != "catalyst.content-density-report.v1":
        raise RuntimeError(
            f"cannot begin P{number:02d}: first-content density report schema is invalid"
        )
    if report.get("status") not in {"passed", "not-applicable", "warning-passed"}:
        route = report.get("return_route") or "unknown"
        raise RuntimeError(
            f"cannot begin P{number:02d}: {expected_page} density failed; return route={route}"
        )
    if report.get("page") != expected_page:
        raise RuntimeError(
            f"cannot begin P{number:02d}: density report covers {report.get('page')}, expected {expected_page}"
        )
    svg = project / "svg_output" / f"{expected_page}.svg"
    if report.get("status") in {"passed", "warning-passed"} and (
        not svg.is_file() or report.get("svg_sha256") != sha256(svg)
    ):
        raise RuntimeError(
            f"cannot begin P{number:02d}: first-content density report is stale"
        )
    if report.get("status") == "warning-passed":
        if report.get("original_status") != "failed":
            raise RuntimeError(
                f"cannot begin P{number:02d}: density warning has no failed origin"
            )
        raw_cap_path = report.get("repair_cap_report")
        if not isinstance(raw_cap_path, str) or not raw_cap_path.strip():
            raise RuntimeError(
                f"cannot begin P{number:02d}: density warning has no repair-cap report"
            )
        cap_path = (project / raw_cap_path).resolve()
        try:
            cap_path.relative_to(project)
        except ValueError as exc:
            raise RuntimeError(
                f"cannot begin P{number:02d}: density repair-cap path is unsafe"
            ) from exc
        try:
            cap = json.loads(cap_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise RuntimeError(
                f"cannot begin P{number:02d}: density repair-cap report is invalid: {exc}"
            ) from exc
        if (
            cap.get("schema") != "catalyst.page-authoring-repair-cap.v1"
            or cap.get("page") != expected_page
            or cap.get("status") != "delivered-with-warning"
            or cap.get("gate_family") != "first-content-density"
            or not isinstance(cap.get("revision"), int)
            or cap.get("revision") < 2
            or cap.get("svg_sha256") != sha256(svg)
        ):
            raise RuntimeError(
                f"cannot begin P{number:02d}: density repair-cap report is stale or invalid"
            )
    return report_path


def begin(project: Path, page: str) -> dict[str, object]:
    project = project.resolve()
    require_no_terminal_deterministic_failure(project, f"begin {page}")
    number = page_number(page)
    candidate_required = requires_page_candidate(project, page)
    candidate_sources = (
        candidate_source_roster(project, page)
        if page_number(page) > 1
        else []
    )
    if candidate_required and not candidate_sources:
        raise RuntimeError(
            f"cannot begin {page}: create pages after P01 require one completed "
            "page candidate before the authoring lease"
        )
    expected_prior = [f"P{index:02d}.svg" for index in range(1, number)]
    existing = authored_pages(project)
    if existing != expected_prior:
        raise RuntimeError(
            f"cannot begin {page}: expected only {expected_prior}, found {existing}"
        )
    authoring_dir = project / "analysis" / "page-authoring"
    active = sorted(authoring_dir.glob("*.lease.json")) if authoring_dir.is_dir() else []
    for path in active:
        payload = json.loads(path.read_text(encoding="utf-8"))
        if payload.get("status") == "active":
            raise RuntimeError(f"cannot begin {page}: active lease already exists: {path.name}")
    context = project / "analysis" / "page-context" / f"{page}.usage.json"
    scaffold = project / "analysis" / "layout-geometry" / f"{page}.scaffold.json"
    for label, path in (("page-context", context), ("page-scaffold", scaffold)):
        if not path.is_file():
            raise RuntimeError(f"cannot begin {page}: missing {label}: {path}")
    previous_receipt = authoring_dir / f"P{number - 1:02d}.receipt.json"
    if number > 1 and not previous_receipt.is_file():
        raise RuntimeError(f"cannot begin {page}: previous page is not complete")
    first_gate = require_first_page_gate(project, number)
    density_gate = require_first_content_density_gate(project, number)
    path = authoring_dir / f"{page}.lease.json"
    if path.exists():
        raise RuntimeError(f"cannot begin {page}: lease already exists")
    prototype_seed = structured_prototype_seed(project, page)
    seeded_svg = project / "svg_output" / f"{page}.svg"
    if prototype_seed is not None:
        seeded_svg.parent.mkdir(parents=True, exist_ok=True)
        if seeded_svg.exists() or seeded_svg.is_symlink():
            raise RuntimeError(f"cannot seed {page}: output already exists")
        shutil.copy2(prototype_seed, seeded_svg)
    lease = {
        "schema": LEASE_SCHEMA,
        "page": page,
        "status": "active",
        "revision": 1,
        "nonce": secrets.token_hex(16),
        "created_at_ns": time.time_ns(),
        "existing_svg_pages": existing,
        "allowed_output": f"svg_output/{page}.svg",
        "page_context_sha256": sha256(context),
        "page_scaffold_sha256": sha256(scaffold),
        "previous_receipt_sha256": sha256(previous_receipt) if number > 1 else None,
        "first_page_gate_sha256": sha256(first_gate) if first_gate is not None else None,
        "first_content_density_gate_sha256": (
            sha256(density_gate) if density_gate is not None else None
        ),
        "candidate_sources_at_begin": candidate_sources,
        "prototype_seed": (
            prototype_seed.relative_to(project).as_posix()
            if prototype_seed is not None
            else None
        ),
        "prototype_seed_sha256": (
            sha256(seeded_svg) if prototype_seed is not None else None
        ),
    }
    timing_started = False
    if number == 1 and workflow_route(project) in CREATE_ROUTES:
        try:
            timing_result = WORKFLOW_TIMING.ensure_started(
                project,
                "create",
                "authoring",
            )
        except Exception:
            if prototype_seed is not None:
                seeded_svg.unlink(missing_ok=True)
            raise
        timing_started = not bool(timing_result.get("existing"))
    try:
        write_json(path, lease)
        EXECUTION_JOURNAL.append_events(
            project,
            page,
            [("context", context), ("scaffold", scaffold)],
        )
    except Exception:
        path.unlink(missing_ok=True)
        if prototype_seed is not None:
            seeded_svg.unlink(missing_ok=True)
        if timing_started:
            WORKFLOW_TIMING.record(
                project,
                "create",
                "authoring",
                "abort",
                "P01 authoring lease failed to open",
            )
        raise
    return {"status": "opened", "page": page, "lease": str(path)}


def legacy_complete(project: Path, page: str) -> dict[str, object]:
    project = project.resolve()
    number = page_number(page)
    authoring_dir = project / "analysis" / "page-authoring"
    lease_path = authoring_dir / f"{page}.lease.json"
    receipt_path = authoring_dir / f"{page}.receipt.json"
    if receipt_path.exists():
        raise RuntimeError(f"cannot complete {page}: receipt already exists")
    if not lease_path.is_file():
        raise RuntimeError(f"cannot complete {page}: lease is missing")
    lease = json.loads(lease_path.read_text(encoding="utf-8"))
    if lease.get("schema") != LEGACY_LEASE_SCHEMA or lease.get("page") != page or lease.get("status") != "active":
        raise RuntimeError(f"cannot complete {page}: lease is invalid or not active")
    expected = [f"P{index:02d}.svg" for index in range(1, number + 1)]
    existing = authored_pages(project)
    if existing != expected:
        raise RuntimeError(
            f"cannot complete {page}: exactly one new page was required; found {existing}"
        )
    svg = project / "svg_output" / f"{page}.svg"
    created_ns = lease.get("created_at_ns")
    if not isinstance(created_ns, int):
        raise RuntimeError(f"cannot complete {page}: authoring lease has no creation time")
    context = project / "analysis" / "page-context" / f"{page}.usage.json"
    scaffold = project / "analysis" / "layout-geometry" / f"{page}.scaffold.json"
    if lease.get("page_context_sha256") != sha256(context):
        raise RuntimeError(f"cannot complete {page}: page-context changed during authoring")
    if lease.get("page_scaffold_sha256") != sha256(scaffold):
        raise RuntimeError(f"cannot complete {page}: page-scaffold changed during authoring")
    first_gate = require_first_page_gate(project, number)
    if (
        first_gate is not None
        and lease.get("first_page_gate_sha256") != sha256(first_gate)
    ):
        raise RuntimeError(
            f"cannot complete {page}: first-page quality evidence changed during authoring"
        )
    mechanical_repairs = repair_candidate_mechanical_metadata(svg)
    financial_text_report = require_precomplete_financial_text(project, page, svg)
    quality_report = (
        require_precomplete_quality(project, page, svg)
        if structured_pptx_project(project)
        else None
    )
    lease["status"] = "completed"
    lease["completed_at_ns"] = time.time_ns()
    write_json(lease_path, lease)
    previous = authoring_dir / f"P{number - 1:02d}.receipt.json"
    receipt = {
        "schema": LEGACY_RECEIPT_SCHEMA,
        "page": page,
        "author_mode": "main-agent-direct",
        "generator_command": None,
        "batch_id": None,
        "svg_path": f"svg_output/{page}.svg",
        "svg_sha256": sha256(svg),
        "mechanical_repairs": mechanical_repairs,
        "lease_sha256": sha256(lease_path),
        "existing_svg_pages_at_begin": lease.get("existing_svg_pages"),
        "completed_at_ns": time.time_ns(),
        "previous_receipt_sha256": sha256(previous) if number > 1 else None,
        "first_page_gate_sha256": (
            lease.get("first_page_gate_sha256") if number > 1 else None
        ),
        "precomplete_quality_report": (
            str(quality_report.relative_to(project)) if quality_report is not None else None
        ),
        "precomplete_quality_report_sha256": (
            sha256(quality_report) if quality_report is not None else None
        ),
        "precomplete_financial_text_report": str(
            financial_text_report.relative_to(project)
        ),
        "precomplete_financial_text_report_sha256": sha256(financial_text_report),
    }
    write_json(receipt_path, receipt)
    EXECUTION_JOURNAL.append_events(
        project,
        page,
        [("author", receipt_path)],
    )
    return {"status": "completed", "page": page, "receipt": str(receipt_path)}


def require_current_page(project: Path, page: str, lease: dict[str, object]) -> Path:
    number = page_number(page)
    expected = [f"P{index:02d}.svg" for index in range(1, number + 1)]
    existing = authored_pages(project)
    if existing != expected:
        raise RuntimeError(
            f"cannot process {page}: exactly one current page was required; found {existing}"
        )
    svg = project / "svg_output" / f"{page}.svg"
    context = project / "analysis" / "page-context" / f"{page}.usage.json"
    scaffold = project / "analysis" / "layout-geometry" / f"{page}.scaffold.json"
    if lease.get("page_context_sha256") != sha256(context):
        raise RuntimeError(f"cannot process {page}: page-context changed during authoring")
    if lease.get("page_scaffold_sha256") != sha256(scaffold):
        raise RuntimeError(f"cannot process {page}: page-scaffold changed during authoring")
    first_gate = require_first_page_gate(project, number)
    if first_gate is not None and lease.get("first_page_gate_sha256") != sha256(first_gate):
        raise RuntimeError(
            f"cannot process {page}: first-page quality evidence changed during authoring"
        )
    return svg


def candidate_source_evidence(
    project: Path,
    page: str,
    candidate_source: Path,
) -> dict[str, str]:
    project = project.resolve()
    source = candidate_source.expanduser().absolute()
    if source.is_symlink() or not source.is_file():
        raise RuntimeError(f"candidate source must be a regular SVG file: {source}")
    candidate_root = project / "analysis" / "page-candidates"
    page_root = candidate_root / page
    for directory in (candidate_root, page_root, source.parent):
        if directory.is_symlink():
            raise RuntimeError(
                f"candidate source directory must not be a symlink: {directory}"
            )
    expected_root = page_root.resolve()
    resolved = source.resolve()
    try:
        relative = resolved.relative_to(expected_root)
    except ValueError as exc:
        raise RuntimeError(
            f"candidate source must stay under analysis/page-candidates/{page}/<candidate-id>/"
        ) from exc
    if len(relative.parts) != 2 or relative.parts[1] != f"{page}.svg":
        raise RuntimeError(
            f"candidate source must use analysis/page-candidates/{page}/<candidate-id>/{page}.svg"
        )
    candidate_id = relative.parts[0]
    if not candidate_id or candidate_id in {".", ".."}:
        raise RuntimeError("candidate source id is invalid")
    workflow_state_path = project / "analysis" / "workflow_state.json"
    if workflow_state_path.is_file():
        state = json.loads(workflow_state_path.read_text(encoding="utf-8"))
        candidates = state.get("candidates") if isinstance(state, dict) else None
        candidate = candidates.get(candidate_id) if isinstance(candidates, dict) else None
        expected_path = resolved.relative_to(project).as_posix()
        bound_path = (
            str(candidate.get("output_path") or "").replace("\\", "/")
            if isinstance(candidate, dict)
            else ""
        )
        if (
            not isinstance(candidate, dict)
            or candidate.get("page") != page
            or bound_path != expected_path
        ):
            raise RuntimeError(
                f"candidate source is not bound by workflow state: {candidate_id}"
            )
    return {
        "path": resolved.relative_to(project).as_posix(),
        "sha256": sha256(resolved),
        "candidate_id": candidate_id,
    }


def _candidate_validation_tree_sha256(path: Path) -> str | None:
    """Hash one validator input tree without including generated candidate reports."""
    if not path.exists():
        return None
    digest = hashlib.sha256()
    files = [path] if path.is_file() else sorted(
        item for item in path.rglob("*") if item.is_file() or item.is_symlink()
    )
    for item in files:
        digest.update(str(item.relative_to(path.parent)).encode("utf-8"))
        digest.update(b"\0")
        if item.is_symlink():
            digest.update(str(item.readlink()).encode("utf-8"))
        else:
            digest.update(sha256(item).encode("ascii"))
        digest.update(b"\n")
    return digest.hexdigest()


def candidate_check_inputs(
    project: Path,
    record: dict[str, str],
) -> dict[str, object]:
    """Bind a candidate check to every project surface read by its validators."""
    project = project.resolve()

    def file_hash(relative: str) -> str | None:
        path = project / relative
        return sha256(path) if path.is_file() else None

    return {
        "candidate_source_sha256": record["sha256"],
        "presentation_spec_sha256": file_hash("presentation_spec.json"),
        "spec_lock_sha256": file_hash("spec_lock.md"),
        "design_spec_sha256": file_hash("design_spec.md"),
        "template_source_sha256": _candidate_validation_tree_sha256(
            project / "template_source"
        ),
        "templates_sha256": _candidate_validation_tree_sha256(project / "templates"),
        "images_sha256": _candidate_validation_tree_sha256(project / "images"),
    }


def malformed_svg_candidate_check(
    project: Path,
    page: str,
    path: Path,
    record: dict[str, str],
    input_hashes: dict[str, object],
    quality_report_path: Path,
    error: ET.ParseError,
) -> dict[str, object]:
    """Return a page-level repair report for malformed candidate SVG XML.

    Malformed authored SVG is domain input, not validator infrastructure.  The
    canonical quality checker still writes its detailed evidence, while this
    stable failure id keeps the same candidate inside the normal repair loop.
    """
    quality, _quality_failures = run_svg_quality_check(path, quality_report_path)
    failure = {
        "id": "svg-not-well-formed",
        "file": path.name,
        "severity": "Hard",
        "message": f"SVG XML is not well formed: {error}",
        "repair": "Repair the malformed XML in this same candidate SVG, then revalidate.",
    }
    return {
        "schema": "catalyst.page-candidate-check.v2",
        "status": "failed",
        "page": page,
        "candidate_id": record["candidate_id"],
        "candidate_source": record["path"],
        "candidate_source_sha256": record["sha256"],
        "inputs": input_hashes,
        "mechanical_repairs": [],
        "quality": {
            "status": "failed",
            "report": quality,
            "report_path": str(quality_report_path.relative_to(project)),
            "failures": [failure],
        },
        "geometry": {
            "status": "passed",
            "failures": [],
            "skipped": "invalid-svg-xml",
        },
        "financial_text": {
            "status": "passed",
            "failures": [],
            "skipped": "invalid-svg-xml",
        },
        "failures": [failure["message"]],
    }


def check_candidate_source(
    project: Path,
    page: str,
    path: Path,
) -> tuple[dict[str, str], dict[str, object]]:
    """Run or reuse the canonical candidate checks for one workflow-bound SVG."""
    project = project.resolve()
    require_no_terminal_deterministic_failure(project, "validate candidate source")
    candidate_source_evidence(project, page, path)
    try:
        mechanical_repairs = repair_candidate_mechanical_metadata(path)
    except ET.ParseError as exc:
        record = candidate_source_evidence(project, page, path)
        check_path = path.with_name(f"{page}.candidate-check.json")
        quality_report_path = path.with_name(f"{page}.candidate-quality.json")
        input_hashes = candidate_check_inputs(project, record)
        report = malformed_svg_candidate_check(
            project,
            page,
            path,
            record,
            input_hashes,
            quality_report_path,
            exc,
        )
        write_json(check_path, report)
        return record, report
    record = candidate_source_evidence(project, page, path)
    check_path = path.with_name(f"{page}.candidate-check.json")
    quality_report_path = path.with_name(f"{page}.candidate-quality.json")
    spec = project / "presentation_spec.json"
    input_hashes = candidate_check_inputs(project, record)
    if check_path.is_file():
        try:
            existing = json.loads(check_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            existing = None
        if (
            isinstance(existing, dict)
            and existing.get("schema") == "catalyst.page-candidate-check.v2"
            and existing.get("inputs") == input_hashes
        ):
            return record, existing

    quality, quality_failures = run_svg_quality_check(path, quality_report_path)
    geometry = GEOMETRY_GATE.validate_target(
        path,
        title_contract=page_title_contract(project, page, candidate=True),
    )
    financial = FINANCIAL_TEXT_GATE.validate(path, spec if spec.is_file() else None)
    failures = list(quality_failures)
    for label, payload in (("geometry", geometry), ("financial-text", financial)):
        payload_failures = payload.get("failures")
        if payload.get("status") != "passed":
            if isinstance(payload_failures, list) and payload_failures:
                failures.extend(
                    f"{label}: {item.get('message') or item.get('id') or item}"
                    if isinstance(item, dict)
                    else f"{label}: {item}"
                    for item in payload_failures
                )
            else:
                failures.append(f"{label}: invalid or failed report")
    status = "passed" if not failures else "failed"
    report: dict[str, object] = {
        "schema": "catalyst.page-candidate-check.v2",
        "status": status,
        "page": page,
        "candidate_id": record["candidate_id"],
        "candidate_source": record["path"],
        "candidate_source_sha256": record["sha256"],
        "inputs": input_hashes,
        "mechanical_repairs": mechanical_repairs,
        "quality": {
            "status": "passed" if not quality_failures else "failed",
            "report": quality,
            "report_path": str(quality_report_path.relative_to(project)),
            "failures": quality_failures,
        },
        "geometry": geometry,
        "financial_text": financial,
        "failures": failures,
    }
    write_json(check_path, report)
    return record, report


def candidate_source_roster(project: Path, page: str) -> list[dict[str, str]]:
    """Return only workflow-ready candidates with fresh deterministic evidence.

    This read path never reruns candidate gates. The sole gate entry is
    ``workflow ... candidate-ready``; a changed candidate must go through that
    action again before the formal authoring lease can open.
    """
    project = project.resolve()
    page_root = project / "analysis" / "page-candidates" / page
    if not page_root.is_dir():
        return []
    candidates = sorted(page_root.glob(f"*/{page}.svg"))
    workflow_state_path = project / "analysis" / "workflow_state.json"
    allowed: dict[str, dict[str, object]] | None = None
    if workflow_state_path.is_file():
        state = json.loads(workflow_state_path.read_text(encoding="utf-8"))
        records = state.get("candidates") if isinstance(state, dict) else None
        if isinstance(records, dict):
            allowed = {
                str(candidate_id): item
                for candidate_id, item in records.items()
                if isinstance(item, dict)
                and item.get("page") == page
                and item.get("status") == "ready"
            }
    roster: list[dict[str, str]] = []
    for path in candidates:
        candidate_id = path.parent.name
        if allowed is None:
            record, check = check_candidate_source(project, page, path)
            if check.get("status") == "passed":
                roster.append(record)
            continue
        if allowed is not None and candidate_id not in allowed:
            continue
        record = candidate_source_evidence(project, page, path)
        workflow_record = allowed.get(candidate_id) if allowed is not None else None
        if workflow_record is not None and (
            workflow_record.get("candidate_source_sha256") != record["sha256"]
        ):
            raise RuntimeError(
                f"candidate changed after workflow validation: {candidate_id}; "
                "run workflow candidate-ready again"
            )
        check_path = path.with_name(f"{page}.candidate-check.json")
        try:
            check = json.loads(check_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise RuntimeError(
                f"candidate check is missing or invalid: {candidate_id}; "
                "run workflow candidate-ready"
            ) from exc
        expected_inputs = candidate_check_inputs(project, record)
        if (
            not isinstance(check, dict)
            or check.get("schema") != "catalyst.page-candidate-check.v2"
            or check.get("page") != page
            or check.get("candidate_id") != candidate_id
            or check.get("candidate_source") != record["path"]
            or check.get("candidate_source_sha256") != record["sha256"]
        ):
            raise RuntimeError(
                f"candidate check is invalid: {candidate_id}; "
                "run workflow candidate-ready again"
            )
        if check.get("inputs") != expected_inputs:
            raise RuntimeError(
                f"candidate check is stale: {candidate_id}; "
                "run workflow candidate-ready again"
            )
        if check.get("status") == "failed":
            raise RuntimeError(
                f"candidate check failed: {candidate_id}; repair the same candidate and "
                "run workflow candidate-ready again"
            )
        if check.get("status") != "passed":
            raise RuntimeError(
                f"candidate check is invalid: {candidate_id}; "
                "run workflow candidate-ready again"
            )
        roster.append(record)
    return roster


def freeze(
    project: Path,
    page: str,
    *,
    candidate_source: Path | None = None,
) -> dict[str, object]:
    project = project.resolve()
    require_no_terminal_deterministic_failure(project, f"freeze {page}")
    authoring_dir = project / "analysis" / "page-authoring"
    lease_path = authoring_dir / f"{page}.lease.json"
    receipt_path = authoring_dir / f"{page}.receipt.json"
    if receipt_path.exists():
        raise RuntimeError(f"cannot freeze {page}: receipt already exists; use reopen")
    if not lease_path.is_file():
        raise RuntimeError(f"cannot freeze {page}: lease is missing")
    lease = json.loads(lease_path.read_text(encoding="utf-8"))
    if (
        lease.get("schema") != LEASE_SCHEMA
        or lease.get("page") != page
        or lease.get("status") != "active"
    ):
        raise RuntimeError(f"cannot freeze {page}: lease is invalid or not active")
    revision = lease.get("revision")
    if not isinstance(revision, int) or revision < 1:
        raise RuntimeError(f"cannot freeze {page}: lease revision is invalid")
    svg = require_current_page(project, page, lease)
    repair_source = repair_source_evidence(project, lease)
    candidate = (
        candidate_source_evidence(project, page, candidate_source)
        if candidate_source is not None
        else None
    )
    candidate_required = requires_page_candidate(project, page) and repair_source is None
    if repair_source is not None and candidate is not None:
        raise RuntimeError("repair authoring cannot bind a new page candidate")
    if candidate_required and candidate is None:
        raise RuntimeError(
            f"cannot freeze {page}: create pages after P01 require a page "
            "candidate bound with --candidate-source"
        )
    if candidate_required and candidate is not None:
        roster = lease.get("candidate_sources_at_begin")
        if not isinstance(roster, list) or candidate not in roster:
            raise RuntimeError(
                f"cannot freeze {page}: candidate was not present when the authoring lease began"
            )
    mechanical_repairs = repair_candidate_mechanical_metadata(svg)
    precomplete_reports = require_precomplete_reports(project, page, svg)
    financial_text_report = precomplete_reports["financial-text"]
    quality_report = precomplete_reports["quality"]
    geometry_report = precomplete_reports["geometry"]
    density_report = precomplete_reports["density"]
    if financial_text_report is None or geometry_report is None:
        raise RuntimeError(f"cannot freeze {page}: required pre-complete report is missing")
    freeze_path = authoring_dir / f"{page}.freeze.r{revision:03d}.json"
    if freeze_path.exists():
        raise RuntimeError(f"cannot freeze {page}: revision evidence already exists")
    frozen_at_ns = time.time_ns()
    freeze_payload = {
        "schema": FREEZE_SCHEMA,
        "page": page,
        "revision": revision,
        "status": "frozen",
        "mechanical_repairs": mechanical_repairs,
        "frozen_at_ns": frozen_at_ns,
        "lease_nonce": lease.get("nonce"),
        "svg_path": f"svg_output/{page}.svg",
        "svg_sha256": sha256(svg),
        "candidate_source": candidate["path"] if candidate is not None else None,
        "candidate_source_sha256": candidate["sha256"] if candidate is not None else None,
        "repair_source": repair_source["path"] if repair_source is not None else None,
        "repair_source_sha256": (
            repair_source["sha256"] if repair_source is not None else None
        ),
        "repair_reason": repair_source["reason"] if repair_source is not None else None,
        "precomplete_quality_report": (
            str(quality_report.relative_to(project)) if quality_report is not None else None
        ),
        "precomplete_quality_report_sha256": (
            sha256(quality_report) if quality_report is not None else None
        ),
        "precomplete_financial_text_report": str(
            financial_text_report.relative_to(project)
        ),
        "precomplete_financial_text_report_sha256": sha256(financial_text_report),
        "precomplete_geometry_report": str(geometry_report.relative_to(project)),
        "precomplete_geometry_report_sha256": sha256(geometry_report),
        "precomplete_density_report": (
            str(density_report.relative_to(project))
            if density_report is not None
            else None
        ),
        "precomplete_density_report_sha256": (
            sha256(density_report) if density_report is not None else None
        ),
    }
    original_lease = dict(lease)
    write_json(freeze_path, freeze_payload)
    lease["status"] = "frozen"
    lease["frozen_at_ns"] = frozen_at_ns
    lease["current_freeze"] = str(freeze_path.relative_to(project))
    lease["current_freeze_sha256"] = sha256(freeze_path)
    try:
        write_json(lease_path, lease)
        EXECUTION_JOURNAL.append_events(project, page, [("author", freeze_path)])
    except Exception:
        write_json(lease_path, original_lease)
        freeze_path.unlink(missing_ok=True)
        raise
    return {"status": "frozen", "page": page, "freeze": str(freeze_path)}


def submit(
    project: Path,
    page: str,
    *,
    candidate_source: Path | None = None,
    render_backend: str = "officecli",
) -> dict[str, object]:
    """Normalize, freeze, render, and journal one authored page idempotently.

    A candidate integration may start its own formal lease because the candidate
    already exists outside ``svg_output``. Direct P01 authoring still opens the
    lease before the model writes visible SVG content. A render failure leaves a
    frozen page and a retry resumes at render without rerunning page gates.
    """
    project = project.resolve()
    require_no_terminal_deterministic_failure(project, f"submit {page}")
    authoring_dir = project / "analysis" / "page-authoring"
    lease_path = authoring_dir / f"{page}.lease.json"
    receipt_path = authoring_dir / f"{page}.receipt.json"
    if receipt_path.is_file():
        return {
            "status": "completed",
            "page": page,
            "receipt": str(receipt_path),
            "existing": True,
        }

    resolved_candidate = candidate_source.resolve() if candidate_source is not None else None
    candidate_record = (
        candidate_source_evidence(project, page, resolved_candidate)
        if resolved_candidate is not None
        else None
    )
    if not lease_path.is_file():
        if resolved_candidate is None:
            raise RuntimeError(
                f"cannot submit {page}: open the authoring lease before writing the page"
            )
        begin(project, page)

    lease = json.loads(lease_path.read_text(encoding="utf-8"))
    if lease.get("schema") != LEASE_SCHEMA or lease.get("page") != page:
        raise RuntimeError(f"cannot submit {page}: lease is invalid")
    lease_status = lease.get("status")
    if lease_status == "active":
        if candidate_record is not None:
            roster = lease.get("candidate_sources_at_begin")
            if not isinstance(roster, list) or candidate_record not in roster:
                raise RuntimeError(
                    f"cannot submit {page}: candidate was not validated when the lease opened"
                )
            target = project / str(lease.get("allowed_output") or "")
            expected = (project / "svg_output" / f"{page}.svg").resolve()
            if target.resolve() != expected:
                raise RuntimeError(f"cannot submit {page}: lease output path is invalid")
            target.parent.mkdir(parents=True, exist_ok=True)
            # The first submit imports the validated candidate.  A failed Hard
            # gate intentionally leaves that same SVG open for model repair;
            # retrying with --candidate-source must preserve, not overwrite,
            # the repaired live page while retaining candidate provenance.
            if not target.is_file():
                shutil.copy2(resolved_candidate, target)
        svg = project / "svg_output" / f"{page}.svg"
        if not svg.is_file():
            raise RuntimeError(f"cannot submit {page}: authored SVG is missing: {svg}")
        repair_candidate_mechanical_metadata(svg)
        freeze(
            project,
            page,
            candidate_source=resolved_candidate,
        )
        lease = json.loads(lease_path.read_text(encoding="utf-8"))
        lease_status = lease.get("status")

    if lease_status == "completed":
        raise RuntimeError(
            f"cannot submit {page}: lease is completed but receipt is missing"
        )
    if lease_status != "frozen":
        raise RuntimeError(f"cannot submit {page}: unsupported lease status {lease_status!r}")

    if candidate_record is not None:
        freeze_path = EVIDENCE.project_file(project, lease.get("current_freeze"))
        freeze_payload = (
            json.loads(freeze_path.read_text(encoding="utf-8"))
            if freeze_path is not None and freeze_path.is_file()
            else None
        )
        if (
            not isinstance(freeze_payload, dict)
            or freeze_payload.get("candidate_source") != candidate_record["path"]
            or freeze_payload.get("candidate_source_sha256") != candidate_record["sha256"]
        ):
            raise RuntimeError(
                f"cannot submit {page}: frozen candidate evidence does not match the request"
            )

    events = EXECUTION_JOURNAL.page_events(project, page)
    stages = [event.get("stage") for event in events]
    if stages == ["context", "scaffold", "author"]:
        render = render_current_page(project, page, backend=render_backend)
        EXECUTION_JOURNAL.append_events(project, page, [("render", render)])
        stages.append("render")
    if stages == ["context", "scaffold", "author", "render"]:
        render_event = events[-1] if len(events) == 4 else EXECUTION_JOURNAL.page_events(project, page)[-1]
        render_path = EVIDENCE.project_file(project, render_event.get("artifact"))
        if (
            render_path is None
            or not render_path.is_file()
            or render_event.get("sha256") != sha256(render_path)
        ):
            raise RuntimeError(f"cannot submit {page}: render evidence is missing or stale")
        return {
            "status": "review-ready",
            "page": page,
            "render": str(render_path),
            "lease": str(lease_path),
        }
    if stages == ["context", "scaffold", "author", "render", "review"]:
        return {
            "status": "completion-pending",
            "page": page,
            "review": str(authoring_dir / f"{page}.review.json"),
            "lease": str(lease_path),
        }
    raise RuntimeError(
        f"cannot submit {page}: execution journal contradicts frozen lease: {stages}"
    )


def complete(project: Path, page: str) -> dict[str, object]:
    project = project.resolve()
    require_no_terminal_deterministic_failure(project, f"complete {page}")
    authoring_dir = project / "analysis" / "page-authoring"
    lease_path = authoring_dir / f"{page}.lease.json"
    receipt_path = authoring_dir / f"{page}.receipt.json"
    if receipt_path.exists():
        raise RuntimeError(f"cannot complete {page}: receipt already exists")
    if not lease_path.is_file():
        raise RuntimeError(f"cannot complete {page}: lease is missing")
    lease = json.loads(lease_path.read_text(encoding="utf-8"))
    if lease.get("schema") == LEGACY_LEASE_SCHEMA:
        return legacy_complete(project, page)
    if (
        lease.get("schema") != LEASE_SCHEMA
        or lease.get("page") != page
        or lease.get("status") != "frozen"
    ):
        raise RuntimeError(
            f"cannot complete {page}: run freeze, render, and review while the lease remains open"
        )
    revision = lease.get("revision")
    if not isinstance(revision, int) or revision < 1:
        raise RuntimeError(f"cannot complete {page}: lease revision is invalid")
    svg = require_current_page(project, page, lease)
    freeze_path = EVIDENCE.project_file(project, lease.get("current_freeze"))
    if freeze_path is None or not freeze_path.is_file():
        raise RuntimeError(f"cannot complete {page}: freeze evidence is missing")
    freeze_payload = json.loads(freeze_path.read_text(encoding="utf-8"))
    if (
        freeze_payload.get("schema") != FREEZE_SCHEMA
        or freeze_payload.get("page") != page
        or lease.get("current_freeze_sha256") != sha256(freeze_path)
        or freeze_payload.get("svg_sha256") != sha256(svg)
    ):
        raise RuntimeError(
            f"cannot complete {page}: authored SVG changed after freeze; use reopen"
        )
    events = EXECUTION_JOURNAL.page_events(project, page)
    if [event.get("stage") for event in events] != [
        "context", "scaffold", "author", "render", "review",
    ]:
        raise RuntimeError(
            f"cannot complete {page}: render and review must be recorded after freeze"
        )
    render_event, review_event = events[-2:]
    for label, event in (("render", render_event), ("review", review_event)):
        artifact = EVIDENCE.project_file(project, event.get("artifact"))
        if artifact is None or not artifact.is_file() or event.get("sha256") != sha256(artifact):
            raise RuntimeError(f"cannot complete {page}: {label} evidence is missing or stale")
    review_path = EVIDENCE.project_file(project, review_event.get("artifact"))
    if review_path is None:
        raise RuntimeError(f"cannot complete {page}: review evidence is unsafe")
    try:
        review_payload = json.loads(review_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"cannot complete {page}: review evidence is invalid: {exc}") from exc
    expected_geometry = freeze_payload.get("precomplete_geometry_report")
    geometry_path = EVIDENCE.project_file(project, expected_geometry)
    if (
        not isinstance(review_payload, dict)
        or review_payload.get("schema") != REVIEW_SCHEMA
        or review_payload.get("status") != "passed"
        or review_payload.get("page") != page
        or review_payload.get("revision") != revision
        or review_payload.get("svg_sha256") != sha256(svg)
        or review_payload.get("freeze_sha256") != sha256(freeze_path)
        or review_payload.get("render_sha256") != render_event.get("sha256")
        or geometry_path is None
        or not geometry_path.is_file()
        or freeze_payload.get("precomplete_geometry_report_sha256")
        != sha256(geometry_path)
        or review_payload.get("geometry_report_sha256") != sha256(geometry_path)
    ):
        raise RuntimeError(
            f"cannot complete {page}: review must be generated by author-page review "
            "and bound to the current SVG, render, revision, and geometry gate"
        )

    original_lease = dict(lease)
    lease["status"] = "completed"
    lease["completed_at_ns"] = time.time_ns()
    number = page_number(page)
    finish_authoring = (
        workflow_route(project) in CREATE_ROUTES
        and number == expected_page_count(project)
    )
    timing_path = WORKFLOW_TIMING.output_path(project, "create")
    timing_before = timing_path.read_bytes() if finish_authoring and timing_path.is_file() else None
    previous = authoring_dir / f"P{number - 1:02d}.receipt.json"
    receipt = {
        "schema": RECEIPT_SCHEMA,
        "page": page,
        "revision": lease.get("revision"),
        "author_mode": (
            "main-agent-repair"
            if freeze_payload.get("repair_source")
            else (
                "main-agent-candidate-integration"
                if freeze_payload.get("candidate_source")
                else "main-agent-direct"
            )
        ),
        "generator_command": None,
        "batch_id": None,
        "svg_path": f"svg_output/{page}.svg",
        "svg_sha256": sha256(svg),
        "lease_sha256": json_sha256(lease),
        "freeze_path": freeze_path.relative_to(project).as_posix(),
        "freeze_sha256": sha256(freeze_path),
        "candidate_source": freeze_payload.get("candidate_source"),
        "candidate_source_sha256": freeze_payload.get("candidate_source_sha256"),
        "repair_source": freeze_payload.get("repair_source"),
        "repair_source_sha256": freeze_payload.get("repair_source_sha256"),
        "repair_reason": freeze_payload.get("repair_reason"),
        "render_artifact": render_event.get("artifact"),
        "render_artifact_sha256": render_event.get("sha256"),
        "review_artifact": review_event.get("artifact"),
        "review_artifact_sha256": review_event.get("sha256"),
        "existing_svg_pages_at_begin": lease.get("existing_svg_pages"),
        "frozen_at_ns": lease.get("frozen_at_ns"),
        "completed_at_ns": time.time_ns(),
        "previous_receipt_sha256": sha256(previous) if number > 1 else None,
        "first_page_gate_sha256": (
            lease.get("first_page_gate_sha256") if number > 1 else None
        ),
        "precomplete_quality_report": freeze_payload.get("precomplete_quality_report"),
        "precomplete_quality_report_sha256": freeze_payload.get(
            "precomplete_quality_report_sha256"
        ),
        "precomplete_financial_text_report": freeze_payload.get(
            "precomplete_financial_text_report"
        ),
        "precomplete_financial_text_report_sha256": freeze_payload.get(
            "precomplete_financial_text_report_sha256"
        ),
        "precomplete_geometry_report": freeze_payload.get("precomplete_geometry_report"),
        "precomplete_geometry_report_sha256": freeze_payload.get(
            "precomplete_geometry_report_sha256"
        ),
        "precomplete_density_report": freeze_payload.get(
            "precomplete_density_report"
        ),
        "precomplete_density_report_sha256": freeze_payload.get(
            "precomplete_density_report_sha256"
        ),
        "review_schema": review_payload.get("schema"),
    }
    try:
        write_json(lease_path, lease)
        write_json(receipt_path, receipt)
        if finish_authoring:
            WORKFLOW_TIMING.ensure_completed(
                project,
                "create",
                "authoring",
            )
        EXECUTION_JOURNAL.append_events(project, page, [("complete", receipt_path)])
    except Exception:
        receipt_path.unlink(missing_ok=True)
        write_json(lease_path, original_lease)
        if finish_authoring:
            if timing_before is None:
                timing_path.unlink(missing_ok=True)
            else:
                temporary_timing = timing_path.with_suffix(timing_path.suffix + ".rollback")
                temporary_timing.parent.mkdir(parents=True, exist_ok=True)
                temporary_timing.write_bytes(timing_before)
                temporary_timing.replace(timing_path)
        raise
    return {"status": "completed", "page": page, "receipt": str(receipt_path)}


def review(project: Path, page: str) -> dict[str, object]:
    """Create the controlled page review after a real render event."""
    project = project.resolve()
    require_no_terminal_deterministic_failure(project, f"review {page}")
    authoring_dir = project / "analysis" / "page-authoring"
    lease_path = authoring_dir / f"{page}.lease.json"
    if not lease_path.is_file():
        raise RuntimeError(f"cannot review {page}: lease is missing")
    lease = json.loads(lease_path.read_text(encoding="utf-8"))
    if lease.get("schema") != LEASE_SCHEMA or lease.get("status") != "frozen":
        raise RuntimeError(f"cannot review {page}: page must be frozen before review")
    svg = require_current_page(project, page, lease)
    freeze_path = EVIDENCE.project_file(project, lease.get("current_freeze"))
    if freeze_path is None or not freeze_path.is_file():
        raise RuntimeError(f"cannot review {page}: freeze evidence is missing")
    freeze_payload = json.loads(freeze_path.read_text(encoding="utf-8"))
    if (
        freeze_payload.get("schema") != FREEZE_SCHEMA
        or freeze_payload.get("page") != page
        or freeze_payload.get("revision") != lease.get("revision")
        or lease.get("current_freeze_sha256") != sha256(freeze_path)
        or freeze_payload.get("svg_sha256") != sha256(svg)
    ):
        raise RuntimeError(f"cannot review {page}: authored SVG changed after freeze; use reopen")
    events = EXECUTION_JOURNAL.page_events(project, page)
    if [event.get("stage") for event in events] != ["context", "scaffold", "author", "render"]:
        raise RuntimeError(f"cannot review {page}: a real render event must precede review")
    render_event = events[-1]
    render_path = EVIDENCE.project_file(project, render_event.get("artifact"))
    if (
        render_path is None
        or not render_path.is_file()
        or render_event.get("sha256") != sha256(render_path)
    ):
        raise RuntimeError(f"cannot review {page}: render evidence is missing or stale")
    geometry_path = EVIDENCE.project_file(project, freeze_payload.get("precomplete_geometry_report"))
    if (
        geometry_path is None
        or not geometry_path.is_file()
        or freeze_payload.get("precomplete_geometry_report_sha256")
        != sha256(geometry_path)
    ):
        raise RuntimeError(f"cannot review {page}: geometry gate evidence is missing or stale")
    report_path = authoring_dir / f"{page}.review.json"
    payload = {
        "schema": REVIEW_SCHEMA,
        "page": page,
        "revision": lease.get("revision"),
        "status": "passed",
        "producer": "author-page review",
        "svg_path": f"svg_output/{page}.svg",
        "svg_sha256": sha256(svg),
        "freeze_path": str(freeze_path.relative_to(project)),
        "freeze_sha256": sha256(freeze_path),
        "render_path": str(render_path.relative_to(project)),
        "render_sha256": sha256(render_path),
        "geometry_report": str(geometry_path.relative_to(project)),
        "geometry_report_sha256": sha256(geometry_path),
        "reviewed_at_ns": time.time_ns(),
    }
    write_json(report_path, payload)
    try:
        EXECUTION_JOURNAL.append_events(project, page, [("review", report_path)])
    except Exception:
        report_path.unlink(missing_ok=True)
        raise
    return {"status": "reviewed", "page": page, "review": str(report_path)}


def review_decision(
    project: Path,
    page: str,
    *,
    decision: str,
    repair_reason: str | None = None,
) -> dict[str, object]:
    """Apply one model visual decision and finish or reopen the current page."""
    project = project.resolve()
    require_no_terminal_deterministic_failure(project, f"decide {page}")
    receipt_path = project / "analysis" / "page-authoring" / f"{page}.receipt.json"
    if decision not in {"pass", "repair"}:
        raise ValueError("review decision must be pass or repair")
    if decision == "pass":
        if repair_reason is not None:
            raise ValueError("--repair-reason is only valid with decision=repair")
        if receipt_path.is_file():
            return {
                "status": "completed",
                "page": page,
                "receipt": str(receipt_path),
                "existing": True,
            }
        stages = [
            event.get("stage")
            for event in EXECUTION_JOURNAL.page_events(project, page)
        ]
        if stages == ["context", "scaffold", "author", "render"]:
            review(project, page)
        elif stages != ["context", "scaffold", "author", "render", "review"]:
            raise RuntimeError(
                f"cannot pass review for {page}: page is not review-ready: {stages}"
            )
        return complete(project, page)

    reason = " ".join((repair_reason or "").split())
    if len(reason) < 4:
        raise ValueError("decision=repair requires a concrete --repair-reason")
    lease_path = project / "analysis" / "page-authoring" / f"{page}.lease.json"
    if not lease_path.is_file():
        raise RuntimeError(f"cannot repair {page}: lease is missing")
    lease = json.loads(lease_path.read_text(encoding="utf-8"))
    if lease.get("schema") != LEASE_SCHEMA or lease.get("status") != "frozen":
        raise RuntimeError(f"cannot repair {page}: page must be frozen")
    events = EXECUTION_JOURNAL.page_events(project, page)
    stages = [event.get("stage") for event in events]
    if stages not in (
        ["context", "scaffold", "author", "render"],
        ["context", "scaffold", "author", "render", "review"],
    ):
        raise RuntimeError(f"cannot repair {page}: page is not review-ready: {stages}")
    revision = lease.get("revision")
    if not isinstance(revision, int) or revision < 1:
        raise RuntimeError(f"cannot repair {page}: lease revision is invalid")
    if revision >= 2:
        if stages == ["context", "scaffold", "author", "render"]:
            review(project, page)
        cap_report = (
            project
            / "analysis"
            / "page-authoring"
            / f"{page}.repair-cap.json"
        )
        write_json(
            cap_report,
            {
                "schema": "catalyst.page-authoring-repair-cap.v1",
                "page": page,
                "revision": revision,
                "status": "delivered-with-warning",
                "requested_reason": reason,
                "failure_fingerprint": hashlib.sha256(
                    json.dumps(
                        {"page": page, "reason": reason},
                        ensure_ascii=False,
                        sort_keys=True,
                    ).encode("utf-8")
                ).hexdigest(),
                "basis": (
                    "one visible page repair has already been consumed; the remaining "
                    "issue is disclosed for manual adjustment instead of looping"
                ),
                "decided_at_ns": time.time_ns(),
            },
        )
        cap = json.loads(cap_report.read_text(encoding="utf-8"))
        completed = complete(project, page)
        return {
            **completed,
            "status": "completed-with-warnings",
            "page": page,
            "revision": revision,
            "decision": "deliver-page-with-warning",
            "failure_fingerprint": cap["failure_fingerprint"],
            "warning": reason,
            "repair_cap_report": str(cap_report),
        }
    render_event = next(
        (event for event in events if event.get("stage") == "render"),
        None,
    )
    report_path = (
        project
        / "analysis"
        / "page-authoring"
        / f"{page}.review-repair.r{revision:03d}.json"
    )
    write_json(
        report_path,
        {
            "schema": "catalyst.page-authoring-repair-decision.v1",
            "page": page,
            "revision": revision,
            "status": "repair",
            "reason": reason,
            "svg_sha256": sha256(project / "svg_output" / f"{page}.svg"),
            "render_artifact": render_event.get("artifact") if isinstance(render_event, dict) else None,
            "render_sha256": render_event.get("sha256") if isinstance(render_event, dict) else None,
            "decided_at_ns": time.time_ns(),
        },
    )
    appended_review = False
    if stages == ["context", "scaffold", "author", "render"]:
        EXECUTION_JOURNAL.append_events(project, page, [("review", report_path)])
        appended_review = True
    try:
        reopened = reopen(project, page, repair_reason=reason)
    except Exception:
        if not appended_review:
            report_path.unlink(missing_ok=True)
        raise
    return {
        **reopened,
        "decision": "repair",
        "repair_reason": reason,
        "decision_report": str(report_path),
    }


def reopen_suffix(
    project: Path,
    page: str,
    *,
    repair_reason: str | None,
) -> dict[str, object]:
    project = project.resolve()
    require_no_terminal_deterministic_failure(project, f"reopen suffix from {page}")
    reason = normalize_repair_reason(repair_reason)
    number = page_number(page)
    live_pages = authored_pages(project)
    expected = [f"P{index:02d}.svg" for index in range(1, len(live_pages) + 1)]
    if live_pages != expected or number > len(live_pages):
        raise RuntimeError("page suffix repair requires a contiguous completed P01..Pn deck")
    repair_pages = [f"P{index:02d}" for index in range(number, len(live_pages) + 1)]
    authoring_dir = project / "analysis" / "page-authoring"
    records: list[dict[str, object]] = []
    leases: dict[str, dict[str, object]] = {}
    for repair_page in repair_pages:
        lease_path = authoring_dir / f"{repair_page}.lease.json"
        receipt_path = authoring_dir / f"{repair_page}.receipt.json"
        if not lease_path.is_file() or not receipt_path.is_file():
            raise RuntimeError(f"cannot repair {repair_page}: completed lease and receipt are required")
        lease = json.loads(lease_path.read_text(encoding="utf-8"))
        if (
            lease.get("schema") != LEASE_SCHEMA
            or lease.get("status") != "completed"
            or lease.get("page") != repair_page
        ):
            raise RuntimeError(f"cannot repair {repair_page}: completed v2 authoring is required")
        revision = lease.get("revision")
        if not isinstance(revision, int) or revision < 1:
            raise RuntimeError(f"cannot repair {repair_page}: lease revision is invalid")
        svg = project / "svg_output" / f"{repair_page}.svg"
        review_path = authoring_dir / f"{repair_page}.review.json"
        freeze_path = EVIDENCE.project_file(project, lease.get("current_freeze"))
        required_live = {
            "SVG": svg,
            "freeze": freeze_path,
            "review": review_path,
        }
        if repair_page != page:
            required_live.update(
                {
                    "quality report": authoring_dir
                    / f"{repair_page}.precomplete-quality.json",
                    "financial-text report": authoring_dir
                    / f"{repair_page}.precomplete-financial-text.json",
                    "geometry report": authoring_dir
                    / f"{repair_page}.precomplete-geometry.json",
                    "render": project / "analysis" / "renders" / f"{repair_page}.png",
                }
            )
        missing_live = [
            label
            for label, path in required_live.items()
            if path is None or not path.is_file()
        ]
        if missing_live:
            raise RuntimeError(
                f"cannot repair {repair_page}: live evidence missing before rewind: "
                + ", ".join(missing_live)
            )
        history_dir, _ = EXECUTION_JOURNAL.next_history_dir(
            project,
            repair_page,
            revision,
        )
        history_svg = history_dir / "original.svg"
        records.append(
            {
                "page": repair_page,
                "revision": revision,
                "source_svg": str(history_svg.relative_to(project)),
                "source_svg_sha256": sha256(svg),
                "reuse_unchanged": repair_page != page,
            }
        )
        leases[repair_page] = lease

    archive_paths = EXECUTION_JOURNAL.rewind_suffix(
        project,
        page,
        records,
        reason,
    )
    for repair_page, record in zip(repair_pages, records, strict=True):
        lease = leases[repair_page]
        revision = int(record["revision"])
        history_dir = archive_paths[repair_page].parent
        lease_path = authoring_dir / f"{repair_page}.lease.json"
        receipt_path = authoring_dir / f"{repair_page}.receipt.json"
        review_path = authoring_dir / f"{repair_page}.review.json"
        svg = project / "svg_output" / f"{repair_page}.svg"
        shutil.copy2(svg, history_dir / "original.svg")
        shutil.copy2(lease_path, history_dir / "lease.json")
        shutil.copy2(receipt_path, history_dir / "receipt.json")
        freeze_path = EVIDENCE.project_file(project, lease.get("current_freeze"))
        if freeze_path is not None and freeze_path.is_file():
            shutil.copy2(freeze_path, history_dir / "freeze.json")
            freeze_path.unlink()
        if review_path.is_file():
            shutil.copy2(review_path, history_dir / "review.json")
            review_path.unlink()
        if repair_page != page:
            for suffix in (
                "precomplete-quality.json",
                "precomplete-financial-text.json",
                "precomplete-geometry.json",
            ):
                live_report = authoring_dir / f"{repair_page}.{suffix}"
                if not live_report.is_file():
                    raise RuntimeError(
                        f"cannot preserve unchanged {repair_page}: missing {suffix}"
                    )
                shutil.copy2(live_report, history_dir / suffix)
            live_render = project / "analysis" / "renders" / f"{repair_page}.png"
            if not live_render.is_file():
                raise RuntimeError(
                    f"cannot preserve unchanged {repair_page}: render is missing"
                )
            shutil.copy2(live_render, history_dir / "render.png")
        receipt_path.unlink()
        for suffix in (
            "precomplete-quality.json",
            "precomplete-financial-text.json",
            "precomplete-geometry.json",
        ):
            (authoring_dir / f"{repair_page}.{suffix}").unlink(missing_ok=True)
        invalidate_current_render(project, repair_page)
        if repair_page == page:
            lease["status"] = "active"
            lease["revision"] = revision + 1
            transition_lease_to_repair(
                lease,
                source=str((history_dir / "original.svg").relative_to(project)),
                source_sha256=str(record["source_svg_sha256"]),
                reason=reason,
            )
            lease["reopened_at_ns"] = time.time_ns()
            lease["reopened_from"] = str(archive_paths[repair_page].relative_to(project))
            lease["reopened_from_sha256"] = sha256(archive_paths[repair_page])
            for key in (
                "frozen_at_ns",
                "completed_at_ns",
                "current_freeze",
                "current_freeze_sha256",
            ):
                lease.pop(key, None)
            write_json(lease_path, lease)
        else:
            lease_path.unlink()
            svg.unlink()
    invalidate_page_dependents(project, page, archive_paths[page].parent)
    return {
        "status": "reopened",
        "page": page,
        "revision": int(records[0]["revision"]) + 1,
        "repair_pages": repair_pages,
        "repair_reason": reason,
    }


def restore(project: Path, page: str) -> dict[str, object]:
    """Restore the next archived page into a fresh repair lease."""
    project = project.resolve()
    number = page_number(page)
    record = EXECUTION_JOURNAL.repair_page_record(project, page)
    source = EVIDENCE.project_file(project, record.get("source_svg"))
    source_hash = record.get("source_svg_sha256")
    previous_revision = record.get("previous_revision")
    repair = EXECUTION_JOURNAL.active_repair(project)
    if (
        source is None
        or not source.is_file()
        or not isinstance(source_hash, str)
        or source_hash != sha256(source)
        or not isinstance(previous_revision, int)
        or previous_revision < 1
        or repair is None
    ):
        raise RuntimeError(f"cannot restore {page}: archived repair source is invalid")
    expected_prior = [f"P{index:02d}.svg" for index in range(1, number)]
    if authored_pages(project) != expected_prior:
        raise RuntimeError(f"cannot restore {page}: previous repair pages are not complete")
    authoring_dir = project / "analysis" / "page-authoring"
    lease_path = authoring_dir / f"{page}.lease.json"
    if lease_path.exists():
        raise RuntimeError(f"cannot restore {page}: live lease already exists")
    for path in authoring_dir.glob("*.lease.json"):
        payload = json.loads(path.read_text(encoding="utf-8"))
        if payload.get("status") == "active":
            raise RuntimeError(f"cannot restore {page}: active lease already exists: {path.name}")
    context = project / "analysis" / "page-context" / f"{page}.usage.json"
    scaffold = project / "analysis" / "layout-geometry" / f"{page}.scaffold.json"
    for label, path in (("page-context", context), ("page-scaffold", scaffold)):
        if not path.is_file():
            raise RuntimeError(f"cannot restore {page}: missing {label}: {path}")
    previous_receipt = authoring_dir / f"P{number - 1:02d}.receipt.json"
    if number > 1 and not previous_receipt.is_file():
        raise RuntimeError(f"cannot restore {page}: previous page is not complete")
    first_gate = require_first_page_gate(project, number)
    density_gate = require_first_content_density_gate(project, number)
    reason = repair.get("reason")
    if not isinstance(reason, str) or not reason.strip():
        raise RuntimeError(f"cannot restore {page}: repair reason is missing")
    lease = {
        "schema": LEASE_SCHEMA,
        "page": page,
        "status": "active",
        "revision": previous_revision + 1,
        "nonce": secrets.token_hex(16),
        "created_at_ns": time.time_ns(),
        "existing_svg_pages": expected_prior,
        "allowed_output": f"svg_output/{page}.svg",
        "page_context_sha256": sha256(context),
        "page_scaffold_sha256": sha256(scaffold),
        "previous_receipt_sha256": sha256(previous_receipt) if number > 1 else None,
        "first_page_gate_sha256": sha256(first_gate) if first_gate is not None else None,
        "first_content_density_gate_sha256": (
            sha256(density_gate) if density_gate is not None else None
        ),
        "candidate_sources_at_begin": [],
        "repair_source": str(source.relative_to(project)),
        "repair_source_sha256": source_hash,
        "repair_reason": reason,
    }
    svg = project / "svg_output" / f"{page}.svg"
    write_json(lease_path, lease)
    shutil.copy2(source, svg)
    try:
        EXECUTION_JOURNAL.append_events(
            project,
            page,
            [("context", context), ("scaffold", scaffold)],
        )
    except Exception:
        svg.unlink(missing_ok=True)
        lease_path.unlink(missing_ok=True)
        raise
    return {
        "status": "restored",
        "page": page,
        "revision": previous_revision + 1,
        "source": str(source),
    }


def rebind_unchanged_repair_suffix(project: Path) -> list[str]:
    """Restore unchanged suffix pages and rebind only their receipt dependencies."""
    project = project.resolve()
    rebound: list[str] = []
    while True:
        repair = EXECUTION_JOURNAL.active_repair(project)
        if repair is None or repair.get("status") != "active":
            return rebound
        current = repair.get("current_page")
        if not isinstance(current, str):
            raise RuntimeError("active repair current page is invalid")
        record = EXECUTION_JOURNAL.repair_page_record(project, current)
        if record.get("reuse_unchanged") is not True:
            return rebound
        source = EVIDENCE.project_file(project, record.get("source_svg"))
        source_hash = record.get("source_svg_sha256")
        history_record = EVIDENCE.project_file(project, record.get("history"))
        if (
            source is None
            or not source.is_file()
            or not isinstance(source_hash, str)
            or sha256(source) != source_hash
            or history_record is None
            or not history_record.is_file()
        ):
            raise RuntimeError(f"cannot reuse unchanged {current}: archived source is stale")
        history_dir = history_record.parent
        required_archive = {
            "lease": history_dir / "lease.json",
            "receipt": history_dir / "receipt.json",
            "freeze": history_dir / "freeze.json",
            "review": history_dir / "review.json",
            "quality": history_dir / "precomplete-quality.json",
            "financial": history_dir / "precomplete-financial-text.json",
            "geometry": history_dir / "precomplete-geometry.json",
            "render": history_dir / "render.png",
        }
        missing = [name for name, path in required_archive.items() if not path.is_file()]
        if missing:
            raise RuntimeError(
                f"cannot reuse unchanged {current}: archived evidence missing: {', '.join(missing)}"
            )
        number = page_number(current)
        authoring_dir = project / "analysis" / "page-authoring"
        svg = project / "svg_output" / f"{current}.svg"
        lease_path = authoring_dir / f"{current}.lease.json"
        receipt_path = authoring_dir / f"{current}.receipt.json"
        freeze_payload = json.loads(required_archive["freeze"].read_text(encoding="utf-8"))
        freeze_path = EVIDENCE.project_file(project, freeze_payload.get("svg_path"))
        declared_freeze = EVIDENCE.project_file(
            project,
            json.loads(required_archive["receipt"].read_text(encoding="utf-8")).get(
                "freeze_path"
            ),
        )
        if freeze_path != svg or declared_freeze is None:
            raise RuntimeError(f"cannot reuse unchanged {current}: archived freeze is invalid")
        live_review = authoring_dir / f"{current}.review.json"
        live_render = project / "analysis" / "renders" / f"{current}.png"
        live_reports = {
            "quality": authoring_dir / f"{current}.precomplete-quality.json",
            "financial": authoring_dir / f"{current}.precomplete-financial-text.json",
            "geometry": authoring_dir / f"{current}.precomplete-geometry.json",
        }
        svg.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, svg)
        if sha256(svg) != source_hash:
            raise RuntimeError(f"cannot reuse unchanged {current}: restored SVG hash changed")
        declared_freeze.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(required_archive["freeze"], declared_freeze)
        shutil.copy2(required_archive["review"], live_review)
        live_render.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(required_archive["render"], live_render)
        for key, live_path in live_reports.items():
            shutil.copy2(required_archive[key], live_path)

        lease = json.loads(required_archive["lease"].read_text(encoding="utf-8"))
        receipt = json.loads(required_archive["receipt"].read_text(encoding="utf-8"))
        previous = authoring_dir / f"P{number - 1:02d}.receipt.json"
        first_gate = require_first_page_gate(project, number)
        density_gate = require_first_content_density_gate(project, number)
        lease["previous_receipt_sha256"] = sha256(previous) if number > 1 else None
        lease["first_page_gate_sha256"] = (
            sha256(first_gate) if first_gate is not None else None
        )
        lease["first_content_density_gate_sha256"] = (
            sha256(density_gate) if density_gate is not None else None
        )
        write_json(lease_path, lease)
        receipt["lease_sha256"] = json_sha256(lease)
        receipt["previous_receipt_sha256"] = (
            sha256(previous) if number > 1 else None
        )
        receipt["first_page_gate_sha256"] = lease["first_page_gate_sha256"]
        write_json(receipt_path, receipt)
        context = project / "analysis" / "page-context" / f"{current}.usage.json"
        scaffold = project / "analysis" / "layout-geometry" / f"{current}.scaffold.json"
        EXECUTION_JOURNAL.append_events(
            project,
            current,
            [
                ("context", context),
                ("scaffold", scaffold),
                ("author", declared_freeze),
                ("render", live_render),
                ("review", live_review),
                ("complete", receipt_path),
            ],
        )
        rebound.append(current)


def reopen(
    project: Path,
    page: str,
    *,
    cascade: bool = False,
    repair_reason: str | None = None,
) -> dict[str, object]:
    project = project.resolve()
    require_no_terminal_deterministic_failure(project, f"reopen {page}")
    if cascade:
        return reopen_suffix(project, page, repair_reason=repair_reason)
    reason = normalize_repair_reason(repair_reason) if repair_reason is not None else None
    number = page_number(page)
    if authored_pages(project) != [f"P{index:02d}.svg" for index in range(1, number + 1)]:
        raise RuntimeError(f"cannot reopen {page}: only the last authored page may be reopened")
    authoring_dir = project / "analysis" / "page-authoring"
    lease_path = authoring_dir / f"{page}.lease.json"
    receipt_path = authoring_dir / f"{page}.receipt.json"
    if not lease_path.is_file():
        raise RuntimeError(f"cannot reopen {page}: lease is missing")
    lease = json.loads(lease_path.read_text(encoding="utf-8"))
    if lease.get("schema") != LEASE_SCHEMA or lease.get("status") not in {"frozen", "completed"}:
        raise RuntimeError(f"cannot reopen {page}: only a frozen or completed v2 page may reopen")
    revision = lease.get("revision")
    if not isinstance(revision, int) or revision < 1:
        raise RuntimeError(f"cannot reopen {page}: lease revision is invalid")
    history_path = EXECUTION_JOURNAL.rewind_page(project, page, revision)
    history_dir = history_path.parent
    if reason is not None:
        source = history_dir / "original.svg"
        shutil.copy2(project / "svg_output" / f"{page}.svg", source)
    shutil.copy2(lease_path, history_dir / "lease.json")
    if receipt_path.is_file():
        shutil.copy2(receipt_path, history_dir / "receipt.json")
        receipt_path.unlink()
    freeze_path = EVIDENCE.project_file(project, lease.get("current_freeze"))
    if freeze_path is not None and freeze_path.is_file():
        shutil.copy2(freeze_path, history_dir / "freeze.json")
    lease["status"] = "active"
    lease["revision"] = revision + 1
    lease["reopened_at_ns"] = time.time_ns()
    lease["reopened_from"] = str(history_path.relative_to(project))
    lease["reopened_from_sha256"] = sha256(history_path)
    if reason is not None:
        transition_lease_to_repair(
            lease,
            source=str(source.relative_to(project)),
            source_sha256=sha256(source),
            reason=reason,
        )
    for key in ("frozen_at_ns", "completed_at_ns", "current_freeze", "current_freeze_sha256"):
        lease.pop(key, None)
    write_json(lease_path, lease)
    invalidate_page_dependents(project, page, history_dir)
    return {
        "status": "reopened",
        "page": page,
        "revision": revision + 1,
        "history": str(history_path),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Control one-page Catalyst authoring leases.")
    parser.add_argument("project", type=Path)
    parser.add_argument("page")
    parser.add_argument(
        "action",
        choices=(
            "begin",
            "submit",
            "freeze",
            "review",
            "decide",
            "complete",
            "reopen",
            "restore",
        ),
    )
    parser.add_argument(
        "--candidate-source",
        type=Path,
        help="Optional domain SVG candidate to bind when freezing the current page.",
    )
    parser.add_argument(
        "--cascade",
        action="store_true",
        help="With reopen, invalidate and archive the completed suffix from this page.",
    )
    parser.add_argument(
        "--repair-reason",
        help="Required reason for decision=repair or a page repair.",
    )
    parser.add_argument("--decision", choices=("pass", "repair"))
    parser.add_argument(
        "--render-backend",
        choices=("officecli", "engine"),
        default="officecli",
        help=argparse.SUPPRESS,
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        project = args.project.resolve()
        if args.candidate_source is not None and args.action not in {"freeze", "submit"}:
            raise ValueError("--candidate-source is only valid with freeze or submit")
        if args.cascade and args.action != "reopen":
            raise ValueError("--cascade is only valid with reopen")
        if args.repair_reason is not None and args.action not in {"reopen", "decide"}:
            raise ValueError("--repair-reason is only valid with reopen or decide")
        if args.decision is not None and args.action != "decide":
            raise ValueError("--decision is only valid with decide")
        if args.action == "decide" and args.decision is None:
            raise ValueError("decide requires --decision")
        if args.action == "freeze":
            result = freeze(
                project,
                args.page,
                candidate_source=args.candidate_source,
            )
        elif args.action == "submit":
            result = submit(
                project,
                args.page,
                candidate_source=args.candidate_source,
                render_backend=args.render_backend,
            )
        elif args.action == "decide":
            result = review_decision(
                project,
                args.page,
                decision=args.decision,
                repair_reason=args.repair_reason,
            )
        elif args.action == "review":
            result = review(project, args.page)
        elif args.action == "restore":
            result = restore(project, args.page)
        else:
            if args.action == "begin":
                result = begin(project, args.page)
            else:
                actions = {
                    "complete": complete,
                }
                if args.action == "reopen":
                    result = reopen(
                        project,
                        args.page,
                        cascade=args.cascade,
                        repair_reason=args.repair_reason,
                    )
                else:
                    result = actions[args.action](project, args.page)
    except (OSError, ValueError, RuntimeError, json.JSONDecodeError) as exc:
        result = {"status": "failed", "page": args.page, "error": str(exc)}
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst page authoring: {result['status']} ({args.page})")
        if result.get("error"):
            print(f"ERROR: {result['error']}")
    return 0 if result["status"] in {
        "opened",
        "frozen",
        "review-ready",
        "completion-pending",
        "reviewed",
        "completed",
        "reopened",
        "restored",
    } else 1


if __name__ == "__main__":
    raise SystemExit(main())
