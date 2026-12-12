#!/usr/bin/env python3
"""Render and inspect the fixed document fixture through the selected formal routes."""

from __future__ import annotations

import argparse
from copy import deepcopy
import importlib.metadata
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import uuid
import zipfile
from pathlib import Path
from typing import Any
from xml.etree import ElementTree as ET

try:  # Installed release: both helpers live in the same scripts directory.
    import document_render as render
except ImportError:  # Safe-path launch (-P) of a release, or a repository checkout (../../scripts).
    sys.path[:0] = [str(Path(__file__).resolve().parent), str(Path(__file__).resolve().parents[2] / "scripts")]
    import document_render as render


W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS = {"w": W, "m": M, "a": A, "r": R}
for prefix, namespace in NS.items():
    ET.register_namespace(prefix, namespace)

_FONT_NAMES_SPEC = importlib.util.spec_from_file_location(
    "academic_pipeline_document_font_names",
    Path(__file__).resolve().parents[1] / "runtime/document_preflight.py",
)
if _FONT_NAMES_SPEC is None or _FONT_NAMES_SPEC.loader is None:
    raise RuntimeError("document font-name normalization is unavailable")
_FONT_NAMES_MODULE = importlib.util.module_from_spec(_FONT_NAMES_SPEC)
_FONT_NAMES_SPEC.loader.exec_module(_FONT_NAMES_MODULE)
_normalize_pdf_font_name = _FONT_NAMES_MODULE._normalize_pdf_font_name


class ProbeFailure(RuntimeError):
    def __init__(
        self, category: str, detail: str, *, font_candidate_rejected: bool = False,
    ) -> None:
        super().__init__(detail)
        self.category = category
        self.font_candidate_rejected = font_candidate_rejected


def _qualified_xml_name(namespace: str, name: str) -> str:
    return f"{{{namespace}}}{name}"


def _run(command: list[str], *, cwd: Path, environment: dict[str, str], timeout: int = 300) -> str:
    completed = subprocess.run(
        command,
        cwd=cwd,
        env=environment,
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
        timeout=timeout,
    )
    if completed.returncode != 0:
        detail = (completed.stdout + "\n" + completed.stderr).strip() or "command failed"
        raise RuntimeError(f"{Path(command[0]).name} failed: {detail[-4000:]}")
    return (completed.stdout + completed.stderr).strip()


def _ensure(parent: ET.Element, tag: str, *, first: bool = False) -> ET.Element:
    child = parent.find(tag, NS)
    if child is None:
        child = ET.Element(_qualified_xml_name(W, tag.removeprefix("w:")))
        parent.insert(0, child) if first else parent.append(child)
    return child


def _set_fonts(properties: ET.Element, *, east_asia: str, latin: str) -> None:
    fonts = _ensure(properties, "w:rFonts", first=True)
    for name, value in (
        ("ascii", latin), ("hAnsi", latin), ("eastAsia", east_asia), ("cs", latin)
    ):
        fonts.set(_qualified_xml_name(W, name), value)
    for name in ("asciiTheme", "hAnsiTheme", "eastAsiaTheme", "csTheme"):
        fonts.attrib.pop(_qualified_xml_name(W, name), None)


def _style_property(
    styles: dict[str, ET.Element], style_id: str | None, group: str, name: str,
) -> ET.Element | None:
    seen: set[str] = set()
    while style_id and style_id not in seen:
        seen.add(style_id)
        style = styles.get(style_id)
        if style is None:
            return None
        value = style.find(f"w:{group}/w:{name}", NS)
        if value is not None:
            return value
        parent = style.find("w:basedOn", NS)
        style_id = parent.get(_qualified_xml_name(W, "val")) if parent is not None else None
    return None


def _style_attribute(
    styles: dict[str, ET.Element],
    style_id: str | None,
    group: str,
    name: str,
    attribute: str,
) -> str | None:
    seen: set[str] = set()
    while style_id and style_id not in seen:
        seen.add(style_id)
        style = styles.get(style_id)
        if style is None:
            return None
        value = style.find(f"w:{group}/w:{name}", NS)
        if value is not None and value.get(_qualified_xml_name(W, attribute)) is not None:
            return value.get(_qualified_xml_name(W, attribute))
        parent = style.find("w:basedOn", NS)
        style_id = parent.get(_qualified_xml_name(W, "val")) if parent is not None else None
    return None


def _first_element(*elements: ET.Element | None) -> ET.Element | None:
    return next((element for element in elements if element is not None), None)


def _format_docx(
    path: Path,
    font_selection: dict[str, Any],
    column_widths: tuple[int, ...] | None = (750, 1400, 850, 850, 900, 4150),
) -> None:
    regular_font, bold_font, _, word_font_name, *_, embedding = _font_values(
        font_selection
    )
    with zipfile.ZipFile(path) as package:
        entries = {entry.filename: package.read(entry) for entry in package.infolist()}
    # Windows and macOS LibreOffice require the embedded font's native family name.
    east_asia = "思源宋體" if word_font_name == "Source Han Serif TC" and sys.platform in {"win32", "darwin"} else word_font_name
    document = ET.fromstring(entries["word/document.xml"])
    styles = ET.fromstring(entries["word/styles.xml"])
    doc_defaults = styles.find("w:docDefaults", NS)
    if doc_defaults is None:
        doc_defaults = ET.Element(_qualified_xml_name(W, "docDefaults"))
        styles.insert(0, doc_defaults)
    run_defaults = _ensure(_ensure(doc_defaults, "w:rPrDefault"), "w:rPr")
    paragraph_defaults = _ensure(_ensure(doc_defaults, "w:pPrDefault"), "w:pPr")
    _set_fonts(run_defaults, east_asia=east_asia, latin="Times New Roman")
    for size_name in ("sz", "szCs"):
        _ensure(run_defaults, f"w:{size_name}").set(_qualified_xml_name(W, "val"), "24")
    spacing = _ensure(paragraph_defaults, "w:spacing")
    spacing.set(_qualified_xml_name(W, "line"), "480")
    spacing.set(_qualified_xml_name(W, "lineRule"), "auto")
    spacing.set(_qualified_xml_name(W, "before"), "0")
    spacing.set(_qualified_xml_name(W, "after"), "0")

    for style in styles.findall("w:style", NS):
        style_id = style.get(_qualified_xml_name(W, "styleId"), "")
        run_properties = _ensure(style, "w:rPr")
        latin = "Courier New" if style_id in {"VerbatimChar", "SourceCode"} else "Times New Roman"
        _set_fonts(run_properties, east_asia=east_asia, latin=latin)
    for paragraph in document.findall(".//w:p", NS):
        properties = _ensure(paragraph, "w:pPr", first=True)
        spacing = _ensure(properties, "w:spacing")
        spacing.set(_qualified_xml_name(W, "line"), "480")
        spacing.set(_qualified_xml_name(W, "lineRule"), "auto")
        spacing.set(_qualified_xml_name(W, "before"), "0")
        spacing.set(_qualified_xml_name(W, "after"), "0")
        style = properties.find("w:pStyle", NS)
        style_id = style.get(_qualified_xml_name(W, "val"), "") if style is not None else ""
        text = "".join(node.text or "" for node in paragraph.findall(".//w:t", NS))
        if style_id == "TOCHeading":
            _ensure(properties, "w:pageBreakBefore").set(_qualified_xml_name(W, "val"), "true")
        elif style_id == "TableCaption":
            _ensure(properties, "w:keepNext")
    captions = {"Image Caption": [], "Table Caption": []}
    contents = []
    reference_targets = {}
    bookmark_id = max(
        (int(item.get(_qualified_xml_name(W, "id"), "0")) for item in document.findall(".//w:bookmarkStart", NS)),
        default=0,
    )
    for paragraph in document.findall(".//w:p", NS):
        style = paragraph.find("w:pPr/w:pStyle", NS)
        style_id = style.get(_qualified_xml_name(W, "val"), "") if style is not None else ""
        text = "".join(node.text or "" for node in paragraph.findall(".//w:t", NS))
        kind = {"ImageCaption": "Image Caption", "TableCaption": "Table Caption"}.get(style_id)
        if not text or (kind is None and not style_id.startswith("Heading")):
            continue
        bookmark_id += 1
        if kind is None:
            name = f"_format_heading_{len(contents) + 1}"
        else:
            name = f"_format_{'figure' if kind == 'Image Caption' else 'table'}_{len(captions[kind]) + 1}"
        start = ET.Element(_qualified_xml_name(W, "bookmarkStart"), {_qualified_xml_name(W, "id"): str(bookmark_id), _qualified_xml_name(W, "name"): name})
        end = ET.Element(_qualified_xml_name(W, "bookmarkEnd"), {_qualified_xml_name(W, "id"): str(bookmark_id)})
        paragraph.insert(1 if paragraph.find("w:pPr", NS) is not None else 0, start)
        paragraph.append(end)
        if kind is not None:
            captions[kind].append((name, text))
            number = len(captions[kind])
            object_kind = "figure" if kind == "Image Caption" else "table"
            for alias in render._reference_aliases(object_kind, number):
                reference_targets[alias] = name
        appendix = re.match(r"(?:附录|Appendix)\s+([A-Z])\b", text, re.IGNORECASE)
        if appendix and kind is None:
            for label in (f"附录 {appendix[1].upper()}", f"Appendix {appendix[1].upper()}"):
                reference_targets[label.casefold()] = name
        if kind is None:
            contents.append((name, text))
    for paragraph in document.findall(".//w:p", NS):
        style = paragraph.find("w:pPr/w:pStyle", NS)
        style_id = style.get(_qualified_xml_name(W, "val"), "") if style is not None else ""
        paragraph_text = "".join(node.text or "" for node in paragraph.findall(".//w:t", NS))
        if (
            style_id in {"ImageCaption", "TableCaption"}
            or style_id.startswith(("Heading", "TOC"))
            or paragraph.find(".//w:instrText", NS) is not None
        ):
            continue
        changed = True
        while changed:
            changed = False
            runs = list(paragraph)
            for index, run in enumerate(runs):
                texts = run.findall("w:t", NS) if run.tag == _qualified_xml_name(W, "r") else []
                value = texts[0].text or "" if len(texts) == 1 else ""
                if not re.search(r"(?:Figure|Table|图|圖|表|附录|Appendix)\s*$", value, re.IGNORECASE):
                    continue
                combined = value
                for following in runs[index + 1:index + 4]:
                    following_texts = following.findall("w:t", NS) if following.tag == _qualified_xml_name(W, "r") else []
                    if len(following_texts) != 1:
                        break
                    combined += following_texts[0].text or ""
                    match = next(
                        (
                            item for item in render.REFERENCE_PATTERN.finditer(combined)
                            if item.start() < len(value) < item.end()
                            and render._reference_key(item[0]) in reference_targets
                        ),
                        None,
                    )
                    if match is None:
                        continue
                    texts[0].text = combined
                    for merged in runs[index + 1:runs.index(following) + 1]:
                        paragraph.remove(merged)
                    changed = True
                    break
                if changed:
                    break
            if changed:
                continue
            for run in list(paragraph):
                texts = run.findall("w:t", NS) if run.tag == _qualified_xml_name(W, "r") else []
                if len(texts) != 1:
                    continue
                value = texts[0].text or ""
                matches = [
                    match for match in render.REFERENCE_PATTERN.finditer(value)
                    if render._reference_key(match[0]) in reference_targets
                ]
                if not matches:
                    continue
                replacements = []
                cursor = 0
                for match in matches:
                    if match.start() > cursor:
                        plain = deepcopy(run)
                        plain_text = value[cursor:match.start()]
                        plain.find("w:t", NS).text = plain_text
                        if plain_text != plain_text.strip():
                            plain.find("w:t", NS).set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
                        replacements.append(plain)
                    hyperlink = ET.Element(_qualified_xml_name(W, "hyperlink"), {
                        _qualified_xml_name(W, "anchor"): reference_targets[render._reference_key(match[0])],
                        _qualified_xml_name(W, "history"): "1",
                        _qualified_xml_name(W, "tooltip"): "Cross-reference",
                    })
                    linked = deepcopy(run)
                    linked.find("w:t", NS).text = match[0]
                    _ensure(_ensure(linked, "w:rPr", first=True), "w:rStyle").set(_qualified_xml_name(W, "val"), "Hyperlink")
                    hyperlink.append(linked)
                    replacements.append(hyperlink)
                    cursor = match.end()
                if cursor < len(value):
                    plain = deepcopy(run)
                    plain_text = value[cursor:]
                    plain.find("w:t", NS).text = plain_text
                    if plain_text != plain_text.strip():
                        plain.find("w:t", NS).set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
                    replacements.append(plain)
                position = list(paragraph).index(run)
                paragraph.remove(run)
                for replacement in replacements:
                    paragraph.insert(position, replacement)
                    position += 1
                changed = True
                break
    for control in document.findall(".//w:sdt", NS):
        instruction = " ".join(node.text or "" for node in control.findall(".//w:instrText", NS))
        kind = next((name for name in captions if name in instruction), None)
        index_entries = captions.get(kind, []) if kind is not None else contents if 'TOC \\o "1-3"' in instruction else []
        if not index_entries:
            continue
        field = next(
            (paragraph for paragraph in control.findall(".//w:p", NS) if paragraph.findall(".//w:instrText", NS)),
            None,
        )
        if field is None:
            continue
        end_run = next(
            (
                run for run in field.findall("w:r", NS)
                if any(item.get(_qualified_xml_name(W, "fldCharType")) == "end" for item in run.findall("w:fldChar", NS))
            ),
            None,
        )
        insertion = list(field).index(end_run) if end_run is not None else len(field)
        end_char = next(
            (
                item for item in (end_run.findall("w:fldChar", NS) if end_run is not None else [])
                if item.get(_qualified_xml_name(W, "fldCharType")) == "end"
            ),
            None,
        )
        if end_char is not None and len(end_run.findall("w:fldChar", NS)) > 1:
            # Cached entries belong to the field result; LibreOffice otherwise splits
            # the last character before the field into an overflowing index paragraph.
            end_run.remove(end_char)
            closing = ET.Element(_qualified_xml_name(W, "r"))
            closing.append(end_char)
            insertion += 1
            field.insert(insertion, closing)
        for index, (anchor, caption) in enumerate(index_entries, 1):
            hyperlink = ET.Element(_qualified_xml_name(W, "hyperlink"), {_qualified_xml_name(W, "anchor"): anchor, _qualified_xml_name(W, "history"): "1"})
            run = ET.SubElement(hyperlink, _qualified_xml_name(W, "r"))
            _ensure(_ensure(run, "w:rPr"), "w:rStyle").set(_qualified_xml_name(W, "val"), "Hyperlink")
            ET.SubElement(run, _qualified_xml_name(W, "t")).text = caption
            field.insert(insertion, hyperlink)
            insertion += 1
            line_break = ET.Element(_qualified_xml_name(W, "r"))
            ET.SubElement(line_break, _qualified_xml_name(W, "br"))
            field.insert(insertion, line_break)
            insertion += 1
    for run in document.findall(".//w:r", NS):
        properties = _ensure(run, "w:rPr", first=True)
        style = properties.find("w:rStyle", NS)
        latin = (
            "Courier New"
            if style is not None and style.get(_qualified_xml_name(W, "val")) in {"VerbatimChar", "SourceCode"}
            else "Times New Roman"
        )
        _set_fonts(properties, east_asia=east_asia, latin=latin)
        text = "".join(node.text or "" for node in run.findall(".//w:t", NS))
        if any(character in "★☆⋆↑↓→" for character in text):
            _ensure(properties, "w:rFonts").set(_qualified_xml_name(W, "hint"), "eastAsia")
        for size_name in ("sz", "szCs"):
            _ensure(properties, f"w:{size_name}").set(_qualified_xml_name(W, "val"), "24")
    for paragraph in document.findall(".//w:p", NS):
        style = paragraph.find("w:pPr/w:pStyle", NS)
        if style is not None and style.get(_qualified_xml_name(W, "val")) == "Title":
            for run in paragraph.findall(".//w:r", NS):
                properties = _ensure(run, "w:rPr", first=True)
                for size_name in ("sz", "szCs"):
                    _ensure(properties, f"w:{size_name}").set(_qualified_xml_name(W, "val"), "36")
    for table in document.findall(".//w:tbl", NS):
        table_properties = _ensure(table, "w:tblPr", first=True)
        width = _ensure(table_properties, "w:tblW")
        width.set(_qualified_xml_name(W, "type"), "pct")
        width.set(_qualified_xml_name(W, "w"), "5000")
        _ensure(table_properties, "w:tblLayout").set(_qualified_xml_name(W, "type"), "autofit")
        rows = table.findall("w:tr", NS)
        table_widths = column_widths
        if table_widths is None:
            columns = max((len(row.findall("w:tc", NS)) for row in rows), default=0)
            table_widths = (9000 // columns,) * columns if columns else ()
        grid = table.find("w:tblGrid", NS)
        if grid is not None:
            for column, width_value in zip(grid.findall("w:gridCol", NS), table_widths):
                column.set(_qualified_xml_name(W, "w"), str(width_value))
        if rows:
            _ensure(_ensure(rows[0], "w:trPr", first=True), "w:tblHeader").set(_qualified_xml_name(W, "val"), "true")
        for row in rows:
            _ensure(_ensure(row, "w:trPr", first=True), "w:cantSplit")
            for index, cell in enumerate(row.findall("w:tc", NS)):
                cell_properties = _ensure(cell, "w:tcPr", first=True)
                _ensure(cell_properties, "w:vAlign").set(_qualified_xml_name(W, "val"), "center")
                if index < len(table_widths):
                    cell_width = _ensure(cell_properties, "w:tcW")
                    cell_width.set(_qualified_xml_name(W, "type"), "dxa")
                    cell_width.set(_qualified_xml_name(W, "w"), str(table_widths[index]))
        for run in table.findall(".//w:r", NS):
            properties = _ensure(run, "w:rPr", first=True)
            for size_name in ("sz", "szCs"):
                _ensure(properties, f"w:{size_name}").set(_qualified_xml_name(W, "val"), "18")
    for section in document.findall(".//w:sectPr", NS):
        page_size = _ensure(section, "w:pgSz")
        page_size.set(_qualified_xml_name(W, "w"), "11906")
        page_size.set(_qualified_xml_name(W, "h"), "16838")
        margins = _ensure(section, "w:pgMar")
        for side in ("top", "right", "bottom", "left"):
            margins.set(_qualified_xml_name(W, side), "1440")

    entries["word/document.xml"] = ET.tostring(document, encoding="utf-8", xml_declaration=True)
    entries["word/styles.xml"] = ET.tostring(styles, encoding="utf-8", xml_declaration=True)
    settings = ET.fromstring(entries["word/settings.xml"])
    _ensure(settings, "w:updateFields").set(_qualified_xml_name(W, "val"), "true")
    embed_fonts = embedding == "embedded"
    if embed_fonts:
        if regular_font is None or bold_font is None:
            raise ValueError("Word embedding requires both static font weights")
        font_table = ET.fromstring(entries["word/fontTable.xml"])
        family = next((item for item in font_table if item.get(_qualified_xml_name(W, "name")) == word_font_name), None)
        if family is None:
            family = ET.SubElement(font_table, _qualified_xml_name(W, "font"), {_qualified_xml_name(W, "name"): word_font_name})
        if word_font_name == "Source Han Serif TC" and sys.platform in {"win32", "darwin"}:
            family.set(_qualified_xml_name(W, "name"), "思源宋體")
            _ensure(family, "w:altName").set(_qualified_xml_name(W, "val"), word_font_name)
        rel_ns = "http://schemas.openxmlformats.org/package/2006/relationships"
        rel_path = "word/_rels/fontTable.xml.rels"
        relationships = ET.fromstring(entries[rel_path]) if rel_path in entries else ET.Element(_qualified_xml_name(rel_ns, "Relationships"))
        content_types = ET.fromstring(entries["[Content_Types].xml"])
        content_ns = "http://schemas.openxmlformats.org/package/2006/content-types"
        for weight, font_path in (("Regular", regular_font), ("Bold", bold_font)):
            data = bytearray(Path(font_path).read_bytes())
            if len(data) < 32 or data[:4] not in (b"OTTO", b"\x00\x01\x00\x00"):
                raise ValueError(f"Word font is not an OpenType font: {font_path}")
            key = uuid.uuid4()
            # ECMA-376 17.8.1: reverse GUID bytes, XOR the first 32 font bytes.
            for index in range(32):
                data[index] ^= key.bytes[::-1][index % 16]
            name = f"cjk-{weight.lower()}.odttf"
            relationship_id = f"rId{key.hex}"
            entries[f"word/fonts/{name}"] = bytes(data)
            ET.SubElement(relationships, _qualified_xml_name(rel_ns, "Relationship"), {
                "Id": relationship_id, "Type": f"{R}/font", "Target": f"fonts/{name}",
            })
            embedded = _ensure(family, f"w:embed{weight}")
            embedded.set(_qualified_xml_name(R, "id"), relationship_id)
            embedded.set(_qualified_xml_name(W, "fontKey"), "{" + str(key).upper() + "}")
        if not any(item.get("Extension") == "odttf" for item in content_types):
            ET.SubElement(content_types, _qualified_xml_name(content_ns, "Default"), {
                "Extension": "odttf", "ContentType": "application/vnd.openxmlformats-officedocument.obfuscatedFont",
            })
        for name, root in (("word/fontTable.xml", font_table), (rel_path, relationships), ("[Content_Types].xml", content_types)):
            if name != "word/fontTable.xml":
                ET.register_namespace("", rel_ns if name == rel_path else content_ns)
            entries[name] = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        _ensure(settings, "w:embedTrueTypeFonts").set(_qualified_xml_name(W, "val"), "true")
    entries["word/settings.xml"] = ET.tostring(settings, encoding="utf-8", xml_declaration=True)
    temporary = path.with_suffix(".formatted.docx")
    with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED) as package:
        for name, payload in entries.items():
            package.writestr(name, payload)
    temporary.replace(path)


def _docx_check(
    path: Path,
    expected: dict[str, Any],
    word_font_name: str,
    *,
    strict_fallback: bool,
) -> dict[str, Any]:
    with zipfile.ZipFile(path) as package:
        broken = package.testzip()
        if broken:
            raise RuntimeError(f"DOCX ZIP member is corrupt: {broken}")
        document = ET.fromstring(package.read("word/document.xml"))
        styles = ET.fromstring(package.read("word/styles.xml"))
        names = package.namelist()
    text = "".join(node.text or "" for node in document.findall(".//w:t", NS))
    for marker in (
        *expected["title_metadata"], expected["chinese_marker"],
        expected["manual_heading"], expected["ending_marker"], expected["reference_title"],
        expected["figure_caption"], expected["table_caption"],
    ):
        if marker not in text:
            raise RuntimeError(f"DOCX is missing fixed content: {marker}")
    tables = document.findall(".//w:tbl", NS)
    rows = tables[0].findall("w:tr", NS) if tables else []
    columns = max((len(row.findall("w:tc", NS)) for row in rows), default=0)
    if len(rows) != expected["table_rows"] or columns != expected["table_columns"]:
        raise RuntimeError("DOCX long-table rows or columns changed")
    expected_widths = ["750", "1400", "850", "850", "900", "4150"]
    grid = tables[0].find("w:tblGrid", NS) if tables else None
    grid_widths = [item.get(_qualified_xml_name(W, "w")) for item in grid.findall("w:gridCol", NS)] if grid is not None else []
    cell_widths = [
        [
            width.get(_qualified_xml_name(W, "w")) if width is not None else None
            for cell in row.findall("w:tc", NS)
            for width in [cell.find("w:tcPr/w:tcW", NS)]
        ]
        for row in rows
    ]
    if strict_fallback:
        if grid_widths != expected_widths or any(widths != expected_widths for widths in cell_widths):
            raise RuntimeError("DOCX fixed table widths changed")
    elif (
        len(grid_widths) != expected["table_columns"]
        or any(not width or int(width) <= 0 for width in grid_widths)
        or sum(int(width) for width in grid_widths) > 9500
    ):
        raise RuntimeError("DOCX table widths do not fit the A4 text area")
    header = rows[0].find("w:trPr/w:tblHeader", NS) if rows else None
    if header is None or header.get(_qualified_xml_name(W, "val")) not in {None, "1", "true"}:
        raise RuntimeError("DOCX continuation header is not enabled")
    if not document.findall(".//m:oMath", NS) and not document.findall(".//m:oMathPara", NS):
        raise RuntimeError("DOCX formula is not editable OMML")
    if not document.findall(".//w:drawing", NS):
        raise RuntimeError("DOCX image is missing")
    if any(
        cell.find("w:tcPr/w:vAlign", NS) is None
        or cell.find("w:tcPr/w:vAlign", NS).get(_qualified_xml_name(W, "val")) != "center"
        for cell in document.findall(".//w:tc", NS)
    ):
        raise RuntimeError("DOCX table cells are not vertically centered")
    captions = {
        style_id: [
            paragraph
            for paragraph in document.findall(".//w:p", NS)
            if (style := paragraph.find("w:pPr/w:pStyle", NS)) is not None
            and style.get(_qualified_xml_name(W, "val")) == style_id
        ]
        for style_id in ("ImageCaption", "TableCaption")
    }
    if len(captions["ImageCaption"]) != 1 or len(captions["TableCaption"]) != 1:
        raise RuntimeError("DOCX native figure/table caption count changed")
    body = document.find("w:body", NS)
    body_children = list(body) if body is not None else []
    table_caption_index = body_children.index(captions["TableCaption"][0])
    if (
        captions["TableCaption"][0].find("w:pPr/w:keepNext", NS) is None
        or table_caption_index + 1 >= len(body_children)
        or body_children[table_caption_index + 1].tag != _qualified_xml_name(W, "tbl")
    ):
        raise RuntimeError("DOCX table caption is detached from the table start")
    xml_text = ET.tostring(styles, encoding="unicode") + ET.tostring(document, encoding="unicode")
    xml_text = xml_text.replace("思源宋體", "Source Han Serif TC")
    if "等线" in xml_text or "DengXian" in xml_text:
        raise RuntimeError("DOCX contains forbidden DengXian")
    for required_font in ("Times New Roman", "Courier New", word_font_name):
        if required_font not in xml_text:
            raise ProbeFailure(
                "resource_invisible",
                f"DOCX does not declare {required_font}",
            )
    style_map = {
        style.get(_qualified_xml_name(W, "styleId")): style
        for style in styles.findall("w:style", NS)
        if style.get(_qualified_xml_name(W, "styleId"))
    }
    default_paragraph_style = next(
        (
            style.get(_qualified_xml_name(W, "styleId"))
            for style in styles.findall("w:style", NS)
            if style.get(_qualified_xml_name(W, "type")) == "paragraph"
            and style.get(_qualified_xml_name(W, "default")) in {"1", "true"}
        ),
        None,
    )
    default_size = styles.find("w:docDefaults/w:rPrDefault/w:rPr/w:sz", NS)
    default_spacing = styles.find("w:docDefaults/w:pPrDefault/w:pPr/w:spacing", NS)
    paragraphs = document.findall(".//w:p", NS)
    toc_index = next(
        (
            index for index, paragraph in enumerate(paragraphs)
            if (style := paragraph.find("w:pPr/w:pStyle", NS)) is not None
            and style.get(_qualified_xml_name(W, "val")) == "TOCHeading"
        ),
        len(paragraphs),
    )
    if any(
        not any(
            marker in "".join(node.text or "" for node in paragraph.findall(".//w:t", NS))
            for paragraph in paragraphs[:toc_index]
        )
        for marker in expected["title_metadata"]
    ):
        raise RuntimeError("DOCX title metadata is not complete before the contents")
    text_runs: list[tuple[ET.Element, str | None]] = []
    body_runs: list[tuple[ET.Element, str | None]] = []
    for paragraph in paragraphs:
        paragraph_style = paragraph.find("w:pPr/w:pStyle", NS)
        paragraph_style_id = (
            paragraph_style.get(_qualified_xml_name(W, "val"))
            if paragraph_style is not None
            else default_paragraph_style
        )
        paragraph_text = "".join(node.text or "" for node in paragraph.findall(".//w:t", NS))
        spacing = paragraph.find("w:pPr/w:spacing", NS)
        line = (
            spacing.get(_qualified_xml_name(W, "line")) if spacing is not None else None
        ) or _style_attribute(
            style_map, paragraph_style_id, "pPr", "spacing", "line"
        ) or (default_spacing.get(_qualified_xml_name(W, "line")) if default_spacing is not None else None)
        line_rule = (
            spacing.get(_qualified_xml_name(W, "lineRule")) if spacing is not None else None
        ) or _style_attribute(
            style_map, paragraph_style_id, "pPr", "spacing", "lineRule"
        ) or (default_spacing.get(_qualified_xml_name(W, "lineRule")) if default_spacing is not None else None)
        if paragraph_text and (
            line != "480" or line_rule != "auto"
        ):
            raise RuntimeError("DOCX paragraphs are not double spaced")
        for run in paragraph.findall("w:r", NS):
            if run.find("w:t", NS) is None:
                continue
            item = (run, paragraph_style_id)
            text_runs.append(item)
            if expected["chinese_marker"] in paragraph_text or "English body text" in paragraph_text:
                body_runs.append(item)
    if not body_runs:
        raise RuntimeError("DOCX fixed 12pt body text is missing")
    for run, paragraph_style_id in body_runs:
        run_style = run.find("w:rPr/w:rStyle", NS)
        run_style_id = run_style.get(_qualified_xml_name(W, "val")) if run_style is not None else None
        size = _first_element(
            run.find("w:rPr/w:sz", NS),
            _style_property(style_map, run_style_id, "rPr", "sz"),
            _style_property(style_map, paragraph_style_id, "rPr", "sz"),
            default_size,
        )
        if size is None or size.get(_qualified_xml_name(W, "val")) != "24":
            raise RuntimeError("DOCX body text is not 12pt")
    bold_parts = []
    for run, paragraph_style_id in text_runs:
        run_style = run.find("w:rPr/w:rStyle", NS)
        run_style_id = run_style.get(_qualified_xml_name(W, "val")) if run_style is not None else None
        bold = _first_element(
            run.find("w:rPr/w:b", NS),
            _style_property(style_map, run_style_id, "rPr", "b"),
            _style_property(style_map, paragraph_style_id, "rPr", "b"),
        )
        if bold is not None and bold.get(_qualified_xml_name(W, "val"), "true") not in {"0", "false"}:
            bold_parts.append(run.findtext("w:t", default="", namespaces=NS))
    bold_text = "".join(bold_parts)
    if "繁體中文粗體必須與正常字重可區分" not in bold_text:
        raise RuntimeError("DOCX fixed Chinese bold text is not bold")
    sections = document.findall(".//w:sectPr", NS)
    if not sections or any(
        section.find("w:pgSz", NS) is None
        or section.find("w:pgSz", NS).get(_qualified_xml_name(W, "w")) != "11906"
        or section.find("w:pgSz", NS).get(_qualified_xml_name(W, "h")) != "16838"
        or any(
            section.find("w:pgMar", NS) is None
            or section.find("w:pgMar", NS).get(_qualified_xml_name(W, side)) != "1440"
            for side in ("top", "right", "bottom", "left")
        )
        for section in sections
    ):
        raise RuntimeError("DOCX is not A4 with 2.54 cm margins")
    return {
        "text_markers": True,
        "title_block_before_toc": True,
        "editable_formula": True,
        "editable_table": True,
        "caption_counts": {"figures": 1, "tables": 1},
        "embedded_images": len([name for name in names if name.startswith("word/media/")]),
        "table_rows": len(rows),
        "table_columns": columns,
        "all_cells_vertically_centered": True,
        "a4_12pt_double_spaced": True,
        "fonts": ["Times New Roman", "Courier New", word_font_name],
        "dengxian_absent": True,
    }


def _pdf_fonts(page: Any) -> set[str]:
    fonts: set[str] = set()
    resources = page.get("/Resources")
    resources = resources.get_object() if resources is not None else {}
    font_map = resources.get("/Font") if resources else None
    font_map = font_map.get_object() if font_map is not None else {}
    for font in font_map.values():
        font = font.get_object()
        base = font.get("/BaseFont")
        if base:
            fonts.add(str(base).lstrip("/"))
        descendants = font.get("/DescendantFonts") or []
        for descendant in descendants:
            base = descendant.get_object().get("/BaseFont")
            if base:
                fonts.add(str(base).lstrip("/"))
    return fonts


def _render_pages(path: Path, destination: Path) -> list[str]:
    import pypdfium2 as pdfium
    from PIL import Image

    destination.mkdir(parents=True, exist_ok=True)
    pdf = pdfium.PdfDocument(str(path))
    outputs: list[str] = []
    for index in range(len(pdf)):
        page = pdf[index]
        image = page.render(scale=1.25).to_pil()
        output = destination / f"page-{index + 1}.png"
        image.save(output)
        image.close()
        page.close()
        with Image.open(output) as reopened:
            reopened.load()
            if reopened.width < 500 or reopened.height < 700:
                raise RuntimeError(f"rendered page {index + 1} is unexpectedly small")
            extrema = reopened.convert("L").getextrema()
            if extrema is None or extrema[0] == extrema[1]:
                raise RuntimeError(f"rendered page {index + 1} is blank")
        outputs.append(str(output))
    pdf.close()
    return outputs


def _pdf_check(
    path: Path,
    expected: dict[str, Any],
    destination: Path,
    *,
    expected_fonts: tuple[str, ...],
    expected_text_fonts: tuple[tuple[str, str], ...] = (),
    font_aliases: tuple[str, ...] = (),
    require_synthetic_bold: bool = False,
) -> dict[str, Any]:
    from pypdf import PdfReader

    reader = PdfReader(str(path), strict=True)
    if len(reader.pages) < expected["minimum_pages"]:
        raise RuntimeError(f"PDF has only {len(reader.pages)} page(s)")
    text_fonts: dict[str, set[str]] = {marker: set() for marker, _ in expected_text_fonts}
    text_runs: list[tuple[str, str]] = []

    def visit_text(text, _cm, _tm, font, _size):
        name = str((font or {}).get("/BaseFont", "<unresolved>"))
        text_runs.append((text, name))

    extracted_parts = []
    for page in reader.pages:
        extracted_parts.append(page.extract_text(visitor_text=visit_text) or "")
        text_runs.append(("\0", "<unresolved>"))
    extracted = "".join(extracted_parts)
    visited = "".join(text for text, _name in text_runs)
    spans = []
    offset = 0
    for text, name in text_runs:
        spans.append((offset, offset + len(text), name))
        offset += len(text)
    for marker in text_fonts:
        position = visited.find(marker)
        while position >= 0:
            end = position + len(marker)
            text_fonts[marker].update(
                name for start, stop, name in spans
                if start < end and stop > position
            )
            position = visited.find(marker, position + 1)
    if re.search(r"\[\s*\]", extracted):
        raise RuntimeError("PDF contains an empty citation label")
    compact = re.sub(r"\s+", "", extracted)
    for marker in (
        *expected["title_metadata"], expected["chinese_marker"],
        expected["manual_heading"], expected["ending_marker"], expected["reference_title"],
        expected["figure_caption"], expected["table_caption"],
    ):
        if re.sub(r"\s+", "", marker) not in compact:
            raise RuntimeError(f"PDF is missing fixed content: {marker}")
    first_page = re.sub(r"\s+", "", extracted_parts[0]) if extracted_parts else ""
    if any(re.sub(r"\s+", "", marker) not in first_page for marker in expected["title_metadata"]):
        raise RuntimeError("PDF title metadata is not complete on the title page")
    if re.search(rf"\b1\s+{re.escape(expected['manual_heading'])}", extracted):
        raise RuntimeError("PDF added a second chapter number")
    for marker in (expected["citation_author"], *expected["formula_markers"], *expected["table_markers"]):
        if marker not in compact:
            raise RuntimeError(f"PDF is missing fixed citation, formula, or table content: {marker}")
    fonts = set().union(*(_pdf_fonts(page) for page in reader.pages))
    aliases = {
        name.casefold().replace(" ", "").replace("-", "") for name in font_aliases
    }

    def alias_style(name: str) -> str | None:
        normalized_name = _normalize_pdf_font_name(name)
        return next(
            (style for alias in aliases for style in ("bold", "regular")
             if normalized_name == f"{alias}{style}"),
            None,
        )

    def uses_aliases(name: str) -> bool:
        return _normalize_pdf_font_name(name) in aliases or alias_style(name) is not None

    def matches_font(actual: str, wanted: str) -> bool:
        actual_name = _normalize_pdf_font_name(actual)
        wanted_name = _normalize_pdf_font_name(wanted)
        if actual_name == wanted_name:
            return True
        if not uses_aliases(wanted):
            return False
        style = alias_style(wanted)
        if style == "bold":
            return actual_name in {f"{alias}bold" for alias in aliases}
        return actual_name in aliases or (
            style == "regular" and actual_name in {f"{alias}regular" for alias in aliases}
        )

    normalized = " ".join(fonts).casefold().replace(" ", "").replace("-", "")
    if "dengxian" in normalized:
        raise ProbeFailure("resource_invisible", "PDF uses forbidden DengXian")
    missing_fonts = [
        name for name in expected_fonts
        if not (
            any(matches_font(actual, name) for actual in fonts)
            if uses_aliases(name)
            else name.casefold().replace(" ", "").replace("-", "") in normalized
        )
    ]
    for marker, expected_font in expected_text_fonts:
        observed = text_fonts[marker]
        resolved = observed - {"<unresolved>"}
        expected_style = alias_style(expected_font)
        mismatched = set()
        inconclusive = False
        for name in resolved:
            actual = _normalize_pdf_font_name(name)
            if matches_font(name, expected_font):
                continue
            if expected_style == "bold" and uses_aliases(expected_font) and actual in aliases:
                inconclusive = True
                continue
            mismatched.add(name)
        if "<unresolved>" in observed or not resolved or inconclusive or mismatched:
            raise ProbeFailure(
                "resource_invisible",
                f"PDF text {marker!r} does not use {expected_font}; saw {sorted(text_fonts[marker])}",
                font_candidate_rejected=bool(mismatched),
            )
    if missing_fonts:
        raise ProbeFailure(
            "resource_invisible",
            f"PDF does not contain required fonts: {', '.join(missing_fonts)}; saw {sorted(fonts)}",
        )
    synthetic_bold = any(
        re.search(rb"\b2(?:\.0+)?\s+Tr\b", page.get_contents().get_data())
        for page in reader.pages if page.get_contents() is not None
    )
    if require_synthetic_bold and not synthetic_bold:
        raise ProbeFailure(
            "resource_invisible",
            "PDF renderer did not apply synthetic CJK bold",
            font_candidate_rejected=True,
        )
    images = 0
    for page in reader.pages:
        resources = page.get("/Resources") or {}
        resources = resources.get_object() if hasattr(resources, "get_object") else resources
        objects = resources.get("/XObject") or {}
        objects = objects.get_object() if hasattr(objects, "get_object") else objects
        images += sum(
            1
            for item in objects.values()
            if item.get_object().get("/Subtype") == "/Image"
        )
    if images < 1:
        raise RuntimeError("PDF contains no image object")
    pages = _render_pages(path, destination)
    return {
        "page_count": len(reader.pages),
        "structure_read_with_pypdf": True,
        "page_images": pages,
        "rendered_with_pypdfium2": True,
        "opened_with_pillow": True,
        "fonts": sorted(fonts),
        "text_fonts": {marker: sorted(names) for marker, names in text_fonts.items()},
        "synthetic_bold": synthetic_bold,
        "image_objects": images,
        "text_markers": True,
        "title_block_before_toc": True,
        "manual_section_numbering_preserved": True,
    }


def _latex_pdf(
    tex: Path,
    engine: Path,
    cache_dir: Path,
    environment: dict[str, str],
    *,
    tectonic_only_cached: bool,
    cwd: Path | None = None,
) -> Path:
    compile_dir = cwd or tex.parent
    if "tectonic" in engine.name.casefold():
        command = [str(engine), str(tex), "--outdir", str(tex.parent), "--keep-logs"]
        if cwd is not None:
            command.extend(("-Z", f"search-path={compile_dir}"))
        if tectonic_only_cached:
            if not cache_dir.is_dir():
                raise ProbeFailure(
                    "unavailable",
                    "Tectonic shared cache is unavailable; populate it during document Preflight "
                    "on an extensible host, then resume FORMAT with the reported cache",
                )
            with tempfile.TemporaryDirectory(prefix="tectonic-cache-", dir=tex.parent) as temporary:
                local_cache = Path(temporary) / "cache"
                shutil.copytree(cache_dir, local_cache)
                environment["TECTONIC_CACHE_DIR"] = str(local_cache)
                try:
                    _run(
                        [*command, "--only-cached"], cwd=compile_dir,
                        environment=environment, timeout=600,
                    )
                except RuntimeError as exc:
                    raise ProbeFailure(
                        "unavailable",
                        "Tectonic cached-only compilation failed; populate the shared cache during "
                        f"document Preflight on an extensible host, then resume FORMAT: {exc}",
                    ) from exc
        else:
            cache_dir.mkdir(parents=True, exist_ok=True)
            environment["TECTONIC_CACHE_DIR"] = str(cache_dir)
            _run(command, cwd=compile_dir, environment=environment, timeout=600)
    else:
        command = [
            str(engine), "-interaction=nonstopmode", "-halt-on-error",
            f"-output-directory={tex.parent}", str(tex),
        ]
        for _ in range(3):
            _run(command, cwd=compile_dir, environment=environment, timeout=600)
    pdf = tex.with_suffix(".pdf")
    if not pdf.is_file():
        raise RuntimeError("LaTeX engine did not create the fixed PDF")
    return pdf


def _word_pdf(docx: Path, libreoffice: Path, work: Path, environment: dict[str, str]) -> Path:
    with tempfile.TemporaryDirectory(prefix="academic-pipeline-lo-") as temporary:
        staging = Path(temporary)
        staged_docx = staging / "input.docx"
        output = staging / "out"
        profile = staging / "profile"
        output.mkdir()
        shutil.copyfile(docx, staged_docx)
        _run(
            [
                str(libreoffice),
                f"-env:UserInstallation={profile.as_uri()}",
                "--headless",
                "--convert-to", "pdf:writer_pdf_Export",
                "--outdir", str(output),
                str(staged_docx),
            ],
            cwd=staging,
            environment=environment,
            timeout=300,
        )
        staged_pdf = output / "input.pdf"
        if not staged_pdf.is_file():
            raise RuntimeError("LibreOffice did not create the Word pagination PDF")
        pdf = work / "word-pagination.pdf"
        pdf.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(staged_pdf, pdf)
    return pdf


def _font_values(
    selection: dict[str, Any],
) -> tuple[Path | None, Path | None, str, str, str, str, str, int | None, str]:
    try:
        regular = selection["regular"]
        bold = selection["bold"]
        embedding = selection["docx_embedding"]
        regular_path = regular.get("path")
        bold_path = bold.get("path")
        values = (
            Path(regular_path).resolve(strict=True) if regular_path else None,
            Path(bold_path).resolve(strict=True) if bold_path else None,
            selection["family"],
            selection["word_family"],
            regular["postscript_name"],
            bold["postscript_name"],
            bold["mode"],
            bold.get("synthetic_strength"),
            embedding,
        )
    except (KeyError, TypeError) as exc:
        raise ValueError("font_selection is missing a required field") from exc
    if any(not isinstance(value, str) or not value for value in values[2:7]):
        raise ValueError("font_selection names and mode must be non-empty strings")
    if values[6] not in {"native", "synthetic"}:
        raise ValueError("font_selection bold mode must be native or synthetic")
    if values[8] not in {"embedded", "renderer_visible"}:
        raise ValueError("font_selection DOCX embedding mode is invalid")
    if values[8] == "embedded" and (values[0] is None or values[1] is None):
        raise ValueError("embedded font_selection requires both static font weights")
    if values[6] == "synthetic" and (
        not isinstance(values[7], int) or isinstance(values[7], bool) or values[7] <= 0
    ):
        raise ValueError("synthetic font_selection requires a positive strength")
    return values


def run_probe(
    *,
    workspace_root: Path,
    asset_root: Path,
    work_dir: Path,
    pandoc: str,
    latex_engine: str,
    libreoffice: str | None,
    font_selection: dict[str, Any],
    font_aliases: list[str] | tuple[str, ...] = (),
    word_production: str,
    word_pagination: str,
    host_docx: str | None,
    host_word_pdf: str | None,
    host_word_source: str | None,
    cache_dir: Path,
    tectonic_only_cached: bool = False,
) -> dict[str, Any]:
    asset_root = Path(asset_root).resolve(strict=True)
    workspace = Path(workspace_root).resolve(strict=True)
    work = Path(work_dir).resolve()
    if work != (workspace / "tmp/preflight/document").resolve():
        raise ValueError("document probe work directory must be the task tmp/preflight/document directory")
    work.mkdir(parents=True, exist_ok=True)
    expected = json.loads((asset_root / "expected.json").read_text(encoding="utf-8"))
    source = work / "fixture.md"
    bibliography = work / "references.bib"
    shutil.copyfile(asset_root / "fixture.md", source)
    shutil.copyfile(asset_root / "references.bib", bibliography)
    chart = work / "fixture-chart.png"
    shutil.copyfile(asset_root / "fixture-chart.png", chart)
    (
        regular, bold, family, word_family, regular_name, bold_name,
        bold_mode, synthetic_strength, docx_embedding,
    ) = _font_values(font_selection)
    if not isinstance(font_aliases, (list, tuple)) or any(
        not isinstance(alias, str) or not alias for alias in font_aliases
    ):
        raise ValueError("font_aliases must contain non-empty strings")
    font_aliases = tuple(font_aliases)
    font_dir = work / "fonts"
    font_dir.mkdir(exist_ok=True)
    shutil.copyfile(regular, font_dir / regular.name)
    if bold != regular:
        shutil.copyfile(bold, font_dir / bold.name)
    environment = os.environ.copy()
    environment["SOURCE_DATE_EPOCH"] = "1704067200"
    pandoc_path = Path(pandoc).resolve(strict=True)
    engine_path = Path(latex_engine).resolve(strict=True)
    raw_payload = _run(
        [str(pandoc_path), str(source), "--from=markdown+tex_math_dollars", "--to=json"],
        cwd=work,
        environment=environment,
    )
    render_source = work / "fixture.json"
    render_source.write_text(render._title_block_payload(raw_payload), encoding="utf-8")
    common = [
        str(render_source), "--from=json", "--standalone", "--citeproc",
        f"--csl={asset_root / 'apa.csl'}", f"--bibliography={bibliography}",
        f"--resource-path={work}", "--toc", "--lof", "--lot",
    ]
    tex = work / "latex-sample.tex"
    _run(
        [
            str(pandoc_path), *common, "--to=latex", f"--template={asset_root / 'template.tex'}",
            "-V", "cjk-font-dir=fonts",
            "-V", f"cjk-regular={regular.name}",
            "-V", f"cjk-family={family}",
            "-V", (
                f"cjk-bold={bold.name}" if bold_mode == "native"
                else f"cjk-fake-bold={synthetic_strength}"
            ),
            f"--output={tex}",
        ],
        cwd=work,
        environment=environment,
    )
    latex_pdf = _latex_pdf(
        tex,
        engine_path,
        Path(cache_dir).resolve(),
        environment,
        tectonic_only_cached=tectonic_only_cached,
    )

    if word_production == "harness":
        if not host_docx:
            raise RuntimeError("harness Word production passed without a DOCX")
        docx = Path(host_docx).resolve(strict=True)
    else:
        docx = work / "word-sample.docx"
        reuse_for_host_pagination = (
            word_pagination == "harness"
            and host_word_source
            and Path(host_word_source).resolve() == docx
            and docx.is_file()
        )
        if not reuse_for_host_pagination:
            _run(
                [str(pandoc_path), *common, "--to=docx", f"--output={docx}"],
                cwd=work,
                environment=environment,
            )
            _format_docx(
                docx, font_selection,
            )
    docx_check = _docx_check(
        docx, expected, word_family, strict_fallback=word_production == "pandoc"
    )

    latex_check = _pdf_check(
        latex_pdf,
        expected,
        work / "latex-pages",
        expected_fonts=("TimesNewRoman", "CourierNew", regular_name, bold_name),
        expected_text_fonts=(
            (expected["chinese_marker"], regular_name),
            ("繁體中文粗體必須與正常字重可區分", bold_name),
        ),
        font_aliases=font_aliases,
        require_synthetic_bold=bold_mode == "synthetic",
    )

    if word_pagination == "prepare":
        return {
            "status": "HOST_CHECK_REQUIRED",
            "detail": "paginate the retained fallback DOCX with the harness Word renderer",
            "required_host_checks": ["word_pagination"],
            "outputs": {"tex": str(tex), "latex_pdf": str(latex_pdf), "docx": str(docx)},
            "checks": {"pandoc_citeproc": True, "docx": docx_check, "latex_pdf": latex_check},
        }

    if word_pagination == "harness":
        if not host_word_pdf or not host_word_source:
            raise RuntimeError("harness Word pagination passed without its PDF and source DOCX")
        if Path(host_word_source).resolve() != docx.resolve():
            raise RuntimeError("harness pagination did not use the selected DOCX")
        word_pdf = Path(host_word_pdf).resolve(strict=True)
    else:
        if not libreoffice:
            raise RuntimeError("LibreOffice is required when harness pagination is unavailable")
        word_pdf = _word_pdf(docx, Path(libreoffice).resolve(strict=True), work, environment)

    word_check = _pdf_check(
        word_pdf,
        expected,
        work / "word-pages",
        expected_fonts=("TimesNewRoman", "CourierNew", regular_name, bold_name),
        expected_text_fonts=(
            (expected["chinese_marker"], regular_name),
            ("繁體中文粗體必須與正常字重可區分", bold_name),
        ),
        font_aliases=font_aliases,
        require_synthetic_bold=bold_mode == "synthetic",
    )
    return {
        "status": "PASS",
        "detail": "fixed document fixture passed the selected production and pagination routes",
        "outputs": {
            "tex": str(tex),
            "latex_pdf": str(latex_pdf),
            "docx": str(docx),
            "word_pagination_pdf": str(word_pdf),
        },
        "checks": {
            "pandoc_citeproc": True,
            "template": str(asset_root / "template.tex"),
            "csl": str(asset_root / "apa.csl"),
            "docx": docx_check,
            "latex_pdf": latex_check,
            "word_pagination": word_check,
            "packages": {
                name: importlib.metadata.version(name)
                for name in ("pypdf", "pypdfium2", "Pillow")
            },
        },
        "font_selection": font_selection,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--asset-root", required=True)
    parser.add_argument("--workspace-root", required=True)
    parser.add_argument("--work-dir", required=True)
    parser.add_argument("--pandoc", required=True)
    parser.add_argument("--latex-engine", required=True)
    parser.add_argument("--libreoffice")
    parser.add_argument("--font-selection", required=True, type=json.loads)
    parser.add_argument("--font-aliases", type=json.loads, default=[])
    parser.add_argument("--word-production", choices=("harness", "pandoc"), required=True)
    parser.add_argument("--word-pagination", choices=("harness", "libreoffice", "prepare"), required=True)
    parser.add_argument("--host-docx")
    parser.add_argument("--host-word-pdf")
    parser.add_argument("--host-word-source")
    parser.add_argument("--cache-dir", required=True)
    parser.add_argument("--tectonic-only-cached", action="store_true")
    args = parser.parse_args(argv)
    try:
        result = run_probe(
            workspace_root=Path(args.workspace_root),
            asset_root=Path(args.asset_root),
            work_dir=Path(args.work_dir),
            pandoc=args.pandoc,
            latex_engine=args.latex_engine,
            libreoffice=args.libreoffice,
            font_selection=args.font_selection,
            font_aliases=args.font_aliases,
            word_production=args.word_production,
            word_pagination=args.word_pagination,
            host_docx=args.host_docx,
            host_word_pdf=args.host_word_pdf,
            host_word_source=args.host_word_source,
            cache_dir=Path(args.cache_dir),
            tectonic_only_cached=args.tectonic_only_cached,
        )
    except ProbeFailure as exc:
        result = {"status": "FAIL", "category": exc.category, "detail": str(exc)}
        if exc.font_candidate_rejected:
            result["font_candidate_rejected"] = True
    except FileNotFoundError as exc:
        result = {"status": "FAIL", "category": "missing", "detail": str(exc)}
    except PermissionError as exc:
        result = {"status": "FAIL", "category": "permission", "detail": str(exc)}
    except subprocess.TimeoutExpired as exc:
        result = {"status": "FAIL", "category": "unavailable", "detail": str(exc)}
    except (OSError, RuntimeError, ValueError, zipfile.BadZipFile, ET.ParseError) as exc:
        result = {"status": "FAIL", "category": "broken_installation", "detail": str(exc)}
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8"))
    return 0 if result["status"] == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
