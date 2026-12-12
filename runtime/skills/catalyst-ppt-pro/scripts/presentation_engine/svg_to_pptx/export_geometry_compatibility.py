"""Boundary: deterministic SVG-to-DrawingML export geometry normalization; never authors slide meaning or owns workflow state."""

from __future__ import annotations

import json
import math
from pathlib import Path
import re
import time
from xml.etree import ElementTree as ET

from .drawingml.paths import parse_svg_path, parse_svg_points


SVG_NS = "http://www.w3.org/2000/svg"
SCHEMA = "catalyst.ppt-export-geometry-compatibility.v1"
RECEIPT_NAME = "export_geometry_compatibility.json"
_CURVE_COMMANDS = frozenset("CSQTAcsqta")
_CONNECTOR_ID_RE = re.compile(r"(?:connector|arrow|flow|link|callout|route)", re.IGNORECASE)
_DEFINITION_TAGS = frozenset({"defs", "marker", "clipPath", "mask", "symbol", "pattern"})


def receipt_path(project: Path) -> Path:
    return project.resolve() / "analysis" / RECEIPT_NAME


def _atomic_write_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".part")
    temporary.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    temporary.replace(path)


def enable_project_page(project: Path, page: str, reason: str) -> dict[str, object]:
    """Enable one auditable repair-mode export pass for one canonical page."""
    project = project.resolve()
    if re.fullmatch(r"P\d{2,3}", page) is None:
        raise ValueError("export geometry repair page must use P<NN> form")
    clean_reason = " ".join(reason.split())
    if not clean_reason:
        raise ValueError("export geometry repair requires a non-empty reason")
    path = receipt_path(project)
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        payload = {
            "schema": SCHEMA,
            "status": "enabled",
            "mode": "repair",
            "pages": {},
            "created_at_ns": time.time_ns(),
        }
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"invalid export geometry compatibility receipt: {path}") from exc
    if payload.get("schema") != SCHEMA or not isinstance(payload.get("pages"), dict):
        raise RuntimeError(f"invalid export geometry compatibility receipt: {path}")
    pages = payload["pages"]
    if page in pages:
        return {"schema": SCHEMA, "status": "existing", "page": page, "receipt": str(path)}
    pages[page] = {
        "status": "enabled",
        "attempts": 1,
        "reason": clean_reason,
        "operations": [
            "flatten-open-curves",
            "materialize-line-end-markers",
            "polygonize-semantic-connectors",
        ],
        "enabled_at_ns": time.time_ns(),
    }
    payload["updated_at_ns"] = time.time_ns()
    _atomic_write_json(path, payload)
    return {"schema": SCHEMA, "status": "enabled", "page": page, "receipt": str(path)}


def policy_for_svg(svg_path: Path) -> dict[str, object] | None:
    """Return the page-scoped repair policy recorded beside one project SVG."""
    svg_path = svg_path.resolve()
    if svg_path.parent.name != "svg_output":
        return None
    path = receipt_path(svg_path.parent.parent)
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    pages = payload.get("pages") if isinstance(payload, dict) else None
    page = pages.get(svg_path.stem) if isinstance(pages, dict) else None
    if not isinstance(page, dict) or page.get("status") != "enabled":
        return None
    return {"mode": "repair", "page": svg_path.stem, "receipt": str(path), "policy": page}


def _local_name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


def _style(element: ET.Element) -> dict[str, str]:
    result: dict[str, str] = {}
    for declaration in (element.get("style") or "").split(";"):
        if ":" not in declaration:
            continue
        key, value = declaration.split(":", 1)
        if key.strip() and value.strip():
            result[key.strip()] = value.strip()
    return result


def _property(element: ET.Element, name: str, default: str | None = None) -> str | None:
    return element.get(name) or _style(element).get(name) or default


def _number(value: str | None, default: float = 0.0) -> float:
    try:
        result = float(str(value).strip())
    except (TypeError, ValueError):
        return default
    return result if math.isfinite(result) else default


def _format_number(value: float) -> str:
    rounded = round(value, 4)
    return str(int(rounded)) if rounded.is_integer() else f"{rounded:.4f}".rstrip("0").rstrip(".")


def _point_on_cubic(
    start: tuple[float, float],
    control1: tuple[float, float],
    control2: tuple[float, float],
    end: tuple[float, float],
    t: float,
) -> tuple[float, float]:
    inverse = 1.0 - t
    return (
        inverse**3 * start[0] + 3 * inverse**2 * t * control1[0] + 3 * inverse * t**2 * control2[0] + t**3 * end[0],
        inverse**3 * start[1] + 3 * inverse**2 * t * control1[1] + 3 * inverse * t**2 * control2[1] + t**3 * end[1],
    )


def _point_on_quadratic(
    start: tuple[float, float],
    control: tuple[float, float],
    end: tuple[float, float],
    t: float,
) -> tuple[float, float]:
    inverse = 1.0 - t
    return (
        inverse**2 * start[0] + 2 * inverse * t * control[0] + t**2 * end[0],
        inverse**2 * start[1] + 2 * inverse * t * control[1] + t**2 * end[1],
    )


def _arc_points(
    start: tuple[float, float],
    args: list[float],
    *,
    relative: bool,
) -> tuple[list[tuple[float, float]], tuple[float, float]]:
    rx, ry, rotation, large_arc, sweep, raw_x, raw_y = args
    end = (start[0] + raw_x, start[1] + raw_y) if relative else (raw_x, raw_y)
    rx, ry = abs(rx), abs(ry)
    if rx == 0 or ry == 0 or end == start:
        return [end], end
    phi = math.radians(rotation % 360.0)
    cos_phi, sin_phi = math.cos(phi), math.sin(phi)
    dx, dy = (start[0] - end[0]) / 2.0, (start[1] - end[1]) / 2.0
    x1p = cos_phi * dx + sin_phi * dy
    y1p = -sin_phi * dx + cos_phi * dy
    scale = x1p * x1p / (rx * rx) + y1p * y1p / (ry * ry)
    if scale > 1:
        factor = math.sqrt(scale)
        rx *= factor
        ry *= factor
    denominator = rx * rx * y1p * y1p + ry * ry * x1p * x1p
    numerator = max(0.0, rx * rx * ry * ry - denominator)
    coefficient = 0.0 if denominator == 0 else math.sqrt(numerator / denominator)
    if bool(large_arc) == bool(sweep):
        coefficient = -coefficient
    cxp = coefficient * (rx * y1p / ry)
    cyp = coefficient * (-ry * x1p / rx)
    cx = cos_phi * cxp - sin_phi * cyp + (start[0] + end[0]) / 2.0
    cy = sin_phi * cxp + cos_phi * cyp + (start[1] + end[1]) / 2.0

    def angle(u: tuple[float, float], v: tuple[float, float]) -> float:
        dot = max(-1.0, min(1.0, u[0] * v[0] + u[1] * v[1]))
        value = math.acos(dot)
        return -value if u[0] * v[1] - u[1] * v[0] < 0 else value

    start_vector = ((x1p - cxp) / rx, (y1p - cyp) / ry)
    end_vector = ((-x1p - cxp) / rx, (-y1p - cyp) / ry)
    theta = angle((1.0, 0.0), start_vector)
    delta = angle(start_vector, end_vector)
    if not sweep and delta > 0:
        delta -= 2 * math.pi
    elif sweep and delta < 0:
        delta += 2 * math.pi
    steps = max(4, int(math.ceil(abs(delta) / (math.pi / 12.0))))
    points = []
    for index in range(1, steps + 1):
        current = theta + delta * index / steps
        points.append((
            cx + cos_phi * rx * math.cos(current) - sin_phi * ry * math.sin(current),
            cy + sin_phi * rx * math.cos(current) + cos_phi * ry * math.sin(current),
        ))
    points[-1] = end
    return points, end


def _flatten_path(d: str) -> list[list[tuple[float, float]]]:
    commands = parse_svg_path(d)
    paths: list[list[tuple[float, float]]] = []
    current = (0.0, 0.0)
    subpath_start = current
    cubic_control: tuple[float, float] | None = None
    quadratic_control: tuple[float, float] | None = None
    for command in commands:
        name, args = command.cmd, command.args
        upper = name.upper()
        relative = name.islower()
        if upper == "M":
            current = (current[0] + args[0], current[1] + args[1]) if relative else (args[0], args[1])
            paths.append([current])
            subpath_start = current
        elif not paths:
            raise ValueError("path must begin with a move command")
        elif upper == "L":
            current = (current[0] + args[0], current[1] + args[1]) if relative else (args[0], args[1])
            paths[-1].append(current)
        elif upper == "H":
            current = (current[0] + args[0], current[1]) if relative else (args[0], current[1])
            paths[-1].append(current)
        elif upper == "V":
            current = (current[0], current[1] + args[0]) if relative else (current[0], args[0])
            paths[-1].append(current)
        elif upper == "C":
            c1 = (current[0] + args[0], current[1] + args[1]) if relative else (args[0], args[1])
            c2 = (current[0] + args[2], current[1] + args[3]) if relative else (args[2], args[3])
            end = (current[0] + args[4], current[1] + args[5]) if relative else (args[4], args[5])
            paths[-1].extend(_point_on_cubic(current, c1, c2, end, step / 8.0) for step in range(1, 9))
            current, cubic_control = end, c2
        elif upper == "S":
            c1 = current if cubic_control is None else (2 * current[0] - cubic_control[0], 2 * current[1] - cubic_control[1])
            c2 = (current[0] + args[0], current[1] + args[1]) if relative else (args[0], args[1])
            end = (current[0] + args[2], current[1] + args[3]) if relative else (args[2], args[3])
            paths[-1].extend(_point_on_cubic(current, c1, c2, end, step / 8.0) for step in range(1, 9))
            current, cubic_control = end, c2
        elif upper == "Q":
            control = (current[0] + args[0], current[1] + args[1]) if relative else (args[0], args[1])
            end = (current[0] + args[2], current[1] + args[3]) if relative else (args[2], args[3])
            paths[-1].extend(_point_on_quadratic(current, control, end, step / 6.0) for step in range(1, 7))
            current, quadratic_control = end, control
        elif upper == "T":
            control = current if quadratic_control is None else (2 * current[0] - quadratic_control[0], 2 * current[1] - quadratic_control[1])
            end = (current[0] + args[0], current[1] + args[1]) if relative else (args[0], args[1])
            paths[-1].extend(_point_on_quadratic(current, control, end, step / 6.0) for step in range(1, 7))
            current, quadratic_control = end, control
        elif upper == "A":
            sampled, current = _arc_points(current, args, relative=relative)
            paths[-1].extend(sampled)
        elif upper == "Z":
            paths[-1].append(subpath_start)
            current = subpath_start
        if upper not in {"C", "S"}:
            cubic_control = None
        if upper not in {"Q", "T"}:
            quadratic_control = None
    return [[point for index, point in enumerate(path) if index == 0 or point != path[index - 1]] for path in paths]


def _points_for_element(element: ET.Element) -> list[list[tuple[float, float]]]:
    name = _local_name(element.tag)
    if name == "line":
        return [[
            (_number(element.get("x1")), _number(element.get("y1"))),
            (_number(element.get("x2")), _number(element.get("y2"))),
        ]]
    if name == "polyline":
        return [parse_svg_points(element.get("points") or "")]
    if name == "path":
        return _flatten_path(element.get("d") or "")
    return []


def _copy_common_attributes(source: ET.Element, target: ET.Element, *, identifier: str) -> None:
    excluded = {
        "id", "d", "points", "x1", "y1", "x2", "y2", "fill",
        "marker-start", "marker-end", "data-pptx-object", "data-pptx-prst",
        "data-pptx-geometry-kind", "data-pptx-custgeom", "data-pptx-geometry-sha256",
    }
    for key, value in source.attrib.items():
        if key not in excluded and key != "style":
            target.set(key, value)
    target.set("id", identifier)


def _line(source: ET.Element, start: tuple[float, float], end: tuple[float, float], identifier: str) -> ET.Element:
    element = ET.Element(f"{{{SVG_NS}}}line")
    _copy_common_attributes(source, element, identifier=identifier)
    element.set("x1", _format_number(start[0]))
    element.set("y1", _format_number(start[1]))
    element.set("x2", _format_number(end[0]))
    element.set("y2", _format_number(end[1]))
    element.set("fill", "none")
    element.set("stroke", str(_property(source, "stroke", "#000000")))
    return element


def _shaft_polygon(source: ET.Element, start: tuple[float, float], end: tuple[float, float], identifier: str) -> ET.Element | None:
    dx, dy = end[0] - start[0], end[1] - start[1]
    length = math.hypot(dx, dy)
    if length <= 1e-6:
        return None
    half = max(0.5, _number(_property(source, "stroke-width", "1"), 1.0) / 2.0)
    nx, ny = -dy / length * half, dx / length * half
    points = [
        (start[0] + nx, start[1] + ny),
        (end[0] + nx, end[1] + ny),
        (end[0] - nx, end[1] - ny),
        (start[0] - nx, start[1] - ny),
    ]
    polygon = ET.Element(f"{{{SVG_NS}}}polygon")
    _copy_common_attributes(source, polygon, identifier=identifier)
    polygon.set("points", " ".join(f"{_format_number(x)},{_format_number(y)}" for x, y in points))
    polygon.set("fill", str(_property(source, "stroke", "#000000")))
    polygon.set("stroke", "none")
    return polygon


def _arrowhead(
    source: ET.Element,
    tip: tuple[float, float],
    neighbor: tuple[float, float],
    identifier: str,
) -> ET.Element | None:
    dx, dy = tip[0] - neighbor[0], tip[1] - neighbor[1]
    length = math.hypot(dx, dy)
    if length <= 1e-6:
        return None
    ux, uy = dx / length, dy / length
    size = max(6.0, _number(_property(source, "stroke-width", "1"), 1.0) * 3.5)
    half = size * 0.55
    base = (tip[0] - ux * size, tip[1] - uy * size)
    nx, ny = -uy * half, ux * half
    points = [tip, (base[0] + nx, base[1] + ny), (base[0] - nx, base[1] - ny)]
    polygon = ET.Element(f"{{{SVG_NS}}}polygon")
    _copy_common_attributes(source, polygon, identifier=identifier)
    polygon.set("points", " ".join(f"{_format_number(x)},{_format_number(y)}" for x, y in points))
    polygon.set("fill", str(_property(source, "stroke", "#000000")))
    polygon.set("stroke", "none")
    return polygon


def _is_inherited(element: ET.Element, parents: dict[ET.Element, ET.Element]) -> bool:
    current: ET.Element | None = element
    while current is not None:
        if _local_name(current.tag) in _DEFINITION_TAGS:
            return True
        if current.get("data-pptx-layer") in {"master", "layout"}:
            return True
        current = parents.get(current)
    return False


def _semantic_connector(element: ET.Element) -> bool:
    return (
        element.get("data-pptx-object") == "connector"
        or bool(_CONNECTOR_ID_RE.search(element.get("id") or ""))
        or _property(element, "marker-start") is not None
        or _property(element, "marker-end") is not None
    )


def _replace(
    parent: ET.Element,
    element: ET.Element,
    point_paths: list[list[tuple[float, float]]],
    *,
    polygonize: bool,
) -> tuple[int, int]:
    index = list(parent).index(element)
    identifier = element.get("id") or f"compat-{index + 1:02d}"
    group = ET.Element(f"{{{SVG_NS}}}g", {"id": f"{identifier}-compat"})
    marker_start = _property(element, "marker-start") is not None
    marker_end = _property(element, "marker-end") is not None
    segment_number = 0
    for points in point_paths:
        for start, end in zip(points, points[1:]):
            segment_number += 1
            child_id = f"{identifier}-segment-{segment_number:02d}"
            child = _shaft_polygon(element, start, end, child_id) if polygonize else _line(element, start, end, child_id)
            if child is not None:
                group.append(child)
    arrow_count = 0
    nonempty = [points for points in point_paths if len(points) >= 2]
    if marker_start and nonempty:
        arrow = _arrowhead(element, nonempty[0][0], nonempty[0][1], f"{identifier}-arrow-start")
        if arrow is not None:
            group.insert(0, arrow)
            arrow_count += 1
    if marker_end and nonempty:
        arrow = _arrowhead(element, nonempty[-1][-1], nonempty[-1][-2], f"{identifier}-arrow-end")
        if arrow is not None:
            group.append(arrow)
            arrow_count += 1
    parent.remove(element)
    parent.insert(index, group)
    return segment_number, arrow_count


def normalize_tree(root: ET.Element, *, mode: str) -> dict[str, object]:
    """Normalize generated open linework while preserving authored meaning and source bytes."""
    if mode not in {"baseline", "repair"}:
        raise ValueError("export geometry compatibility mode must be baseline or repair")
    parents = {child: parent for parent in root.iter() for child in parent}
    result: dict[str, object] = {
        "mode": mode,
        "changed": False,
        "flattened_open_curves": 0,
        "materialized_markers": 0,
        "polygonized_connectors": 0,
        "generated_segments": 0,
    }
    for element in list(root.iter()):
        parent = parents.get(element)
        if parent is None or _is_inherited(element, parents):
            continue
        name = _local_name(element.tag)
        if name not in {"line", "polyline", "path"}:
            continue
        fill = str(_property(element, "fill", "none")).strip().lower()
        stroke = str(_property(element, "stroke", "none")).strip().lower()
        if stroke in {"", "none", "transparent"} or fill not in {"", "none", "transparent"}:
            continue
        d = element.get("d") or ""
        has_curve = name == "path" and any(command in d for command in _CURVE_COMMANDS)
        if name == "path" and re.search(r"[Zz]", d):
            continue
        has_marker = _property(element, "marker-start") is not None or _property(element, "marker-end") is not None
        semantic_connector = _semantic_connector(element)
        polygonize = mode == "repair" and semantic_connector
        if not has_curve and not has_marker and not polygonize:
            continue
        try:
            point_paths = _points_for_element(element)
        except (ValueError, TypeError):
            continue
        if not any(len(points) >= 2 for points in point_paths):
            continue
        segments, arrows = _replace(parent, element, point_paths, polygonize=polygonize)
        result["changed"] = True
        result["generated_segments"] = int(result["generated_segments"]) + segments
        if has_curve:
            result["flattened_open_curves"] = int(result["flattened_open_curves"]) + 1
        if has_marker:
            result["materialized_markers"] = int(result["materialized_markers"]) + 1
        if polygonize:
            result["polygonized_connectors"] = int(result["polygonized_connectors"]) + 1
    return result
