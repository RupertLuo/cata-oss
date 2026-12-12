#!/usr/bin/env python3
"""Validate DOCX package integrity and high-signal OOXML invariants."""

from __future__ import annotations

import argparse
import json
import posixpath
import sys
import zipfile
from pathlib import Path

from docx import Document
from lxml import etree


REQUIRED_PARTS = ("[Content_Types].xml", "_rels/.rels", "word/document.xml")
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
CONTENT_TYPE_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
WORD_MAIN_TYPE = (
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
)
OFFICE_DOCUMENT_REL = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument"
)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    return parser.parse_args()


def relationship_source(part: str) -> str:
    if part == "_rels/.rels":
        return ""
    directory, filename = posixpath.split(part)
    if not directory.endswith("/_rels") or not filename.endswith(".rels"):
        return ""
    source_directory = directory[: -len("/_rels")]
    return posixpath.join(source_directory, filename[: -len(".rels")])


def validate(path: Path) -> dict[str, object]:
    errors: list[str] = []
    warnings: list[str] = []
    parts: set[str] = set()

    if path.suffix.lower() != ".docx":
        errors.append("input must be a .docx file")
    if not path.is_file():
        errors.append("input document does not exist")
        return report(path, errors, warnings, parts)

    try:
        with zipfile.ZipFile(path) as package:
            corrupt = package.testzip()
            if corrupt:
                errors.append(f"corrupt ZIP member: {corrupt}")
            parts = set(package.namelist())
            for required in REQUIRED_PARTS:
                if required not in parts:
                    errors.append(f"missing OOXML part: {required}")

            parsed: dict[str, etree._Element] = {}
            for part in sorted(parts):
                if part.endswith((".xml", ".rels")):
                    try:
                        parsed[part] = etree.fromstring(
                            package.read(part),
                            parser=etree.XMLParser(
                                load_dtd=False,
                                no_network=True,
                                resolve_entities=False,
                            ),
                        )
                    except etree.XMLSyntaxError as error:
                        errors.append(f"invalid XML in {part}: {error}")

            content_types = parsed.get("[Content_Types].xml")
            if content_types is not None:
                matches = content_types.xpath(
                    "./ct:Override[@PartName='/word/document.xml']",
                    namespaces={"ct": CONTENT_TYPE_NS},
                )
                if not matches or matches[0].get("ContentType") != WORD_MAIN_TYPE:
                    errors.append("content types do not declare the Word main document part")

            root_relationships = parsed.get("_rels/.rels")
            if root_relationships is not None:
                main_targets = root_relationships.xpath(
                    "./pr:Relationship[@Type=$relationship_type]/@Target",
                    namespaces={"pr": REL_NS},
                    relationship_type=OFFICE_DOCUMENT_REL,
                )
                if not main_targets or main_targets[0].lstrip("/") != "word/document.xml":
                    errors.append("package root does not target word/document.xml")

            for rels_part, root in parsed.items():
                if not rels_part.endswith(".rels"):
                    continue
                source_directory = posixpath.dirname(relationship_source(rels_part))
                for relationship in root.xpath("./pr:Relationship", namespaces={"pr": REL_NS}):
                    if relationship.get("TargetMode") == "External":
                        continue
                    target = relationship.get("Target")
                    if not target:
                        errors.append(f"relationship without a target in {rels_part}")
                        continue
                    resolved = posixpath.normpath(
                        target.lstrip("/")
                        if target.startswith("/")
                        else posixpath.join(source_directory, target)
                    )
                    if resolved not in parts:
                        errors.append(
                            f"relationship target is missing: {rels_part} -> {resolved}"
                        )
    except zipfile.BadZipFile:
        errors.append("file is not a valid OOXML ZIP package")
        return report(path, errors, warnings, parts)

    if not errors:
        try:
            document = Document(path)
            if not document.paragraphs and not document.tables:
                warnings.append("document contains no body paragraphs or tables")
        except Exception as error:
            errors.append(f"python-docx could not open document: {error}")

    return report(path, errors, warnings, parts)


def report(
    path: Path,
    errors: list[str],
    warnings: list[str],
    parts: set[str],
) -> dict[str, object]:
    return {
        "schema_version": 1,
        "path": str(path.resolve()),
        "status": "ok" if not errors else "error",
        "part_count": len(parts),
        "errors": errors,
        "warnings": warnings,
    }


def main() -> int:
    output = validate(parse_args().input)
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0 if output["status"] == "ok" else 1


if __name__ == "__main__":
    sys.exit(main())
