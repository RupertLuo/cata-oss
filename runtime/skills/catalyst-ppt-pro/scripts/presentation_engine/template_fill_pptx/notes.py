# Boundary: deterministic template-fill notes helper; it preserves or replaces
# native PPTX notes parts without owning presentation content or workflow state.
"""Speaker-notes parts for cloned slides.

Builds native PowerPoint notes-slide XML and the slide<->notesSlide<->notesMaster
relationships from a plan's ``notes`` field, reusing the SVG pipeline's notes
renderer so embedded notes also feed ``notes_to_audio.py``.
"""

from __future__ import annotations

import posixpath
from xml.etree import ElementTree as ET

from svg_to_pptx.pptx_package.notes import create_notes_slide_xml, markdown_to_plain_text

from .ooxml import (
    NOTES_SLIDE_REL_TYPE,
    REL_NS,
    SLIDE_REL_TYPE,
    _normalize_part,
    _qn,
    _rels_name_for_part,
    _xml_bytes,
)
from .package import _empty_relationships_root, _max_numeric_rid


def _find_notes_master_target(entries: dict[str, bytes]) -> str | None:
    notes_master_rel_type = (
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster"
    )

    for name, data in entries.items():
        if not name.startswith("ppt/notesSlides/_rels/notesSlide") or not name.endswith(".xml.rels"):
            continue
        try:
            root = ET.fromstring(data)
        except ET.ParseError:
            continue
        for rel in root.findall(_qn(REL_NS, "Relationship")):
            if rel.attrib.get("Type") == notes_master_rel_type:
                return rel.attrib.get("Target")

    presentation_rels = entries.get("ppt/_rels/presentation.xml.rels")
    if not presentation_rels:
        return None
    try:
        root = ET.fromstring(presentation_rels)
    except ET.ParseError:
        return None
    for rel in root.findall(_qn(REL_NS, "Relationship")):
        if rel.attrib.get("Type") != notes_master_rel_type:
            continue
        target = rel.attrib.get("Target")
        if not target:
            return None
        if target.startswith("/"):
            target = target.lstrip("/")
        else:
            target = posixpath.normpath(posixpath.join("ppt", target))
        return posixpath.relpath(target, "ppt/notesSlides")
    return None


def _create_notes_rels_xml(slide_number: int, notes_master_target: str | None) -> bytes:
    root = _empty_relationships_root()
    if notes_master_target:
        ET.SubElement(
            root,
            _qn(REL_NS, "Relationship"),
            {
                "Id": "rId1",
                "Type": "http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesMaster",
                "Target": notes_master_target,
            },
        )
        slide_rel_id = "rId2"
    else:
        slide_rel_id = "rId1"
    ET.SubElement(
        root,
        _qn(REL_NS, "Relationship"),
        {
            "Id": slide_rel_id,
            "Type": SLIDE_REL_TYPE,
            "Target": f"../slides/slide{slide_number}.xml",
        },
    )
    return _xml_bytes(root)


def _max_notes_slide_number(entries: dict[str, bytes]) -> int:
    prefix = "ppt/notesSlides/notesSlide"
    suffix = ".xml"
    values: list[int] = []
    for name in entries:
        if not name.startswith(prefix) or not name.endswith(suffix):
            continue
        raw = name[len(prefix) : -len(suffix)]
        if raw.isdigit():
            values.append(int(raw))
    return max(values, default=0)


def _preserve_source_notes(
    *,
    source_notes_part: str,
    notes_number: int,
    slide_number: int,
    entries: dict[str, bytes],
) -> dict[str, bytes]:
    """Clone native source notes and retarget only their slide back-reference."""
    source_notes = entries.get(source_notes_part)
    if source_notes is None:
        raise RuntimeError(f"Source notes part is missing: {source_notes_part}")
    source_rels_part = _rels_name_for_part(source_notes_part)
    source_rels = entries.get(source_rels_part)
    if source_rels is None:
        raise RuntimeError(f"Source notes relationships are missing: {source_rels_part}")
    rels_root = ET.fromstring(source_rels)
    found_slide_back_reference = False
    for rel in rels_root.findall(_qn(REL_NS, "Relationship")):
        if rel.attrib.get("Type") == SLIDE_REL_TYPE:
            rel.set("Target", f"../slides/slide{slide_number}.xml")
            found_slide_back_reference = True
    if not found_slide_back_reference:
        raise RuntimeError(
            f"Source notes relationships have no slide back-reference: {source_rels_part}"
        )
    notes_part = f"ppt/notesSlides/notesSlide{notes_number}.xml"
    notes_rels_part = f"ppt/notesSlides/_rels/notesSlide{notes_number}.xml.rels"
    return {
        notes_part: source_notes,
        notes_rels_part: _xml_bytes(rels_root),
    }


def _slide_rels_with_notes(
    rels_bytes: bytes | None,
    *,
    source_slide_part: str,
    slide_number: int,
    notes_number: int,
    notes_text: str,
    notes_master_target: str | None,
    entries: dict[str, bytes],
) -> tuple[bytes, dict[str, bytes]]:
    root = ET.fromstring(rels_bytes) if rels_bytes else _empty_relationships_root()
    source_notes_part: str | None = None
    for rel in list(root.findall(_qn(REL_NS, "Relationship"))):
        if rel.attrib.get("Type") == NOTES_SLIDE_REL_TYPE:
            target = rel.attrib.get("Target")
            if target:
                source_notes_part = _normalize_part(target, source_slide_part)
            root.remove(rel)

    note_entries: dict[str, bytes] = {}
    notes_text = notes_text.strip()
    if notes_text:
        rel_id = f"rId{_max_numeric_rid(root) + 1}"
        notes_part = f"ppt/notesSlides/notesSlide{notes_number}.xml"
        notes_rels_part = f"ppt/notesSlides/_rels/notesSlide{notes_number}.xml.rels"
        ET.SubElement(
            root,
            _qn(REL_NS, "Relationship"),
            {
                "Id": rel_id,
                "Type": NOTES_SLIDE_REL_TYPE,
                "Target": f"../notesSlides/notesSlide{notes_number}.xml",
            },
        )
        plain_notes = markdown_to_plain_text(notes_text)
        note_entries[notes_part] = create_notes_slide_xml(slide_number, plain_notes).encode("utf-8")
        note_entries[notes_rels_part] = _create_notes_rels_xml(slide_number, notes_master_target)
    elif source_notes_part is not None:
        note_entries = _preserve_source_notes(
            source_notes_part=source_notes_part,
            notes_number=notes_number,
            slide_number=slide_number,
            entries=entries,
        )
        rel_id = f"rId{_max_numeric_rid(root) + 1}"
        ET.SubElement(
            root,
            _qn(REL_NS, "Relationship"),
            {
                "Id": rel_id,
                "Type": NOTES_SLIDE_REL_TYPE,
                "Target": f"../notesSlides/notesSlide{notes_number}.xml",
            },
        )

    return _xml_bytes(root), note_entries
