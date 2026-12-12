#!/usr/bin/env python3
"""Select declared finance layout recipes and emit normalized design sources.

Boundary: deterministic standalone Skill planning adapter. It evaluates explicit
deck-plan signals against machine-readable recipe selectors and normalizes
layout metadata. It does not infer customer facts, make financial/legal/audit
judgments, generate audience copy, render slides, call models, or write Catalyst
product state.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any


def load_object(path: Path) -> dict[str, Any]:
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"top-level JSON value must be an object: {path}")
    return value


def get_path(value: dict[str, Any], dotted_path: str) -> Any:
    current: Any = value
    for part in dotted_path.split("."):
        if not isinstance(current, dict) or part not in current:
            return None
        current = current[part]
    return current


def evaluate_condition(page: dict[str, Any], condition: dict[str, Any]) -> tuple[bool, Any]:
    actual = get_path(page, condition["path"])
    operator = condition["operator"]
    expected = condition.get("value")
    if operator == "eq":
        passed = actual == expected
    elif operator == "neq":
        passed = actual != expected
    elif operator == "gte":
        passed = isinstance(actual, (int, float)) and not isinstance(actual, bool) and actual >= expected
    elif operator == "lte":
        passed = isinstance(actual, (int, float)) and not isinstance(actual, bool) and actual <= expected
    elif operator == "in":
        passed = isinstance(expected, list) and actual in expected
    elif operator == "nonempty":
        passed = isinstance(actual, (str, list, dict)) and len(actual) > 0
    elif operator == "truthy":
        passed = bool(actual)
    elif operator == "falsy":
        passed = not bool(actual)
    else:
        passed = False
    return passed, actual


def load_recipes(recipe_dir: Path) -> list[dict[str, Any]]:
    index = load_object(recipe_dir / "index.json")
    recipes: list[dict[str, Any]] = []
    for entry in index.get("recipes", []):
        recipe = load_object(recipe_dir / entry["file"])
        if recipe.get("recipe_id") != entry.get("recipe_id"):
            raise ValueError(f"recipe registry mismatch for {entry.get('file')}")
        recipes.append(recipe)
    return sorted(recipes, key=lambda item: item.get("selector", {}).get("selection_priority", 0), reverse=True)


def evaluate_recipe(page: dict[str, Any], recipe: dict[str, Any]) -> dict[str, Any]:
    selector = recipe.get("selector", {})
    all_results = []
    for condition in selector.get("all", []):
        passed, actual = evaluate_condition(page, condition)
        all_results.append({**condition, "actual": actual, "passed": passed})
    reject_results = []
    for condition in selector.get("reject", []):
        matched, actual = evaluate_condition(page, condition)
        reject_results.append({**condition, "actual": actual, "matched": matched})
    family_match = page.get("layout_family") == recipe.get("top_level_family")
    return {
        "recipe_id": recipe.get("recipe_id"),
        "family_match": family_match,
        "all_conditions": all_results,
        "reject_conditions": reject_results,
        "selected": family_match and all(item["passed"] for item in all_results) and not any(item["matched"] for item in reject_results),
    }


def resolve_instance(plan_path: Path, page: dict[str, Any], recipe_id: str) -> tuple[dict[str, Any] | None, str | None, list[str]]:
    failures: list[str] = []
    raw_path = page.get("recipe_instance_file")
    if not isinstance(raw_path, str) or not raw_path.strip():
        return None, None, ["selected recipe requires recipe_instance_file"]
    instance_path = Path(raw_path)
    if not instance_path.is_absolute():
        instance_path = (plan_path.parent / instance_path).resolve()
    if not instance_path.is_file():
        return None, str(instance_path), ["recipe instance file does not exist"]
    try:
        instance = load_object(instance_path)
    except (json.JSONDecodeError, ValueError) as exc:
        return None, str(instance_path), [f"invalid recipe instance: {exc}"]
    if instance.get("recipe_id") != recipe_id:
        failures.append(f"instance recipe_id {instance.get('recipe_id')} does not match selected recipe {recipe_id}")
    return instance, str(instance_path), failures


def design_source(page: dict[str, Any], recipe: dict[str, Any], instance: dict[str, Any], instance_path: str) -> dict[str, Any]:
    composition = recipe["composition"]
    evidence = recipe["evidence_contract"]
    return {
        "schema_version": 1,
        "slide_number": page["slide_number"],
        "role": page["role"],
        "title": page["title"],
        "key_message": page["key_message"],
        "supporting_fact_ids": page.get("supporting_fact_ids", []),
        "layout_family": recipe["top_level_family"],
        "recipe_id": recipe["recipe_id"],
        "composition_signature": recipe["diversity_signature"],
        "reading_path": composition["reading_path"],
        "silhouette": composition["silhouette"],
        "visual_center": composition["visual_center"],
        "connection_form": composition["connection_form"],
        "hero_evidence": evidence["hero_evidence"],
        "supporting_zones": evidence["supporting_zones"],
        "slots": [
            {
                "slot_id": slot["slot_id"],
                "role": slot["role"],
                "required": slot["required"],
                "capacity": slot["capacity"],
            }
            for slot in recipe["slot_contract"]
        ],
        "density_budget": recipe["density_budget"],
        "data_binding": {
            "instance_id": instance.get("instance_id"),
            "instance_file": instance_path,
            "data_path": "data",
            "source_ids": instance.get("source_ids", []),
        },
        "qa_checks": recipe["qa_checks"],
    }


def route_plan(plan_path: Path, recipe_dir: Path) -> dict[str, Any]:
    plan = load_object(plan_path)
    recipes = load_recipes(recipe_dir)
    pages = plan.get("slides")
    failures: list[str] = []
    if not isinstance(pages, list) or not pages:
        return {"schema_version": 1, "status": "failed", "pages": [], "failures": ["deck plan needs a non-empty slides array"]}

    results: list[dict[str, Any]] = []
    for index, page in enumerate(pages):
        label = f"slide {page.get('slide_number', index + 1)}" if isinstance(page, dict) else f"slide {index + 1}"
        if not isinstance(page, dict):
            failures.append(f"{label} must be an object")
            continue
        missing = [field for field in ("slide_number", "role", "title", "key_message", "layout_family", "recipe_signals") if field not in page]
        if missing:
            failures.append(f"{label} missing fields: {missing}")
            results.append({"slide_number": page.get("slide_number", index + 1), "status": "failed", "failures": [f"missing fields: {missing}"]})
            continue
        candidates = [evaluate_recipe(page, recipe) for recipe in recipes]
        selected = [item for item in candidates if item["selected"]]
        if len(selected) > 1:
            page_failures = [f"multiple recipes selected: {[item['recipe_id'] for item in selected]}"]
            failures.extend(f"{label}: {item}" for item in page_failures)
            results.append({"slide_number": page["slide_number"], "status": "failed", "candidates": candidates, "failures": page_failures})
            continue
        if not selected:
            family_candidates = [item for item in candidates if item["family_match"]]
            results.append({
                "slide_number": page["slide_number"],
                "status": "fallback" if family_candidates else "no-specialized-recipe",
                "layout_family": page["layout_family"],
                "candidates": family_candidates,
                "failures": [],
            })
            continue
        selection = selected[0]
        recipe = next(item for item in recipes if item["recipe_id"] == selection["recipe_id"])
        instance, instance_path, page_failures = resolve_instance(plan_path, page, selection["recipe_id"])
        if page_failures or instance is None or instance_path is None:
            failures.extend(f"{label}: {item}" for item in page_failures)
            results.append({"slide_number": page["slide_number"], "status": "failed", "selection": selection, "failures": page_failures})
            continue
        results.append({
            "slide_number": page["slide_number"],
            "status": "selected",
            "selection": selection,
            "design_source": design_source(page, recipe, instance, instance_path),
            "failures": [],
        })

    return {
        "schema_version": 1,
        "status": "passed" if not failures else "failed",
        "source_deck_plan": str(plan_path),
        "recipe_registry": str(recipe_dir / "index.json"),
        "page_count": len(results),
        "selected_count": sum(item.get("status") == "selected" for item in results),
        "pages": results,
        "failures": failures,
    }


def diversity_plan(report: dict[str, Any]) -> dict[str, Any]:
    pages: list[dict[str, Any]] = []
    for result in report.get("pages", []):
        design = result.get("design_source")
        if not isinstance(design, dict):
            continue
        signature = design.get("composition_signature", {})
        pages.append({
            "page": design.get("slide_number"),
            "family": design.get("layout_family"),
            "silhouette": signature.get("silhouette"),
            "reading_path": signature.get("reading_path"),
            "hero_evidence": signature.get("hero_evidence"),
            "visual_center": signature.get("visual_center"),
            "connection_form": signature.get("connection_form"),
        })
    return {"schema_version": 1, "pages": pages}


def main() -> int:
    parser = argparse.ArgumentParser(description="Select finance layout recipes for a structured deck plan.")
    parser.add_argument("deck_plan", type=Path)
    parser.add_argument("--recipes", type=Path, required=True)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--diversity-output", type=Path)
    parser.add_argument("--require-all-selected", action="store_true")
    args = parser.parse_args()

    plan_path = args.deck_plan.resolve()
    report = route_plan(plan_path, args.recipes.resolve())
    if args.require_all_selected:
        nonselected = [item for item in report["pages"] if item.get("status") != "selected"]
        if nonselected:
            report["status"] = "failed"
            report["failures"].append(f"{len(nonselected)} page(s) did not select a specialized recipe")
    payload = json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        output_path = args.output.resolve()
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(payload, encoding="utf-8")
    if args.diversity_output:
        diversity_path = args.diversity_output.resolve()
        diversity_path.parent.mkdir(parents=True, exist_ok=True)
        diversity_path.write_text(json.dumps(diversity_plan(report), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(payload, end="")
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
