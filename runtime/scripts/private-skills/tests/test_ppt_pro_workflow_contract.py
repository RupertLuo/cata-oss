#!/usr/bin/env python3
"""
Boundary: source-only private Skill workflow regression test. It verifies PPT
Pro reference loading stays stage-gated and must not own product runtime, UI,
storage, research, or presentation authoring.
"""

from __future__ import annotations

from pathlib import Path
import unittest


REPO_ROOT = Path(__file__).resolve().parents[3]
SKILL_ROOT = REPO_ROOT / "skills" / "catalyst-ppt-pro"
CHAIN_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "generation-main-chain.md"
)
STORYBOARD_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "deck-storyboard-contract.md"
)
SCALE_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "scale-readiness-contract.md"
)
STRATEGIST_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "strategist-contract.md"
)
TYPOGRAPHY_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "typography-contract.md"
)
SKILL_PATH = REPO_ROOT / "skills" / "catalyst-ppt-pro" / "SKILL.md"
PREFERENCE_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "preference-confirmation-contract.md"
)
INTAKE_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "intake-guidance-contract.md"
)
REVISION_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "revise-existing-deck-contract.md"
)
EXECUTOR_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "presentation-engine"
    / "executor-base.md"
)
SVG_PIPELINE_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "presentation-engine"
    / "cli"
    / "svg-pipeline.md"
)
FINANCIAL_QUALITY_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "financial-quality-contract.md"
)
EVIDENCE_STATUS_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "evidence-status-contract.md"
)
CONTEXT_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "context-orchestration.md"
)
HOST_CAPABILITY_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "references"
    / "host-capability-boundary.md"
)
SPEC_LOCK_SCAFFOLD_PATH = (
    REPO_ROOT
    / "skills"
    / "catalyst-ppt-pro"
    / "assets"
    / "presentation-engine"
    / "templates"
    / "scaffolds"
    / "spec_lock.md"
)


class WorkflowContractTests(unittest.TestCase):
    def test_production_and_docs_have_no_project_inputs_compatibility_key(self) -> None:
        findings = [
            path.relative_to(SKILL_ROOT).as_posix()
            for path in sorted(SKILL_ROOT.rglob("*"))
            if path.is_file()
            and path.suffix.casefold() in {".md", ".py"}
            and "project_inputs" in path.read_text(encoding="utf-8")
        ]
        self.assertEqual([], findings)

    def test_entire_skill_contains_no_persisted_host_agent_lifecycle_protocol(self) -> None:
        text_suffixes = {
            ".json",
            ".js",
            ".md",
            ".ps1",
            ".py",
            ".sh",
            ".toml",
            ".ts",
            ".txt",
            ".yaml",
            ".yml",
        }
        forbidden = (
            "agent-work",
            "collaboration_fallback_reason",
            "command-exit",
            "controller_contract",
            "delegated-authoring",
            "dispatch-failed",
            "dispatch_failed",
            "execution_owner",
            "fork_context",
            "agent-id",
            "host agent id",
            "host receipt",
            "host_agent_id",
            "main_agent_instruction",
            "max_subagents",
            "page-subagent",
            "spawn-selected",
            "spawns subagents",
            "spawn_args",
            "subagent_policy",
            "target_agent_ids",
        )
        findings: list[str] = []
        for path in sorted(SKILL_ROOT.rglob("*")):
            if not path.is_file() or path.suffix.casefold() not in text_suffixes:
                continue
            text = path.read_text(encoding="utf-8").casefold()
            for token in forbidden:
                if token in text:
                    findings.append(
                        f"{path.relative_to(SKILL_ROOT).as_posix()}: {token}"
                    )
        self.assertEqual(
            [],
            findings,
            "PPT Pro Skill must not persist host Agent lifecycle protocol",
        )

    def test_bounded_context_uses_direct_cas_action_without_worker_state(self) -> None:
        for text in (self.skill, self.chain):
            self.assertIn("当前 Agent", text)
            self.assertIn("fingerprint", text)
            self.assertNotIn('fork_turns="none"', text)
        context_stage = (
            SKILL_ROOT / "scripts/author/workflow/stages/context.py"
        ).read_text(encoding="utf-8")
        self.assertIn('target = "complete-context-package"', context_stage)
        self.assertIn('kind="run-bounded-research"', context_stage)
        self.assertNotIn("CONTEXT_WORKER_DISPATCH", context_stage)
        self.assertNotIn("compact_context_worker", context_stage)
        self.assertNotIn('"work_mode": "delegated"', context_stage)

    @classmethod
    def setUpClass(cls) -> None:
        cls.chain = CHAIN_PATH.read_text(encoding="utf-8")
        cls.storyboard = STORYBOARD_PATH.read_text(encoding="utf-8")
        cls.scale = SCALE_PATH.read_text(encoding="utf-8")
        cls.strategist = STRATEGIST_PATH.read_text(encoding="utf-8")
        cls.typography = TYPOGRAPHY_PATH.read_text(encoding="utf-8")
        cls.skill = SKILL_PATH.read_text(encoding="utf-8")
        cls.preference = PREFERENCE_PATH.read_text(encoding="utf-8")
        cls.intake = INTAKE_PATH.read_text(encoding="utf-8")
        cls.revision = REVISION_PATH.read_text(encoding="utf-8")
        cls.executor = EXECUTOR_PATH.read_text(encoding="utf-8")
        cls.svg_pipeline = SVG_PIPELINE_PATH.read_text(encoding="utf-8")
        cls.financial_quality = FINANCIAL_QUALITY_PATH.read_text(encoding="utf-8")
        cls.evidence_status = EVIDENCE_STATUS_PATH.read_text(encoding="utf-8")
        cls.context = CONTEXT_PATH.read_text(encoding="utf-8")
        cls.host_capability = HOST_CAPABILITY_PATH.read_text(encoding="utf-8")
        cls.spec_lock_scaffold = SPEC_LOCK_SCAFFOLD_PATH.read_text(encoding="utf-8")

    def test_private_runtime_payload_is_read_only_and_root_docs_are_optional(self) -> None:
        self.assertIn("`private_skills.materialize`", self.skill)
        self.assertIn("返回目录是只读的完整生产运行载荷", self.skill)
        self.assertIn("私有运行载荷不承诺包含 `SKILL.md` 或 package manifest", self.skill)
        self.assertIn("不得用 `touch`、复制、改写或补建文件", self.skill)
        self.assertIn("运行载荷未提供时必须写“无法证明”", self.skill)

    def test_packaged_render_engine_has_qualified_smoke_contract(self) -> None:
        self.assertIn("打包内 SVG→PNG 引擎冒烟", self.skill)
        self.assertIn("尺寸正确的真实 PNG", self.skill)
        self.assertNotIn("`auto → native → html`", self.skill)
        self.assertIn("最终 PPTX", self.host_capability)
        self.assertIn("Office 渲染验收", self.host_capability)
        self.assertIn("输入哈希、视口、渲染器版本和输出哈希", self.host_capability)

    def test_candidate_diagnostics_and_closeout_release_error_contract(self) -> None:
        for contract in (self.skill, self.chain, self.executor):
            self.assertIn("candidate ID", contract)
            self.assertIn("consumability", contract)
        self.assertNotIn("repair-ready", self.chain)
        self.assertNotIn("repair-required", self.executor)
        self.assertNotIn("at most three local Hard repairs", self.executor)
        self.assertNotIn("page repair-cap terminal blocker", self.executor)
        for contract in (self.skill, self.executor):
            self.assertIn("completed-with-warnings", contract)
        self.assertIn("五类 Release Error", self.skill)
        self.assertIn("普通 finding 不生成 repair action", self.chain)
        for contract in (self.skill, self.chain):
            self.assertIn("非最终 working draft", contract)
        self.assertIn("不得读取、物化或调用其他 PPT", self.skill)
        self.assertNotIn("当前 Agent fallback 接管；顶层保持 `ready`", self.chain)

    def test_create_route_is_direct_through_four_pages_and_full_from_five(self) -> None:
        for text in (self.skill, self.chain, self.preference):
            self.assertIn("direct-create", text)
            self.assertIn("full-create", text)
            self.assertIn("1–4", text)
            self.assertIn("5", text)
        self.assertIn("workflow_route", self.preference)

    def test_create_routes_skip_preference_wait_but_keep_internal_planning(self) -> None:
        self.assertIn("不展示九组建议、不等待偏好确认", self.chain)
        self.assertIn("`direct-create` 只读取", self.chain)
        self.assertIn("analysis/planning_semantic_input.json", self.chain)
        self.assertIn("completion_schema", self.chain)
        self.assertIn("complete-planning", self.chain)
        self.assertIn("project compile-planning-contract", self.chain)
        self.assertIn("不运行完整 Strategist 或 Storyboard", self.chain)
        self.assertIn("不展示或等待 Storyboard 批准", self.chain)
        for artifact in ("deck_plan.json", "design_spec.md", "spec_lock.md"):
            self.assertIn(artifact, self.chain)
        self.assertIn("事实", self.chain)
        self.assertIn("证据", self.chain)

    def test_ppt_pro_is_exclusive_against_generic_design_skills(self) -> None:
        self.assertIn("PPT 专业 Skill 排他", self.skill)
        self.assertIn("不得读取、调用或叠加 `huashu-design`", self.skill)
        self.assertIn("用户明确点名", self.skill)

    def test_create_never_forces_three_visual_directions_or_representative_pages(self) -> None:
        for text in (self.skill, self.chain, self.strategist, self.storyboard, self.scale):
            self.assertIn("不生成三套视觉方向", text)
            self.assertIn("不要求代表样页确认", text)
        self.assertNotIn("至少三套内部候选方向", self.strategist)
        self.assertNotIn("三张代表样页确认仍是独立的视觉确认", self.storyboard)

    def test_direct_create_uses_bounded_public_research_without_specialist_detours(self) -> None:
        for text in (self.chain, self.context):
            self.assertIn("公司官网、监管披露和年报", text)
            self.assertIn("Tushare", text)
            self.assertIn("失败一次", text)
        self.assertIn("不得加载通用设计或 PPT Skill", self.context)

    def test_normal_create_path_forbids_repeated_environment_and_cli_discovery(self) -> None:
        for phrase in (
            "同一任务只允许一次原子启动",
            "禁止调用 `--help`",
            "禁止遍历 Skill 目录",
            "不得单独或重复执行 `project init`",
            "不得单独执行 `project scaffold-spec` 或 `project scaffold-lock`",
            "controller 只执行一个 `refinement-closeout` action",
        ):
            self.assertIn(phrase, self.chain)

    def test_direct_create_fast_path_forbids_exploratory_calls(self) -> None:
        for phrase in (
            "固定原子入口",
            "禁止遍历 Skill 目录",
            "禁止执行 `echo`、`true`、`printf`、`date`",
            "不读取完整 `intake-guidance-contract.md`",
            "compile-create-contract",
            "禁止再次调用两个门禁或 timing 命令",
        ):
            self.assertIn(phrase, self.chain)
        self.assertIn("新建原子入口（两条路线共用）", self.skill)

    def test_spec_lock_scaffold_uses_valid_defaults_instead_of_fill_tokens(self) -> None:
        self.assertNotIn("[fill]", self.spec_lock_scaffold)
        for row in (
            "- consumption_mode: balanced",
            "- mode: briefing",
            "- visual_style: professional-finance",
            "- body: 16",
            "- title: 36",
            "- library: tabler-outline",
            "- stroke_width: 2",
            "- P01: anchor",
        ):
            self.assertIn(row, self.spec_lock_scaffold)

    def test_authoring_uses_one_canonical_surface_and_closeout_has_one_action(self) -> None:
        for text in (self.skill, self.chain, self.executor):
            self.assertIn("analysis/renders", text)
        self.assertIn("author-page submit", self.skill)
        for text in (self.skill, self.chain):
            self.assertNotIn("author-page decide", text)
        for text in (self.skill, self.chain, self.executor):
            self.assertIn("complete-reviewed-page", text)
        self.assertNotIn("refinement-closeout --prepare-review", self.skill)
        self.assertIn("只有 `run-closeout → closeout-completed/deliver` 一条成功路径", self.chain)
        self.assertIn("主 Agent 必须打开该真实 PNG", self.skill)
        self.assertIn("Workflow 返回单页 `review-authored-page`", self.chain)
        self.assertIn("does not insert an intermediate `review-page-batch`", self.executor)

    def test_warning_evidence_does_not_conflict_with_three_tier_quality_policy(self) -> None:
        self.assertIn("Release Error", self.evidence_status)
        self.assertIn("Advisory", self.evidence_status)
        self.assertIn("`diagnostics[]`", self.evidence_status)
        self.assertNotIn("warning-passed", self.evidence_status)
        self.assertIn("其他 findings 一律 Advisory", self.evidence_status)
        self.assertNotIn("均实行零 warning", self.evidence_status)

    def test_notes_are_opt_in_for_create(self) -> None:
        for text in (self.skill, self.chain):
            self.assertIn("speaker_notes", text)
            self.assertIn("disabled", text)
            self.assertIn("requested", text)
            self.assertIn("--no-notes", text)

    def test_page_candidates_use_domain_work_items_with_serial_receipts(self) -> None:
        for text in (self.skill, self.executor):
            self.assertNotIn("GPT-5.6", text)
            self.assertNotIn("xhigh", text)
            self.assertIn("--candidate-source", text)
        self.assertIn("analysis/page-candidates/P", self.executor)
        self.assertNotIn("--collaboration-fallback-reason", self.skill)
        self.assertIn("Skill 不指定模型", self.skill)
        self.assertIn("domain page-candidate item", self.executor)
        self.assertIn("Skill never selects model", self.executor)
        self.assertIn("最多 6 个 candidate 槽位", self.chain)
        self.assertNotIn("up to six task-local candidate slots", self.executor)
        self.assertIn("receipts remain serial", self.executor)
        self.assertIn("不超过 2 页", self.skill)
        self.assertIn("3 页及以上", self.skill)
        self.assertIn("no more than two pages", self.executor)
        self.assertIn("three or more pages", self.executor)
        self.assertNotIn("on_spawn_success.argv", self.skill)
        self.assertIn("直到宿主明确返回 capacity-full，或当前可派项确实耗尽", self.skill)
        self.assertIn("不按猜测的 3/4/6 个停止", self.skill)
        self.assertIn("只传 worker 角色和该 dispatch 的 delegation message", self.skill)
        self.assertIn("不附加完整历史复制、模型、provider 或 reasoning override", self.skill)
        self.assertIn("不读取 dispatch", self.skill)
        self.assertIn("固定 delegation message", self.skill)
        self.assertIn("收到 final 后立即 consume，并只 close/release 该已完成 worker", self.skill)
        self.assertIn("`refill.new_dispatch`", self.skill)
        self.assertIn("原样返回完整 typed JSON", self.skill)
        self.assertIn("只有 `accepted=true` 才创作并开始 Candidate 计时", self.skill)
        self.assertIn("不在相邻 offer 之间执行 start、等待 acknowledgement", self.skill)
        self.assertIn("worker 第一动作执行 start", self.skill)
        self.assertIn("不得展开、抄写或重建长 argv", self.skill)
        self.assertIn("`accepted=false,idempotent=true`", self.skill)
        self.assertIn("释放并保留同一 item，在活跃 worker 完成后优先重派", self.skill)
        self.assertIn("优先 retry 之前 capacity-full 未派成的同一项", self.skill)
        self.assertNotIn('host worker unavailable before candidate-ready', self.skill)
        self.assertIn(
            "final → close/release → 原 dispatch 的短 resume → 同一 candidate respawn",
            self.skill,
        )
        self.assertIn("P01 完成后，P02 候选 ready 就立即按页序接入", self.skill)
        self.assertIn("recovery-aware `continue-main` 入口", self.skill)
        self.assertIn("不得等所有候选完成才开始验收", self.skill)
        self.assertIn("没有可执行的返回动作，且没有能继续 offer 的项", self.skill)
        self.assertIn("只有 spawn 成功才算 offer", self.skill)
        self.assertIn("再次 capacity-full 时保留原项，不重复空转重试", self.skill)
        self.assertIn("the host explicitly returns capacity-full or no unoffered item remains", self.executor)
        self.assertIn("run the short `launcher.start_command` first", self.executor)
        self.assertIn("`launcher.ready_command`", self.executor)
        self.assertIn("Pass only `work_item.dispatch_path`", self.executor)
        self.assertIn("complete final controller JSON unchanged", self.executor)
        self.assertIn("author only after accepted=true", self.executor)
        self.assertIn("主 Agent 只传 dispatch path", self.chain)
        self.assertIn("worker 原样返回最终 controller JSON", self.chain)
        self.assertIn("当前最早未完成正式页持续投影同一 recovery-aware continuation", self.chain)
        self.assertIn("不让确定性失败绕过 recovery receipt", self.chain)

    def test_domain_work_items_leave_execution_lifecycle_to_the_host(self) -> None:
        self.assertIn("`work_mode=main`", self.context)
        self.assertIn("`work_mode=delegated`", self.context)
        self.assertIn("宿主原生 `wait_agent`", self.context)
        self.assertIn("host-native allocation", self.executor)
        self.assertIn("executor identity", self.executor)
        self.assertIn("观察当前项目内的领域产物与完成命令", self.context)

    def test_delegated_work_requires_native_spawn_and_join_without_host_state(self) -> None:
        for text in (self.skill, self.context):
            self.assertIn("spawn_agent", text)
            self.assertIn("wait_agent", text)
        self.assertIn("spawn/wait/release", self.executor)
        self.assertNotIn("host-native `wait_agent`", self.executor)
        self.assertIn("容量占满", self.skill)
        self.assertIn("unsupported", self.skill)
        self.assertIn("permission denied", self.skill)
        self.assertNotIn("fallback_owner", self.skill)
        self.assertNotIn("fallback owner", self.skill.casefold())

    def test_full_create_research_parallelism_has_disjoint_packages_and_one_owner(self) -> None:
        for phrase in (
            "按实际互斥专业任务数生成 1–3 个领域 work item",
            "预算按当前 `research_plan.json` 的 canonical 问题数分档",
            "所有 critical 问题已有可追溯事实",
            "每次宿主调用最多 3 个 operation",
            "在一次定向补充后仍无事实才阻断",
            "当前 Context action 的唯一执行者是 Context 语义权威",
            "不得并行写入 `facts.json`",
            "并发请求被拒绝",
        ):
            self.assertIn(phrase, self.context)
        self.assertNotIn("普通 10 页整波目标 6 分钟", self.context)

    def test_candidate_contract_names_the_same_authoritative_checks(self) -> None:
        for text in (self.skill, self.executor):
            self.assertIn("quality-check", text)
            self.assertIn("layout-geometry-check", text)
            self.assertIn("financial-text-gate", text)
            self.assertIn("candidate-check.json", text)
        for label in ("quality", "geometry", "financial", "首正文事实密度检查"):
            self.assertIn(label, self.chain)
        self.assertIn("Do not parse SVG/XML with ad-hoc regex", self.executor)
        self.assertIn("candidate ID/path/SHA-256", self.executor)
        self.assertIn("exact failure list", self.executor)
        self.assertIn("does not rerun the same mechanical checks", self.executor)
        self.assertIn("主 Agent", self.executor)

    def test_p01_freeze_is_the_only_first_page_quality_entry(self) -> None:
        for text in (self.skill, self.chain, self.executor):
            self.assertIn("P01.precomplete-quality.json", text)
            self.assertIn("不得重复运行", text)
        self.assertNotIn("svg_quality_checker.py\" <project_path> --stage first-page", self.executor)
        self.assertIn("legacy receipt", self.svg_pipeline)
        self.assertIn("MUST NOT run this diagnostic", self.svg_pipeline)

    def test_default_closeout_does_not_scaffold_human_review_artifacts(self) -> None:
        self.assertIn(
            "默认不运行 finalize、notes、diversity、contact sheet、Office 抽样",
            self.chain,
        )
        self.assertNotIn("refinement-closeout --prepare-review", self.chain)
        self.assertNotIn("prepare-review → review-ready", self.chain)

    def test_compaction_recovery_forbids_old_skill_copies(self) -> None:
        self.assertIn("当前激活的私有 Skill 解析路径", self.chain)
        self.assertIn("禁止遍历文件系统寻找旧 Skill", self.chain)
        for text in (self.skill, self.chain):
            self.assertIn("`catalyst-ppt-pro`", text)
            self.assertIn("精确 `<skill-dir>` 与 `<project>`", text)
            self.assertIn("最后一个权威 action 及其终态", text)
            self.assertIn("交付路径和哈希", text)
            self.assertIn("已完成的旧要求不得重新列为待办", text)
            self.assertIn("只继续尚未完成的工作", text)
            self.assertIn("不另建状态文件", text)

    def test_revision_stays_local_and_uses_no_extra_page_work_items(self) -> None:
        self.assertIn("不得触发整稿重跑", self.revision)
        self.assertIn("当前 Agent 直接完成受影响页", self.revision)
        self.assertIn("不建立额外页面 candidate work item", self.revision)

    def test_create_routes_publish_only_domain_work_contracts(self) -> None:
        for contract in (self.skill, self.chain, self.executor):
            self.assertIn("work item", contract.casefold())
        for contract in (self.skill, self.chain):
            self.assertIn("3 页", contract)
        self.assertIn("three or more pages", self.executor)
        self.assertIn("不保存对应生命周期状态", self.context)
        self.assertIn("不得再次调用 `--help`", self.chain)
        self.assertIn("原稿无讲稿时不得新增", self.revision)
        self.assertIn("未修改页", self.revision)
        self.assertIn("speaker notes", self.revision)

    def test_scale_and_artifact_contracts_match_parallel_candidate_serial_integration(self) -> None:
        artifacts = (
            SKILL_ROOT / "references" / "artifact-contracts.md"
        ).read_text(encoding="utf-8")
        self.assertIn("并行候选、串行正式接入证据", self.scale)
        self.assertIn("正式接入与 receipt 链", self.scale)
        self.assertNotIn("主 Agent逐页复核", self.scale)
        self.assertNotIn("主 Agent 串行接管", artifacts)
        self.assertIn("确定性 `integrate-candidate`", artifacts)
        self.assertIn("正式采用、freeze、render、review、receipt 始终按 P01…Pn 串行", self.chain)

    def test_quality_contract_separates_release_errors_diagnostics_and_advisory(self) -> None:
        for label in ("Release Error", "Diagnostic finding", "Advisory"):
            self.assertIn(label, self.financial_quality)
        self.assertIn("不得触发整稿重跑", self.financial_quality)

    def test_executor_uses_continuous_editable_connectors(self) -> None:
        self.assertIn("one `<line>` for a straight thin relationship", self.executor)
        self.assertIn("one continuous M/L-only `<path>`", self.executor)
        self.assertIn("registered markers only at the intended route endpoints", self.executor)
        self.assertIn("native preset or one closed geometry", self.executor)
        self.assertNotIn("do not use `marker-start` / `marker-end`", self.executor)
        self.assertNotIn("arrowheads as separate filled polygons", self.executor)

    def test_storyboard_stage_removes_decorative_ai_phrasing(self) -> None:
        self.assertIn("去 AI 味", self.strategist)
        self.assertIn("门、桥", self.strategist)
        self.assertIn("真实金融术语", self.strategist)

    def test_planning_palette_uses_roles_and_deck_wide_meanings(self) -> None:
        visual = (SKILL_ROOT / "references" / "visual-design-workflow.md").read_text(
            encoding="utf-8"
        )
        self.assertIn("design.color_meanings", visual)
        # Palette intensity and hue preferences are design choices. The real
        # semantic-colour compilation/projection tests live in profile tests;
        # do not freeze a subdued palette or excluded hue family here.

    def test_executor_references_are_deferred_until_storyboard_approval(self) -> None:
        marker = "### Storyboard 明确批准后、Executor 开始前"
        self.assertIn(marker, self.chain)
        before, after = self.chain.split(marker, 1)
        for reference in (
            "references/presentation-engine/executor-base.md",
            "references/presentation-engine/shared-standards-core.md",
            "references/presentation-engine/semantic-svg.md",
            "references/financial-quality-contract.md",
        ):
            self.assertNotIn(reference, before)
            self.assertIn(reference, after)

    def test_planning_references_remain_before_storyboard_approval(self) -> None:
        strategist_marker = "### Context 通过后、Strategist 与 Storyboard 阶段"
        executor_marker = "### Storyboard 明确批准后、Executor 开始前"
        planning = self.chain.split(strategist_marker, 1)[1].split(executor_marker, 1)[0]
        for reference in (
            "references/deck-storyboard-contract.md",
            "references/strategist-contract.md",
            "references/scale-readiness-contract.md",
            "references/financial-density-contract.md",
            "references/financial-layout-grammar.md",
            "references/typography-contract.md",
            "assets/templates/finance-defaults.json",
        ):
            self.assertIn(reference, planning)

    def test_storyboard_core_message_requires_exact_plan_key_message(self) -> None:
        self.assertIn(
            "必须完整包含当前 `deck_plan.json.slides[].key_message` 原文",
            self.storyboard,
        )
        self.assertIn("不得改写成相近但不同的主张", self.storyboard)

    def test_storyboard_internal_evidence_rebinding_keeps_visible_approval(self) -> None:
        self.assertIn("不改变可见语义", self.skill)
        self.assertIn("不重新索要用户批准", self.storyboard)

    def test_smart_design_surface_is_a_content_page_baseline(self) -> None:
        self.assertIn("普通正文页的主基调", self.skill)
        self.assertIn("封面、章节过渡页和封底/结束页", self.skill)
        self.assertIn("用户任务主题及对应行业、议题或公司的配色与调性", self.skill)
        self.assertIn("同一核心色板和字体体系", self.skill)
        self.assertIn("目录页保持正文视觉体系", self.chain)
        self.assertIn("所有页面必须白底/深底", self.chain)
        self.assertIn("用户明确要求或公司品牌", self.chain)
        self.assertIn("上传模板或参考", self.chain)
        self.assertIn("行业与议题语义", self.chain)

    def test_smart_design_uses_native_structural_pages_without_image_generation(self) -> None:
        for text in (self.skill, self.chain, self.host_capability):
            self.assertIn("不调用", text)
            self.assertNotIn("`catalyst_image.imagegen`", text)
            self.assertNotIn("结构页视觉资产集", text)
        self.assertIn("原生 SVG/PPTX", self.skill)
        self.assertIn("原生 SVG/PPTX", self.chain)
        self.assertIn("用户提供或通过获准搜索取得的图片", self.chain)

    def test_page_count_defaults_to_body_pages_from_five_upward(self) -> None:
        for text in (self.skill, self.chain, self.preference, self.intake):
            self.assertIn("1–4 页按整稿总页数", text)
            self.assertIn("5 页及以上按正文页数", text)
            self.assertIn("默认另加 1 页封面和 1 页封底/结束页", text)
            self.assertIn("目录和章节过渡页仅在用户明确要求时", text)
        self.assertIn("用户说“10 页”默认按 10 页正文", self.skill)
        self.assertIn("`--slides 12`", self.skill)
        self.assertIn("不自动增加封面或封底", self.chain)

    def test_default_closeout_has_no_model_review_or_default_notes(self) -> None:
        self.assertIn("默认 Closeout 不生成 contact sheet", self.skill)
        self.assertIn("默认 `speaker_notes=disabled`", self.skill)
        self.assertIn("不生成逐步骤 receipt、模型 completion", self.chain)
        self.assertIn("独立视觉复核工具只在用户明确要求时运行", self.skill)

    def test_closeout_failure_cannot_deliver_an_unbound_pptx(self) -> None:
        self.assertNotIn("repair-closeout-failure", self.skill)
        self.assertIn("stop-closeout-quality-blocker", self.skill)
        self.assertIn("receipt-bound 可编辑 PPTX", self.skill)
        self.assertIn("非最终 working draft", self.skill)
        self.assertIn("不得用手工 DrawingML 补丁", self.skill)

    def test_scale_contract_uses_exact_content_surface_keys(self) -> None:
        for key in (
            '"logic_line"',
            '"claim"',
            '"evidence_blocks"',
            '"numeric_anchors"',
            '"so_what"',
            '"takeaway"',
            '"layout_rationale"',
            '"composition_signature"',
        ):
            self.assertIn(key, self.scale)
        self.assertIn(
            "不得改写为 `visible_evidence_blocks`、单数 `numeric_anchor` 或 `layout_reason`",
            self.scale,
        )

    def test_project_bootstrap_uses_one_atomic_command_and_valid_json_roots(self) -> None:
        command = (
            'project bootstrap-create <project-slug> '
            '--workflow-route direct-create|full-create --slides <count> --format ppt169 '
            '--dir <task-workdir> --speaker-notes disabled|requested'
        )
        for text in (self.skill, self.chain):
            self.assertIn(command, text)
        self.assertIn("不得把它拆回多条命令", self.chain)
        self.assertIn("project compile-create-contract <project>", self.chain)
        self.assertIn("禁止直接修补输出文件", self.chain)
        self.assertIn("任一步失败会清理本次新建的半成品项目", self.skill)
        self.assertIn("两条路线的第一个且唯一启动命令", self.skill)
        self.assertIn("不得调用 `project --help`、空参数 `project`", self.skill)
        self.assertNotIn(
            'python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" --doctor',
            self.skill,
        )

    def test_intake_references_keep_canonical_outputs_compiler_owned(self) -> None:
        for text in (self.skill, self.intake, self.preference):
            self.assertIn("analysis/create_contract.json", text)
            self.assertIn("编译器产物", text)
            self.assertIn("workflow", text)
        for obsolete in (
            "生成 `<project>/intake_assessment.json`",
            "写入 `presentation_spec.json`，再运行",
            "随后在 `presentation_spec.json` 写入",
            "再在 `presentation_spec.json` 显式写入",
            'python3 "<skill-dir>/scripts/validate/preference_contract_gate.py" <project>',
        ):
            self.assertNotIn(obsolete, "\n".join((self.skill, self.intake, self.preference)))

    def test_planning_timing_does_not_infer_user_wait_from_agent_timestamps(self) -> None:
        self.assertIn(
            "Context/Planning 计时由 `workflow <project> drive`",
            self.chain,
        )
        self.assertIn("confirmation_boundary_elapsed_ms", self.chain)
        self.assertIn("approval_challenge_id", self.chain)
        self.assertNotIn("Agent 自报的展示/回复时间", self.chain)
        self.assertIn("不能拆出或扣除“真实用户等待”", self.chain)
        self.assertNotIn(
            "workflow-timing <project> create planning complete",
            self.chain,
        )

    def test_authoring_and_closeout_timing_follow_authoritative_commands(self) -> None:
        for text in (self.skill, self.chain):
            self.assertIn("P01", text)
            self.assertIn("自动", text)
            self.assertIn("authoring", text)
            self.assertIn("closeout", text)
        self.assertIn("不得再手工", self.skill)
        self.assertIn("不再另行调用", self.chain)
        self.assertIn("最后一页 `complete`", self.skill)
        artifacts = (SKILL_ROOT / "references" / "artifact-contracts.md").read_text(
            encoding="utf-8"
        )
        self.assertIn("倒序", artifacts)

    def test_scale_failure_repairs_same_project_without_retiming_history(self) -> None:
        self.assertIn("页面必要性、主辅证据、容量与数字例外", self.chain)
        self.assertIn("Planning repair", self.chain)
        self.assertIn("只修语义输入", self.chain)
        self.assertIn("禁止直接修机器产物、另建项目", self.chain)
        self.assertIn("不得把已完成工作重建成新的 Strategist、Storyboard 或项目副本", self.chain)

    def test_investment_decision_mode_defaults_to_pyramid(self) -> None:
        self.assertIn(
            "投委会、董事会、融资决策或结论先行的管理层决策材料",
            self.strategist,
        )
        self.assertIn("优先锁定 `pyramid`", self.strategist)
        self.assertIn("中性状态汇报、资料查阅包或目录型材料才使用 `briefing`", self.strategist)
        self.assertIn("不得先写一个临时 mode、读取后再改成另一个 mode", self.strategist)

    def test_spec_lock_typography_uses_machine_values(self) -> None:
        for row in (
            '- font_family: Arial, "Kaiti SC", STKaiti, KaiTi',
            "- latin_family: Arial",
            "- east_asian_family: Kaiti SC",
            "- body: 16",
            "- title: 36",
        ):
            self.assertIn(row, self.typography)
        self.assertIn("禁止写 `16px`、`36 px`", self.typography)
        self.assertIn("禁止写成 `KaiTi / Arial`", self.typography)
        self.assertIn("不得写 `16px`、`36px` 或 `KaiTi / Arial`", self.strategist)

    def test_spec_lock_page_rhythm_uses_only_machine_enums(self) -> None:
        self.assertIn(
            "每页值只能是 `anchor`、`dense` 或 `breathing`",
            self.strategist,
        )
        self.assertIn("不得塞进机器枚举行", self.strategist)


if __name__ == "__main__":
    unittest.main()
