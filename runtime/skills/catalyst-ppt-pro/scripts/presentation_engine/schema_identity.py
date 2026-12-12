"""Boundary: PPT Pro artifact-schema identity and legacy read compatibility only."""

from __future__ import annotations


PRODUCT_SCHEMA_PREFIX = "catalyst.ppt-pro"
LEGACY_SCHEMA_PREFIX = "ppt-master"


def product_schema(suffix: str) -> str:
    return f"{PRODUCT_SCHEMA_PREFIX}.{suffix}"


def legacy_schema(suffix: str) -> str:
    return f"{LEGACY_SCHEMA_PREFIX}.{suffix}"


def accepted_schemas(suffix: str) -> frozenset[str]:
    """Return the canonical writer identity plus the historical reader alias."""
    return frozenset({product_schema(suffix), legacy_schema(suffix)})


def schema_matches(value: object, suffix: str) -> bool:
    return isinstance(value, str) and value in accepted_schemas(suffix)
