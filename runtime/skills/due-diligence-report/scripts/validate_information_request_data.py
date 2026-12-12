#!/usr/bin/env python3
# Boundary: Private Product Skill deterministic validation; validates the published information-request JSON contract and contains no diligence judgment or document-writing logic.

"""Validate information-request-data.json against the Skill's published schema."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any


MAX_BYTES = 4 * 1024 * 1024
MAX_ERRORS = 100


def value_type_matches(value: Any, expected: str) -> bool:
    return {
        "object": isinstance(value, dict),
        "array": isinstance(value, list),
        "string": isinstance(value, str),
        "integer": isinstance(value, int) and not isinstance(value, bool),
        "number": isinstance(value, (int, float)) and not isinstance(value, bool),
        "boolean": isinstance(value, bool),
        "null": value is None,
    }.get(expected, False)


def child_path(path: str, child: str | int) -> str:
    return f"{path}/{child}" if path else f"/{child}"


def validate_schema(value: Any, schema: dict[str, Any], path: str, errors: list[str]) -> None:
    if len(errors) >= MAX_ERRORS:
        return

    expected_type = schema.get("type")
    if isinstance(expected_type, str) and not value_type_matches(value, expected_type):
        errors.append(f"{path or '/'}: expected {expected_type}")
        return

    if "const" in schema and value != schema["const"]:
        errors.append(f"{path or '/'}: must equal {schema['const']!r}")
    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"{path or '/'}: value is outside the published enum")

    if isinstance(value, dict):
        properties = schema.get("properties", {})
        for name in schema.get("required", []):
            if name not in value:
                errors.append(f"{child_path(path, name)}: required property is missing")
        if schema.get("additionalProperties") is False:
            for name in value:
                if name not in properties:
                    errors.append(f"{child_path(path, name)}: additional property is forbidden")
        for name, child in value.items():
            child_schema = properties.get(name)
            if isinstance(child_schema, dict):
                validate_schema(child, child_schema, child_path(path, name), errors)

    if isinstance(value, list):
        if "minItems" in schema and len(value) < schema["minItems"]:
            errors.append(f"{path or '/'}: has fewer than {schema['minItems']} items")
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            errors.append(f"{path or '/'}: has more than {schema['maxItems']} items")
        if schema.get("uniqueItems"):
            encoded = [json.dumps(item, ensure_ascii=False, sort_keys=True) for item in value]
            if len(encoded) != len(set(encoded)):
                errors.append(f"{path or '/'}: array items must be unique")
        item_schema = schema.get("items")
        if isinstance(item_schema, dict):
            for index, child in enumerate(value):
                validate_schema(child, item_schema, child_path(path, index), errors)

    if isinstance(value, str):
        if "minLength" in schema and len(value) < schema["minLength"]:
            errors.append(f"{path or '/'}: string is shorter than {schema['minLength']}")
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            errors.append(f"{path or '/'}: string is longer than {schema['maxLength']}")
        pattern = schema.get("pattern")
        if isinstance(pattern, str) and re.search(pattern, value) is None:
            errors.append(f"{path or '/'}: string does not match {pattern}")


def validate(input_path: Path, schema_path: Path, expected_mode: str) -> list[str]:
    errors: list[str] = []
    try:
        raw = input_path.read_bytes()
    except OSError as exc:
        return [f"/: cannot read input: {exc}"]
    if len(raw) > MAX_BYTES:
        errors.append(f"/: file exceeds {MAX_BYTES} bytes")
    try:
        data = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        return [f"/: invalid UTF-8 JSON: {exc}"]
    try:
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        return [f"/: cannot read published schema: {exc}"]

    validate_schema(data, schema, "", errors)
    if isinstance(data, dict) and data.get("mode") != expected_mode:
        errors.append(f"/mode: expected {expected_mode!r} for this production round")
    requests = data.get("requests") if isinstance(data, dict) else None
    if isinstance(requests, list):
        keys = [item.get("proposalKey") for item in requests if isinstance(item, dict)]
        duplicates = sorted({key for key in keys if isinstance(key, str) and keys.count(key) > 1})
        for key in duplicates:
            errors.append(f"/requests: duplicate proposalKey {key!r}")
    return errors[:MAX_ERRORS]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("input", type=Path)
    parser.add_argument(
        "--expected-mode",
        required=True,
        choices=("initial-draft", "supplement-revision"),
    )
    parser.add_argument(
        "--schema",
        type=Path,
        default=Path(__file__).resolve().parent.parent
        / "references"
        / "information-request-data.schema.json",
    )
    args = parser.parse_args()
    errors = validate(args.input, args.schema, args.expected_mode)
    if errors:
        for error in errors:
            print(error, file=sys.stderr)
        print(f"INVALID: {len(errors)} validation error(s)", file=sys.stderr)
        return 2
    print("VALID: information-request-data.json matches the published schema and round mode")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
