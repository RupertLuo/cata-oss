#!/usr/bin/env python3
"""Validate the canonical SemVer prerelease accepted by release packaging."""

from __future__ import annotations

import re
import sys


_CORE_IDENTIFIER = r"(?:0|[1-9][0-9]*)"
_PRERELEASE_IDENTIFIER = r"(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
_SEMVER_PRERELEASE = re.compile(
    rf"{_CORE_IDENTIFIER}\."
    rf"{_CORE_IDENTIFIER}\."
    rf"{_CORE_IDENTIFIER}-"
    rf"{_PRERELEASE_IDENTIFIER}(?:\.{_PRERELEASE_IDENTIFIER})*"
)


def is_canonical_semver_prerelease(value: str) -> bool:
    return _SEMVER_PRERELEASE.fullmatch(value) is not None


def main(arguments: list[str]) -> int:
    if len(arguments) != 1 or not is_canonical_semver_prerelease(arguments[0]):
        sys.stderr.write(
            "package_version must be a canonical SemVer prerelease without build metadata\n"
        )
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
