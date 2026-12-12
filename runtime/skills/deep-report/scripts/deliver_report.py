"""Export Markdown, editable DOCX, and a formal LaTeX PDF for Paper FORMAT."""

from __future__ import annotations

import argparse
import html
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unicodedata
import zipfile
from collections import Counter
from copy import deepcopy
from hashlib import sha256
from html.parser import HTMLParser
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlsplit
from xml.etree import ElementTree as ET

try:
    from scripts import document_render as render
except ImportError:  # Direct invocation from an installed skill.
    import document_render as render


_BACKSLASH = re.escape(chr(92))
_WINDOWS_REPARSE_POINT = 0x400
W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
NS = {"w": W, "m": M}
REFERENCE_TARGET = re.compile(
    r"^(?:Figure|Table)\s+\d+\.|^(?:图|圖|表)\s*\d+[.．、:：]|^(?:附录|Appendix)\s+[A-Z]\b",
    re.IGNORECASE,
)
CAPTION_PREFIX = re.compile(
    r"^\s*(?P<label>Figure|Fig\.?|图|圖|Table|表)\s*[A-Z]?\d+\s*[.．、:：]?\s*",
    re.IGNORECASE,
)
MANUAL_CAPTION_PREFIX = re.compile(
    r"^\s*(?P<label>Figure|Fig\.?|图|圖|Table|表)\s*(?P<number>\d+)\s*[.．、:：]\s*",
    re.IGNORECASE,
)
EMPHASIZED_CAPTION_PREFIX = re.compile(
    r"^\s*(?P<label>Figure|Fig\.?|图|圖|Table|表)\s*(?P<number>\d+)\s+",
    re.IGNORECASE,
)


def _inline_text(value: Any) -> str:
    if isinstance(value, dict):
        if value.get("t") == "Str":
            return value.get("c", "")
        if value.get("t") == "Code":
            return value["c"][1]
        if value.get("t") in {"Space", "SoftBreak", "LineBreak"}:
            return " "
        return _inline_text(value.get("c"))
    if isinstance(value, list):
        return "".join(_inline_text(item) for item in value)
    return ""


def _strip_inline_prefix(inlines: list[dict[str, Any]], length: int) -> None:
    index = 0
    while index < len(inlines) and length:
        item = inlines[index]
        text = _inline_text(item)
        if len(text) <= length:
            length -= len(text)
            inlines.pop(index)
            continue
        if item.get("t") == "Str":
            item["c"] = item["c"][length:]
            length = 0
        elif item.get("t") in {"Space", "SoftBreak", "LineBreak"}:
            inlines.pop(index)
            length -= 1
        elif isinstance(item.get("c"), list):
            _strip_inline_prefix(item["c"], length)
            length = 0
            if not item["c"]:
                inlines.pop(index)
        else:
            length = 0
        index += 1


def _normalize_title_navigation_and_captions(payload: str) -> tuple[str, Counter[str]]:
    document = json.loads(render._title_block_payload(payload))
    blocks = document["blocks"]
    index = 0
    while index + 1 < len(blocks):
        heading, following = blocks[index:index + 2]
        if heading.get("t") == "Header" and following.get("t") in {"BulletList", "OrderedList"}:
            items = following["c"] if following["t"] == "BulletList" else following["c"][1]
            if (
                "".join(_inline_text(heading["c"][2]).split()).casefold()
                in {"图目录与表目录", "圖目錄與表目錄", "listoffiguresandtables"}
                and items
                and all(CAPTION_PREFIX.match(_inline_text(item)) for item in items)
            ):
                del blocks[index:index + 2]
                continue
        caption_inlines = None
        if (
            heading.get("t") in {"Para", "Plain"}
            and len(heading.get("c", [])) == 1
            and heading["c"][0].get("t") == "Strong"
        ):
            caption_inlines = heading["c"][0]["c"]
        if (
            caption_inlines is not None
            and following.get("t") == "Table"
            and not following["c"][1][1]
        ):
            heading_text = _inline_text(caption_inlines)
            if re.match(r"^\s*(?:Table|表)\s+\d+[.．、:：]", heading_text, re.IGNORECASE):
                following["c"][1] = [None, [{"t": "Plain", "c": deepcopy(caption_inlines)}]]
                blocks.pop(index)
                continue
        index += 1

    if any(
        item.get("t") == "Image" and not _inline_text(item["c"][1]).strip()
        for item in render._walk_ast(document)
    ):
        raise render.QualificationError("Semantic source contains an image without alt text")
    counts: Counter[str] = Counter()
    objects = [
        block for block in render._walk_ast(document)
        if block.get("t", "").casefold() in {"figure", "table"}
    ]
    for block in objects:
        kind = block.get("t", "").casefold()
        caption_blocks = block["c"][1][1]
        if not caption_blocks or not _inline_text(caption_blocks).strip():
            raise render.QualificationError(
                f"Semantic source contains an uncaptioned {kind}"
            )
        caption_text = " ".join(_inline_text(caption_blocks).split())
        caption_prefix = CAPTION_PREFIX.match(caption_text)
        caption_label = caption_prefix["label"] if caption_prefix else (
            "Figure" if kind == "figure" else (
                "表" if re.search(r"[\u3400-\u9fff]", caption_text) else "Table"
            )
        )
        caption_content = CAPTION_PREFIX.sub("", caption_text).strip()
        # ponytail: nearby structural association only; require explicit AST links if
        # source formats ever place manual captions farther from their objects.
        index = next((i for i, item in enumerate(blocks) if item is block), None)
        nearby = () if index is None else (
            neighbor_index
            for distance in range(1, 4)
            for neighbor_index in (index - distance, index + distance)
        )
        for neighbor_index in nearby:
            if not 0 <= neighbor_index < len(blocks):
                continue
            if any(
                item.get("t") in {"Header", "Figure", "Table"}
                for item in blocks[min(index, neighbor_index) + 1:max(index, neighbor_index)]
            ):
                continue
            neighbor = blocks[neighbor_index]
            neighbor_text = " ".join(_inline_text(neighbor).split())
            manual = MANUAL_CAPTION_PREFIX.match(neighbor_text)
            if (
                manual is None
                and neighbor.get("t") in {"Para", "Plain"}
                and len(neighbor.get("c", [])) == 1
                and neighbor["c"][0].get("t") in {"Emph", "Strong"}
            ):
                manual = EMPHASIZED_CAPTION_PREFIX.match(neighbor_text)
            manual_kind = (
                "table"
                if manual and manual["label"].casefold() in {"table", "表"}
                else "figure"
            )
            if (
                neighbor.get("t") in {"Para", "Plain"}
                and manual
                and manual_kind == kind
                and int(manual["number"]) == counts[kind] + 1
            ):
                manual_inlines = deepcopy(neighbor["c"])
                _strip_inline_prefix(manual_inlines, manual.end())
                manual_content = " ".join(_inline_text(manual_inlines).split())
                if caption_prefix is None:
                    caption_label = manual["label"]
                caption_folded, manual_folded = caption_content.casefold(), manual_content.casefold()
                inlines = caption_blocks[0].get("c", [])
                if kind == "figure" or caption_folded in manual_folded:
                    inlines[:] = manual_inlines
                    caption_content = manual_content
                elif manual_folded not in caption_folded:
                    inlines.extend([{"t": "Space"}, *manual_inlines])
                    caption_content = f"{caption_content} {manual_content}"
                blocks.pop(neighbor_index)
                break
        counts[kind] += 1
        first = caption_blocks[0]
        inlines = first.get("c", [])
        caption = _inline_text(inlines)
        prefix = CAPTION_PREFIX.match(caption)
        label = caption_label
        if label.casefold().startswith("fig"):
            label = "Figure"
        while prefix := CAPTION_PREFIX.match(caption):
            _strip_inline_prefix(inlines, prefix.end())
            caption = _inline_text(inlines)
        inlines[:0] = [
            {"t": "Str", "c": f"{label} {counts[kind]}."},
            {"t": "Space"},
        ]
        block["c"][0][0] = f"{kind}-{counts[kind]}"
    return json.dumps(document, ensure_ascii=False), counts


def _applicable_reference_counts(lines: list[str]) -> Counter[str]:
    return Counter(
        render._reference_key(match[0])
        for line in lines
        if not REFERENCE_TARGET.match(line.strip())
        for match in render.REFERENCE_PATTERN.finditer(line)
    )


def _delivery_root() -> Path:
    root = Path(__file__).resolve().parents[1]
    return root


def _document_assets() -> Path:
    root = _delivery_root()
    installed = root / "assets/preflight/document"
    return installed if installed.is_dir() else root / "academic-pipeline/assets/preflight/document"


def _document_probe() -> Any:
    root = _delivery_root()
    installed = root / "scripts/document_fixture_probe.py"
    path = installed if installed.is_file() else root / "academic-pipeline/scripts/document_fixture_probe.py"
    spec = importlib.util.spec_from_file_location("academic_pipeline_report_document", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("document formatting helpers are unavailable")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _checked_file(value: str | Path | None, label: str) -> Path:
    if value is None:
        raise FileNotFoundError(f"{label} was not supplied by document Preflight")
    path = Path(value).resolve(strict=True)
    if not path.is_file():
        raise FileNotFoundError(f"{label} is not a file: {path}")
    return path


def _docx_structure(
    path: Path,
    word_font_name: str,
    source_images: list[Path],
    *,
    expected_figures: int,
    expected_tables: int,
) -> dict[str, Any]:
    with zipfile.ZipFile(path) as package:
        broken = package.testzip()
        if broken:
            raise RuntimeError(f"DOCX ZIP member is corrupt: {broken}")
        document = ET.fromstring(package.read("word/document.xml"))
        styles = ET.fromstring(package.read("word/styles.xml"))
        names = package.namelist()
        media = [package.read(name) for name in names if name.startswith("word/media/")]
    tables = document.findall(".//w:tbl", NS)
    if any(
        cell.find("w:tcPr/w:vAlign", NS) is None
        or cell.find("w:tcPr/w:vAlign", NS).get(f"{{{W}}}val") != "center"
        for cell in document.findall(".//w:tc", NS)
    ):
        raise RuntimeError("DOCX table cells are not vertically centered")
    xml = ET.tostring(styles, encoding="unicode") + ET.tostring(document, encoding="unicode")
    xml = xml.replace("思源宋體", "Source Han Serif TC")
    if "DengXian" in xml or "等线" in xml:
        raise RuntimeError("DOCX contains forbidden DengXian")
    for font in ("Times New Roman", "Courier New", word_font_name):
        if font not in xml:
            raise RuntimeError(f"DOCX does not declare {font}")
    helper = _document_probe()
    style_map = {
        style.get(f"{{{W}}}styleId"): style
        for style in styles.findall("w:style", NS)
        if style.get(f"{{{W}}}styleId")
    }
    default_paragraph_style = next((
        style.get(f"{{{W}}}styleId")
        for style in styles.findall("w:style", NS)
        if style.get(f"{{{W}}}type") == "paragraph"
        and style.get(f"{{{W}}}default") in {"1", "true"}
    ), None)
    default_spacing = styles.find("w:docDefaults/w:pPrDefault/w:pPr/w:spacing", NS)
    for paragraph in document.findall(".//w:p", NS):
        if not "".join(node.text or "" for node in paragraph.findall(".//w:t", NS)):
            continue
        style = paragraph.find("w:pPr/w:pStyle", NS)
        style_id = style.get(f"{{{W}}}val") if style is not None else default_paragraph_style
        spacing = paragraph.find("w:pPr/w:spacing", NS)
        line = (spacing.get(f"{{{W}}}line") if spacing is not None else None) or helper._style_attribute(
            style_map, style_id, "pPr", "spacing", "line"
        ) or (default_spacing.get(f"{{{W}}}line") if default_spacing is not None else None)
        line_rule = (spacing.get(f"{{{W}}}lineRule") if spacing is not None else None) or helper._style_attribute(
            style_map, style_id, "pPr", "spacing", "lineRule"
        ) or (default_spacing.get(f"{{{W}}}lineRule") if default_spacing is not None else None)
        if line != "480" or line_rule != "auto":
            raise RuntimeError("DOCX paragraphs are not double spaced")
    default_size = styles.find("w:docDefaults/w:rPrDefault/w:rPr/w:sz", NS)
    if default_size is None or default_size.get(f"{{{W}}}val") != "24":
        raise RuntimeError("DOCX body text is not 12pt")
    for table in tables:
        rows = table.findall("w:tr", NS)
        header = rows[0].find("w:trPr/w:tblHeader", NS) if rows else None
        if header is None:
            raise RuntimeError("DOCX table continuation header is missing")
    sections = document.findall(".//w:sectPr", NS)
    if not sections or any(
        section.find("w:pgSz", NS) is None
        or section.find("w:pgSz", NS).get(f"{{{W}}}w") != "11906"
        or section.find("w:pgSz", NS).get(f"{{{W}}}h") != "16838"
        or any(
            section.find("w:pgMar", NS) is None
            or section.find("w:pgMar", NS).get(f"{{{W}}}{side}") != "1440"
            for side in ("top", "right", "bottom", "left")
        )
        for section in sections
    ):
        raise RuntimeError("DOCX is not A4 with 2.54 cm margins")
    expected_images = Counter(sha256(image.read_bytes()).digest() for image in source_images)
    embedded_images = Counter(sha256(payload).digest() for payload in media)
    if expected_images - embedded_images:
        raise RuntimeError("DOCX is missing or changed a source image")
    instructions = " ".join(
        node.text or "" for node in document.findall(".//w:instrText", NS)
    )
    paragraph_styles = [
        style.get(f"{{{W}}}val", "")
        for style in document.findall(".//w:pPr/w:pStyle", NS)
    ]
    body = document.find("w:body", NS)
    body_children = list(body) if body is not None else []
    for index, item in enumerate(body_children):
        style = item.find("w:pPr/w:pStyle", NS)
        if (
            item.tag != f"{{{W}}}p"
            or style is None
            or style.get(f"{{{W}}}val") != "TableCaption"
        ):
            continue
        if item.find("w:pPr/w:keepNext", NS) is None:
            raise RuntimeError("DOCX table caption is not kept with the table start")
        if index + 1 >= len(body_children) or body_children[index + 1].tag != f"{{{W}}}tbl":
            raise RuntimeError("DOCX table caption is detached from the table start")
    bookmark_references = {}
    caption_counts = Counter()
    for paragraph in document.findall(".//w:p", NS):
        style = paragraph.find("w:pPr/w:pStyle", NS)
        style_id = style.get(f"{{{W}}}val", "") if style is not None else ""
        text = "".join(node.text or "" for node in paragraph.findall(".//w:t", NS)).strip()
        if style_id == "ImageCaption":
            caption_counts["figure"] += 1
            target_references = render._reference_aliases("figure", caption_counts["figure"])
        elif style_id == "TableCaption":
            caption_counts["table"] += 1
            target_references = render._reference_aliases("table", caption_counts["table"])
        elif (target := render.REFERENCE_PATTERN.match(text)) and REFERENCE_TARGET.match(text):
            target_references = (render._reference_key(target[0]),)
        else:
            continue
        for bookmark in paragraph.findall("w:bookmarkStart", NS):
            bookmark_references[bookmark.get(f"{{{W}}}name")] = target_references
    body_lines = []
    linked_references = Counter()
    for paragraph in document.findall(".//w:p", NS):
        style = paragraph.find("w:pPr/w:pStyle", NS)
        if style is not None and style.get(f"{{{W}}}val", "").startswith(
            ("Heading", "TOC", "ImageCaption", "TableCaption")
        ):
            continue
        paragraph_instructions = " ".join(
            node.text or "" for node in paragraph.findall(".//w:instrText", NS)
        )
        if re.search(r"\bTOC\b|Image Caption|Table Caption", paragraph_instructions):
            continue
        body_lines.append("".join(node.text or "" for node in paragraph.findall(".//w:t", NS)))
        for item in paragraph.findall(".//w:hyperlink", NS):
            target_references = bookmark_references.get(item.get(f"{{{W}}}anchor"))
            if target_references is None:
                continue
            linked_references.update(
                render._reference_key(match[0])
                for match in render.REFERENCE_PATTERN.finditer(
                    "".join(node.text or "" for node in item.findall(".//w:t", NS))
                )
                if render._reference_key(match[0]) in target_references
            )
        for item in paragraph.findall(".//w:fldSimple", NS):
            instruction = item.get(f"{{{W}}}instr", "")
            target = re.search(r"\b(?:REF|PAGEREF)\s+(\S+)", instruction)
            target_references = (
                bookmark_references.get(target[1]) if target is not None else None
            )
            if target_references is None:
                continue
            linked_references.update(
                render._reference_key(match[0])
                for match in render.REFERENCE_PATTERN.finditer(
                    "".join(node.text or "" for node in item.findall(".//w:t", NS))
                )
                if render._reference_key(match[0]) in target_references
            )
        field_instruction = []
        field_text = []
        valid_field = collecting_result = False
        for run in paragraph.findall("w:r", NS):
            field_type = next(
                (
                    item.get(f"{{{W}}}fldCharType")
                    for item in run.findall("w:fldChar", NS)
                ),
                None,
            )
            if field_type == "begin":
                field_instruction, field_text = [], []
                valid_field = collecting_result = False
            field_instruction.extend(node.text or "" for node in run.findall("w:instrText", NS))
            if field_type == "separate":
                target = re.search(
                    r"\b(?:REF|PAGEREF)\s+(\S+)", " ".join(field_instruction)
                )
                target_references = (
                    bookmark_references.get(target[1]) if target is not None else None
                )
                valid_field = target_references is not None
                collecting_result = True
            elif field_type == "end":
                if valid_field:
                    linked_references.update(
                        render._reference_key(match[0])
                        for match in render.REFERENCE_PATTERN.finditer("".join(field_text))
                        if render._reference_key(match[0]) in target_references
                    )
                valid_field = collecting_result = False
            elif collecting_result:
                field_text.extend(node.text or "" for node in run.findall("w:t", NS))
    applicable_references = _applicable_reference_counts(body_lines)
    cross_references_complete = applicable_references == linked_references
    navigation = {
        "cover": "Title" in paragraph_styles,
        "toc": 'TOC \\o "1-3" \\h' in instructions,
        "list_of_figures": "Image Caption" in instructions,
        "list_of_tables": "Table Caption" in instructions,
        "cross_references": cross_references_complete,
    }
    if (
        not all(navigation[name] for name in ("cover", "toc", "cross_references"))
        or navigation["list_of_figures"] != bool(expected_figures)
        or navigation["list_of_tables"] != bool(expected_tables)
        or caption_counts["figure"] != expected_figures
        or caption_counts["table"] != expected_tables
    ):
        raise RuntimeError(f"DOCX navigation is incomplete: {navigation}")
    return {
        "native_tables": len(tables),
        "native_formulas": len(document.findall(".//m:oMath", NS)) + len(document.findall(".//m:oMathPara", NS)),
        "embedded_images": len(media),
        "image_inventory_matches": True,
        "all_cells_vertical_center": True,
        "a4_12pt_double_spaced": True,
        "compact_editable_tables": True,
        "fonts": ["Times New Roman", "Courier New", word_font_name],
        "dengxian_absent": True,
        "cross_reference_count": sum(linked_references.values()),
        "caption_counts": {
            "figures": caption_counts["figure"],
            "tables": caption_counts["table"],
        },
        "navigation": navigation,
    }


def _pandoc_common(
    source: Path,
    workspace: Path,
    bibliography: str | Path | None,
    csl: str | Path | None,
    *,
    source_format: str = "markdown-smart+tex_math_dollars+citations+autolink_bare_uris",
) -> list[str]:
    arguments = [
        str(source),
        f"--from={source_format}",
        "--standalone",
        f"--resource-path={workspace}",
    ]
    if bibliography is not None:
        bibliography_path = _checked_file(bibliography, "bibliography")
        csl_path = _checked_file(csl or _document_assets() / "apa.csl", "CSL")
        arguments.extend(("--citeproc", f"--csl={csl_path}", f"--bibliography={bibliography_path}"))
    elif csl is not None:
        raise ValueError("a CSL requires a bibliography")
    return arguments


def _docx_without_navigation(path: Path, target: Path) -> None:
    with zipfile.ZipFile(path) as package:
        entries = {entry.filename: package.read(entry) for entry in package.infolist()}
    document = ET.fromstring(entries["word/document.xml"])
    body = document.find("w:body", NS)
    if body is not None:
        for control in list(body.findall("w:sdt", NS)):
            instruction = " ".join(
                node.text or "" for node in control.findall(".//w:instrText", NS)
            )
            if re.search(r"\bTOC\b|Image Caption|Table Caption", instruction):
                body.remove(control)
    entries["word/document.xml"] = ET.tostring(
        document, encoding="utf-8", xml_declaration=True,
    )
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as package:
        for name, payload in entries.items():
            package.writestr(name, payload)


def _semantic_text_with_captions(payload: str) -> str:
    document = json.loads(payload)

    def remove_duplicate_figure_alts(value: Any, *, in_figure: bool = False) -> None:
        if isinstance(value, dict):
            kind = value.get("t")
            if kind == "Image" and in_figure:
                value.clear()
            else:
                for child in value.values():
                    remove_duplicate_figure_alts(
                        child, in_figure=in_figure or kind == "Figure"
                    )
        elif isinstance(value, list):
            for child in value:
                remove_duplicate_figure_alts(child, in_figure=in_figure)

    remove_duplicate_figure_alts(document)
    return render._semantic_text(json.dumps(document, ensure_ascii=False))


def _navigation_entries(payload: str) -> tuple[str, ...]:
    entries = {kind: [] for kind in ("Header", "Figure", "Table")}
    for value in render._walk_ast(json.loads(payload)):
        kind = value.get("t")
        if kind == "Header":
            entries[kind].append(_inline_text(value["c"][2]).strip())
        elif kind in {"Figure", "Table"}:
            entries[kind].append(_inline_text(value["c"][1][1]).strip())
    return tuple(
        entry for kind in ("Header", "Figure", "Table")
        for entry in entries[kind] if entry
    )


def _table_header_entries(payload: str) -> tuple[str, ...]:
    entries = []
    for value in render._walk_ast(json.loads(payload)):
        if value.get("t") == "Table":
            entries.extend(
                " ".join(_inline_text(row).split()) for row in value["c"][3][1]
            )
    return tuple(entry for entry in entries if entry)


def _ordered_list_entries(payload: str) -> tuple[str, ...]:
    entries = []
    for value in render._walk_ast(json.loads(payload)):
        if value.get("t") == "OrderedList":
            entries.extend(" ".join(_inline_text(item).split()) for item in value["c"][1])
    return tuple(entry for entry in entries if entry)


def _source_images(payload: str, source: Path, workspace: Path) -> list[Path]:
    targets = [
        value["c"][-1][0]
        for value in render._walk_ast(json.loads(payload))
        if value.get("t") == "Image"
    ]
    images = []
    for target in targets:
        url = urlsplit(target)
        if url.scheme or url.netloc:
            continue
        image = (source.parent / unquote(url.path)).resolve(strict=True)
        if not image.is_file() or not image.is_relative_to(workspace):
            raise ValueError(f"image is outside the portable workspace: {target}")
        images.append(image)
    return images


def _semantic_key(value: str, *, normalize_stars: bool = True) -> str:
    value = value.translate(str.maketrans({chr(0x2780 + i): chr(0x2460 + i) for i in range(10)}))
    value = unicodedata.normalize("NFKC", value).casefold()
    value = re.sub(r"[‐‑‒–—−]", "-", value)
    value = value.translate(str.maketrans({"“": '"', "”": '"', "‘": "'", "’": "'"}))
    if normalize_stars:
        value = value.replace("⋆", "★")
    return re.sub(r"\s+", "", value)


def _semantic_character_keys(expected: str, actual: str) -> tuple[str, str]:
    expected_key = _semantic_key(expected, normalize_stars=False)
    actual_key = _semantic_key(actual, normalize_stars=False)
    if {character for character in actual_key if character in "★☆⋆"} <= {"⋆"}:
        expected_key = expected_key.translate(str.maketrans({"★": "⋆", "☆": "⋆"}))
    return expected_key, actual_key


def _semantic_characters_match_exactly(expected: str, actual: str) -> bool:
    expected_key, actual_key = _semantic_character_keys(expected, actual)
    return expected_key == actual_key


def _docx_semantic_key(value: str) -> str:
    value = unicodedata.normalize("NFC", value)
    value = re.sub(r"[‐‑‒–—−]", "-", value)
    return value.translate(str.maketrans({"“": '"', "”": '"', "‘": "'", "’": "'"}))


def _pdf_structure(
    path: Path, source_text: str, pages_dir: Path, *, expected_fonts: tuple[str, ...] = (),
    enforce_source_han_text: bool = False,
    expected_cjk_font: str | None = None,
    require_synthetic_bold: bool = False,
    navigation_entries: tuple[str, ...] = (),
    table_header_entries: tuple[str, ...] = (),
    ordered_list_entries: tuple[str, ...] = (),
) -> dict[str, Any]:
    from pypdf import PdfReader
    from pypdf.errors import PyPdfError

    helper = _document_probe()
    try:
        reader = PdfReader(str(path), strict=True)
        pages = list(reader.pages)
        extracted_pages = []
        cjk_text_fonts = set()
        han_text_fonts = set()

        def visit_text(text, _cm, _tm, font, _size):
            name = str((font or {}).get("/BaseFont", "<unresolved>"))
            if re.search(r"[\u3400-\u9fff]", text):
                han_text_fonts.add(name)
                cjk_text_fonts.add(name)
            elif (enforce_source_han_text or expected_cjk_font) and re.search(r"[★☆⋆↑↓→]", text):
                cjk_text_fonts.add(name)

        seen_text = ""
        table_header_keys = {_semantic_key(entry) for entry in table_header_entries}
        for page in pages:
            lines = (page.extract_text(visitor_text=visit_text) or "").splitlines()
            if lines and re.fullmatch(r"\s*\d+\s*", lines[0]):
                lines.pop(0)
            if lines and re.fullmatch(r"\s*\d+\s*", lines[-1]):
                lines.pop()
            # ponytail: repeated long-table headers are only removed at a page boundary
            # after their first occurrence; carry table identities if identical headers
            # ever start separate tables on new pages.
            header = ""
            for count, line in enumerate(lines, 1):
                header += _semantic_key(line)
                if header in table_header_keys and header in seen_text:
                    del lines[:count]
                    break
                if not any(key.startswith(header) for key in table_header_keys):
                    break
            seen_text += "".join(_semantic_key(line) for line in lines)
            extracted_pages.append("\n".join(lines))
        extracted = "\n".join(extracted_pages)
        fonts = set().union(*(helper._pdf_fonts(page) for page in pages))
        images = 0
        for page in pages:
            resources = page.get("/Resources") or {}
            resources = resources.get_object() if hasattr(resources, "get_object") else resources
            objects = resources.get("/XObject") or {}
            objects = objects.get_object() if hasattr(objects, "get_object") else objects
            images += sum(
                1 for item in objects.values()
                if item.get_object().get("/Subtype") == "/Image"
            )
    except (OSError, PyPdfError, ValueError, KeyError) as exc:
        raise RuntimeError(f"PDF cannot be reopened: {exc}") from exc
    source_semantic_key = _semantic_key(source_text)

    def rejoin_word(match: re.Match) -> str:
        hyphenated = f"{match[1]}-{match[2]}"
        return hyphenated if _semantic_key(hyphenated) in source_semantic_key else match[1] + match[2]

    actual = re.sub(r"([^\W\d_]+)-\s*\n\s*([^\W\d_]+)", rejoin_word, extracted)
    actual = re.sub(r"(?m)^[^\S\r\n]*[•\uf0b7\uffff][^\S\r\n]*", "", actual)
    ordered_list_keys = tuple(_semantic_key(entry) for entry in ordered_list_entries)

    def remove_ordered_list_marker(match: re.Match) -> str:
        content = match[1]
        key = _semantic_key(content)
        probe = key[:32]
        return content if probe and any(entry.startswith(probe) for entry in ordered_list_keys) else match[0]

    actual = re.sub(
        r"(?m)^[^\S\r\n]*\d+[.)][^\S\r\n]+(.+)$",
        remove_ordered_list_marker,
        actual,
    )
    without_stars = str.maketrans("", "", "★☆")
    content_lines = actual.splitlines()
    source_key = _semantic_key(source_text).translate(without_stars)
    source_navigation_keys = tuple(
        _semantic_key(entry).translate(without_stars) for entry in navigation_entries
    )
    navigation_markers = {
        "contents", "tableofcontents", "listoffigures", "listoftables",
    }
    navigation = next((
        index for index, line in enumerate(content_lines)
        if _semantic_key(line).translate(without_stars) in navigation_markers
    ), None)
    if navigation is not None:
        prefix = "".join(
            _semantic_key(line).translate(without_stars)
            for line in content_lines[:navigation]
        )
        tail_lines = content_lines[navigation + 1:]
        tail_keys = [
            _semantic_key(line).translate(without_stars) for line in tail_lines
        ]
        remaining = source_key[len(prefix):] if source_key.startswith(prefix) else source_key
        for index, key in enumerate(tail_keys):
            candidate = "".join(tail_keys[index:])
            probe_length = min(len(remaining), max(64, len(key)))
            if candidate[:probe_length] == remaining[:probe_length]:
                valid_navigation = True
                entry_index = 0
                pending = ""
                separate_page_number_allowed = False
                for line in tail_lines[:index]:
                    navigation_key = _semantic_key(line).translate(without_stars)
                    if (
                        not navigation_key
                        or navigation_key in navigation_markers
                    ):
                        continue
                    pending += navigation_key
                    candidates = {pending}
                    if match := re.search(r"\.{2,}\d+$", pending):
                        candidates.add(pending[:match.start()])
                    for end in range(len(pending) - 1, -1, -1):
                        if not pending[end].isdigit():
                            break
                        candidates.add(pending[:end])
                    expected = (
                        source_navigation_keys[entry_index]
                        if entry_index < len(source_navigation_keys) else None
                    )
                    if expected in candidates:
                        entry_index += 1
                        separate_page_number_allowed = expected == pending
                        pending = ""
                    elif (
                        navigation_key.isdigit()
                        and pending == navigation_key
                        and separate_page_number_allowed
                    ):
                        pending = ""
                        separate_page_number_allowed = False
                    elif expected is None or not any(
                        expected.startswith(candidate) for candidate in candidates if candidate
                    ):
                        valid_navigation = False
                        break
                if valid_navigation and not pending and entry_index == len(source_navigation_keys):
                    content_lines = [*content_lines[:navigation], *tail_lines[index:]]
                break
    content_text = "\n".join(content_lines)
    actual_key = _semantic_key(content_text).translate(without_stars)
    expected_lines = [
        key for line in source_text.splitlines()
        if len(key := _semantic_key(line).translate(without_stars)) >= 2
    ]
    line_coverage = (
        sum(line in actual_key for line in expected_lines) / len(expected_lines)
        if expected_lines
        else float(actual_key == _semantic_key(source_text).translate(without_stars))
    )
    character_sequence_matches = _semantic_characters_match_exactly(source_text, content_text)
    character_inventory_matches = Counter(source_key) == Counter(actual_key)
    if not pages:
        raise RuntimeError("PDF text differs from the manuscript: PDF contains no pages")
    if not character_sequence_matches:
        expected_compare, actual_compare = _semantic_character_keys(source_text, content_text)
        mismatch = next(
            (
                index
                for index, (expected, found) in enumerate(
                    zip(expected_compare, actual_compare)
                )
                if expected != found
            ),
            min(len(expected_compare), len(actual_compare)),
        )
        start = max(0, mismatch - 12)
        stop = mismatch + 12
        raise RuntimeError(
            "PDF text differs from the manuscript at normalized character "
            f"{mismatch}: manuscript={expected_compare[start:stop]!r}; "
            f"PDF={actual_compare[start:stop]!r}"
        )
    normalized_fonts = "".join(fonts).casefold().replace("-", "")
    if "dengxian" in normalized_fonts:
        raise RuntimeError("PDF uses forbidden DengXian")
    missing_fonts = [name for name in expected_fonts if name.casefold().replace(" ", "").replace("-", "") not in normalized_fonts.replace(" ", "")]
    if missing_fonts:
        raise RuntimeError(f"PDF does not contain required fonts: {', '.join(missing_fonts)}; saw {sorted(fonts)}")
    expected_cjk = expected_cjk_font or (
        "SourceHanSerifTC" if enforce_source_han_text or any(
            "sourcehanseriftc" in name.casefold().replace("-", "")
            for name in expected_fonts
        ) else None
    )
    if expected_cjk and re.search(r"[\u3400-\u9fff]", source_text) and not han_text_fonts:
        raise RuntimeError("PDF CJK text font mapping is unavailable")
    if expected_cjk:
        normalized_cjk = re.sub(
            r"(?:regular|bold)$", "",
            expected_cjk.casefold().replace(" ", "").replace("-", ""),
        )
        fallback_fonts = [
            name for name in han_text_fonts
            if normalized_cjk not in name.casefold().replace(" ", "").replace("-", "")
        ]
        if fallback_fonts:
            raise RuntimeError(f"PDF CJK or rating text uses fallback fonts: {sorted(fallback_fonts)}")
    synthetic_bold = require_synthetic_bold and any(
        re.search(rb"\b2(?:\.0+)?\s+Tr\b", page.get_contents().get_data())
        for page in pages if page.get_contents() is not None
    )
    if require_synthetic_bold and not synthetic_bold:
        raise RuntimeError("PDF renderer did not apply synthetic CJK bold")
    page_images = helper._render_pages(path, pages_dir)
    return {
        "page_count": len(pages),
        "page_images": page_images,
        "semantic_text_matches": character_sequence_matches,
        "semantic_line_coverage": line_coverage,
        "semantic_character_inventory_matches": character_inventory_matches,
        "semantic_character_sequence_matches": character_sequence_matches,
        "fonts": sorted(fonts),
        "cjk_text_fonts": sorted(cjk_text_fonts),
        "han_text_fonts": sorted(han_text_fonts),
        "synthetic_bold": synthetic_bold,
        "image_objects": images,
    }


def _markdown_links(path: Path, pandoc: str | None) -> list[str]:
    if pandoc:
        document = json.loads(render._run_command(
            Path(pandoc), [str(path), "--from=markdown", "--to=json"],
            cwd=path.parent, environment=os.environ.copy(),
        ))
        links = []

        for node in render._walk_ast(document):
            if node.get("t") in {"Link", "Image"}:
                links.append(node["c"][-1][0])
        return links
    # Markdown-only delivery needs no renderer. Cover ordinary inline/reference
    # links, including escaped destinations and one nested pair of parentheses.
    text = path.read_text(encoding="utf-8")
    text = re.sub(r"(?ms)^ {0,3}(`{3,}|~{3,})[^\n]*\n.*?^ {0,3}\1\s*$", "", text)
    text = re.sub(r"(`+).*?\1", "", text, flags=re.DOTALL)
    references = {}

    def reference(match):
        references[" ".join(match[1].split()).casefold()] = match[2].strip("<>")
        return ""

    text = re.sub(r"(?m)^ {0,3}\[([^\]\n]+)\]:[ \t]*(<[^>\n]*>|(?:" + _BACKSLASH + r".|[^\s])+).*$", reference, text)
    pattern = re.compile(
        rf"!?\[(?P<label>(?:{_BACKSLASH}.|[^\[\]{_BACKSLASH}]|\[[^\]]*\])*)\]"
        rf"(?:\([ \t]*(?P<url><[^>]*>|(?:{_BACKSLASH}.|[^()\s]|\([^()]*\))*)"
        r"(?:\s+(?:\"[^\"]*\"|'[^']*'|\([^)]*\)))?[ \t]*\)|\[(?P<ref>[^\]]*)\])?"
    )
    links = []

    class RawHtmlLinks(HTMLParser):
        def handle_starttag(self, tag, attributes):
            target = {"a": "href", "img": "src"}.get(tag.casefold())
            links.extend(value for name, value in attributes if target == name.casefold() and value)

    RawHtmlLinks().feed(text)
    for match in pattern.finditer(text):
        target = match["url"]
        if target is None:
            label = match["ref"] or match["label"]
            target = references.get(" ".join(label.split()).casefold())
        if target is not None:
            links.append(html.unescape(re.sub(rf"{_BACKSLASH}([{_BACKSLASH}()\[\] <>])", r"\1", target.strip("<>"))))
    return links


def _copy_materials(
    source: Path,
    root: Path,
    destination: Path,
    pandoc: str | None,
    *,
    reserved: set[Path],
    resume: bool,
) -> list[str]:
    pending, visited, materials, limitations = [source], set(), [], []
    while pending:
        current = pending.pop()
        if current in visited:
            continue
        relative = current.relative_to(root)
        if relative == Path("delivery-note.md"):
            raise ValueError("delivery-note.md is reserved for the delivery summary")
        visited.add(current)
        materials.append(current)
        if current != source and current.suffix.casefold() not in {".md", ".markdown"}:
            continue
        links = []
        try:
            links = _markdown_links(current, None)
            if pandoc:
                links = list(dict.fromkeys((*links, *_markdown_links(current, pandoc))))
        except (OSError, ValueError, render.QualificationError) as exc:
            limitations.append(f"Cannot inspect links in {current.relative_to(root)}: {exc}")
        for link in links:
            url = urlsplit(link)
            if ((url.netloc and url.scheme != "file")
                    or (url.scheme and url.scheme != "file" and len(url.scheme) != 1)):
                continue
            if not url.path and not url.scheme:
                continue
            local = unquote(url.path)
            candidate = Path(os.path.abspath(current.parent / local))
            resolved = candidate.resolve()
            reason = None
            if url.scheme or Path(local).is_absolute() or not resolved.is_relative_to(root):
                reason = "outside the portable workspace"
            elif resolved != candidate or resolved.is_relative_to(destination):
                reason = "unsupported linked alias or delivery path"
            elif not candidate.is_file():
                reason = "missing or non-file material"
            if reason:
                limitations.append(f"{current.relative_to(root)}: {link}: {reason}")
            else:
                pending.append(candidate)
    targets = [(current, destination / current.relative_to(root)) for current in materials]
    conflict = next((target for current, target in targets if current != source and target in reserved), None)
    if conflict is not None:
        raise ValueError(f"linked material conflicts with generated output: {conflict.relative_to(destination)}")
    _output_path(destination, destination).mkdir(parents=True, exist_ok=resume)
    for current, target in targets:
        target = _output_path(destination, target)
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            if not resume or target.read_bytes() != current.read_bytes():
                raise FileExistsError(target)
        else:
            shutil.copyfile(current, target)
    return limitations


def _output_path(root: Path, candidate: Path) -> Path:
    root = Path(os.path.abspath(root))
    candidate = Path(os.path.abspath(candidate))
    if not candidate.is_relative_to(root):
        raise ValueError("output path escapes the output root")
    current = root
    paths = [root]
    for part in candidate.relative_to(root).parts:
        current /= part
        paths.append(current)
    for path in paths:
        try:
            attributes = getattr(path.lstat(), "st_file_attributes", 0)
        except FileNotFoundError:
            continue
        if path.is_symlink() or attributes & _WINDOWS_REPARSE_POINT:
            raise ValueError("output path crosses a symbolic link or junction")
    return candidate


def deliver_available(
    semantic_source: str | Path,
    delivery_dir: str | Path,
    *,
    formats: tuple[str, ...] | list[str] = ("markdown", "docx", "pdf"),
    pandoc_executable: str | None = None,
    libreoffice_executable: str | None = None,
    latex_engine_executable: str | None = None,
    tectonic_cache_dir: str | Path | None = None,
    tectonic_only_cached: bool = False,
    source_han_regular: str | Path | None = None,
    source_han_bold: str | Path | None = None,
    word_font_name: str | None = None,
    font_selection: dict[str, Any] | None = None,
    bibliography: str | Path | None = None,
    csl: str | Path | None = None,
    word_docx: str | Path | None = None,
    word_pagination_pdf: str | Path | None = None,
    word_production_route: str | None = None,
    word_pagination_route: str | None = None,
    inspection_dir: str | Path | None = None,
    workspace_root: str | Path | None = None,
    professional_status: str = "not_evaluated",
    resume: bool = False,
) -> dict:
    """Publish requested formats and retain page renders for FORMAT inspection."""
    requested = set(formats)
    if not requested or not requested <= {"markdown", "docx", "pdf"}:
        raise ValueError("formats must select markdown, docx and/or pdf")
    source = Path(semantic_source).resolve(strict=True)
    if not source.read_text(encoding="utf-8").strip():
        raise ValueError("semantic source is empty")
    root = Path(workspace_root).resolve(strict=True) if workspace_root is not None else source.parent
    if not root.is_dir() or not source.is_relative_to(root):
        raise ValueError("semantic source must be inside workspace_root")
    destination = Path(os.path.abspath(delivery_dir))
    inspection = (
        Path(os.path.abspath(inspection_dir))
        if inspection_dir is not None
        else destination.parent / f".{destination.name}-format-inspection"
    )
    _output_path(destination, destination)
    if requested & {"docx", "pdf"}:
        _output_path(inspection, inspection)
    if requested & {"docx", "pdf"} and inspection.exists() and not resume:
        raise FileExistsError(inspection)
    target_source = destination / source.relative_to(root)
    reserved = {
        target_source.with_suffix(f".{format_name}")
        for format_name in requested & {"docx", "pdf"}
    }
    result = {
        "files": {}, "limitations": [], "checks": {}, "internal": {},
        "professional_status": professional_status,
        "technical_status": "partial",
        "format_status": "inspection_required",
    }
    stderr_log: list[str] = []
    pandoc = pandoc_executable
    result["limitations"].extend(_copy_materials(
        source, root, destination, pandoc, reserved=reserved, resume=resume,
    ))
    if "markdown" in requested:
        result["files"]["markdown"] = str(target_source)
    if requested & {"docx", "pdf"}:
        if not pandoc:
            result["limitations"].append("DOCX/PDF unavailable: Pandoc was not found")
        else:
            _output_path(inspection, inspection).mkdir(parents=True, exist_ok=resume)
            result["internal"]["inspection_dir"] = str(inspection)
            helper = _document_probe()
            selected_font = font_selection
            legacy_font = selected_font is None
            if selected_font is None and (word_font_name or source_han_regular):
                legacy_family = word_font_name or "Source Han Serif TC"
                source_han = legacy_family == "Source Han Serif TC"
                selected_font = {
                    "family": legacy_family, "word_family": legacy_family,
                    "regular": {
                        "path": source_han_regular,
                        "postscript_name": "SourceHanSerifTC-Regular" if source_han else legacy_family,
                    },
                    "bold": {
                        "path": source_han_bold or source_han_regular,
                        "postscript_name": "SourceHanSerifTC-Bold" if source_han else legacy_family,
                        "mode": "native" if source_han else "synthetic",
                        "synthetic_strength": None if source_han else 2,
                    },
                    "docx_embedding": "embedded" if source_han else "renderer_visible",
                }
            if selected_font:
                result["font_selection"] = selected_font
            verify_selected_font = bool(
                selected_font and (
                    not legacy_font or selected_font["family"] == "Source Han Serif TC"
                )
            )
            environment = os.environ.copy()
            environment.setdefault("SOURCE_DATE_EPOCH", "0")
            try:
                raw_payload = render._run_command(
                    Path(pandoc), [*_pandoc_common(source, root, None, None), "--to=json"],
                    cwd=source.parent, environment=environment, stderr_log=stderr_log,
                )
                render_source = _output_path(inspection, inspection / "report.json")
                render_payload, object_counts = _normalize_title_navigation_and_captions(
                    raw_payload
                )
                render_source.write_text(render_payload, encoding="utf-8")
                navigation = ["--shift-heading-level-by=-1", "--toc"]
                if object_counts["figure"]:
                    navigation.append("--lof")
                if object_counts["table"]:
                    navigation.append("--lot")
                common = _pandoc_common(
                    render_source, root, bibliography, csl, source_format="json",
                )
                source_payload = render._run_command(
                    Path(pandoc), [*common, "--to=json"],
                    cwd=source.parent, environment=environment, stderr_log=stderr_log,
                )
                source_text = _semantic_text_with_captions(source_payload)
                source_navigation_entries = _navigation_entries(source_payload)
                source_table_headers = _table_header_entries(source_payload)
                source_ordered_list_entries = _ordered_list_entries(source_payload)
                source_images = _source_images(source_payload, source, root)
            except (OSError, ValueError, subprocess.SubprocessError, render.QualificationError) as exc:
                result["limitations"].append(f"Cannot read manuscript semantics: {exc}")
                source_text = ""
                source_navigation_entries = ()
                source_table_headers = ()
                source_ordered_list_entries = ()
                source_images = []

            if "docx" in requested and source_text:
                docx = _output_path(inspection, inspection / "report.docx")
                try:
                    if not selected_font:
                        raise FileNotFoundError("Word CJK font was not supplied by document Preflight")
                    selected_word_font = selected_font["word_family"]
                    if word_production_route == "pandoc":
                        render._run_command(
                            Path(pandoc), [
                                *common, *navigation, "--to=docx", f"--output={docx}"
                            ],
                            cwd=source.parent, environment=environment, stderr_log=stderr_log,
                        )
                        helper._format_docx(docx, selected_font, column_widths=None)
                        docx_route = "pandoc"
                    elif word_production_route == "host-harness":
                        shutil.copyfile(_checked_file(word_docx, "host Word DOCX"), docx)
                        docx_route = "host-harness"
                    else:
                        raise FileNotFoundError(
                            "Word production route was not supplied by document Preflight"
                        )
                    semantic_docx = _output_path(inspection, inspection / "report-semantic.docx")
                    _docx_without_navigation(docx, semantic_docx)
                    docx_text = _semantic_text_with_captions(
                        render._run_command(
                            Path(pandoc), [str(semantic_docx), "--from=docx", "--to=json"],
                            cwd=source.parent, environment=environment, stderr_log=stderr_log,
                        )
                    )
                    if _docx_semantic_key(source_text) != _docx_semantic_key(docx_text):
                        raise render.QualificationError("Markdown/DOCX semantics differ")
                    result["checks"]["docx"] = {
                        **_docx_structure(
                            docx,
                            selected_word_font,
                            source_images,
                            expected_figures=object_counts["figure"],
                            expected_tables=object_counts["table"],
                        ),
                        "semantic_text_matches": True, "route": docx_route,
                    }
                    target = _output_path(destination, target_source.with_suffix(".docx"))
                    shutil.copyfile(docx, target)
                    result["files"]["docx"] = str(target)

                    pagination = _output_path(inspection, inspection / "word-pagination.pdf")
                    if word_pagination_route == "host-harness":
                        pagination_source = _checked_file(
                            word_pagination_pdf, "host Word pagination PDF"
                        )
                        pagination_route = "host-harness"
                    elif word_pagination_route == "libreoffice":
                        libreoffice = _checked_file(
                            libreoffice_executable, "LibreOffice executable"
                        )
                        pagination_source = helper._word_pdf(
                            docx, libreoffice, inspection, environment,
                        )
                        pagination_route = "libreoffice"
                    else:
                        raise FileNotFoundError(
                            "Word pagination route was not supplied by document Preflight"
                        )
                    if pagination_source is not None:
                        if pagination_source.resolve() != pagination.resolve():
                            shutil.copyfile(pagination_source, pagination)
                        result["checks"]["word_pagination"] = {
                            **_pdf_structure(
                                pagination,
                                source_text,
                                Path(tempfile.mkdtemp(prefix="word-pages-", dir=inspection))
                                if resume else inspection / "word-pages",
                                expected_fonts=(selected_font["regular"]["postscript_name"],)
                                if verify_selected_font and re.search(r"[\u3400-\u9fff]", source_text) else (),
                                expected_cjk_font=selected_font["regular"]["postscript_name"]
                                if verify_selected_font and re.search(r"[\u3400-\u9fff]", source_text) else None,
                                require_synthetic_bold=(
                                    verify_selected_font and selected_font["bold"]["mode"] == "synthetic"
                                ),
                                navigation_entries=source_navigation_entries,
                                table_header_entries=source_table_headers,
                                ordered_list_entries=source_ordered_list_entries,
                            ),
                            "route": pagination_route,
                        }
                        result["internal"]["word_pagination_pdf"] = str(pagination)
                except (
                    OSError, ValueError, ET.ParseError, zipfile.BadZipFile,
                    subprocess.SubprocessError, RuntimeError, render.QualificationError,
                ) as exc:
                    result["limitations"].append(f"DOCX unavailable: {exc}")

            if "pdf" in requested and source_text:
                try:
                    engine = _checked_file(
                        latex_engine_executable,
                        "LaTeX engine",
                    )
                    if not selected_font:
                        raise FileNotFoundError("CJK font selection was not supplied by document Preflight")
                    regular = _checked_file(selected_font["regular"]["path"], "selected CJK regular font")
                    bold = _checked_file(selected_font["bold"]["path"], "selected CJK bold font")
                    fonts = _output_path(inspection, inspection / "fonts")
                    fonts.mkdir(exist_ok=resume)
                    shutil.copyfile(regular, _output_path(inspection, fonts / regular.name))
                    if bold != regular:
                        shutil.copyfile(bold, _output_path(inspection, fonts / bold.name))
                    tex = _output_path(inspection, inspection / "report.tex")
                    render._run_command(
                        Path(pandoc), [
                            *common, *navigation, "--to=latex",
                            f"--template={_document_assets() / 'template.tex'}",
                            "-V", f"cjk-font-dir={Path(os.path.relpath(fonts, source.parent)).as_posix()}",
                            "-V", f"cjk-regular={regular.name}",
                            "-V", f"cjk-family={selected_font['family']}",
                            "-V", (
                                f"cjk-bold={bold.name}"
                                if selected_font["bold"]["mode"] == "native"
                                else f"cjk-fake-bold={selected_font['bold'].get('synthetic_strength') or 2}"
                            ),
                            f"--output={tex}",
                        ],
                        cwd=source.parent, environment=environment, stderr_log=stderr_log,
                    )
                    latex = tex.read_text(encoding="utf-8")
                    figure_number = 0

                    def label_figure(match: re.Match) -> str:
                        nonlocal figure_number
                        figure_number += 1
                        if rf"\label{{figure-{figure_number}}}" in match[0]:
                            return match[0]
                        return match[0].replace(
                            r"\end{figure}",
                            f"{chr(92)}label{{figure-{figure_number}}}\n{chr(92)}end{{figure}}",
                        )

                    latex = re.sub(
                        rf"{_BACKSLASH}begin{{figure}}.*?{_BACKSLASH}end{{figure}}",
                        label_figure,
                        latex,
                        flags=re.DOTALL,
                    )
                    latex = re.sub(
                        rf"({_BACKSLASH}(?:sub)*section{{(?:附录|Appendix)\s+([A-Z])[^{{}}]*}}"
                        rf"{_BACKSLASH}label{{[^{{}}]+}})",
                        lambda match: f"{match[1]}\n{chr(92)}label{{appendix-{match[2].upper()}}}",
                        latex,
                        flags=re.IGNORECASE,
                    )
                    reference_labels = {
                        **{f"figure {number}": f"figure-{number}" for number in range(1, figure_number + 1)},
                        **{
                            f"table {number}": f"table-{number}"
                            for number in map(
                                int,
                                re.findall(rf"{_BACKSLASH}label{{table-(\d+)}}", latex),
                            )
                        },
                    }
                    reference_labels.update({
                        alias: f"{kind}-{number}"
                        for kind in ("figure", "table")
                        for number in range(1, object_counts[kind] + 1)
                        for alias in render._reference_aliases(kind, number)
                    })
                    reference_labels.update({
                        f"{prefix} {letter}".casefold(): f"appendix-{letter}"
                        for letter in re.findall(
                            rf"{_BACKSLASH}label{{appendix-([A-Z])}}", latex
                        )
                        for prefix in ("附录", "Appendix")
                    })
                    linked_references = Counter()

                    def link_reference(match: re.Match) -> str:
                        key = render._reference_key(match[0])
                        label = reference_labels.get(key)
                        if label is None:
                            return match[0]
                        linked_references[key] += 1
                        return f"{chr(92)}hyperref[{label}]{{{match[0]}}}"

                    latex = re.sub(
                        rf"(?<!\{{)(?:{render.REFERENCE_PATTERN.pattern})",
                        link_reference,
                        latex,
                        flags=re.IGNORECASE,
                    )
                    latex = re.sub(
                        rf"({_BACKSLASH}begin{{longtable}}.*?{_BACKSLASH}end{{longtable}})",
                        lambda match: match[0].replace(
                            r"\arraybackslash}p{", r"\arraybackslash}m{"
                        ).replace("/", r"/\allowbreak{}"),
                        latex,
                        flags=re.DOTALL,
                    )
                    latex = latex.replace("★", r"\ensuremath{\bigstar}").replace(
                        "☆", r"\ensuremath{\star}"
                    )
                    if (
                        latex.count(r"\ensuremath{\bigstar}") != source_text.count("★")
                        or latex.count(r"\ensuremath{\star}") != source_text.count("☆")
                    ):
                        raise RuntimeError("LaTeX star ratings differ from the manuscript")
                    tex.write_text(latex, encoding="utf-8")
                    included_images = Counter(
                        Path(target).name
                        for target in re.findall(
                            rf"{_BACKSLASH}includegraphics(?:\[[^]]*\])?{{([^}}]+)}}",
                            latex,
                        )
                    )
                    if Counter(image.name for image in source_images) - included_images:
                        raise RuntimeError("LaTeX is missing a source image")
                    applicable_references = _applicable_reference_counts(
                        source_text.splitlines()
                    )
                    navigation_check = {
                        "cover": r"\maketitle" in latex and r"\thispagestyle{empty}" in latex,
                        "toc": r"\tableofcontents" in latex,
                        "list_of_figures": r"\listoffigures" in latex,
                        "list_of_tables": r"\listoftables" in latex,
                        "cross_references": not (applicable_references - linked_references),
                    }
                    if (
                        not all(
                            navigation_check[name]
                            for name in ("cover", "toc", "cross_references")
                        )
                        or navigation_check["list_of_figures"] != bool(object_counts["figure"])
                        or navigation_check["list_of_tables"] != bool(object_counts["table"])
                    ):
                        raise RuntimeError(f"LaTeX navigation is incomplete: {navigation_check}")
                    if "tectonic" in engine.name.casefold() and tectonic_cache_dir is None:
                        raise FileNotFoundError(
                            "Tectonic shared cache was not supplied by document Preflight; rerun "
                            "document Preflight on an extensible host, then resume FORMAT with its cache"
                        )
                    _output_path(inspection, tex.with_suffix(".pdf"))
                    cache_dir = (
                        Path(tectonic_cache_dir).resolve()
                        if tectonic_cache_dir is not None
                        else _output_path(inspection, inspection / "tectonic-cache")
                    )
                    pdf = helper._latex_pdf(
                        tex, engine, cache_dir, environment,
                        tectonic_only_cached=tectonic_only_cached, cwd=source.parent,
                    )
                    result["checks"]["pdf"] = {
                        **_pdf_structure(
                            pdf,
                            source_text,
                            Path(tempfile.mkdtemp(prefix="latex-pages-", dir=inspection))
                            if resume else inspection / "latex-pages",
                            expected_fonts=(selected_font["regular"]["postscript_name"],)
                            if verify_selected_font and re.search(r"[\u3400-\u9fff]", source_text) else (),
                            expected_cjk_font=selected_font["regular"]["postscript_name"]
                            if verify_selected_font and re.search(r"[\u3400-\u9fff]", source_text) else None,
                            require_synthetic_bold=(
                                verify_selected_font and selected_font["bold"]["mode"] == "synthetic"
                            ),
                            navigation_entries=source_navigation_entries,
                            table_header_entries=source_table_headers,
                            ordered_list_entries=source_ordered_list_entries,
                        ),
                        "route": "latex",
                        "image_inventory_matches": True,
                        "navigation": navigation_check,
                    }
                    target = _output_path(destination, target_source.with_suffix(".pdf"))
                    shutil.copyfile(pdf, target)
                    result["files"]["pdf"] = str(target)
                    result["internal"]["tex"] = str(tex)
                except (
                    OSError, ValueError, ET.ParseError, zipfile.BadZipFile,
                    subprocess.SubprocessError, RuntimeError, render.QualificationError,
                ) as exc:
                    result["limitations"].append(f"Formal PDF unavailable: {exc}")
    result["command_stderr"] = stderr_log
    result["status"] = "complete" if set(result["files"]) == requested and not result["limitations"] else "partial"
    result["technical_status"] = result["status"]
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--semantic-source", required=True)
    parser.add_argument("--delivery-dir", required=True, help="new output directory")
    parser.add_argument("--workspace-root", help="allowed material root; defaults to manuscript directory")
    parser.add_argument("--formats", nargs="+", choices=("markdown", "docx", "pdf"),
                        default=["markdown", "docx", "pdf"])
    parser.add_argument("--pandoc", help="Pandoc executable selected by document Preflight")
    parser.add_argument("--libreoffice", help="soffice executable selected by document Preflight")
    parser.add_argument("--latex-engine", help="Preflight-selected XeLaTeX or Tectonic executable")
    parser.add_argument("--tectonic-cache-dir", help="shared Tectonic cache reported by document Preflight")
    parser.add_argument("--tectonic-only-cached", action="store_true",
                        help="compile with Tectonic's cached-only policy from document Preflight")
    parser.add_argument("--source-han-regular", help="Preflight-selected static regular CJK font")
    parser.add_argument("--source-han-bold", help="Preflight-selected static bold CJK font")
    parser.add_argument("--word-font-name", help="Preflight-selected Word CJK family (Source Han Serif TC)")
    parser.add_argument("--font-selection", help="document Preflight font-selection JSON")
    parser.add_argument("--bibliography", help="bibliography supplied for Pandoc citeproc")
    parser.add_argument("--csl", help="selected CSL; defaults to the bundled APA 7 resource")
    parser.add_argument("--word-docx", help="host-harness DOCX selected by document Preflight")
    parser.add_argument("--word-pagination-pdf", help="host-harness pagination PDF")
    parser.add_argument("--word-production-route", choices=("host-harness", "pandoc"))
    parser.add_argument("--word-pagination-route", choices=("host-harness", "libreoffice"))
    parser.add_argument("--inspection-dir", help="new internal directory for TeX and all page renders")
    parser.add_argument("--professional-status", default="not_evaluated")
    parser.add_argument("--resume", action="store_true", help="reuse retained FORMAT output directories")
    args = parser.parse_args(argv)
    result = deliver_available(
        args.semantic_source, args.delivery_dir, formats=args.formats,
        pandoc_executable=args.pandoc, libreoffice_executable=args.libreoffice,
        latex_engine_executable=args.latex_engine,
        tectonic_cache_dir=args.tectonic_cache_dir,
        tectonic_only_cached=args.tectonic_only_cached,
        source_han_regular=args.source_han_regular,
        source_han_bold=args.source_han_bold,
        word_font_name=args.word_font_name,
        font_selection=(
            json.loads(Path(args.font_selection).read_text(encoding="utf-8"))
            if args.font_selection else None
        ),
        bibliography=args.bibliography, csl=args.csl,
        word_docx=args.word_docx, word_pagination_pdf=args.word_pagination_pdf,
        word_production_route=args.word_production_route,
        word_pagination_route=args.word_pagination_route,
        inspection_dir=args.inspection_dir,
        workspace_root=args.workspace_root,
        professional_status=args.professional_status,
        resume=args.resume,
    )
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8"))
    return 0 if result["status"] == "complete" else 1


if __name__ == "__main__":
    raise SystemExit(main())
