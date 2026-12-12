#!/usr/bin/env python3
"""Read and verify the historical compiled Catalyst PPT template archive.

Boundary: read-only historical Skill archive adapter. Workbench Core owns all
new template identity, indexing, deletion, and task materialization. This module
may read or copy existing archive artifacts but never mutates the archive.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unicodedata
from typing import Any


SKILL_ROOT = Path(__file__).resolve().parents[2]
if str(SKILL_ROOT) not in sys.path:
    sys.path.insert(0, str(SKILL_ROOT))

from scripts.engine_paths import resolve_engine_paths


ENGINE_PATHS = resolve_engine_paths(SKILL_ROOT)
INDEX_SCHEMA = "catalyst.ppt-template-registry-index.v1"
MANIFEST_SCHEMA = "catalyst.ppt-compiled-template.v1"
CHECKOUT_RECEIPT_SCHEMA = "catalyst.ppt-template-checkout-receipt.v1"
COMPILER_CONTRACT_VERSION = "1"
ENV_LIBRARY_ROOT = "CATALYST_PPT_TEMPLATE_LIBRARY"
IGNORED_NAMES = {".DS_Store", "__pycache__", ".pytest_cache", ".mypy_cache"}
COMPILER_INPUTS = (
    ("scripts/presentation_engine/pptx_template_import.py", ENGINE_PATHS.scripts / "pptx_template_import.py"),
    ("scripts/presentation_engine/mirror_template_materialize.py", ENGINE_PATHS.scripts / "mirror_template_materialize.py"),
    ("scripts/presentation_engine/svg_to_pptx/pptx_package/template_structure.py", ENGINE_PATHS.scripts / "svg_to_pptx" / "pptx_package" / "template_structure.py"),
    ("scripts/presentation_engine/svg_to_pptx/pptx_package/template_compiled_cache.py", ENGINE_PATHS.scripts / "svg_to_pptx" / "pptx_package" / "template_compiled_cache.py"),
)


class TemplateRegistryError(RuntimeError):
    """Reject ambiguous, stale, or unsafe template-registry operations."""


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def default_library_root() -> Path:
    override = os.environ.get(ENV_LIBRARY_ROOT)
    if override:
        return Path(override).expanduser().resolve()
    if sys.platform == "darwin":
        return (
            Path.home()
            / "Library"
            / "Application Support"
            / "Catalyst"
            / "PPT Template Library"
        )
    if os.name == "nt":
        base = Path(os.environ.get("LOCALAPPDATA") or Path.home() / "AppData" / "Local")
        return base / "Catalyst" / "PPT Template Library"
    base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
    return base / "catalyst" / "ppt-template-library"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def normalize_alias(value: str) -> str:
    normalized = unicodedata.normalize("NFKC", value).casefold()
    return " ".join(normalized.split())


@lru_cache(maxsize=1)
def compiler_fingerprint() -> str:
    digest = hashlib.sha256()
    digest.update(COMPILER_CONTRACT_VERSION.encode("ascii"))
    for relative, path in COMPILER_INPUTS:
        if not path.is_file():
            raise TemplateRegistryError(f"compiler input is missing: {path}")
        digest.update(relative.encode("utf-8"))
        digest.update(b"\0")
        digest.update(path.read_bytes())
        digest.update(b"\0")
    return digest.hexdigest()


def _atomic_json(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            prefix=f".{path.name}.",
            suffix=".tmp",
            dir=path.parent,
            delete=False,
        ) as stream:
            temporary_path = Path(stream.name)
            json.dump(payload, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
        os.replace(temporary_path, path)
    finally:
        if temporary_path is not None and temporary_path.exists():
            temporary_path.unlink()


def _load_index(library: Path) -> dict[str, Any]:
    path = library / "aliases.json"
    if not path.is_file():
        return {"schema": INDEX_SCHEMA, "aliases": {}}
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise TemplateRegistryError(f"cannot read template registry index: {exc}") from exc
    if not isinstance(payload, dict) or payload.get("schema") != INDEX_SCHEMA:
        raise TemplateRegistryError(f"unsupported template registry index: {path}")
    if not isinstance(payload.get("aliases"), dict):
        raise TemplateRegistryError(f"template registry aliases are malformed: {path}")
    return payload


def _workspace_files(workspace: Path) -> list[Path]:
    files: list[Path] = []
    for path in sorted(workspace.rglob("*"), key=lambda item: item.as_posix()):
        relative = path.relative_to(workspace)
        if any(part in IGNORED_NAMES for part in relative.parts):
            continue
        if path.is_symlink():
            raise TemplateRegistryError(
                f"compiled template workspace may not contain symlinks: {path}"
            )
        if path.is_file():
            files.append(path)
    if not files:
        raise TemplateRegistryError(f"compiled template workspace is empty: {workspace}")
    return files


def _file_manifest(workspace: Path, files: list[Path]) -> list[dict[str, object]]:
    with ThreadPoolExecutor(max_workers=max(1, min(8, len(files)))) as pool:
        hashes = dict(zip(files, pool.map(sha256_file, files)))
    return [
        {
            "path": path.relative_to(workspace).as_posix(),
            "size": path.stat().st_size,
            "sha256": hashes[path],
        }
        for path in files
    ]


def _workspace_fingerprint(files: list[dict[str, object]]) -> str:
    encoded = json.dumps(
        files,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def _artifact_root(
    library: Path,
    source_sha256: str,
    compiler_sha256: str,
) -> Path:
    return library / "artifacts" / source_sha256 / compiler_sha256


def store_template(
    source_pptx: Path,
    compiled_workspace: Path,
    aliases: list[str],
    *,
    library: Path | None = None,
    replace_alias: bool = False,
) -> dict[str, object]:
    """Reject legacy writes; Core is the sole template persistence authority."""
    del source_pptx, compiled_workspace, aliases, library, replace_alias
    raise TemplateRegistryError(
        "the Skill template registry is read-only; import templates through "
        "Workbench Core and consume the copy materialized in the task directory"
    )

def resolve_alias(keyword: str, *, library: Path | None = None) -> dict[str, object]:
    library = (library or default_library_root()).expanduser().resolve()
    index = _load_index(library)
    key = normalize_alias(keyword)
    raw = index["aliases"].get(key)
    if not isinstance(raw, dict):
        raise TemplateRegistryError(f"unknown compiled template alias: {keyword!r}")
    source_sha = str(raw.get("source_sha256") or "")
    compiler_sha = str(raw.get("compiler_sha256") or "")
    artifact = _artifact_root(library, source_sha, compiler_sha)
    manifest_path = artifact / "manifest.json"
    compiled = artifact / "compiled"
    if not manifest_path.is_file() or not compiled.is_dir():
        raise TemplateRegistryError(f"compiled template artifact is missing: {artifact}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    return {
        "status": "resolved",
        "keyword": keyword,
        "display": raw.get("display"),
        "library": str(library),
        "artifact": str(artifact),
        "compiled_workspace": str(compiled),
        "source_sha256": source_sha,
        "compiler_sha256": compiler_sha,
        "compiler_current": compiler_sha == compiler_fingerprint(),
        "workspace_sha256": manifest.get("workspace_sha256"),
        "file_count": len(manifest.get("files") or []),
    }


def verify_artifact(keyword: str, *, library: Path | None = None) -> dict[str, object]:
    resolved = resolve_alias(keyword, library=library)
    artifact = Path(str(resolved["artifact"]))
    compiled = artifact / "compiled"
    manifest = json.loads((artifact / "manifest.json").read_text(encoding="utf-8"))
    failures: list[str] = []
    actual_files = _workspace_files(compiled)
    actual_manifest = _file_manifest(compiled, actual_files)
    if actual_manifest != manifest.get("files"):
        failures.append("compiled file roster or file hashes differ from the manifest")
    if _workspace_fingerprint(actual_manifest) != manifest.get("workspace_sha256"):
        failures.append("compiled workspace fingerprint differs from the manifest")
    return {
        **resolved,
        "status": "passed" if not failures else "failed",
        "failures": failures,
    }


def list_aliases(*, library: Path | None = None) -> dict[str, object]:
    library = (library or default_library_root()).expanduser().resolve()
    index = _load_index(library)
    aliases = [
        {
            "keyword": key,
            **value,
        }
        for key, value in sorted(index["aliases"].items())
        if isinstance(value, dict)
    ]
    return {"status": "listed", "library": str(library), "aliases": aliases}


def checkout_artifact(
    keyword: str,
    destination: Path,
    *,
    library: Path | None = None,
) -> dict[str, object]:
    verified = verify_artifact(keyword, library=library)
    if verified["status"] != "passed":
        raise TemplateRegistryError(
            "cannot checkout a compiled template that fails registry verification"
        )
    destination = destination.expanduser().resolve()
    if destination.exists() and any(destination.iterdir()):
        raise TemplateRegistryError(f"checkout destination is not empty: {destination}")
    destination.mkdir(parents=True, exist_ok=True)
    compiled_source = Path(str(verified["compiled_workspace"]))
    checkout_files = _workspace_files(compiled_source)

    def copy_checkout_file(source: Path) -> None:
        target = destination / source.relative_to(compiled_source)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)

    with ThreadPoolExecutor(max_workers=max(1, min(8, len(checkout_files)))) as pool:
        list(pool.map(copy_checkout_file, checkout_files))
    artifact = Path(str(verified["artifact"]))
    receipt = {
        "schema": CHECKOUT_RECEIPT_SCHEMA,
        "checked_out_at": utc_now(),
        "alias": verified.get("display"),
        "source_sha256": verified["source_sha256"],
        "compiler_sha256": verified["compiler_sha256"],
        "workspace_sha256": verified["workspace_sha256"],
        "artifact_manifest_sha256": sha256_file(artifact / "manifest.json"),
    }
    _atomic_json(
        destination / ".catalyst-template-registry-receipt.json",
        receipt,
    )
    return {
        **verified,
        "status": "checked-out",
        "destination": str(destination),
        "receipt": str(destination / ".catalyst-template-registry-receipt.json"),
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Inspect the read-only historical compiled PPT template archive."
    )
    parser.add_argument("--library", type=Path, help="Override the user template library root")
    subparsers = parser.add_subparsers(dest="command", required=True)

    resolve = subparsers.add_parser("resolve", help="Resolve one exact template keyword")
    resolve.add_argument("keyword")
    subparsers.add_parser("list", help="List registered template aliases")
    verify = subparsers.add_parser("verify", help="Verify one compiled template artifact")
    verify.add_argument("keyword")
    checkout = subparsers.add_parser("checkout", help="Copy a verified artifact to an empty directory")
    checkout.add_argument("keyword")
    checkout.add_argument("destination", type=Path)

    args = parser.parse_args()
    try:
        if args.command == "resolve":
            result = resolve_alias(args.keyword, library=args.library)
        elif args.command == "list":
            result = list_aliases(library=args.library)
        elif args.command == "verify":
            result = verify_artifact(args.keyword, library=args.library)
        else:
            result = checkout_artifact(
                args.keyword,
                args.destination,
                library=args.library,
            )
    except (OSError, TemplateRegistryError, json.JSONDecodeError) as exc:
        print(f"Template registry error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result.get("status") != "failed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
