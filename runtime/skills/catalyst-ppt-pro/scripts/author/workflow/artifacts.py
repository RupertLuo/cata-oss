"""Boundary: shared PPT workflow artifact contracts; owns cross-Stage artifact identity, paths, and receipt validation only."""

from __future__ import annotations

from pathlib import Path
from typing import Callable


WORKING_DRAFT_RECEIPT_SCHEMA = "catalyst.pptx-working-draft-receipt.v1"


def working_draft_paths(project: Path) -> tuple[Path, Path]:
    return (
        project / "exports" / "quality-blocked-WORKING-DRAFT.pptx",
        project / "exports" / "working_draft_receipt.json",
    )


def working_draft_evidence(
    project: Path,
    *,
    read_object: Callable[[Path], dict[str, object] | None],
    sha256: Callable[[Path], str],
) -> dict[str, object] | None:
    """Validate one source-bound non-final draft without assigning Stage ownership."""
    output, receipt_path = working_draft_paths(project)
    receipt = read_object(receipt_path)
    svg_files = sorted((project / "svg_output").glob("P*.svg"))
    if not svg_files or not output.is_file() or not isinstance(receipt, dict):
        return None
    source = receipt.get("source_fingerprint")
    files = source.get("files") if isinstance(source, dict) else None
    expected = [{"file": path.name, "sha256": sha256(path)} for path in svg_files]
    output_evidence = receipt.get("output")
    if (
        receipt.get("schema") != WORKING_DRAFT_RECEIPT_SCHEMA
        or receipt.get("status") != "quality-blocked"
        or receipt.get("formal_delivery") is not False
        or files != expected
        or not isinstance(output_evidence, dict)
        or output_evidence.get("sha256") != sha256(output)
    ):
        return None
    return {
        "output": str(output),
        "output_sha256": sha256(output),
        "receipt": str(receipt_path),
        "available_pages": [path.stem for path in svg_files],
    }
