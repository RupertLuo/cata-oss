"""Persist deterministic Pipeline stage and owner-handoff state."""

from __future__ import annotations

import argparse
import importlib.util
import json
import sqlite3
import sys
from pathlib import Path


_PREFLIGHT_SPEC = importlib.util.spec_from_file_location(
    "academic_pipeline_base_preflight", Path(__file__).resolve().with_name("base_preflight.py")
)
if _PREFLIGHT_SPEC is None or _PREFLIGHT_SPEC.loader is None:
    raise RuntimeError("base Preflight module is unavailable")
_PREFLIGHT_MODULE = importlib.util.module_from_spec(_PREFLIGHT_SPEC)
_PREFLIGHT_SPEC.loader.exec_module(_PREFLIGHT_MODULE)
run_base_preflight = _PREFLIGHT_MODULE.run_base_preflight
retry_font_selection = _PREFLIGHT_MODULE.retry_font_selection

_DOCUMENT_PREFLIGHT_SPEC = importlib.util.spec_from_file_location(
    "academic_pipeline_document_preflight",
    Path(__file__).resolve().with_name("document_preflight.py"),
)
if _DOCUMENT_PREFLIGHT_SPEC is None or _DOCUMENT_PREFLIGHT_SPEC.loader is None:
    raise RuntimeError("document Preflight module is unavailable")
_DOCUMENT_PREFLIGHT_MODULE = importlib.util.module_from_spec(_DOCUMENT_PREFLIGHT_SPEC)
_DOCUMENT_PREFLIGHT_SPEC.loader.exec_module(_DOCUMENT_PREFLIGHT_MODULE)
run_document_preflight = _DOCUMENT_PREFLIGHT_MODULE.run_document_preflight


def _run_document_preflight_with_font_recovery(
    state: dict, args: argparse.Namespace, workspace: Path,
) -> dict:
    preflight = state["preflight"]
    rejections = {
        row["candidate"]: row["reason"]
        for row in preflight.get("document_font_rejections", [])
    }
    failures = list(preflight.get("document_font_failures", []))
    while True:
        selection = preflight["font_selection"]
        if selection["candidate"] not in rejections:
            result = run_document_preflight(
                workspace=workspace,
                skill_root=skill_root(),
                shared_root=Path(preflight["shared_paths"]["root"]),
                host_report_value=args.word_report,
                python_value=preflight["runtime"]["python"],
                pandoc_value=args.pandoc,
                latex_engine_value=args.latex_engine,
                libreoffice_value=args.libreoffice,
                word_font_value=args.word_font,
                install_missing=args.install_missing,
                network_access=preflight.get("environment", {}).get(
                    "network_access", True,
                ),
                font_selection=selection,
            )
            if result.get("rejected_font_candidate") != selection["candidate"]:
                if failures:
                    result["previous_document_failures"] = failures
                if rejections:
                    result["font_rejections"] = [
                        {"candidate": candidate, "reason": reason}
                        for candidate, reason in rejections.items()
                    ]
                return result
            failures.append(result)
            preflight["document_font_failures"] = failures
            rejections[selection["candidate"]] = f"document Preflight: {result['detail']}"
            preflight["document_font_rejections"] = [
                {"candidate": candidate, "reason": reason}
                for candidate, reason in rejections.items()
            ]
            if preflight["font_context"]["exact"]:
                return {
                    **result,
                    "category": "replacement_required",
                    "font_selection": selection,
                    "font_rejections": preflight["document_font_rejections"],
                    "previous_document_failures": failures,
                }
        replacement = retry_font_selection(
            workspace=workspace,
            skill_root=skill_root(),
            python_value=preflight["runtime"]["python"],
            shared_root=Path(preflight["shared_paths"]["root"]),
            rejected_candidates=rejections,
            install_missing=args.install_missing,
            network_access=preflight.get("environment", {}).get("network_access", True),
        )
        if replacement.get("status") != "PASS":
            return {
                **replacement,
                "previous_document_failures": failures,
                "font_rejections": preflight["document_font_rejections"],
            }
        preflight.update({
            "font_selection": replacement["selection"],
            "font_context": replacement["font_context"],
            "chart": replacement["chart"],
        })
        (workspace / "tmp/preflight/document/word-sample.docx").unlink(missing_ok=True)
        preflight.setdefault("supply", []).extend(replacement.get("supply", []))
        for name, amount in replacement.get("costs", {}).items():
            current = preflight.setdefault("costs", {}).get(name, 0)
            preflight["costs"][name] = (
                None if current is None or amount is None else current + amount
            )
        routes = failures[-1].get("word_routes", {})
        if routes.get("production") == "harness":
            return {
                "status": "HOST_CHECK_REQUIRED",
                "detail": "rerun host Word production with the replacement font selection",
                "required_host_checks": [
                    "word_production",
                    *(["word_pagination"] if routes.get("pagination") == "harness" else []),
                ],
                "word_routes": routes,
                "font_selection": preflight["font_selection"],
                "font_rejections": preflight["document_font_rejections"],
                "previous_document_failures": failures,
            }


OWNERS = {
    "PREFLIGHT": "pipeline",
    "PLAN": "deep-research",
    "RESEARCH": "deep-research",
    "COMPOSE": "academic-paper",
    "REVIEW": "academic-paper-reviewer",
    "FORMAT": "academic-paper",
    "DELIVER": "pipeline",
}
NEXT_STAGE = {
    "PREFLIGHT": "PLAN",
    "RESEARCH": "COMPOSE",
    "COMPOSE": "REVIEW",
    "REVIEW": "FORMAT",
    "FORMAT": "DELIVER",
}
STAGE_ORDER = ("PREFLIGHT", "PLAN", "RESEARCH", "COMPOSE", "REVIEW", "FORMAT", "DELIVER")
WORKSPACE_GROUPS = ("plan", "research", "paper", "review", "output", "tmp")
NEXT_ACTION = {
    "PREFLIGHT": "invoke_preflight",
    "PLAN": "invoke_deep_research_plan",
    "AWAITING_PLAN_APPROVAL": "await_plan_approval",
    "RESEARCH": "invoke_deep_research",
    "COMPOSE": "invoke_academic_paper",
    "REVIEW": "invoke_academic_paper_reviewer",
    "FORMAT": "invoke_academic_paper_format",
    "DELIVER": "deliver_outputs",
}
CONFIRMATION_POINTS = {
    "await_research_results_confirmation": "research_results",
    "await_chapter_allocation_confirmation": "chapter_allocation",
}
STOP_STATUS = {
    "pending": "owner_pending",
    "blocked": "professional_blocked",
    "technical_failure": "technical_failure",
    "needs_user_input": "awaiting_external_input",
    "incomplete": "format_incomplete",
}
STOP_FIELDS = (
    "location",
    "reason",
    "impact",
    "attempted",
    "next_step",
    "required_input",
    "responsible_party",
    "condition",
    "resume_owner",
    "resume_action",
    "recheck",
)
COMMITMENT_FIELDS = (
    "objective",
    "research_questions",
    "scope",
    "decision_use",
    "authorization",
    "effort",
    "human_data_policy",
    "requirements",
    "evidence_standards",
    "source_strategy",
    "stopping_rules",
    "assumptions",
    "methods",
    "workstreams",
)
REVISION_BUDGETS = {
    "research_internal": ("RESEARCH", "deep-research", "research_rounds_used"),
    "paper_internal": ("COMPOSE", "academic-paper", "paper_rounds_used"),
    "external_review": ("REVIEW", "academic-paper-reviewer", "external_rounds_used"),
}
REPLAY_IGNORED_FIELDS = ("request_additional_revision_authorization", "research_batch")


def skill_root() -> Path:
    return Path(__file__).resolve().parents[1]


def child_skill(root: Path, name: str) -> Path:
    marker = f"[`{name}`]("
    _before, found, remainder = read_text(root / "SKILL.md").partition(marker)
    target, closed, _after = remainder.partition(")")
    if not found or not closed or not target:
        raise ValueError(f"Pipeline entry is missing its {name} owner link")
    return (root / target).resolve()


def resources() -> dict[str, str]:
    root = skill_root()
    paths = {
        "control_flow": root / "references/pipeline_state_machine.md",
        "orchestrator": root / "agents/pipeline_orchestrator_agent.md",
        "deep_research": child_skill(root, "deep-research"),
        "academic_paper": child_skill(root, "academic-paper"),
        "reviewer": child_skill(root, "academic-paper-reviewer"),
        "complete_example": root / "examples/complete-owner-route.md",
        "recovery_example": root / "examples/owner-recovery.md",
        "base_preflight": root / "references/base_preflight.md",
        "base_probe": root / "scripts/basic_research_probe.py",
        "base_probe_input": root / "assets/preflight/basic-research-input.json",
        "document_preflight": root / "references/document_preflight.md",
        "document_probe": root / "scripts/document_fixture_probe.py",
        "document_probe_input": root / "assets/preflight/document/fixture.md",
        "document_probe_image": root / "assets/preflight/document/fixture-chart.png",
        "document_probe_expected": root / "assets/preflight/document/expected.json",
        "document_csl": root / "assets/preflight/document/apa.csl",
        "document_bibliography": root / "assets/preflight/document/references.bib",
        "document_template": root / "assets/preflight/document/template.tex",
    }
    missing = [str(path) for path in paths.values() if not path.is_file()]
    if missing:
        raise ValueError(f"required Pipeline resources are missing: {', '.join(missing)}")
    return {name: str(path.resolve()) for name, path in paths.items()}


def read_text(path: str | Path) -> str:
    value = Path(path).read_text(encoding="utf-8")
    if not value.strip():
        raise ValueError(f"required file is empty: {path}")
    return value


def workspace_file(workspace: Path, relative: str) -> Path:
    path = (workspace / relative).resolve()
    if not path.is_relative_to(workspace) or not path.is_file() or path.stat().st_size == 0:
        raise ValueError(f"artifact must be a non-empty file inside the workspace: {relative}")
    return path


def load_plan(path: str) -> dict:
    value = json.loads(read_text(path))
    if not isinstance(value, dict):
        raise ValueError("plan must be a JSON object")
    if value.get("schema") != "research-plan/1.0":
        raise ValueError("plan schema must be research-plan/1.0")
    for field in (*COMMITMENT_FIELDS, "challenge", "planning_trace"):
        if field not in value:
            raise ValueError(f"plan is missing {field}")
    for field in ("delivery_contract", "body_units_target", "plan_sha256"):
        if field in value:
            raise ValueError(f"plan contains retired field {field}")
    if not isinstance(value["objective"], str) or not value["objective"].strip():
        raise ValueError("plan objective must be non-empty text")

    object_fields = {
        "scope": (
            "inclusions", "exclusions", "geography", "customer", "payer",
            "focal_entity", "observation_period", "as_of", "units",
        ),
        "decision_use": ("audience", "purpose"),
        "authorization": ("sources", "constraints"),
        "effort": ("level", "bounds"),
        "human_data_policy": ("new_collection", "existing_material"),
        "evidence_standards": (
            "original_reading", "independent_corroboration", "citations", "freshness",
        ),
        "source_strategy": ("families", "acquisition"),
        "stopping_rules": ("core_gaps", "non_core_gaps", "completion"),
        "assumptions": ("general", "market"),
        "challenge": ("status", "summary"),
        "planning_trace": (
            "question_candidates", "finer", "socratic_challenge", "architect_blueprint",
            "market_analysis_advice_before_confirmation",
            "market_modeling_advice_before_confirmation", "devils_advocate",
        ),
    }
    for field, required in object_fields.items():
        item = value[field]
        if not isinstance(item, dict) or not item:
            raise ValueError(f"plan {field} must be a non-empty object")
        for name in required:
            if name not in item or item[name] in (None, "", [], {}):
                raise ValueError(f"plan {field}.{name} is required")
        if field == "assumptions":
            market = item["market"]
            if not isinstance(market, dict) or market.get("applicability") != "applicable":
                raise ValueError("plan assumptions.market whole-market exclusion is not accepted")
    if value["effort"]["level"] != "monograph-scale":
        raise ValueError("plan effort.level must be monograph-scale")
    if value["human_data_policy"]["new_collection"] != "prohibited":
        raise ValueError("plan human_data_policy.new_collection must be prohibited")
    if value["evidence_standards"]["original_reading"] is not True:
        raise ValueError("plan evidence_standards.original_reading must be true")
    if value["challenge"]["status"] != "PASS":
        raise ValueError("plan challenge.status must be PASS")

    trace = value["planning_trace"]
    for field in (
        "question_candidates", "socratic_challenge",
        "market_analysis_advice_before_confirmation",
        "market_modeling_advice_before_confirmation",
    ):
        items = trace[field]
        if (
            not isinstance(items, list)
            or not items
            or any(not isinstance(item, str) or not item.strip() for item in items)
        ):
            raise ValueError(f"plan planning_trace.{field} must be a non-empty text list")
    if not isinstance(trace["architect_blueprint"], str) or not trace["architect_blueprint"].strip():
        raise ValueError("plan planning_trace.architect_blueprint must be non-empty text")
    if not isinstance(trace["finer"], dict) or any(
        not isinstance(trace["finer"].get(name), str) or not trace["finer"][name].strip()
        for name in ("feasible", "interesting", "novel", "ethical", "relevant")
    ):
        raise ValueError("plan planning_trace.finer requires all FINER reasons")
    devil = trace["devils_advocate"]
    if not isinstance(devil, dict) or any(
        not isinstance(devil.get(name), str) or not devil[name].strip()
        for name in ("finding", "repair")
    ) or devil.get("recheck") != "PASS":
        raise ValueError("plan planning_trace.devils_advocate requires finding, repair, and PASS recheck")

    for family in ("growth", "share", "price", "cost", "timing", "competition"):
        assumption = market.get(family)
        if not isinstance(assumption, dict) or any(
            not isinstance(assumption.get(name), str) or not assumption[name].strip()
            for name in ("value", "basis")
        ):
            raise ValueError(
                f"plan assumptions.market.{family} requires value and basis"
            )

    row_fields = {
        "research_questions": ("question_id", "question"),
        "requirements": ("requirement_id", "description"),
        "methods": ("method_id", "applicability", "rationale"),
        "workstreams": ("workstream_id", "owner", "completion_condition"),
    }
    ids_by_field: dict[str, set[str]] = {}
    for field, required in row_fields.items():
        rows = value[field]
        if not isinstance(rows, list) or not rows:
            raise ValueError(f"plan {field} must be a non-empty list")
        for index, row in enumerate(rows):
            if not isinstance(row, dict):
                raise ValueError(f"plan {field}[{index}] must be an object")
            for name in required:
                if not isinstance(row.get(name), str) or not row[name].strip():
                    raise ValueError(f"plan {field}[{index}].{name} must be non-empty text")
        row_ids = [row[required[0]] for row in rows]
        if len(row_ids) != len(set(row_ids)):
            raise ValueError(f"plan {field} IDs must be unique")
        ids_by_field[field] = set(row_ids)
        if field in {"research_questions", "requirements"}:
            if any(type(row.get("core")) is not bool for row in rows):
                raise ValueError(f"plan {field} rows require a boolean core field")
            if not any(row["core"] for row in rows):
                raise ValueError(f"plan requires a core {field.removesuffix('s')}")
    method_questions: set[str] = set()
    for index, method in enumerate(value["methods"]):
        if not isinstance(method.get("question_ids"), list) or not method["question_ids"]:
            raise ValueError(f"plan methods[{index}].question_ids must be a non-empty list")
        if any(
            not isinstance(item, str) or item not in ids_by_field["research_questions"]
            for item in method["question_ids"]
        ):
            raise ValueError(f"plan methods[{index}].question_ids contains an unknown ID")
        method_questions.update(method["question_ids"])
    owned_questions: set[str] = set()
    owned_requirements: set[str] = set()
    for index, workstream in enumerate(value["workstreams"]):
        for name in ("question_ids", "requirement_ids", "dependencies"):
            if not isinstance(workstream.get(name), list):
                raise ValueError(f"plan workstreams[{index}].{name} must be a list")
        if any(
            not isinstance(item, str) or item not in ids_by_field["research_questions"]
            for item in workstream["question_ids"]
        ):
            raise ValueError(f"plan workstreams[{index}].question_ids contains an unknown ID")
        if any(
            not isinstance(item, str) or item not in ids_by_field["requirements"]
            for item in workstream["requirement_ids"]
        ):
            raise ValueError(f"plan workstreams[{index}].requirement_ids contains an unknown ID")
        if any(
            not isinstance(item, str) or item not in ids_by_field["workstreams"]
            for item in workstream["dependencies"]
        ):
            raise ValueError(f"plan workstreams[{index}].dependencies contains an unknown ID")
        owned_questions.update(workstream["question_ids"])
        owned_requirements.update(workstream["requirement_ids"])
    pending_dependencies = {
        row["workstream_id"]: set(row["dependencies"]) for row in value["workstreams"]
    }
    while pending_dependencies:
        ready = {name for name, dependencies in pending_dependencies.items() if not dependencies}
        if not ready:
            raise ValueError("plan workstream dependencies must be acyclic")
        for name in ready:
            del pending_dependencies[name]
        for dependencies in pending_dependencies.values():
            dependencies.difference_update(ready)
    if not ids_by_field["research_questions"] <= method_questions & owned_questions:
        raise ValueError("every question requires a method and workstream owner")
    if not ids_by_field["requirements"] <= owned_requirements:
        raise ValueError("every requirement requires a workstream owner")
    return value


def normalized(value):
    if isinstance(value, dict):
        return {key: normalized(value[key]) for key in sorted(value)}
    if isinstance(value, list):
        rows = [normalized(item) for item in value]
        return sorted(rows, key=lambda item: json.dumps(item, ensure_ascii=False, sort_keys=True))
    return value


def commitments(plan: dict) -> dict:
    return {field: normalized(plan.get(field)) for field in COMMITMENT_FIELDS}


def new_revision_budgets() -> dict:
    return {
        name: {"used": 0, "limit": 2, "authorizations": []}
        for name in REVISION_BUDGETS
    }


def external_revision(
    external_round: int, evidence_result: str, root_owner: str, resume_stage: str,
) -> dict:
    return {
        "external_round": external_round,
        "evidence_result": evidence_result,
        "root_owner": root_owner,
        "resume_stage": resume_stage,
    }


def resolved_workspace_groups(workspace: Path) -> dict:
    return {name: str((workspace / name).resolve()) for name in WORKSPACE_GROUPS}


def snapshot(state: dict) -> dict:
    result = {k: v for k, v in state.items() if k != "plan"}
    if state["status"] == "completed":
        result["next_action"] = "complete"
    elif state.get("pending_external_revision"):
        result["next_action"] = "start_external_revision"
    elif state.get("stop"):
        result["next_action"] = state["stop"]["resume_action"]
    elif state["current_stage"] == "PREFLIGHT" and state.get("preflight"):
        if state["preflight"]["status"] != "PASS":
            result["next_action"] = {
                "HOST_CHECK_REQUIRED": "inspect_base_preflight_output",
            }.get(state["preflight"]["status"], "retry_preflight")
        elif not state.get("document_preflight"):
            result["next_action"] = "invoke_document_preflight"
        else:
            result["next_action"] = {
                "HOST_CHECK_REQUIRED": "inspect_document_preflight_output",
                "PASS": "record_preflight_ready",
            }.get(state["document_preflight"]["status"], "retry_document_preflight")
    else:
        result["next_action"] = NEXT_ACTION[state["current_stage"]]
    result["resources"] = resources()
    return result


def save(connection: sqlite3.Connection, state: dict) -> None:
    connection.execute(
        "UPDATE progress SET content=? WHERE id=1",
        (json.dumps(state, ensure_ascii=False),),
    )


def invalidate_from(state: dict, stage: str) -> None:
    affected = set(STAGE_ORDER[STAGE_ORDER.index(stage):])
    for result in state["owner_results"]:
        if result["stage"] in affected:
            result["current"] = False
    if "FORMAT" in affected:
        state["formats"] = {}


def start(workspace: Path, request_path: str) -> dict:
    request = read_text(request_path)
    root = skill_root()
    if workspace == root or workspace.is_relative_to(root) or root.is_relative_to(workspace):
        raise ValueError("keep the research workspace outside the skill installation")
    if workspace.exists() and any(workspace.iterdir()):
        raise ValueError("workspace is not empty; use status or continue for saved work")
    resources()
    workspace.mkdir(parents=True, exist_ok=True)
    workspace_groups = resolved_workspace_groups(workspace)
    for path in workspace_groups.values():
        Path(path).mkdir()
    state = {
        "request": request,
        "status": "running",
        "current_stage": "PREFLIGHT",
        "plan": None,
        "plan_version": 0,
        "approval": None,
        "approval_history": [],
        "resume_stage": None,
        "owner_results": [],
        "revision_budgets": new_revision_budgets(),
        "paper_batch": 0,
        "active_external_round": None,
        "pending_external_revision": None,
        "format_source_repair": None,
        "external_revision_starts": [],
        "formats": {},
        "stop": None,
        "preflight": None,
        "document_preflight": None,
        "workspace_groups": workspace_groups,
    }
    with sqlite3.connect(workspace / "run.sqlite3") as connection:
        connection.execute("CREATE TABLE progress (id INTEGER PRIMARY KEY CHECK(id=1), content TEXT NOT NULL)")
        connection.execute("INSERT INTO progress VALUES(1, ?)", (json.dumps(state, ensure_ascii=False),))
    return snapshot(state)


def present_plan(state: dict, args: argparse.Namespace) -> None:
    stage = state["current_stage"]
    allowed = {
        "PLAN", "AWAITING_PLAN_APPROVAL", "RESEARCH", "COMPOSE", "REVIEW", "FORMAT", "DELIVER",
    }
    if stage not in allowed:
        raise ValueError("a plan can only be recorded while its affected chain is active")
    plan = load_plan(args.plan)
    if state["plan"] == plan:
        return
    previous = state["plan"]
    materially_same = previous is not None and commitments(previous) == commitments(plan)
    if previous is not None and not args.change_summary.strip():
        raise ValueError("a changed plan needs --change-summary")
    if args.within_scope and not materially_same:
        raise ValueError("--within-scope cannot change the research commitments")
    awaiting_first_reply = stage in {"PLAN", "AWAITING_PLAN_APPROVAL"}
    if previous is not None and not awaiting_first_reply and not args.within_scope and not args.resume_stage:
        raise ValueError("a material change needs --resume-stage from the professional owner")
    resumable = ("RESEARCH", "COMPOSE", "REVIEW", "FORMAT")
    if args.resume_stage and args.resume_stage not in resumable:
        raise ValueError("--resume-stage must be RESEARCH, COMPOSE, REVIEW, or FORMAT")
    saved_resume = state.get("resume_stage") or "RESEARCH"
    if previous is None and args.resume_stage not in {None, "RESEARCH"}:
        raise ValueError("an initial plan must resume with RESEARCH after approval")
    if args.resume_stage and stage in {"PLAN", "AWAITING_PLAN_APPROVAL"}:
        if STAGE_ORDER.index(args.resume_stage) > STAGE_ORDER.index(saved_resume):
            raise ValueError("a plan revision cannot move the saved resume stage forward")
    elif args.resume_stage:
        if STAGE_ORDER.index(args.resume_stage) > STAGE_ORDER.index(stage):
            raise ValueError("--resume-stage cannot skip forward past the current stage")
    for result in state["owner_results"]:
        if result["stage"] == "PLAN":
            result["current"] = False
    state["plan"] = plan
    state["plan_version"] += 1
    state["owner_results"].append({
        "stage": "PLAN",
        "owner": "deep-research",
        "decision": "presented",
        "actual_result": plan,
        "affected_materials": [],
        "formats": {},
        "current": True,
        "stop": None,
        "change_summary": args.change_summary,
    })
    if (
        previous is not None
        and args.within_scope
        and (state.get("approval") or {}).get("decision") == "approve"
    ):
        return
    if previous is not None:
        state["pending_external_revision"] = None
        state["active_external_round"] = None
        state["format_source_repair"] = None
    resume_stage = args.resume_stage or saved_resume
    invalidate_from(state, resume_stage)
    if state["approval"] is not None:
        state["approval_history"].append(state["approval"])
    state["approval"] = None
    state["resume_stage"] = resume_stage
    state["current_stage"] = "AWAITING_PLAN_APPROVAL"
    state["status"] = "awaiting_plan_approval"
    state["stop"] = None


def record_reply(state: dict, args: argparse.Namespace) -> None:
    reply = read_text(args.reply)
    existing = state["approval"]
    candidate = {"decision": args.decision, "reply": reply, "plan_version": args.plan_version}
    given = [value is not None for value in (args.decision, args.plan_version)]
    if all(given) and existing == candidate:
        return
    confirmation = CONFIRMATION_POINTS.get((state.get("stop") or {}).get("resume_action"))
    if confirmation:
        if any(given):
            raise ValueError("a confirmation reply takes only --reply")
        state.setdefault("confirmation_replies", []).append({
            "stage": state["current_stage"],
            "confirmation": confirmation,
            "plan_version": state["plan_version"],
            "reply": reply,
        })
        state["stop"] = None
        state["status"] = "running"
        return
    if not any(given):
        replies = state.get("confirmation_replies") or []
        if not state.get("stop") and replies and replies[-1]["reply"] == reply:
            return
        raise ValueError("no user confirmation point is awaiting a reply")
    if not all(given):
        raise ValueError("a plan approval reply requires --decision and --plan-version")
    if state["current_stage"] != "AWAITING_PLAN_APPROVAL" or state["plan"] is None:
        raise ValueError("no plan is awaiting a reply")
    if args.plan_version != state["plan_version"]:
        raise ValueError("reply plan version does not match the presented plan")
    state["approval"] = candidate
    state["stop"] = None
    if args.decision == "approve":
        state["current_stage"] = state["resume_stage"] or "RESEARCH"
        state["resume_stage"] = None
        state["status"] = "running"
    else:
        state["status"] = "awaiting_plan_revision"
        state["current_stage"] = "PLAN"


def stop_details(args: argparse.Namespace) -> dict:
    missing = [field for field in STOP_FIELDS if not getattr(args, field)]
    if missing:
        raise ValueError(f"stopped owner result is missing: {', '.join(missing)}")
    return {field: getattr(args, field) for field in STOP_FIELDS}


def reported_budget(args: argparse.Namespace) -> tuple[str, int] | None:
    for name, (stage, owner, argument) in REVISION_BUDGETS.items():
        if args.stage == stage:
            if args.owner != owner:
                return None
            value = getattr(args, argument)
            if value is None:
                raise ValueError(f"{stage} owner result requires --{argument.replace('_', '-')}")
            if stage == "COMPOSE" and args.paper_batch is None:
                raise ValueError("COMPOSE owner result requires --paper-batch")
            if stage == "COMPOSE" and args.paper_batch not in {0, 1, 2}:
                raise ValueError("Paper batch must be 0, 1, or 2")
            return name, value
    return None


def record_budget_usage(state: dict, name: str, used: int) -> None:
    budget = state["revision_budgets"][name]
    if name == "external_review" and used != budget["used"]:
        raise ValueError("Reviewer must report the current started external round")
    if used < budget["used"]:
        raise ValueError(f"{name} rounds used cannot decrease")
    if name == "paper_internal" and used > 2:
        raise ValueError("Paper internal revision cycles cannot exceed two per batch")
    budget["used"] = used


def start_external_revision(state: dict, workspace: Path, args: argparse.Namespace) -> None:
    result_path = workspace_file(workspace, args.result).relative_to(workspace).as_posix()
    candidate = external_revision(
        args.external_round, result_path, args.root_owner, args.resume_stage,
    )
    starts = state.setdefault("external_revision_starts", [])
    if candidate in starts:
        return
    if any(row["external_round"] == args.external_round for row in starts):
        raise ValueError("external revision round was already started with different inputs")
    budget = state["revision_budgets"]["external_review"]
    if args.external_round not in {1, 2} or budget["used"] >= 2:
        raise ValueError("external revision cycles cannot exceed two")
    if state.get("active_external_round") is not None:
        raise ValueError("another external revision round is still active")
    if args.external_round != budget["used"] + 1:
        raise ValueError("external revision round must equal the used count plus one")
    if candidate != state.get("pending_external_revision"):
        raise ValueError("external revision start requires the saved executable review result")
    if OWNERS.get(args.resume_stage) != args.root_owner or args.resume_stage not in {"RESEARCH", "COMPOSE"}:
        raise ValueError("external revision root owner does not match its resume stage")

    budget["used"] = args.external_round
    state["active_external_round"] = args.external_round
    state["paper_batch"] = args.external_round
    state["revision_budgets"]["paper_internal"].update({"used": 0, "limit": 2})
    state["revision_budgets"]["research_internal"].update({"used": 0, "limit": 2})
    starts.append(candidate)
    state["pending_external_revision"] = None
    state["stop"] = None
    state["status"] = "running"
    state["current_stage"] = args.resume_stage


def record_owner_result(state: dict, workspace: Path, args: argparse.Namespace) -> None:
    expected_owner = OWNERS.get(args.stage)
    if expected_owner != args.owner:
        raise ValueError(f"{args.stage} belongs to {expected_owner}, not {args.owner}")
    if args.stage == "PLAN":
        raise ValueError("record plans with the plan command")
    if args.research_limit is not None and args.stage != "RESEARCH":
        raise ValueError("--research-limit is only valid for RESEARCH owner results")
    if args.research_limit is not None and args.research_limit < 0:
        raise ValueError("--research-limit cannot be negative")
    result_file = workspace_file(workspace, args.result)
    result_path = result_file.relative_to(workspace).as_posix()
    work_ended = args.work_ended
    prior = next(
        (row for row in state["owner_results"] if row.get("actual_result") == result_path),
        None,
    )
    artifacts = [workspace_file(workspace, item).relative_to(workspace).as_posix() for item in args.artifact]
    formats = {name: value for name in ("markdown", "docx", "pdf")
               if (value := getattr(args, name)) is not None}
    format_files = {
        name: workspace_file(workspace, value) for name, value in formats.items()
    }
    formats = {name: path.relative_to(workspace).as_posix() for name, path in format_files.items()}
    compose_outputs = {}
    exact_legacy_compose_replay = (
        args.stage == "COMPOSE" and work_ended and prior is not None
        and "manuscript" not in prior and "assessment" not in prior
        and not args.manuscript and not args.assessment
    )
    if args.stage == "COMPOSE" and work_ended and not exact_legacy_compose_replay:
        if not args.manuscript or not args.assessment:
            raise ValueError(
                "COMPOSE --work-ended requires --manuscript and --assessment"
            )
        compose_files = {
            name: workspace_file(workspace, value)
            for name, value in {
                "manuscript": args.manuscript, "assessment": args.assessment,
            }.items()
        }
        if len(set(compose_files.values())) != 2:
            raise ValueError("COMPOSE manuscript and assessment must be distinct files")
        compose_outputs = {
            name: path.relative_to(workspace).as_posix()
            for name, path in compose_files.items()
        }
    if args.stage == "FORMAT" and result_file in format_files.values():
        raise ValueError("FORMAT result report must be separate from every delivery file")
    if args.stage == "DELIVER" and any(
        name not in state["formats"]
        or workspace_file(workspace, state["formats"][name]) != path
        for name, path in format_files.items()
    ):
        raise ValueError("DELIVER format paths must match the accepted FORMAT paths")
    material_versions = {}
    for path in {result_path, *artifacts, *formats.values(), *compose_outputs.values()}:
        stat = (workspace / path).stat()
        material_versions[path] = {"size": stat.st_size, "modified_ns": stat.st_mtime_ns}
    professional_stop = args.decision in STOP_STATUS or args.decision == "repair"
    stop = stop_details(args) if professional_stop else None
    budget_report = reported_budget(args)
    external_budget = state["revision_budgets"]["external_review"]
    prior_budget = (prior or {}).get("revision_budget")
    effective_budget_report = budget_report or (
        (prior_budget["name"], prior_budget["used"])
        if args.stage == "FORMAT" and prior_budget else None
    )
    candidate = {
        "stage": args.stage,
        "owner": args.owner,
        "decision": args.decision,
        "actual_result": result_path,
        "affected_materials": artifacts,
        "formats": formats,
        "material_versions": material_versions,
        "current": True,
        "stop": stop,
        "revision_budget": (
            {"name": effective_budget_report[0], "used": effective_budget_report[1]}
            if effective_budget_report else None
        ),
    }
    if args.research_limit is not None:
        candidate["revision_budget"]["limit"] = args.research_limit
    if args.stage == "RESEARCH":
        candidate["research_batch"] = state["paper_batch"]
    if args.stage in {"COMPOSE", "REVIEW"}:
        candidate["work_ended"] = work_ended
    if args.stage == "COMPOSE":
        candidate["paper_batch"] = args.paper_batch
        candidate.update(compose_outputs)
    if prior is not None:
        saved = {
            name: value for name, value in prior.items()
            if name not in REPLAY_IGNORED_FIELDS
        } | {"current": True}
        replayed = {
            name: value for name, value in candidate.items()
            if name not in REPLAY_IGNORED_FIELDS
        }
        if (
            args.stage == "COMPOSE" and work_ended
            and "manuscript" not in prior and "assessment" not in prior
        ):
            if not set(compose_outputs.values()) <= set(prior["affected_materials"]):
                raise ValueError(
                    "legacy COMPOSE output labels must name retained artifacts"
                )
            legacy_candidate = {
                name: value for name, value in replayed.items()
                if name not in compose_outputs
            }
            if saved == legacy_candidate:
                prior.update(compose_outputs)
                return
        if saved == replayed:
            return
        raise ValueError("an owner result path cannot be reused for different content")
    stops = set(STOP_STATUS) - ({"incomplete"} if args.stage != "FORMAT" else set())
    valid = {"ready", *stops}
    if args.stage == "REVIEW":
        valid = {"pass", "repair", *stops}
    elif args.stage == "COMPOSE":
        valid.add("repair")
    elif args.stage == "FORMAT" and args.decision == "repair":
        valid.add("repair")
    if args.decision not in valid:
        raise ValueError(f"invalid {args.stage} owner decision: {args.decision}")
    ended_decisions = {
        "COMPOSE": {"ready", "blocked", "repair"},
        "REVIEW": {"pass", "blocked", "repair"},
    }
    if work_ended and args.decision not in ended_decisions.get(args.stage, set()):
        raise ValueError("--work-ended is only valid for completed COMPOSE or REVIEW work")
    if args.stage == "REVIEW" and args.decision in {"pass", "repair"} and not work_ended:
        raise ValueError("completed REVIEW synthesis requires --work-ended")
    if args.stage == "COMPOSE" and args.decision == "ready" and not work_ended:
        raise ValueError("completed COMPOSE handoff requires --work-ended")
    stopped = professional_stop and not work_ended
    resume_stage = args.resume_stage or args.stage
    format_repair = args.stage == "FORMAT" and args.decision == "repair"
    if state.get("pending_external_revision"):
        raise ValueError("start the saved external revision before recording new owner work")
    if args.stage != state["current_stage"]:
        raise ValueError(f"expected result for {state['current_stage']}, got {args.stage}")
    replies = state.get("confirmation_replies") or []
    if args.stage == "RESEARCH" and args.decision == "ready" and not any(
        row["confirmation"] == "research_results" and row["plan_version"] == state["plan_version"]
        for row in replies
    ):
        raise ValueError(
            "research results confirmation has no user reply for the current plan version; "
            "stop with resume action await_research_results_confirmation"
        )
    if args.stage == "COMPOSE" and work_ended:
        latest_research = max(
            (index for index, row in enumerate(replies) if row["confirmation"] == "research_results"),
            default=None,
        )
        if latest_research is None or not any(
            row["confirmation"] == "chapter_allocation" for row in replies[latest_research + 1:]
        ):
            raise ValueError(
                "chapter allocation confirmation has no user reply after the latest research "
                "results confirmation; stop with resume action await_chapter_allocation_confirmation"
            )
    if args.stage == "REVIEW":
        approval = state.get("approval") or {}
        review_boundary = (
            max(
                index
                for index, row in enumerate(state["owner_results"])
                if row["stage"] == "PLAN"
            )
            if approval.get("plan_version") == state.get("plan_version")
            else -1
        )
        completed_current_review = any(
            index > review_boundary
            and row["stage"] == "REVIEW"
            and row.get("work_ended")
            for index, row in enumerate(state["owner_results"])
        )
        if args.external_rounds_used == 0 and completed_current_review:
            raise ValueError("initial review was already completed; start a numbered external revision")
        if (
            args.external_rounds_used
            and completed_current_review
            and state.get("active_external_round") != args.external_rounds_used
        ):
            raise ValueError("REVIEW result does not belong to the active external round")
    if args.stage == "COMPOSE" and args.paper_batch != state["paper_batch"]:
        raise ValueError("COMPOSE owner result must report the current Paper batch")
    source_repair = state.get("format_source_repair") if args.stage == "COMPOSE" else None
    if source_repair:
        if args.decision in {"repair", "blocked"} or resume_stage != "COMPOSE":
            raise ValueError(
                "Formatting source repair accepts only COMPOSE ready --work-ended "
                "or a pending, technical_failure or needs_user_input stop"
            )
        if args.paper_rounds_used != source_repair["paper_rounds_used"]:
            raise ValueError("Formatting source repair keeps the Paper rounds used unchanged")
    if args.stage == "PREFLIGHT" and (
        (state.get("preflight") or {}).get("status") != "PASS"
        or (state.get("document_preflight") or {}).get("status") != "PASS"
    ):
        raise ValueError("base and fixed document Preflight must pass before PLAN")
    if args.stage == "PREFLIGHT" and result_path != "tmp/preflight/document-preflight.json":
        raise ValueError("PREFLIGHT ready requires the fixed document-preflight.json result")
    repair_routes = {
        "COMPOSE": {("RESEARCH", "deep-research")},
        "REVIEW": {("RESEARCH", "deep-research"), ("COMPOSE", "academic-paper")},
        "FORMAT": {("COMPOSE", "academic-paper")},
    }
    if args.decision == "repair" and (
        resume_stage, args.resume_owner
    ) not in repair_routes.get(args.stage, set()):
        if args.stage == "REVIEW":
            raise ValueError("REVIEW repair must return to Deep Research or Academic Paper")
        if format_repair:
            raise ValueError("FORMAT repair must return to Academic Paper at COMPOSE")
        raise ValueError("COMPOSE repair must return to Deep Research")
    if format_repair and args.resume_action != "repair_source_for_format":
        raise ValueError("FORMAT repair must resume with repair_source_for_format")
    if professional_stop and (
        resume_stage not in OWNERS
        or resume_stage == "PLAN"
        or OWNERS[resume_stage] != args.resume_owner
        or STAGE_ORDER.index(resume_stage) > STAGE_ORDER.index(args.stage)
    ):
        raise ValueError("resume stage must be the same or an earlier stage owned by --resume-owner")
    if args.stage == "FORMAT" and args.decision == "ready" and set(formats) != {"markdown", "docx", "pdf"}:
        raise ValueError("FORMAT ready requires actual Markdown, DOCX, and PDF files")
    if args.stage == "FORMAT" and args.decision == "ready":
        suffixes = {"markdown": {".md", ".markdown"}, "docx": {".docx"}, "pdf": {".pdf"}}
        wrong_type = any(
            Path(path).suffix.lower() not in suffixes[name]
            for name, path in formats.items()
        )
        if len(set(formats.values())) != 3 or wrong_type:
            raise ValueError("FORMAT ready requires three distinct files with Markdown, DOCX, and PDF extensions")
    if args.stage == "DELIVER" and args.decision == "ready":
        current = {(row["stage"], row["decision"]) for row in state["owner_results"] if row["current"]}
        professional_end = any(
            row["current"] and row["stage"] == "REVIEW" and row.get("work_ended")
            for row in state["owner_results"]
        )
        if not professional_end or ("FORMAT", "ready") not in current or set(state["formats"]) != {"markdown", "docx", "pdf"}:
            raise ValueError("delivery requires a current professional end basis and all three actual formats")
        for path in state["formats"].values():
            workspace_file(workspace, path)
    if budget_report:
        record_budget_usage(state, *budget_report)
    if args.research_limit is not None:
        state["revision_budgets"]["research_internal"]["limit"] = args.research_limit
    review_ends_professional_work = (
        args.stage == "REVIEW"
        and work_ended
        and (args.decision in {"pass", "blocked"} or external_budget["used"] >= 2)
    )
    if source_repair:
        if not stopped:
            for row in state["owner_results"]:
                if row["stage"] == "COMPOSE":
                    row["current"] = False
    elif not format_repair:
        invalidate_from(
            state,
            "REVIEW"
            if review_ends_professional_work else (
                resume_stage
                if stopped or (
                    args.stage == "REVIEW" and work_ended and args.decision == "repair"
                )
                else args.stage
            ),
        )
    state["owner_results"].append(candidate)
    if format_repair:
        invalidate_from(state, "FORMAT")
        state["format_source_repair"] = {
            "paper_batch": state["paper_batch"],
            "paper_rounds_used": state["revision_budgets"]["paper_internal"]["used"],
            "result": result_path,
        }
    if formats:
        state["formats"].update(formats)
    state["stop"] = stop if stopped else None
    if stopped:
        state["status"] = (
            "professional_repair"
            if args.decision == "repair"
            else STOP_STATUS[args.decision]
        )
        state["current_stage"] = resume_stage
        return
    if args.stage == "REVIEW" and work_ended:
        state["active_external_round"] = None
        if review_ends_professional_work:
            state["pending_external_revision"] = None
            state["stop"] = None
            state["status"] = "running"
            state["current_stage"] = "FORMAT"
            return
        if args.decision == "repair":
            state["pending_external_revision"] = external_revision(
                external_budget["used"] + 1, result_path, args.resume_owner, resume_stage,
            )
            state["stop"] = stop
            state["status"] = "professional_repair"
            state["current_stage"] = resume_stage
            return
    if source_repair:
        state["format_source_repair"] = None
        state["status"] = "running"
        state["current_stage"] = "FORMAT"
        return
    state["status"] = "completed" if args.stage == "DELIVER" else "running"
    if args.stage != "DELIVER":
        state["current_stage"] = NEXT_STAGE[args.stage]


def execute(args: argparse.Namespace) -> tuple[int, dict]:
    workspace = Path(args.workspace_root).resolve()
    if args.command == "start":
        return 0, start(workspace, args.request)
    database = workspace / "run.sqlite3"
    if not database.is_file():
        raise ValueError("no saved task; start with a research request")
    connection = sqlite3.connect(database.as_uri() + "?mode=rw", uri=True)
    try:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute("SELECT content FROM progress WHERE id=1").fetchone()
        if row is None:
            raise ValueError("saved progress is missing")
        state = json.loads(row[0])
        state["workspace_groups"] = resolved_workspace_groups(workspace)
        if args.command == "plan":
            present_plan(state, args)
        elif args.command == "preflight":
            if state["current_stage"] != "PREFLIGHT":
                raise ValueError("base preflight only runs at PREFLIGHT")
            state["document_preflight"] = None
            result = run_base_preflight(
                workspace=workspace,
                skill_root=skill_root(),
                python_value=args.python,
                font_value=args.font,
                font_bold_value=args.font_bold,
                shared_root_value=args.shared_root,
                host_report_value=args.host_report,
                install_missing=args.install_missing,
                network_access=not args.offline,
            )
            state["preflight"] = result
            output = workspace / "tmp" / "preflight" / "base-preflight.json"
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            if result["status"] == "FAIL":
                category = result["category"]
                state["status"] = (
                    "awaiting_external_input"
                    if category in {"permission", "credential"}
                    else "technical_failure"
                )
                state["stop"] = {
                    "location": "PREFLIGHT:base-capabilities",
                    "reason": result["detail"],
                    "impact": "PLAN cannot begin until the required base capability passes.",
                    "attempted": "Ran the fixed base capability check and retained its ordinary result.",
                    "next_step": result.get("continuation", "repair the reported capability and rerun preflight"),
                    "required_input": "The reported capability, access, or installation authority.",
                    "responsible_party": "pipeline or the named host capability provider",
                    "condition": "The reported capability is callable and the fixed check passes.",
                    "resume_owner": "pipeline",
                    "resume_action": "retry_preflight",
                    "recheck": "Rerun the affected fixed base check before document Preflight.",
                }
            else:
                state["status"] = "running"
                state["stop"] = None
        elif args.command == "document-preflight":
            if state["current_stage"] != "PREFLIGHT" or (state.get("preflight") or {}).get("status") != "PASS":
                raise ValueError("document Preflight requires a base PASS at PREFLIGHT")
            result = _run_document_preflight_with_font_recovery(state, args, workspace)
            state["document_preflight"] = result
            base_output = workspace / "tmp/preflight/base-preflight.json"
            base_output.write_text(
                json.dumps(state["preflight"], ensure_ascii=False, indent=2) + "\n",
                encoding="utf-8",
            )
            output = workspace / "tmp/preflight/document-preflight.json"
            output.parent.mkdir(parents=True, exist_ok=True)
            output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            if result["status"] == "FAIL":
                category = result["category"]
                state["status"] = (
                    "awaiting_external_input"
                    if category in {"permission", "credential", "replacement_required"}
                    else "technical_failure"
                )
                state["stop"] = {
                    "location": "PREFLIGHT:document-capabilities",
                    "reason": result["detail"],
                    "impact": "PLAN cannot begin until every required document capability passes.",
                    "attempted": "Ran the affected fixed document checks and retained their outputs.",
                    "next_step": result.get("continuation", "repair the reported capability and rerun document Preflight"),
                    "required_input": "The reported document capability, access, or installation authority.",
                    "responsible_party": "pipeline or the named host capability provider",
                    "condition": "The reported capability is callable and its fixed check passes.",
                    "resume_owner": "pipeline",
                    "resume_action": "retry_document_preflight",
                    "recheck": "Rerun only the affected fixed document capability, then retain the combined result.",
                }
            else:
                state["status"] = "running"
                state["stop"] = None
        elif args.command == "reply":
            record_reply(state, args)
        elif args.command == "owner-result":
            record_owner_result(state, workspace, args)
        elif args.command == "start-external-revision":
            start_external_revision(state, workspace, args)
        elif args.command == "continue":
            connection.commit()
            return (0 if state["status"] in {"running", "completed"} else 2), snapshot(state)
        if args.command != "status":
            save(connection, state)
        connection.commit()
        failed_preflight = args.command in {"preflight", "document-preflight"} and result["status"] == "FAIL"
        return (2 if failed_preflight else 0), snapshot(state)
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name in (
        "start", "preflight", "document-preflight", "plan", "reply", "owner-result",
        "start-external-revision", "status", "continue",
    ):
        command = commands.add_parser(name)
        command.add_argument("--workspace-root", required=True)
        if name == "start":
            command.add_argument("--request", required=True)
        elif name == "preflight":
            command.add_argument("--python")
            command.add_argument("--font")
            command.add_argument("--font-bold")
            command.add_argument("--shared-root")
            command.add_argument("--host-report")
            command.add_argument("--install-missing", action="store_true")
            command.add_argument("--offline", action="store_true")
        elif name == "document-preflight":
            command.add_argument("--word-report")
            command.add_argument("--word-font")
            command.add_argument("--pandoc")
            command.add_argument("--latex-engine")
            command.add_argument("--libreoffice")
            command.add_argument("--install-missing", action="store_true")
        elif name == "plan":
            command.add_argument("--plan", required=True)
            command.add_argument("--within-scope", action="store_true")
            command.add_argument("--change-summary", default="")
            command.add_argument("--resume-stage")
        elif name == "reply":
            command.add_argument("--decision", choices=("approve", "reject"))
            command.add_argument("--reply", required=True)
            command.add_argument("--plan-version", type=int)
        elif name == "owner-result":
            command.add_argument("--stage", required=True)
            command.add_argument("--owner", required=True)
            command.add_argument("--decision", required=True)
            command.add_argument("--result", required=True)
            command.add_argument("--artifact", action="append", default=[])
            command.add_argument("--manuscript")
            command.add_argument("--assessment")
            command.add_argument("--resume-stage")
            command.add_argument("--research-rounds-used", type=int)
            command.add_argument("--research-limit", type=int)
            command.add_argument("--paper-rounds-used", type=int)
            command.add_argument("--paper-batch", type=int)
            command.add_argument("--external-rounds-used", type=int)
            command.add_argument("--work-ended", action="store_true")
            for format_name in ("markdown", "docx", "pdf"):
                command.add_argument(f"--{format_name}")
            for field in STOP_FIELDS:
                command.add_argument(f"--{field.replace('_', '-')}")
        elif name == "start-external-revision":
            command.add_argument("--external-round", required=True, type=int)
            command.add_argument("--result", required=True)
            command.add_argument("--root-owner", required=True)
            command.add_argument("--resume-stage", required=True)
    args = parser.parse_args(argv)
    try:
        code, result = execute(args)
    except (OSError, ValueError, json.JSONDecodeError, sqlite3.Error) as exc:
        code, result = 2, {
            "status": "action_failed",
            "command": args.command,
            "error_type": type(exc).__name__,
            "detail": str(exc),
            "next_action": "inspect_failure",
        }
    sys.stdout.buffer.write((json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8"))
    return code


if __name__ == "__main__":
    raise SystemExit(main())
