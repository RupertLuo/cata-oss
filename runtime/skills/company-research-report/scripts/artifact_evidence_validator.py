#!/usr/bin/env python3
"""Deterministic DOCX OPC/XML and approved-content validation.

Boundary: deterministic artifact decoding for company-research finalization. It
does not render, author, or judge report content.
"""

from __future__ import annotations

import argparse
import hashlib
import html
import io
import json
from pathlib import Path
import posixpath
import re
import sys
import unicodedata
import zipfile

from lxml import etree
CONTENT_TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
RELATIONSHIPS_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
OFFICE_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
OFFICE_DOCUMENT_REL = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/"
    "officeDocument"
)
WORD_DOCUMENT_CONTENT_TYPE = (
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document."
    "main+xml"
)
REQUIRED_PARTS = ("[Content_Types].xml", "_rels/.rels", "word/document.xml")


class ValidationError(RuntimeError):
    """Raised when decoded evidence is not a valid bound artifact."""


def secure_xml(payload: bytes, expected_tag: str, label: str) -> etree._Element:
    if b"<!DOCTYPE" in payload.upper():
        raise ValidationError(f"{label} must not contain a document type declaration")
    parser = etree.XMLParser(
        resolve_entities=False,
        no_network=True,
        load_dtd=False,
        dtd_validation=False,
        recover=False,
        huge_tree=False,
    )
    try:
        root = etree.fromstring(payload, parser=parser)
    except etree.XMLSyntaxError as error:
        raise ValidationError(f"{label} is not well-formed XML: {error}") from error
    if root.tag != expected_tag:
        raise ValidationError(f"{label} has the wrong root element: {root.tag}")
    return root


def canonical_visible_content(value: str) -> str:
    normalized = "".join(
        character
        for character in unicodedata.normalize("NFKC", value)
        if unicodedata.category(character) != "Cf"
    )
    return re.sub(r"\s+", " ", normalized).strip()


def strip_markdown_markup(line: str) -> str:
    protected_pipe = "\ue000"
    line = line.replace(r"\|", protected_pipe)
    table_row = line.strip().startswith("|") and line.strip().endswith("|")
    line = re.sub(r"^\s{0,3}#{1,6}\s+", "", line)
    line = re.sub(r"\s+#+\s*$", "", line)
    line = re.sub(r"^\s{0,3}>\s?", "", line)
    line = re.sub(r"^\s{0,3}(?:[-+*]|\d+[.)])\s+", "", line)
    line = re.sub(r"!\[[^\]]*\]\([^)]*\)", " ", line)
    line = re.sub(r"\[([^\]]+)\]\([^)]*\)", r"\1", line)
    line = re.sub(r"\[@[^\]]+\]", " ", line)
    line = re.sub(r"<(https?://[^>]+)>", r"\1", line)
    line = re.sub(r"<[^>]+>", " ", line)
    line = html.unescape(line)
    for pattern in (
        r"\*\*([^*]+)\*\*",
        r"__([^_]+)__",
        r"~~([^~]+)~~",
        r"`([^`]+)`",
        r"(?<!\*)\*([^*]+)\*(?!\*)",
        r"(?<!_)_([^_]+)_(?!_)",
    ):
        line = re.sub(pattern, r"\1", line)
    if table_row:
        line = line.replace("|", "")
    line = line.replace(protected_pipe, "|")
    return re.sub(r"\\([\\`*_[\]{}()#+\-.!>])", r"\1", line)


def markdown_content_segments(markdown: str) -> list[str]:
    without_frontmatter = re.sub(
        r"\A---\s*\n[\s\S]*?\n---\s*(?:\n|\Z)",
        "",
        markdown,
        count=1,
    )
    without_comments = re.sub(r"<!--[\s\S]*?-->", " ", without_frontmatter)
    segments: list[str] = []
    in_fence = False
    for raw_line in without_comments.splitlines():
        if re.match(r"^\s*```", raw_line):
            in_fence = not in_fence
            continue
        if re.match(r"^\s*(?:---+|___+|\*\*\*+)\s*$", raw_line):
            continue
        if re.match(r"^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$", raw_line):
            continue
        line = html.unescape(raw_line) if in_fence else strip_markdown_markup(raw_line)
        segment = canonical_visible_content(line)
        if segment:
            segments.append(segment)
    if not segments:
        raise ValidationError("approved Markdown has no verifiable visible content")
    return segments


def word_value(element: etree._Element | None, name: str = "val") -> str | None:
    if element is None:
        return None
    return element.get(f"{{{WORD_NS}}}{name}")


def run_property_values(run_properties: etree._Element | None) -> dict[str, str]:
    if run_properties is None:
        return {}
    properties: dict[str, str] = {}
    for name in ("vanish", "webHidden", "specVanish", "color", "sz", "position", "shd"):
        element = run_properties.find(f"{{{WORD_NS}}}{name}")
        if element is None:
            continue
        value = word_value(element)
        if name == "shd":
            value = word_value(element, "fill") or value
        properties[name] = "true" if value is None else value
    return properties


def style_run_properties(
    styles: etree._Element | None,
) -> tuple[dict[str, str], dict[str, dict[str, str]], str | None, str | None]:
    if styles is None:
        return {}, {}, None, None
    defaults = run_property_values(
        styles.find(
            f"{{{WORD_NS}}}docDefaults/"
            f"{{{WORD_NS}}}rPrDefault/{{{WORD_NS}}}rPr"
        )
    )
    raw_styles: dict[str, tuple[str | None, dict[str, str]]] = {}
    default_paragraph_style = None
    default_character_style = None
    for style in styles.findall(f"{{{WORD_NS}}}style"):
        style_id = word_value(style, "styleId")
        if not style_id:
            continue
        if property_enabled(word_value(style, "default")):
            style_type = (word_value(style, "type") or "").casefold()
            if style_type == "paragraph":
                default_paragraph_style = style_id
            elif style_type == "character":
                default_character_style = style_id
        based_on = word_value(style.find(f"{{{WORD_NS}}}basedOn"))
        raw_styles[style_id] = (
            based_on,
            run_property_values(style.find(f"{{{WORD_NS}}}rPr")),
        )
    resolved: dict[str, dict[str, str]] = {}

    def resolve(style_id: str, active: set[str] | None = None) -> dict[str, str]:
        if style_id in resolved:
            return resolved[style_id]
        active = set() if active is None else set(active)
        if style_id in active:
            raise ValidationError(f"word/styles.xml has a cyclic style chain: {style_id}")
        active.add(style_id)
        based_on, own = raw_styles.get(style_id, (None, {}))
        values = dict(defaults)
        if based_on:
            values.update(resolve(based_on, active))
        values.update(own)
        resolved[style_id] = values
        return values

    for style_id in raw_styles:
        resolve(style_id)
    return defaults, resolved, default_paragraph_style, default_character_style


def property_enabled(value: str | None) -> bool:
    return value is not None and value.strip().casefold() not in {
        "0", "false", "off", "no",
    }


def dark_visible_background(node: etree._Element) -> bool:
    for ancestor in (node, *node.iterancestors()):
        for properties_name in ("rPr", "pPr", "tcPr"):
            properties = ancestor.find(f"{{{WORD_NS}}}{properties_name}")
            if properties is None:
                continue
            shading = properties.find(f"{{{WORD_NS}}}shd")
            fill = word_value(shading, "fill")
            if fill and re.fullmatch(r"[0-9A-Fa-f]{6}", fill):
                red, green, blue = (int(fill[index:index + 2], 16) for index in (0, 2, 4))
                if 0.2126 * red + 0.7152 * green + 0.0722 * blue < 200:
                    return True
    return False


def ensure_readable_run(run: etree._Element, properties: dict[str, str]) -> None:
    if any(property_enabled(properties.get(name)) for name in ("vanish", "webHidden", "specVanish")):
        raise ValidationError("DOCX contains hidden or unreadable text")
    size = properties.get("sz")
    if size is not None:
        try:
            if float(size) < 12:
                raise ValidationError("DOCX contains hidden or unreadable text")
        except ValueError as error:
            raise ValidationError(f"DOCX contains an invalid text size: {size}") from error
    position = properties.get("position")
    if position is not None:
        try:
            if abs(float(position)) > 40:
                raise ValidationError("DOCX contains hidden or unreadable text")
        except ValueError as error:
            raise ValidationError(f"DOCX contains an invalid text position: {position}") from error
    color = (properties.get("color") or "").strip().upper()
    if color in {"FFFFFF", "FFF"} and not dark_visible_background(run):
        raise ValidationError("DOCX contains hidden or unreadable text")


def visible_docx_content(
    document: etree._Element,
    styles: etree._Element | None,
) -> str:
    namespace = {"w": WORD_NS}
    (
        defaults,
        resolved_styles,
        default_paragraph_style,
        default_character_style,
    ) = style_run_properties(styles)
    visible: list[str] = []
    last_paragraph: etree._Element | None = None
    for node in document.xpath(
        "(.//w:t | .//w:tab | .//w:br | .//w:cr)"
        "[not(ancestor::w:del) and not(ancestor::w:moveFrom)]",
        namespaces=namespace,
    ):
        if node.xpath("ancestor::w:txbxContent", namespaces=namespace):
            raise ValidationError("DOCX contains hidden or unreadable text")
        paragraph_nodes = node.xpath("ancestor::w:p[1]", namespaces=namespace)
        paragraph = paragraph_nodes[0] if paragraph_nodes else None
        if last_paragraph is not None and paragraph is not last_paragraph:
            visible.append(" ")
        last_paragraph = paragraph
        if node.tag in {
            f"{{{WORD_NS}}}tab",
            f"{{{WORD_NS}}}br",
            f"{{{WORD_NS}}}cr",
        }:
            visible.append(" ")
            continue
        run = node.getparent()
        if run is None or run.tag != f"{{{WORD_NS}}}r":
            raise ValidationError("DOCX visible text is not contained in a Word run")
        properties = dict(defaults)
        if paragraph_nodes:
            paragraph_properties = paragraph_nodes[0].find(f"{{{WORD_NS}}}pPr")
            paragraph_style = word_value(
                paragraph_properties.find(f"{{{WORD_NS}}}pStyle")
                if paragraph_properties is not None else None
            )
            effective_paragraph_style = paragraph_style or default_paragraph_style
            if effective_paragraph_style:
                properties.update(resolved_styles.get(effective_paragraph_style, {}))
            if paragraph_properties is not None:
                properties.update(
                    run_property_values(paragraph_properties.find(f"{{{WORD_NS}}}rPr"))
                )
        run_properties = run.find(f"{{{WORD_NS}}}rPr")
        run_style = word_value(
            run_properties.find(f"{{{WORD_NS}}}rStyle")
            if run_properties is not None else None
        )
        effective_run_style = run_style or default_character_style
        if effective_run_style:
            properties.update(resolved_styles.get(effective_run_style, {}))
        properties.update(run_property_values(run_properties))
        ensure_readable_run(run, properties)
        if node.text:
            visible.append(node.text)
    return canonical_visible_content("".join(visible))


def validate_page_field_instruction(instruction: str) -> None:
    if not re.match(r"^\s*(?:PAGE|NUMPAGES)(?:\s|\\|$)", instruction, re.IGNORECASE):
        raise ValidationError("DOCX contains unapproved header or footer text")


def validate_header_footer_content(root: etree._Element) -> None:
    namespace = {"w": WORD_NS}
    field_stack: list[list[str]] = []
    for element in root.iter():
        local = etree.QName(element).localname
        if local in {
            "drawing", "graphic", "imagedata", "object", "pict", "shape", "sym",
        }:
            raise ValidationError("DOCX contains unapproved header or footer content")
        if local == "t" and element.tag != f"{{{WORD_NS}}}t" and (element.text or "").strip():
            raise ValidationError("DOCX contains unapproved header or footer content")
        if element.tag == f"{{{WORD_NS}}}fldSimple":
            validate_page_field_instruction(word_value(element, "instr") or "")
        if element.tag == f"{{{WORD_NS}}}fldChar":
            field_type = (word_value(element, "fldCharType") or "").casefold()
            if field_type == "begin":
                field_stack.append([])
            elif field_type == "separate":
                if not field_stack:
                    raise ValidationError("DOCX contains an invalid header or footer field")
                validate_page_field_instruction("".join(field_stack[-1]))
            elif field_type == "end":
                if not field_stack:
                    raise ValidationError("DOCX contains an invalid header or footer field")
                validate_page_field_instruction("".join(field_stack[-1]))
                field_stack.pop()
            continue
        if element.tag == f"{{{WORD_NS}}}instrText" and field_stack:
            field_stack[-1].append(element.text or "")
            continue
        if element.tag != f"{{{WORD_NS}}}t" or not element.text:
            continue
        visible_text = element.text.strip()
        if not visible_text:
            continue
        if element.xpath("ancestor::w:fldSimple", namespaces=namespace) or field_stack:
            if re.fullmatch(r"\d+", visible_text) is None:
                raise ValidationError("DOCX contains unapproved header or footer text")
            continue
        raise ValidationError("DOCX contains unapproved header or footer text")
    if field_stack:
        raise ValidationError("DOCX contains an unterminated header or footer field")


def validate_linked_headers_and_footers(
    document: etree._Element,
    document_relationships: etree._Element | None,
    auxiliary_parts: dict[str, bytes],
) -> None:
    namespace = {"w": WORD_NS}
    references = document.xpath(
        ".//w:headerReference | .//w:footerReference",
        namespaces=namespace,
    )
    if not references:
        return
    if document_relationships is None:
        raise ValidationError("DOCX header or footer references have no relationships")
    relationships = {
        node.get("Id"): node
        for node in document_relationships.findall(f"{{{RELATIONSHIPS_NS}}}Relationship")
        if node.get("Id")
    }
    for reference in references:
        relationship_id = reference.get(f"{{{OFFICE_REL_NS}}}id")
        relationship = relationships.get(relationship_id)
        part_kind = "header" if reference.tag == f"{{{WORD_NS}}}headerReference" else "footer"
        if (
            relationship is None
            or not (relationship.get("Type") or "").endswith(f"/{part_kind}")
            or (relationship.get("TargetMode") or "").casefold() == "external"
        ):
            raise ValidationError(f"DOCX {part_kind} reference is invalid")
        target = posixpath.normpath(posixpath.join("word", relationship.get("Target") or ""))
        if not target.startswith(f"word/{part_kind}") or target not in auxiliary_parts:
            raise ValidationError(f"DOCX {part_kind} part is missing")
        root = secure_xml(
            auxiliary_parts[target],
            f"{{{WORD_NS}}}{'hdr' if part_kind == 'header' else 'ftr'}",
            target,
        )
        validate_header_footer_content(root)


def validate_docx(docx_path: Path, master_path: Path) -> tuple[dict[str, object], dict[str, object]]:
    if not docx_path.is_file():
        raise ValidationError(f"DOCX does not exist: {docx_path}")
    try:
        payload = docx_path.read_bytes()
        # Parse the exact byte snapshot whose SHA-256 is returned below.
        with zipfile.ZipFile(io.BytesIO(payload)) as package:
            bad_part = package.testzip()
            if bad_part is not None:
                raise ValidationError(f"DOCX contains a corrupt ZIP part: {bad_part}")
            payloads = {name: package.read(name) for name in REQUIRED_PARTS}
            styles_payload = (
                package.read("word/styles.xml")
                if "word/styles.xml" in package.namelist()
                else None
            )
            document_relationships_payload = (
                package.read("word/_rels/document.xml.rels")
                if "word/_rels/document.xml.rels" in package.namelist()
                else None
            )
            auxiliary_names = [
                name for name in package.namelist()
                if re.fullmatch(r"word/(?:header|footer)[^/]*\.xml", name)
            ]
            if len(auxiliary_names) > 32:
                raise ValidationError("DOCX contains too many header or footer parts")
            auxiliary_parts = {name: package.read(name) for name in auxiliary_names}
    except (KeyError, OSError, zipfile.BadZipFile, RuntimeError) as error:
        if isinstance(error, ValidationError):
            raise
        raise ValidationError(f"DOCX is not a readable OPC package: {error}") from error

    content_types = secure_xml(
        payloads["[Content_Types].xml"],
        f"{{{CONTENT_TYPES_NS}}}Types",
        "[Content_Types].xml",
    )
    relationships = secure_xml(
        payloads["_rels/.rels"],
        f"{{{RELATIONSHIPS_NS}}}Relationships",
        "_rels/.rels",
    )
    document = secure_xml(
        payloads["word/document.xml"],
        f"{{{WORD_NS}}}document",
        "word/document.xml",
    )
    styles = (
        secure_xml(styles_payload, f"{{{WORD_NS}}}styles", "word/styles.xml")
        if styles_payload is not None else None
    )
    document_relationships = (
        secure_xml(
            document_relationships_payload,
            f"{{{RELATIONSHIPS_NS}}}Relationships",
            "word/_rels/document.xml.rels",
        )
        if document_relationships_payload is not None else None
    )

    declared = any(
        node.get("PartName") == "/word/document.xml"
        and node.get("ContentType") == WORD_DOCUMENT_CONTENT_TYPE
        for node in content_types.findall(f"{{{CONTENT_TYPES_NS}}}Override")
    )
    if not declared:
        raise ValidationError(
            "[Content_Types].xml does not declare the Word document part"
        )
    linked = any(
        node.get("Type") == OFFICE_DOCUMENT_REL
        and (node.get("Target") or "").lstrip("/") == "word/document.xml"
        for node in relationships.findall(f"{{{RELATIONSHIPS_NS}}}Relationship")
    )
    if not linked:
        raise ValidationError("_rels/.rels does not link the Word document part")
    validate_linked_headers_and_footers(
        document,
        document_relationships,
        auxiliary_parts,
    )
    if not master_path.is_file():
        raise ValidationError(f"approved Markdown does not exist: {master_path}")
    try:
        master_payload = master_path.read_bytes()
        master_text = master_payload.decode("utf-8")
    except (OSError, UnicodeDecodeError) as error:
        raise ValidationError(f"approved Markdown is not readable UTF-8: {error}") from error
    segments = markdown_content_segments(master_text)
    expected_content = canonical_visible_content(" ".join(segments))
    document_content = visible_docx_content(document, styles)
    if document_content != expected_content:
        raise ValidationError(
            "DOCX visible content does not exactly match approved Markdown "
            f"(expected {len(expected_content)} normalized characters, "
            f"found {len(document_content)})"
        )
    return {
        "path": str(docx_path),
        "sha256": hashlib.sha256(payload).hexdigest(),
        "parts": list(REQUIRED_PARTS),
        "content_equivalent": True,
        "verified_segment_count": len(segments),
    }, {
        "path": str(master_path),
        "sha256": hashlib.sha256(master_payload).hexdigest(),
    }


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Validate DOCX structure and approved content equivalence."
    )
    parser.add_argument("--docx", required=True, type=Path)
    parser.add_argument("--master", required=True, type=Path)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        docx, master = validate_docx(args.docx.resolve(), args.master.resolve())
        result = {
            "schema": "company-research.artifact-structural-validation.v1",
            "status": "passed",
            "docx": docx,
            "master": master,
        }
    except ValidationError as error:
        print(str(error), file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
