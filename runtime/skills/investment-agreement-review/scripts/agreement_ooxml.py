# Boundary: Skill-local deterministic agreement derivative writer; applies only approved comments and tracked edits to copied DOCX files, never legal judgment or host integration.

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import tempfile
import uuid
import zipfile
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:
    from lxml import etree
except ImportError as error:  # pragma: no cover
    raise SystemExit("The managed Documents Python environment with lxml is required") from error


W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
W = f"{{{W_NS}}}"
REL = f"{{{REL_NS}}}"
CT = f"{{{CT_NS}}}"
COMMENTS_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"
COMMENTS_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"
LOCATOR = re.compile(r"^(word/document\.xml)#p(\d+)$")
WRITABLE = {"comment", "tracked_edit"}


class SourceProcessingError(RuntimeError):
    def __init__(self, message: str, output: dict[str, Any], actions: list[dict[str, Any]]):
        super().__init__(message)
        self.output = output
        self.actions = actions


def qn(local: str) -> str:
    return f"{W}{local}"


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def regular_file(value: str | Path, label: str) -> Path:
    path = Path(value).expanduser().resolve()
    if not path.is_file() or path.is_symlink():
        raise ValueError(f"{label} must be a regular non-symlink file: {path}")
    return path


def regular_directory(value: str | Path, label: str) -> Path:
    path = Path(value).expanduser().resolve()
    path.mkdir(parents=True, exist_ok=True)
    if not path.is_dir() or path.is_symlink():
        raise ValueError(f"{label} must be a regular non-symlink directory: {path}")
    return path


def absent(path: Path, label: str) -> None:
    if path.exists() or path.is_symlink():
        raise ValueError(f"{label} already exists and will not be overwritten: {path}")


def load_json(path: Path, label: str) -> dict[str, Any]:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except Exception as error:
        raise ValueError(f"{label} is not valid JSON: {error}") from error
    if not isinstance(value, dict):
        raise ValueError(f"{label} must contain a JSON object")
    return value


def private_json(path: Path, value: dict[str, Any]) -> None:
    absent(path, "Manifest")
    handle = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(handle, "w", encoding="utf-8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")


def xml(value: bytes | None, root_tag: str | None = None):
    if value is None:
        if root_tag is None:
            raise ValueError("Missing required OOXML part")
        return etree.Element(root_tag, nsmap={"w": W_NS})
    parser = etree.XMLParser(resolve_entities=False, no_network=True, remove_blank_text=False)
    return etree.fromstring(value, parser)


def serialize(root) -> bytes:
    return etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)


def read_package(path: Path) -> dict[str, bytes]:
    with zipfile.ZipFile(path, "r") as archive:
        names = archive.namelist()
        if len(names) > 10_000:
            raise ValueError("DOCX package contains too many parts")
        parts = {name: archive.read(name) for name in names if not name.endswith("/")}
    if "[Content_Types].xml" not in parts or "word/document.xml" not in parts:
        raise ValueError(f"Not a WordprocessingML DOCX: {path}")
    return parts


def write_package(source: Path, destination: Path, changed: dict[str, bytes]) -> None:
    handle, temporary = tempfile.mkstemp(prefix=f".{destination.name}.", suffix=".docx", dir=destination.parent)
    os.close(handle)
    try:
        with zipfile.ZipFile(source, "r") as original, zipfile.ZipFile(temporary, "w") as output:
            seen = set()
            for item in original.infolist():
                if item.filename.endswith("/"):
                    output.writestr(item, b"")
                else:
                    output.writestr(item, changed.get(item.filename, original.read(item.filename)))
                seen.add(item.filename)
            for name, data in changed.items():
                if name not in seen:
                    output.writestr(name, data, compress_type=zipfile.ZIP_DEFLATED)
        with zipfile.ZipFile(temporary, "r") as check:
            if check.testzip() is not None:
                raise ValueError("Derivative DOCX package failed CRC validation")
            for name in changed:
                xml(check.read(name))
        os.replace(temporary, destination)
    except Exception:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise


def paragraph_text(paragraph, *, include_deleted: bool = False) -> str:
    values: list[str] = []
    for node in paragraph.iter():
        if node.tag == qn("del") and not include_deleted:
            continue
        if node.tag in {qn("t"), qn("delText")}:
            if not include_deleted and any(parent.tag == qn("del") for parent in node.iterancestors()):
                continue
            values.append(node.text or "")
        elif node.tag == qn("tab"):
            values.append("\t")
        elif node.tag in {qn("br"), qn("cr")}:
            values.append("\n")
    return "".join(values)


def paragraph_at(parts: dict[str, bytes], locator: str):
    match = LOCATOR.match(locator or "")
    if not match:
        raise ValueError(f"Target locator must use word/part.xml#pN: {locator}")
    part, number_text = match.groups()
    if part not in parts:
        raise ValueError(f"Target OOXML part is missing: {part}")
    root = xml(parts[part])
    paragraphs = root.xpath(".//w:p", namespaces={"w": W_NS})
    number = int(number_text)
    if number < 1 or number > len(paragraphs):
        raise ValueError(f"Target locator is outside the paragraph inventory: {locator}")
    return part, root, paragraphs[number - 1]


def all_visible_paragraphs(parts: dict[str, bytes]) -> list[tuple[str, int, str]]:
    records = []
    for part in sorted(name for name in parts if re.fullmatch(r"word/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml", name)):
        root = xml(parts[part])
        for index, paragraph in enumerate(root.xpath(".//w:p", namespaces={"w": W_NS}), start=1):
            records.append((part, index, paragraph_text(paragraph)))
    return records


def count_existing(parts: dict[str, bytes]) -> tuple[int, int]:
    comments = 0
    if "word/comments.xml" in parts:
        comments = len(xml(parts["word/comments.xml"]).xpath(".//w:comment", namespaces={"w": W_NS}))
    revisions = 0
    for name, data in parts.items():
        if re.fullmatch(r"word/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml", name):
            revisions += len(xml(data).xpath(".//w:ins|.//w:del", namespaces={"w": W_NS}))
    return comments, revisions


def next_numeric_id(nodes, attribute: str) -> int:
    values = []
    for node in nodes:
        value = node.get(attribute)
        if value is not None and str(value).isdigit():
            values.append(int(value))
    return max(values, default=-1) + 1


def ensure_comment_plumbing(parts: dict[str, bytes]) -> tuple[Any, Any, Any]:
    comments = xml(parts.get("word/comments.xml"), qn("comments"))
    rels_name = "word/_rels/document.xml.rels"
    rels = xml(parts.get(rels_name), f"{REL}Relationships")
    if not any(item.get("Type") == COMMENTS_REL for item in rels):
        ids = {item.get("Id") for item in rels}
        number = 1
        while f"rId{number}" in ids:
            number += 1
        item = etree.SubElement(rels, f"{REL}Relationship")
        item.set("Id", f"rId{number}")
        item.set("Type", COMMENTS_REL)
        item.set("Target", "comments.xml")
    types = xml(parts["[Content_Types].xml"])
    if not any(item.get("PartName") == "/word/comments.xml" for item in types):
        item = etree.SubElement(types, f"{CT}Override")
        item.set("PartName", "/word/comments.xml")
        item.set("ContentType", COMMENTS_CONTENT_TYPE)
    return comments, rels, types


def add_comment(paragraph, comments_root, finding_id: str, text: str, author: str, initials: str) -> dict[str, Any]:
    comment_id = next_numeric_id(comments_root.xpath(".//w:comment", namespaces={"w": W_NS}), qn("id"))
    marker_start = etree.Element(qn("commentRangeStart"))
    marker_start.set(qn("id"), str(comment_id))
    marker_end = etree.Element(qn("commentRangeEnd"))
    marker_end.set(qn("id"), str(comment_id))
    reference_run = etree.Element(qn("r"))
    reference = etree.SubElement(reference_run, qn("commentReference"))
    reference.set(qn("id"), str(comment_id))
    insert_at = 1 if len(paragraph) and paragraph[0].tag == qn("pPr") else 0
    paragraph.insert(insert_at, marker_start)
    paragraph.append(marker_end)
    paragraph.append(reference_run)

    comment = etree.SubElement(comments_root, qn("comment"))
    comment.set(qn("id"), str(comment_id))
    comment.set(qn("author"), author)
    comment.set(qn("initials"), initials)
    comment.set(qn("date"), datetime.now(timezone.utc).isoformat())
    p = etree.SubElement(comment, qn("p"))
    run = etree.SubElement(p, qn("r"))
    value = etree.SubElement(run, qn("t"))
    value.text = f"〔{finding_id}〕{text.strip()}"
    return {
        "path": f"word/comments.xml#comment[{comment_id}]",
        "id": str(comment_id),
        "text": value.text,
        "author": author,
    }


def direct_runs(paragraph) -> list[Any]:
    runs = []
    for child in paragraph:
        if child.tag == qn("r"):
            runs.append(child)
        elif child.tag in {qn("pPr"), qn("commentRangeStart"), qn("commentRangeEnd")}:
            continue
        elif child.tag in {qn("ins"), qn("del"), qn("hyperlink"), qn("smartTag"), qn("sdt")}:
            raise ValueError("Tracked-edit target paragraph contains an unsupported inline structure")
    return runs


def run_text(run) -> str:
    unsupported = run.xpath(".//w:tab|.//w:br|.//w:drawing|.//w:object|.//w:fldChar", namespaces={"w": W_NS})
    if unsupported:
        raise ValueError("Tracked-edit target intersects a non-text run")
    return "".join(node.text or "" for node in run.xpath(".//w:t", namespaces={"w": W_NS}))


def set_run_text(run, value: str) -> None:
    texts = run.xpath(".//w:t", namespaces={"w": W_NS})
    for node in texts:
        parent = node.getparent()
        parent.remove(node)
    if value:
        text = etree.SubElement(run, qn("t"))
        if value[:1].isspace() or value[-1:].isspace():
            text.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
        text.text = value


def revision_element(kind: str, revision_id: int, author: str, text: str, r_pr) -> Any:
    wrapper = etree.Element(qn(kind))
    wrapper.set(qn("id"), str(revision_id))
    wrapper.set(qn("author"), author)
    wrapper.set(qn("date"), datetime.now(timezone.utc).isoformat())
    run = etree.SubElement(wrapper, qn("r"))
    if r_pr is not None:
        run.append(deepcopy(r_pr))
    node = etree.SubElement(run, qn("delText" if kind == "del" else "t"))
    if text[:1].isspace() or text[-1:].isspace():
        node.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    node.text = text
    return wrapper


def add_tracked_replacement(paragraph, find_text: str, replace_text: str, author: str, revision_id: int, part: str) -> dict[str, Any]:
    runs = direct_runs(paragraph)
    values = [run_text(run) for run in runs]
    combined = "".join(values)
    if combined.count(find_text) != 1:
        raise ValueError("Tracked-edit text must occur exactly once in the target paragraph")
    start = combined.index(find_text)
    end = start + len(find_text)
    spans = []
    cursor = 0
    for index, value in enumerate(values):
        spans.append((index, cursor, cursor + len(value)))
        cursor += len(value)
    touched = [item for item in spans if item[1] < end and item[2] > start]
    if not touched:
        raise ValueError("Tracked-edit range could not be mapped to runs")
    first_index, first_start, _ = touched[0]
    last_index, last_start, _ = touched[-1]
    prefix = values[first_index][: start - first_start]
    suffix = values[last_index][end - last_start :]
    first_run = runs[first_index]
    r_pr = first_run.find(qn("rPr"))
    parent = first_run.getparent()
    insertion_index = parent.index(first_run)
    for index in range(first_index, last_index + 1):
        if runs[index].getparent() is parent:
            parent.remove(runs[index])
    if prefix:
        prefix_run = deepcopy(first_run)
        set_run_text(prefix_run, prefix)
        parent.insert(insertion_index, prefix_run)
        insertion_index += 1
    deleted = revision_element("del", revision_id, author, find_text, r_pr)
    inserted = revision_element("ins", revision_id + 1, author, replace_text, r_pr)
    parent.insert(insertion_index, deleted)
    parent.insert(insertion_index + 1, inserted)
    insertion_index += 2
    if suffix:
        suffix_run = deepcopy(runs[last_index])
        set_run_text(suffix_run, suffix)
        parent.insert(insertion_index, suffix_run)
    return {
        "deleted": {"text": find_text, "fragments": [{"id": f"{part}:del:{revision_id}", "path": f"{part}:del:{revision_id}", "text": find_text}]},
        "inserted": {"text": replace_text, "fragments": [{"id": f"{part}:ins:{revision_id + 1}", "path": f"{part}:ins:{revision_id + 1}", "text": replace_text}]},
        "author": author,
    }


def next_revision_id(parts: dict[str, bytes]) -> int:
    values: list[int] = []
    for name, data in parts.items():
        if not re.fullmatch(r"word/(?:document|header\d+|footer\d+|footnotes|endnotes)\.xml", name):
            continue
        root = xml(data)
        for node in root.xpath(".//w:ins|.//w:del|.//w:moveFrom|.//w:moveTo", namespaces={"w": W_NS}):
            value = node.get(qn("id"))
            if value is not None and str(value).isdigit():
                values.append(int(value))
    return max(values, default=999) + 1


def source_actions(ledger: dict[str, Any], source_id: str) -> list[dict[str, Any]]:
    return [
        item for item in ledger.get("findings", [])
        if item.get("approval", {}).get("status") == "approved"
        and item.get("action", {}).get("type") in WRITABLE
        and item.get("action", {}).get("target", {}).get("source_id") == source_id
    ]


def preflight_actions(parts: dict[str, bytes], actions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    corpus = all_visible_paragraphs(parts)
    results = []
    seen_targets: set[tuple[str, str]] = set()
    for finding in actions:
        finding_id = finding.get("finding_id")
        target = finding.get("action", {}).get("target", {})
        locator = target.get("locator")
        part, root, paragraph = paragraph_at(parts, locator)
        text = paragraph_text(paragraph)
        anchor = str(target.get("anchor_quote", "")).strip()
        matches = sum(record_text.count(anchor) for _, _, record_text in corpus) if anchor else 0
        if not anchor or anchor not in text or matches != 1:
            raise ValueError(f"Anchor must resolve exactly once in the source: {finding_id}")
        if (locator, anchor) in seen_targets:
            raise ValueError(f"Duplicate approved action target: {finding_id}")
        seen_targets.add((locator, anchor))
        if finding["action"]["type"] == "tracked_edit":
            find_text = str(target.get("find_text", ""))
            replace_text = str(target.get("replace_text", ""))
            if not find_text or not replace_text or text.count(find_text) != 1:
                raise ValueError(f"Tracked-edit text must resolve exactly once: {finding_id}")
        results.append({"finding": finding, "part": part, "root": root, "paragraph": paragraph, "text": text})
    return results


def process_source(source: dict[str, Any], actions: list[dict[str, Any]], output_dir: Path, author: str, initials: str, run_id: str):
    source_id = source["source_id"]
    source_path = regular_file(source["path"], f"Source {source_id}")
    before_hash = sha256_file(source_path)
    if before_hash != source.get("sha256"):
        raise ValueError(f"Source hash changed before derivative creation: {source_id}")
    safe_name = re.sub(r'[\\/:*?"<>|\r\n]+', "-", source_path.stem)
    final_path = output_dir / f"{safe_name}-审阅批注与修订版-{before_hash[:8]}.docx"
    working_path = output_dir / f".{safe_name}-{run_id}.working.docx"
    absent(final_path, "Final derivative")
    absent(working_path, "Working derivative")
    shutil.copyfile(source_path, working_path)
    action_records = []
    initial_comments = initial_revisions = final_comments = final_revisions = 0
    try:
        parts = read_package(working_path)
        initial_comments, initial_revisions = count_existing(parts)
        preflights = preflight_actions(parts, actions)
        comments_root = rels_root = types_root = None
        changed_roots: dict[str, Any] = {}
        revision_id = next_revision_id(parts)
        for preflight in preflights:
            finding = preflight["finding"]
            action = finding["action"]
            target = action["target"]
            finding_id = finding["finding_id"]
            part = preflight["part"]
            root = changed_roots.get(part, preflight["root"])
            paragraphs = root.xpath(".//w:p", namespaces={"w": W_NS})
            locator_match = LOCATOR.match(target["locator"])
            paragraph = paragraphs[int(locator_match.group(2)) - 1]
            revision = None
            if action["type"] == "tracked_edit":
                revision = add_tracked_replacement(
                    paragraph,
                    target["find_text"],
                    target["replace_text"],
                    author,
                    revision_id,
                    part,
                )
                revision_id += 2
            if comments_root is None:
                comments_root, rels_root, types_root = ensure_comment_plumbing(parts)
            comment = add_comment(paragraph, comments_root, finding_id, action["comment_text"], author, initials)
            changed_roots[part] = root
            action_records.append({
                "finding_id": finding_id,
                "action_type": action["type"],
                "source_id": source_id,
                "target_path": target["locator"],
                "comment": {
                    **comment,
                    "anchored_to": target["locator"],
                    "resolved_anchor": target["locator"],
                },
                "revision": revision,
                "status": "written",
                "error": None,
            })
        changed = {name: serialize(root) for name, root in changed_roots.items()}
        if comments_root is not None:
            changed["word/comments.xml"] = serialize(comments_root)
            changed["word/_rels/document.xml.rels"] = serialize(rels_root)
            changed["[Content_Types].xml"] = serialize(types_root)
        if changed:
            write_package(working_path, working_path, changed)
        final_parts = read_package(working_path)
        final_comments, final_revisions = count_existing(final_parts)
        if final_comments != initial_comments + len(actions):
            raise ValueError(f"Independent comment count mismatch: {source_id}")
        tracked = sum(1 for finding in actions if finding["action"]["type"] == "tracked_edit")
        if final_revisions != initial_revisions + tracked * 2:
            raise ValueError(f"Independent revision count mismatch: {source_id}")
        if sha256_file(source_path) != before_hash:
            raise ValueError(f"Source changed during derivative creation: {source_id}")
        output_hash = sha256_file(working_path)
        os.replace(working_path, final_path)
        output = {
            "source_id": source_id,
            "source_path": str(source_path),
            "source_sha256": before_hash,
            "working_path": None,
            "final_path": str(final_path),
            "output_sha256": output_hash,
            "initial_comments": initial_comments,
            "initial_revisions": initial_revisions,
            "final_comments": final_comments,
            "final_revisions": final_revisions,
            "status": "published",
            "package_validation": {"passed": True, "no_new_errors": True},
        }
        return output, action_records
    except Exception as error:
        failed_path = output_dir / f"WORKING-DRAFT-FAILED-{safe_name}-{run_id}.docx"
        if working_path.exists():
            os.replace(working_path, failed_path)
        output = {
            "source_id": source_id,
            "source_path": str(source_path),
            "source_sha256": before_hash,
            "working_path": str(failed_path) if failed_path.exists() else None,
            "final_path": None,
            "output_sha256": sha256_file(failed_path) if failed_path.exists() else None,
            "initial_comments": initial_comments,
            "initial_revisions": initial_revisions,
            "final_comments": final_comments,
            "final_revisions": final_revisions,
            "status": "failed",
            "package_validation": {"passed": False, "no_new_errors": False},
            "error": str(error),
        }
        raise SourceProcessingError(str(error), output, action_records) from error


def apply(inspection_path: Path, ledger_path: Path, output_dir: Path, author: str, initials: str, manifest_path: Path) -> dict[str, Any]:
    if not author.strip() or not initials.strip():
        raise ValueError("User-provided author and initials are required")
    inspection = load_json(inspection_path, "Source inspection")
    ledger = load_json(ledger_path, "Finding ledger")
    pending = [item.get("finding_id") for item in ledger.get("findings", []) if item.get("approval", {}).get("status") == "pending"]
    if pending:
        raise ValueError(f"Finding ledger still contains pending approvals: {', '.join(pending)}")
    run_id = str(uuid.uuid4())
    manifest = {
        "schema_version": 1,
        "type": "investment-agreement-review-agreement-delivery",
        "run_id": run_id,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "status": "in_progress",
        "author": author.strip(),
        "initials": initials.strip(),
        "source_inspection": {"path": str(inspection_path), "sha256": sha256_file(inspection_path)},
        "finding_ledger": {"path": str(ledger_path), "sha256": sha256_file(ledger_path)},
        "outputs": [],
        "actions": [],
        "error": None,
    }
    try:
        for source in inspection.get("sources", []):
            actions = source_actions(ledger, source["source_id"])
            output, records = process_source(source, actions, output_dir, author.strip(), initials.strip(), run_id)
            manifest["outputs"].append(output)
            manifest["actions"].extend(records)
        manifest["status"] = "complete"
    except SourceProcessingError as error:
        manifest["outputs"].append(error.output)
        manifest["actions"].extend(error.actions)
        manifest["status"] = "failed"
        manifest["error"] = str(error)
    except Exception as error:
        manifest["status"] = "failed"
        manifest["error"] = str(error)
    private_json(manifest_path, manifest)
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description="Strict agreement comment and tracked-edit writer")
    parser.add_argument("--inspection", required=True)
    parser.add_argument("--ledger", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--author", required=True)
    parser.add_argument("--initials", required=True)
    parser.add_argument("--manifest", required=True)
    args = parser.parse_args()
    manifest = apply(
        regular_file(args.inspection, "Source inspection"),
        regular_file(args.ledger, "Finding ledger"),
        regular_directory(args.output_dir, "Output directory"),
        args.author,
        args.initials,
        Path(args.manifest).expanduser().resolve(),
    )
    print(json.dumps({"manifest": str(Path(args.manifest).expanduser().resolve()), "status": manifest["status"], "actions": len(manifest["actions"])}, ensure_ascii=False))
    return 0 if manifest["status"] == "complete" else 1


if __name__ == "__main__":
    raise SystemExit(main())
