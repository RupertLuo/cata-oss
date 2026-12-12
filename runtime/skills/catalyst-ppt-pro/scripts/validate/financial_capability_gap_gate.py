#!/usr/bin/env python3
"""Validate the declared finance capability gap matrix against the recipe registry.

Boundary: deterministic standalone Skill validation. It checks aggregate counts,
family coverage, and recipe-to-family declarations only; it does not classify
private slides or judge presentation quality.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any


VALID_PRIORITIES = {"P0", "P1", "P2"}


def validate(matrix: dict[str, Any], registry: dict[str, Any]) -> dict[str, Any]:
    failures: list[str] = []
    warnings: list[str] = []
    targets = matrix.get("targets", {})
    totals = matrix.get("totals", {})
    families = matrix.get("families", [])
    recipes = registry.get("recipes", [])
    if not isinstance(families, list):
        families = []
    if not isinstance(recipes, list):
        recipes = []

    family_ids = [item.get("family") for item in families if isinstance(item, dict)]
    if len(family_ids) != len(set(family_ids)):
        failures.append("family ids must be unique")
    expected_family_count = int(targets.get("top_level_family_count", 0))
    if len(family_ids) != expected_family_count:
        failures.append(f"matrix declares {len(family_ids)} families; expected {expected_family_count}")

    registry_by_id = {item.get("recipe_id"): item for item in recipes if isinstance(item, dict)}
    declared_recipe_ids: list[str] = []
    family_results: list[dict[str, Any]] = []
    minimum_pages = int(targets.get("minimum_development_pages_per_family", 0))
    minimum_sources = int(targets.get("minimum_sources_per_family", 0))
    minimum_recipes = int(targets.get("minimum_machine_recipes_per_family", 0))
    for item in families:
        if not isinstance(item, dict):
            failures.append("every family entry must be an object")
            continue
        family = item.get("family")
        priority = item.get("priority")
        if priority not in VALID_PRIORITIES:
            failures.append(f"family '{family}' has invalid priority '{priority}'")
        page_count = int(item.get("development_pages", 0))
        source_count = int(item.get("source_count", 0))
        machine_recipes = item.get("machine_recipes", [])
        if not isinstance(machine_recipes, list):
            failures.append(f"family '{family}' machine_recipes must be a list")
            machine_recipes = []
        expected_coverage = "ready" if page_count >= minimum_pages and source_count >= minimum_sources else "source-gap"
        if item.get("coverage_status") != expected_coverage:
            failures.append(
                f"family '{family}' coverage_status is '{item.get('coverage_status')}', expected '{expected_coverage}'"
            )
        if len(machine_recipes) < minimum_recipes and item.get("machine_status") != "missing":
            failures.append(f"family '{family}' without a recipe must declare machine_status 'missing'")
        for recipe_id in machine_recipes:
            registry_item = registry_by_id.get(recipe_id)
            if registry_item is None:
                failures.append(f"family '{family}' references unregistered recipe '{recipe_id}'")
            elif registry_item.get("top_level_family") != family:
                failures.append(
                    f"recipe '{recipe_id}' belongs to '{registry_item.get('top_level_family')}', not '{family}'"
                )
            declared_recipe_ids.append(recipe_id)
        family_results.append({
            "family": family,
            "development_pages": page_count,
            "source_count": source_count,
            "machine_recipe_count": len(machine_recipes),
        })

    registered_ids = set(registry_by_id)
    declared_ids = set(declared_recipe_ids)
    if declared_ids != registered_ids:
        failures.append(
            f"matrix/registry recipe mismatch; missing={sorted(registered_ids - declared_ids)}, extra={sorted(declared_ids - registered_ids)}"
        )

    computed = {
        "gold_seed_pages": sum(int(item.get("seed_pages", 0)) for item in families),
        "development_finance_pages": sum(int(item.get("development_pages", 0)) for item in families),
        "top_level_families": len(families),
        "prototype_validated_families": sum(bool(item.get("prototype_validated")) for item in families),
        "machine_recipes": len(declared_recipe_ids),
        "families_with_machine_recipes": sum(bool(item.get("machine_recipes")) for item in families),
    }
    for key, value in computed.items():
        if int(totals.get(key, -1)) != value:
            failures.append(f"total '{key}' is {totals.get(key)}, computed {value}")

    if computed["development_finance_pages"] < int(targets.get("development_finance_pages", 0)):
        warnings.append("development corpus has not reached its page target")
    if int(totals.get("unseen_holdout_pages", 0)) < int(targets.get("unseen_holdout_pages", 0)):
        warnings.append("unseen holdout target is not complete")
    if int(totals.get("composition_component_pages", 0)) < int(targets.get("composition_component_pages", 0)):
        warnings.append("composition component target is not complete")

    return {
        "schema_version": 1,
        "status": "passed" if not failures else "failed",
        "family_results": family_results,
        "computed_totals": computed,
        "warnings": warnings,
        "failures": failures,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate finance capability gap metadata.")
    parser.add_argument("matrix", type=Path)
    parser.add_argument("--recipe-index", type=Path, required=True)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    matrix = json.loads(args.matrix.read_text(encoding="utf-8"))
    registry = json.loads(args.recipe_index.read_text(encoding="utf-8"))
    report = validate(matrix, registry)
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        print(f"Catalyst PPT financial capability gap gate: {report['status']}")
        for warning in report["warnings"]:
            print(f"WARNING: {warning}")
        for failure in report["failures"]:
            print(f"ERROR: {failure}")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
