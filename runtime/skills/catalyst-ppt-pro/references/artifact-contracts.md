<!-- Boundary: Standalone Skill runtime reference; defines finance-presentation artifacts and gates, not UI forms, persistence, server behavior, or model routing. -->

# 金融 PPT 任务产物契约

所有 JSON 使用 UTF-8、稳定 ID 和 ISO 8601 日期。未知值使用 `null` 并解释原因，不用占位数字、伪造来源或未经说明的估算。

`presentation_spec.json` 新增两个顶层字段：`workflow_route` 只能是 `direct-create|full-create`；`speaker_notes` 只能是 `disabled|requested`，默认 `disabled`。只有 `full-create` 的用户确认区是必需项；`direct-create` 的门禁报告必须明确确认不适用，不得伪造用户确认。

## `intake_assessment.json`

它是无前端对话引导和前端附件入口共用的初步材料审查，不是正式研究产物。完整规则见 [intake-guidance-contract.md](intake-guidance-contract.md)。至少包含 `interaction_mode`, `prepared_at`, `user_request`, `material_inventory`, `preliminary_context`, 九组 `recommendations`, `recommendation_rationales`, `blocking_questions`, `guidance` 和 `status`。

`chat-fallback` 必须先通过 `intake_guidance_gate.py`，再请求一次用户确认。用户确认后的 `presentation_spec.json.intake.assessment_sha256` 绑定当前 Intake 输入；附件或任务目标变化后必须重新建立 Intake，不能继续使用旧推荐。

原生模板能力门禁失败后的 `style-only` 例外批准写入
`analysis/template_style_fallback_approval.json`。该凭证必须绑定当前
`presentation_spec.json`、失败证据文件哈希、用户新回合与批准 fingerprint，并记录
切换前后的模板策略。它是批准证据，不是第二个策略状态源；有效策略仍只读取
`presentation_spec.json.template_adherence`，且编译器必须同步重绑 Intake、门禁报告和
`create_contract_receipt.json`。

## `presentation_spec.json`

它是用户偏好和任务目标进入 Skill 后的单一规格。完整交互规则见 [preference-confirmation-contract.md](preference-confirmation-contract.md)。正常新建的 `template_adherence` 由 task manifest 编译：有模板为 `brand-recompose`，无模板为 `not-applicable`；模型不拥有该字段。用户确认区必须包含：

- `scenario`, `core_request`；
- `material_policy.transformation_scope` 和 `material_policy.external_research`；
- `length`：`fixed`、`range` 或 `adaptive` 及相应页数值；
- `consumption_mode`：`readable`, `spoken` 或 `balanced`；
- `information_density`；
- `template_adherence`；
- `visual_style`；
- `image_policy`；
- `confirmation`：`status`, `source`, `confirmed_by`, `confirmed_at`, `confirmed_fields`。
- `intake.assessment_sha256`：`chat-fallback` 时必填，必须绑定当前已通过的 `intake_assessment.json`。

后台推导区 `strategist_derivations` 可以包含 `purpose`, `audience`, `expected_action`, `use_context`, `narrative`, `language`, `aspect_ratio`, `output_formats`, `template`, `brand_assets`, `font_constraints`, `currency`, `display_unit`, `accounting_standard`, `as_of_date`, `confidentiality`, `watermark`, `source_display_policy`, `must_cover`, `must_exclude` 和具体研究边界。每项重要推导应能回到材料、用户选择或 `assumptions`。

`assumptions` 每项含 `id`, `statement`, `reversible`, `basis`；`open_decisions` 每项含 `id`, `question`, `blocking`, `impact`。存在阻断性未决项时不得进入页面生成。修改九组用户确认字段后，旧偏好门禁报告立即失效。

## `context_assessment.json`

记录偏好门禁通过后的材料充分性审计。至少包含：

- `material_inventory`：材料路径/引用、来源类型、期间、可读状态和可支持主题；
- `required_topics`：`topic_id`, `topic`, `criticality`；
- `gaps`：`gap_id`, `topic_id`, `gap_type`, `criticality`, `status`, `source_scope`, `objective`；
- `status`：`open`, `resolved` 或 `accepted-limitation`；
- `source_scope`：`provided-materials`, `public-research` 或 `private-required`。

开放缺口必须属于一个已声明的必需主题。关键缺口不得通过改成支持性缺口或接受限制来绕过。

## `research_plan.json`

仅当存在开放缺口时生成。每个开放缺口必须且只能对应一个 `question`，包含 `question_id`, `gap_id`, `question`, `completion_criteria`, `requested_outputs`，以及必要的主体、地域、期间和截止日期。没有开放缺口时不得保留旧研究计划。

## `analysis/context-orchestration/context_route_plan.json`

由 `scripts/plan/select_context_route.py` 生成，包含：

- `route`：`direct-transform`、`bounded-research` 或 `research-build`；
- `selected_tasks`：`task_id`, `skill_id`, `required_capability`, `gap_ids`, `question_ids`, `source_scopes`；
- `source_fingerprints`：当前偏好、材料审计、研究计划和路由目录的 SHA-256；
- `unresolved_gaps`, `failures`, `status`。

同一专业 Skill 的多个问题合并成一个任务。该文件只证明确定性选择结果，不证明 Runtime 已实际加载成员。

## `analysis/context-orchestration/dispatches/research-XX.dispatch.json`

仅在 `research-build` 路线由 `project compile-context-plan` 生成，至多两个领域 work item。每个 payload 只包含 `work_mode`、`work_instruction`、互斥的 `tasks`、各任务的完整问题、允许来源范围、预建的固定 `member-work/CTX-XX/` 输出根、`research.md|facts.json|sources.json` 三项 required outputs 与停止条件。`work_mode=delegated` 要求主 Agent 先尝试宿主原生 `spawn_agent`；只有原生调用明确返回 unsupported 或 permission denied 后才可由当前 Agent 接管，容量占满不构成串行降级理由。Skill 不生成、保存或要求任何宿主执行者身份、派生参数、等待/取消状态、槽位或宿主完成回执。全部 work item 中每个 `task_id` 只出现一次；Agent 不得手写、重分组或改写 payload。

## `analysis/context-orchestration/member-receipts/<task_id>.json`

每个研究任务完成后生成一个收据，至少包含：

- `task_id`, `skill_id`, `required_capability`, `status`, `completed_at`；
- 当前 `context_route_plan.json` 的 `route_plan_sha256`；
- `resolved_gap_ids`, `unresolved_gap_ids`；
- `outputs`：项目内相对路径和 SHA-256。

只有 `completed` 且解决全部分配缺口的收据才能通过门禁。`partial` 或 `blocked` 必须先补足、取得用户材料/权限，或重新审计为非关键且明确接受的限制。

## `coverage_report.json`

记录材料能否支持目标。至少包含：

- `route`：`direct-transform`、`bounded-research` 或 `research-build`；
- `required_topics`：`topic`, `status`, `supporting_fact_ids`, `gap`, `resolution`；
- `contradictions`, `stale_items`, `accepted_limitations`, `blocking_gaps`；
- `gate_status`：`pass` 或 `fail`。

存在未解决的关键缺口、阻断性矛盾或未授权的事实补全时，不能进入页面生成。

## `facts.json`

每项包含：

- `id`, `claim`, `value`, `unit`, `currency`, `period`, `as_of_date`；
- `source_id`, `source_locator`, `retrieved_at`；
- `fact_type`：`provided`, `researched`, `derived`；
- `confidence`：`high`, `medium`, `low`；
- `status`：`verified`, `qualified`, `unverified`, `conflicted`；
- `derivation`：派生事实的公式、输入 fact ID、符号约定和舍入规则。

成品中的关键结论只能使用 `verified` 或清楚展示限制的 `qualified` 事实。

## `evidence_map.json`

每个来源包含 `source_id`, `title`, `publisher`, `url_or_file`, `published_at`, `data_period`, `retrieved_at`, `source_type`, `authority_level`。每条映射包含 `fact_id`, `source_id`, `locator`, `excerpt_or_summary`, `supports`。

定位必须能回到原文，如 PDF 页码、PPT 页码、工作表/单元格、文档段落、公告章节或网页锚点。

## `financial_model_map.json`

只在存在财务模型、估值或大量派生数字时生成。完整字段、运算、容差与命令见 [financial-model-contract.md](financial-model-contract.md)。记录：

- 展示口径、币种、单位、会计期间和汇率；
- 每张表/图的输入范围、公式、汇总关系和舍入规则；
- 收入、利润、现金流、净债务、股本价值、估值倍数等关键桥接关系；
- DCF逐期折现、终值、EV→Equity、每股价值和敏感性矩阵行列绑定；
- 仅在材料提供完整投入、回收和时点时记录MOIC/IRR现金流链；无资料时不得建立占位回报模型；
- 模型源位置和刷新时间；
- 每个校验项的期望值、实际值、容差和状态。

每个输入必须绑定 `facts.json` 中的精确值路径和 `evidence_map.json` 中的事实—来源映射。每个检查必须由 `financial_model_gate.py` 输出公式、输入、复算值、展示期望值、实际值、容差、状态和源文件哈希；旧报告不得跨输入变化复用。存在 `chart_bindings` 时，还必须按 [comparable-chart-binding-contract.md](comparable-chart-binding-contract.md) 提供 `chart_manifest_path`，将实际绘图数据清单纳入勾稽与新鲜度哈希。

## `deck_plan.json`

包含 `narrative`, `slide_count`, `sections`, `slides`。模型不填写正式 `analysis/planning_contract.json`，而是把满足 workflow `completion_schema` 的最小语义对象提交给 `complete-planning`。该对象保留结论型 `title`、模型选择的证据层级与 fact ID、`visual_or_data_plan`、内容表面、页面节奏和 takeaway；不包含 schema/version、页码/页数绑定、canonical keys、`supporting_fact_ids`、prototype/layout 机械映射、hash 或 timestamp。控制器先把原始提交保存为 `analysis/planning_semantic_input.json`，再由同一字段事实源生成只读的正式 `analysis/planning_contract.json` 和下列 machine shape；编译器不选择标题、事实、信息层级、构图、配色判断或视觉中心。编译后的每页至少包含：

- `slide_number`, `role`, `title`, `key_message`；
- `page_necessity`、`primary_evidence`（`carrier`, `fact_ids`）和 `supporting_evidence`（`region`, `fact_ids`）；
- `supporting_fact_ids`, `content_blocks`；
- `financial_visual_type`, `data_binding`, `source_display`；
- `layout_prototype`, `density_target`, `speaker_note_points`；
- `visual_or_data_plan`, `transition_to_next`。

每页只有一个主结论。标题优先写结论，不用“市场分析”“财务情况”等空标题替代观点。

普通内容页默认必须有一个主证据载体和至少两个辅助证据区；明确的 `light` / `presentation-light` 项目可降为一个辅助区。结构页豁免范围和模板复用要求见 [scale-readiness-contract.md](scale-readiness-contract.md)。
顶层 `source_fingerprints.context_package_report` 必须绑定当前已通过的 `analysis/context_package_report.json`。除逐页证据区外，deck 级唯一事实数量、证据落点总量和单事实跨页复用也必须通过 scale readiness。

## `analysis/strategist_decision.json`

记录唯一设计依据、章节节奏、页面逻辑、视觉语言、模板模式与逐页 prototype mapping，并绑定当前规格、Context 包、事实、证据和页纲哈希。两条路线都只记录一套已选设计方向，不执行三方向比较。用户要求 strict 或 brand-recompose 模板时，`template_mode` 必须为 `structured`。

## `deck_storyboard.md`

仅 `full-create` 在 Executor 之前生成用户可读逐页内容方案。它是 `deck_plan.json` 的人类可读投影，不是新的机器规划源。完整格式见 [deck-storyboard-contract.md](deck-storyboard-contract.md)。

Full 路线必须先通过 `deck_storyboard_gate.py --draft-only` 和 `scale_readiness_gate.py --storyboard-draft-only`，再把完整 Markdown 正文直接展示；Direct 路线不生成或展示该文件。

## `analysis/storyboard_approval.json` 与 `storyboard_approval_report.json`

用户在当前对话明确确认逐页内容方案后，Agent 只向 `complete-storyboard-approval` 提交用户回复、展示时间和回复时间；确定性代码写入批准凭证。凭证至少包含 `schema=catalyst.deck-storyboard-approval.v2`、`status=approved`、`approved_by=user`、带时区的 `approved_at`、`approval_source=conversation`、用户确认原文、`user_response_scope=current-storyboard`、`user_response_received_at`、完整页码列表、当前 `deck_storyboard.md` 的 SHA-256 和绑定 Planning semantic input/可见页投影的 `approval_fingerprint`。`conversation_presentation` 必须记录 `format=markdown`、实际展示版本哈希和 `presented_at`。用户回复时间必须晚于本版 Storyboard 展示时间；九偏好确认或任何更早回复不能复用。Planning semantic input 或可见 Storyboard 变化立即使批准失效；模型不得手写 schema、页码、hash、fingerprint 或报告。

`scripts/validate/deck_storyboard_gate.py` 生成带 `source_fingerprints` 的批准报告。Storyboard 或 Planning semantic input 变化后旧批准立即失效；不得由 Agent 推断批准或用旧对话确认覆盖新版本。

## `analysis/revision_manifest.json` 与 `revision_manifest_report.json`

仅用于 `mode=reviseExisting`。manifest 是局部修改的唯一执行合同，记录原稿路径与 SHA-256、原稿页数、目标页、插入位置/克隆源、相邻/依赖页、不可变页、精确合法 text surface、显式参考视觉页、每项页面目的/修改要求/证据/验收点、内部执行路线和全局验收检查。`revision-workflow bootstrap` 调用机械 scaffold，已有 workflow 时按 source/hash 恢复而不覆盖；它不选择目标页、路线或专业结论。manifest 取代重复的 revision scope、完整 Storyboard 与页级修改计划；用户要求清楚时不新增审批文件。验证门禁只拒绝不安全或不完整的执行合同，不新增审美计数门禁。

## `analysis/revision_workflow_state.json` 与 `revision_delta.json`

`revision_workflow_state.json` 是修改链唯一控制状态，记录 revision、phase、source/hash、由当前 Manifest 派生的目标页和唯一 next action。Manifest completion 只接收 `source_edits`、`insertions`、`visual_references`，controller 将派生 roster 回写 state；旧 bootstrap target 不是第二事实源。每个 action 都给出固定 `read_exactly`、`output_paths`、可选 `argv` 与禁止扩读清单；Agent 不从 Skill、help 或 validator 重新发现命令。完成后的第二轮只有在当前 Receipt 验证通过时才由 `revision-workflow reopen` 归档旧状态，把 active output 复制为 `ppt-pro-inputs/revision-bases/revision-<NNN>.pptx`，并写 `revision_delta.json` 绑定用户反馈原文、上版输出/hash、新 base/hash 和复用策略；failed active output 不可复制为新基线。

## `analysis/revision-context/context.json`

只绑定 manifest 声明的目标、相邻、依赖、插页克隆源和显式参考页。receipt 记录 source/reference PPTX hash、页码 roster、PNG 路径/hash 和整体 fingerprint；全部一致时 `revision-context` 直接返回 reused，不重渲整稿。它不存专业判断。

## `analysis/revision-pages/revision-<NNN>/P<NN>/` 与 `revision-plans/revision-<NNN>.json`

每个受影响输出页固定保留 `authoring.json`、`candidate.pptx`、`preview.png` 和 `qa.json`；旧 revision 不覆盖。apply plan 使用 `schema=catalyst.ppt-revision-apply-plan.v1`，只声明 `exports/*.pptx` 输出以及 output slide 到 candidate PPTX/page 的转移。`revision-apply preflight` 必须在 authoring 写回前验证计划、候选、页数和 OfficeCLI；`apply` 只写 manifest 声明可编辑的输出页，原稿其他页 fail-closed。

## `analysis/revision_active_export.json` 与 `revision_qa.json`

active export 是唯一当前候选指针，绑定 apply plan path/hash、输出 path/hash 和被替代版本；新版本激活前将旧指针归档到 `analysis/revision-export/history/`。deck-level QA 使用 `schema=catalyst.ppt-revision-qa.v1`，绑定 revision、active output hash、精确受影响页和逐页 preview hash；Hard issues 必须为空，Soft 与 Advisory 可记录但不阻断。

## `analysis/source-analysis-cache/<source_sha256>/<tool_version>/receipt.json`

仅缓存同一任务中由 `pptx-intake` / `template-fill analyze` 产生的确定性原稿解析 artifact。receipt 绑定源文件 SHA-256、缓存工具版本、项目内目标路径、缓存副本路径及逐文件 SHA-256；任一值变化即 miss。缓存不得包含研究结论、设计判断、修改范围或用户审批，也不得跨出用户任务项目写入 Core、App Server 或产品仓库。

## `analysis/revision_integrity_report.json`

仅用于 `mode=reviseExisting`。由 `revision-integrity <project> <final-pptx>` 直接比较原稿与最终包：先按 manifest 的插页位置和 `presentation.xml` 真实顺序重建 source→output 页序映射，再对每张 immutable slide 检查语义 XML、文本节点、对象 ID/名称、规范化 relationships及直接载荷、transition、timing 和 speaker notes；同时检查 Theme/Master/Layout/Notes Master roster、源媒体保留、页数、ZIP 完整性和最终 PPTX SHA-256。`affected_font_results` 逐修改页/新增页绑定逻辑页、实际 slide part、克隆来源页、允许字体和实际有效 run font；显式 run 覆盖源 Theme 的漂移为 Hard。报告不判断修改页的叙事或视觉质量；这些仍由局部可见 QA 和 read-back 负责。

## `analysis/revision_receipt.json`

仅用于 `mode=reviseExisting`。正常链由 `revision-workflow finalize` 签发，绑定 manifest/report、active export、apply plan、完整性报告、最终 PPTX、完成后的 workflow/timing snapshot、可选 delta 及显式 QA artifacts 的项目内路径和 SHA-256。当前 Receipt 存在时拒绝覆盖；第二轮只由 `revision-workflow reopen` 归档旧 Receipt 并递增 revision。它是修改路线的 deck-level 完成凭证，不替代新建路线逐页 author receipt。

## `analysis/workflow_timing.json` 与 `revision_timing.json`

由 `workflow-timing` 在项目建立后的真实阶段开始、完成或失败时写入。每个 attempt 使用 wall-clock 与 monotonic clock，记录真实 `duration_ms` 和可选失败原因；同一时刻只允许一个阶段处于 `inProgress`。新建路线使用 `workflow_timing.json`，局部修改路线使用 `revision_timing.json`。新主链把内部页纲、Strategist 与 Storyboard 的机器执行统一记为 `planning`；P01 author lease 开启和锁定末页 receipt 签发自动界定 `authoring`；`refinement-closeout --prepare-review` 与普通 closeout 成功自动界定 `closeout`。这两个阶段不得事后手工补写，控制器拒绝在后续阶段已开始或完成后倒序创建较早阶段。历史 `storyboard` 阶段继续可读但不再用于新任务。文件必须声明 `scope=project-execution-only` 及排除项；这些数据只用于定位项目内执行耗时，不代表请求提交到首次确认或最终交付的端到端等待时间。端到端阶段以宿主 App Server 的 Thread/Turn/Interaction 事件为权威，不在 Skill 内复制。两种计时都不提供预测百分比或 ETA。

## `analysis/execution_identity.json`

首次真实 timing 写入时原子生成，schema 为 `catalyst.ppt-execution-identity.v1`，之后不得被同一任务的阶段迁移静默覆盖。Skill 必须记录 package manifest、`SKILL.md`、统一 engine 入口与该 identity writer 的 SHA-256；若 manifest 只列文件路径而没有内容摘要，其 SHA-256 不能解释为实际加载的完整 Skill Release digest。Runtime build、loaded release digest、requested/resolved model、reasoning effort、宿主 tool manifest、context version 与 compaction 事件不属于 Skill 权威范围；宿主没有随任务提供可绑定回执时，对应字段必须写 `status=无法证明`、`value=null`，不得继承旧任务日志、读取全局默认值或采用模型自述。`status=partial` 只证明列出的 Skill 源码身份，不证明原生与 API 的宿主执行身份相同。

## `analysis/template_inheritance_plan.json`

仅在用户上传 PPTX 且 `template_adherence=strict|brand-recompose` 时生成，schema 为 `catalyst.template-inheritance-plan.v1`。由 `scripts/plan/template_inheritance_plan.py` 根据 `template_manifest.json`、`import/native_structure.json`、materialized template execution manifest、Strategist prototype mapping 和 deck plan 确定性建立，至少包含：

- 用户模板策略与导出器 `template_reuse_scope/template_adherence` 映射；
- 源 PPTX、导入工作区、结构化工作区及 SHA-256；
- 完整 Master/Layout roster、父子关系和 graph policy；
- 每页源页、materialized prototype、Master/Layout key/name；
- 受保护 Layout 形状下限、占位符数量和品牌资产哈希；
- 当前偏好、Strategist、页纲、模板清单、native structure、源 PPTX 与 execution manifest 指纹。

普通生成不得手工写 `passed`。模板、映射、source PPTX 或 materialized workspace 变化后必须重新生成。

## `analysis/template_inheritance_report.json`

由 `scripts/validate/template_inheritance_gate.py` 生成。plan phase 验证结构化执行锁、完整 Master/Layout roster、每个 Layout 的隔离定义、逐页 prototype/Layout 映射和 SVG 根身份；post-export phase 解包最终 PPTX，继续验证 OOXML Master/Layout 图谱、逐页 relationship、受保护形状/资产与 Slide 层无实际品牌资产重复。结构化模板项目固定禁用图片优化，以便品牌资产哈希与上传原件逐字节一致；最终生成路由会重新计算报告，旧报告不能跨 PPTX 或计划变化复用。

### `exports/template_clean_export_base.pptx`

每次正式原生导出自动覆盖生成的项目级空白基底。它保留成品的 Theme、Master、Layout
roster 和每页 Layout relationship，但 Slide-local drawable 对象为零，notes text 为空。
它是导出隔离的可检查证据，不得手工从含原稿正文的模板页复制产生。

### `analysis/export_surface_report.json`

由 `scripts/validate/export_surface_gate.py` 在导出后、模板继承门禁前生成，schema 为
`catalyst.pptx-export-surface-report.v1`。报告绑定当前 `svg_output/P*.svg`、最终 PPTX、
`<pptx>.trace.json` 和干净基底的 SHA-256；逐页记录隐藏根、subtree skip 数、预期/实际
Slide shape id、缺失/额外对象和隐藏模板长文本泄漏。最终生成路由重新计算同一报告，
缺失、失败或过期均阻断交付。

### `analysis/visual_typography_report.json`

由 `scripts/validate/visual_typography_gate.py` 在原生 PPTX 导出后生成，schema 为
`catalyst.visual-typography-report.v3`。报告从当前 `spec_lock.md` 读取 major/minor 的
Latin 与 East Asian 字体对，绑定 receipt 指向 PPTX、字体锁和可选字号 layout 的
SHA-256，并逐 run 拒绝未拆分的中英数字混排、错误字体槽和跨槽 Theme token。最终
生成路由会直接解包当前 PPTX 重新计算；手改 `status`、替换 PPTX 或复用旧报告均会
失败。该门禁只拆分同一文本框内部的 OOXML run，不要求也不允许把一个语义文本框拆成
多个 PowerPoint 对象。

## `analysis/template_adaptation_spec.json`、`template_adaptation_plan.json` 与 `template_adaptation_report.json`

仅当任务是把既有可编辑 PPT 迁入另一份用户模板时生成。Agent 按 [template-adaptation-contract.md](template-adaptation-contract.md) 在 spec 中显式声明旧品牌组、业务内容组、目标 Layout、placeholder 绑定、文本抽取和需要重构的页面。规划器绑定源页、目标 Layout、原生继承计划与附加片段哈希；候选只能写入 `analysis/template-adaptation/candidates/`。门禁重新计算计划，并验证目标继承层保留、旧品牌消失、内容只出现一次、无整页位图、无目标品牌资产重复和重构页人工复核新鲜。候选通过不授权工具直接写入正式 `svg_output/`。

## `analysis/scale_readiness_report.json`

由 `scripts/validate/scale_readiness_gate.py` 生成。它逐页证明研究证据足以支撑计划信息密度，并检查正式模板工作区和 Strategist 产物。Context 包通过但该报告失败时不得开始页面生成。

## `analysis/execution_journal.json`

按全局顺序记录每页 `context`, `scaffold`, `author`, `render`, `review`, `complete` 六个事件；每个事件绑定项目内相对 artifact 路径和 SHA-256。`render` 事件只接受 `analysis/renders/P<NN>.png`，不得写入 `rendered/`、`.preview/` 或任意临时目录。v2 日志的 `author` 事件绑定当前 `P<NN>.freeze.r<RRR>.json`，`complete` 事件才绑定最终 `P<NN>.receipt.json`。普通 reopen 只允许最后一张已创作页；工具把被替代的一轮事件与 artifact 快照归档到 `analysis/page-authoring/history/`，再把 live journal 回退到该页 scaffold 之后。较早页 Hard 修复使用 cascade reopen：journal 将最早受影响页至末页归档，并以 `schema=catalyst.page-suffix-repair.v1` 的 `active_repair` 成为修复期间唯一页序权威；后续页只能按 `current_page` 顺序 restore 和重新签发。整个后缀完成后移除 `active_repair` 并写入 `last_repair.status=completed`。不得批量预建、事后补写、手工截断日志或新建恢复项目。

## `analysis/page-authoring/P<NN>.lease.json` 与 `.receipt.json`

`author-page <project> P<NN> begin` 在当页 page-context 与正式 scaffold 完成后建立唯一租约，记录 nonce、revision、当时仅存在的先前 SVG、允许写入的唯一输出、上下文/脚手架哈希、前一页 receipt 及 P02 以后所需的首页门禁哈希。所有 create 路线的 P02 以后只接受 workflow 分配的 `analysis/page-candidates/P<NN>/<candidate-id>/P<NN>.svg`，复用现有 SVG/PPTX quality、geometry 与 financial-text 三项门禁写出同目录唯一 `P<NN>.candidate-check.json`；只有全部通过的候选才能进入租约。主 Agent 直接创作或接管候选后运行 `freeze`：验证没有后续页或额外输出，对当前 SVG 再运行同一组三项检查，并写入带 revision 的不可变 freeze artifact。P01 的新鲜 `P01.precomplete-quality.json` 直接作为后续页首页门禁，不重复生成第二份报告；若它因 P01 字节变化而失效，workflow 必须重新打开 P01 并完成一次正常 render/review/receipt 链，不能把候选接入失败升级为终局机械错误。租约此时为 `frozen` 而非 completed。真实 render 事件之后必须运行 `author-page <project> P<NN> review`，由工具生成 `analysis/page-authoring/P<NN>.review.json` 并绑定当前 SVG、revision、freeze、render 和 geometry 报告；手写 `status=passed` 不可签发。随后 `complete` 重新校验全部哈希，才将租约标为 completed 并签发最终 receipt。任何候选冻结后变更都必须先 `reopen`；普通 reopen 会保留最后页旧轮证据并递增 revision。

`submit/freeze` 在几何门禁前可原地补齐只由坐标决定的非可见合同元数据，并把修改列表写入 freeze：缺失的 occupancy container、其后代几何并集形成的 safe-box、以及同父级同 x/y 坐标元素的共享 alignment token。它不得移动、增删或改写可见对象，也不得向 `data-pptx-native-ref`、`defs`、继承 Master/Layout 或 placeholder 子树写入重复 native 字段或自动 alignment token。`analysis/page-authoring/P<NN>.precomplete-<family>-budget.json` 记录该页该门禁已签发的规范化 Hard failure fingerprint；同一签名最多修复一次，签名变化可继续，历史签名再次出现必须 terminal，不能通过改 SVG/hash、报告时间戳或排序重置预算。

最终 closeout 成功不再表示为待执行的空命令。`workflow drive` 将其编译成 `kind=deliver-completed-pptx, boundary=terminal`，携带 receipt 绑定的成品路径与 SHA-256、预览、验收报告和 receipts；`argv=[]` 在该边界内是合法完成态，且禁止后续执行或状态推进。

较早页 Hard 修复由 `reopen --cascade --repair-reason <reason>` 建立最小后缀修复。起始页保留 live SVG 并进入 revision+1；后续页的原 SVG、lease、receipt、freeze、review 与执行事件归档到 `analysis/page-authoring/history/P<NN>/revision-<RRR>/`，live SVG 与 receipt 暂时移除。起始页完成后，`restore` 只允许恢复 `active_repair.current_page` 指定的下一页，并从该页 `original.svg` 的新鲜 SHA-256 建立 repair lease。repair lease/freeze/receipt 三方必须一致绑定 `repair_source`、`repair_source_sha256` 和 `repair_reason`，签发 `author_mode=main-agent-repair`，且不得声明新候选或 collaboration fallback。`active_repair` 未清除时 authoring provenance 必须失败，因而 Closeout 不得继续。升级前 v1 receipt 继续由兼容门禁验证；所有 v2 receipt 必须绑定 freeze、render、review、quality、geometry 与金融文本报告。项目级可执行文件只要具备写入 `svg_output/` 的能力，作者来源门禁即失败。

## `analysis/benchmark_profile.json` 与 `benchmark_parity_report.json`

当用户给出质量参考或明确要求 PPT Master 等级时必须存在。profile 记录获准参考的路径或说明、SHA-256 和项目级最低正文文字表面、文字单元等阈值；品牌模板和质量参考必须分开记录。最终门禁基于实际 SVG 重新测量，不能只相信 Strategist 声明。

## `analysis/golden_parity_profile.json` 与 `golden_parity_report.json`

用户给出获准质量参考、既有成品迁移或发布回归时使用。profile 按 [golden-parity-contract.md](golden-parity-contract.md) 记录一个带指纹的批准参考和品牌中立阈值；不得携带客户模板、Logo、正文或逐像素坐标。存在 profile 时，门禁从当前最终 SVG、页纲、质量、几何、可见验收与模板继承证据重新计算实际完成度、密度、构图多样性、编辑性和整页位图数量，当前输入变化后旧报告立即失效。不存在 profile 时，只有门禁本身可以写出原因固定的 `not-applicable` 报告；调用方不得伪造 profile、手改状态或把无效 profile 降级成不适用。

## `analysis/representative_review.json`

仅在用户明确要求代表样页探索时使用，记录项目内路径、SHA-256、质量状态和用户确认。页数不会自动创建该产物，它也不是扩页许可或正常 authoring 的前置条件。

## `analysis/visible_acceptance_report.json`

`refinement-closeout --prepare-review` 基于统一最终渲染自动生成 `status=pending` 骨架，逐页预填页面编号、render 路径与 SHA-256，并留下字体、密度、视觉精致度和模板 fidelity 的待判断字段。确定性脚本不得填写 `passed`；主 Agent 必须直接检查现有 PNG 后完成判断、reviewer、时间、字体替换与 warning 列表。普通 closeout 重新校验所有 render 哈希；字体替换和 Hard 问题必须为空，Soft/Advisory warning 按证据状态合同分类记录。

## `analysis/export_visible_acceptance_report.json`

首次普通 `refinement-closeout` 导出后，`visual_review.py --export-pptx` 从 `exports/current_export_receipt.json` 解析唯一成品，对实际 PPTX 的首/中/末页生成 `analysis/export-renders/P<NN>.png` 与 contact sheet；10 页样本为 P01/P05/P10，少于三页时去重。随后确定性门禁只生成 `status=pending` 骨架，绑定 PPTX、export receipt、样本 roster、PNG 路径与 SHA-256，不得代替主 Agent判断。主 Agent检查 `visual_fidelity_status`、`geometry_status`、`text_status`；线条变方框、导出错位、文字或图片异常属于 Hard 问题，必须在当前 closeout 未完成时按最小 repair 修复。报告通过后再次运行普通 closeout，最终生成路由会重新验证全部指纹；直到此时 closeout 计时才结束。

## `analysis/execution_fidelity_report.json`

由 `scripts/validate/execution_fidelity_gate.py` 生成。新建路线验证严格串行日志、逐页 author receipt、最终 render 和可见验收，并重算 scale readiness。局部修改路线重算唯一 revision manifest/report，并验证 deck-level revision Receipt 的全部绑定，不要求 template-fill 项目伪造 SVG journal 或全稿 visible acceptance。最终生成路由会重新计算，避免修改页面或最终 PPTX 后复用旧报告。

## `analysis/context_package_report.json`

由 `scripts/validate/context_package_gate.py` 生成。报告绑定偏好、材料审计、研究路由、正文、事实、证据和覆盖报告的当前哈希，并输出规范化 `package_sha256`。门禁重新计算确定性研究路由，验证每个开放缺口经过 `selected_task → completed receipt → coverage resolution` 闭环，同时检查必需主题、使用事实状态与证据映射。只有 `status=passed` 才能进入 Strategist；后续门禁必须重新计算，不能只信任已写入的 `passed` 字段。

## `analysis/layout-geometry/P<NN>.scaffold.json`

由 `page-scaffold <project> P<NN> --bundle --record-usage` 在该页绘制前生成，证明金融几何合同与冻结内核逐页上下文同时进入了当页执行阶段。至少包含：

- `schema`, `page`, `output_mode`；
- 完整 `contract` 及其规范化 `contract_sha256`；
- 当时 `design_spec.md`, `spec_lock.md`, `finance-defaults.json` 和上游 `P<NN>.usage.json` 的哈希。

该文件是可重复生成的执行证据，不是页面设计源。规格、金融默认值或上游逐页上下文任一变化都会使旧证据失效；证据时间晚于对应 SVG 也不得视为合规，避免事后补跑冒充生成时使用。

P02 以后允许 workflow 在前一页尚未完成时生成 `P<NN>.candidate-scaffold.json`，其 `scaffold_kind=candidate-provisional`，只供并行候选参考，不得用于 author lease、receipt 或最终门禁。候选进入主 Agent 串行接管前，workflow 必须先根据前一页实际构图报告重建 `P<NN>.scaffold.json`，其 `scaffold_kind=authoritative`；两类文件名和用途不可互换。

## 生成门禁

进入页面生成前必须满足：

1. `intake_assessment.json` 通过 `intake_guidance_gate.py`；`chat-fallback` 的确认绑定当前 Intake 哈希，且不存在阻断问题；
2. `presentation_spec.json` 通过 `preference_contract_gate.py`，确认报告与当前规格哈希一致，没有阻断性未决项或冻结内核 Confirm UI 产物；
3. `context_route_plan.json` 与当前偏好、材料审计、研究计划和路由目录哈希一致；
4. `analysis/context_package_report.json` 为 `passed`，且关键结论具备事实或明确标识的分析依据；
5. `coverage_report.json` 为 `pass`；
6. `deck_plan.json` 引用的 fact ID 均存在并满足使用条件；
7. 涉及模型时，`financial_model_map.json` 的关键勾稽已通过，`analysis/financial_model_report.json` 为 `passed` 且与当前模型、事实、证据及已声明图表数据清单哈希一致；无模型任务不得被要求创建空报告；
8. 模板、品牌和素材拥有合法使用权且输出目录可写；
9. 每个计划发布页均存在新鲜且早于该页 SVG 的 `P<NN>.scaffold.json`。
10. Full 路线的 Storyboard draft 与 scale-readiness draft 门禁已在展示前通过；`deck_storyboard.md` 已作为完整 Markdown 正文在当前对话中展示，`analysis/storyboard_approval_report.json` 为 `passed`，并与用户批准、Planning semantic input、当前页纲和 Strategist 决策一致；
11. `analysis/scale_readiness_report.json` 为 `passed`，且研究密度、Storyboard 批准、Strategist 决策和模板真实性均与当前输入一致；
12. strict/brand-recompose 上传模板已经生成新鲜的 `analysis/template_inheritance_plan.json` 并通过 plan-phase 原生继承门禁；
13. 导出前 `analysis/execution_fidelity_report.json` 为 `passed`，严格串行、字体、密度、精致度、模板 fidelity 和 warning 均闭环；导出后 `analysis/visual_typography_report.json` 必须验证实际 PPTX 字体路由，随后 `analysis/export_surface_report.json` 通过，结构化模板的 `analysis/template_inheritance_report.json` 再以 post-export 阶段通过。
14. 若存在 `analysis/template_adaptation_plan.json`，`template_adaptation_report.json` 必须针对当前规格、源页、目标 Layout 和候选重新计算并通过。
15. 若存在 `analysis/golden_parity_profile.json`，`golden_parity_report.json` 必须针对当前 SVG 与当前质量证据重新计算并通过。

公共确定性入口为 `scripts/render/catalyst_ppt_engine.py`。`page-scaffold` 与 `template-fill apply` 在转发前重算 scale readiness；模板应用必须提供 `--catalyst-project <project>`。`notes-split`、`finalize` 与 `export` 在转发前重算 execution fidelity。门禁失败时底层命令不得执行。
