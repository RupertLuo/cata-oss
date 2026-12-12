#!/usr/bin/env python3
"""Schema-safe paragraph border helpers for python-docx builders."""

from __future__ import annotations

from docx.oxml import OxmlElement
from docx.oxml.ns import qn


_PPR_FOLLOWERS = (
    "w:shd",
    "w:tabs",
    "w:suppressAutoHyphens",
    "w:kinsoku",
    "w:wordWrap",
    "w:overflowPunct",
    "w:topLinePunct",
    "w:autoSpaceDE",
    "w:autoSpaceDN",
    "w:bidi",
    "w:adjustRightInd",
    "w:snapToGrid",
    "w:spacing",
    "w:ind",
    "w:contextualSpacing",
    "w:mirrorIndents",
    "w:suppressOverlap",
    "w:jc",
    "w:textDirection",
    "w:textAlignment",
    "w:textboxTightWrap",
    "w:outlineLvl",
    "w:divId",
    "w:cnfStyle",
    "w:rPr",
    "w:sectPr",
    "w:pPrChange",
)


def _ensure_ordered_child(parent, tag: str, followers: tuple[str, ...]):
    child = parent.find(qn(tag))
    if child is None:
        child = OxmlElement(tag)
    elif child.getparent() is parent:
        parent.remove(child)

    follower_tags = {qn(name) for name in followers}
    for index, sibling in enumerate(parent):
        if sibling.tag in follower_tags:
            parent.insert(index, child)
            return child
    parent.append(child)
    return child


def set_paragraph_bottom_border(
    paragraph,
    *,
    color: str = "1F3A5F",
    size_eighths_pt: int = 8,
    space_pt: int = 1,
    style: str = "single",
) -> None:
    """Set one bottom border in CT_PPr schema order, idempotently.

    Use only when a user request, retained template, or upstream format contract
    requires a paragraph rule. Ordinary net-new documents should omit decorative
    paragraph borders.
    """

    p_pr = paragraph._p.get_or_add_pPr()
    p_bdr = _ensure_ordered_child(p_pr, "w:pBdr", _PPR_FOLLOWERS)
    bottom = _ensure_ordered_child(p_bdr, "w:bottom", ("w:between", "w:bar"))
    bottom.set(qn("w:val"), style)
    bottom.set(qn("w:sz"), str(int(size_eighths_pt)))
    bottom.set(qn("w:space"), str(int(space_pt)))
    bottom.set(qn("w:color"), color.lstrip("#").upper())
