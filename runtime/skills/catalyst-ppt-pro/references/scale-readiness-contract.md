<!-- Boundary: Standalone Skill workflow contract. It defines planning and visible-quality gates; it does not own Catalyst UI, storage, Runtime, protocols, or model routing. -->

# Scale Readiness 与可见质量闭环

门禁读取 `presentation_spec.json.workflow_route`。`direct-create` 只允许 1–4 页并跳过完整 Strategist 与 Storyboard 批准；`full-create` 必须至少 5 页并保留完整 Strategist/Storyboard 批准。两条路线仍验证 Context、事实/证据预算、逐页内容表面、页数、design/spec、模板与密度，但都不生成三套视觉方向、不要求代表样页确认。

本合同阻止“研究包勉强覆盖主题，就直接扩展成多页低密度 PPT”的退化路径。Context 门禁只证明事实可信、主题已覆盖；它不证明这些事实足以支撑计划页数。页面生成还必须经过生成前的 `scale_readiness_gate.py` 和生成后的 `execution_fidelity_gate.py`。

Fact ID、来源映射和页面数量都不能替代可见正文。每张内容页必须在 `content_surface` 中写出逻辑线、claim、至少3个可见证据块（`finance-dense` 至少4个）、数字锚点或明确不适用理由、so-what、takeaway、版式理由和 composition signature。同一 signature 不得连续出现3页，也不得在全篇内容页出现超过3次。

`content_surface` 使用以下确定性键名，不得改写为 `visible_evidence_blocks`、单数 `numeric_anchor` 或 `layout_reason`：

```json
{
  "logic_line": "从主要证据到判断结论的唯一逻辑线",
  "claim": "本页唯一结论",
  "evidence_blocks": [
    {
      "block_id": "E01",
      "label": "证据区名称",
      "fact_ids": ["F001"],
      "visible_content": "用户会在页面看到的具体内容"
    },
    {
      "block_id": "E02",
      "label": "第二证据区",
      "fact_ids": ["F002"],
      "visible_content": "第二组可见内容"
    },
    {
      "block_id": "E03",
      "label": "第三证据区",
      "fact_ids": ["F003"],
      "visible_content": "第三组可见内容"
    },
    {
      "block_id": "E04",
      "label": "第四证据区",
      "fact_ids": ["F004"],
      "visible_content": "finance-dense 的第四组可见内容"
    }
  ],
  "numeric_anchors": [
    {
      "anchor_id": "N01",
      "label": "第一组数字锚点",
      "fact_ids": ["F001"]
    },
    {
      "anchor_id": "N02",
      "label": "第二组数字锚点",
      "fact_ids": ["F002"]
    }
  ],
  "so_what": "这些证据为什么影响决策",
  "takeaway": "读完本页应留下的判断",
  "layout_rationale": "为什么该空间结构最适合本页逻辑",
  "composition_signature": "本页实际构图签名"
}
```

确实没有数字锚点的页面，用非空 `numeric_anchor_exception` 说明业务原因；不得用空数组或单个说明字符串替代。普通内容页的最低证据块和数字锚点数量仍由当前密度设置决定，示例中的4个证据块和2个数字锚点对应 `finance-dense`。

## 1. 生成前门禁

`deck_plan.json` 的每个普通内容页必须声明：唯一结论、页面存在理由、一个 `primary_evidence` 主证据载体、默认至少两个 `supporting_evidence` 辅助证据区、`visual_or_data_plan` 和 `source_display`。用户明确选择 `light` / `presentation-light` 时，辅助证据区可降为一个。可计入的 fact ID 必须同时满足 `facts.json.status ∈ {verified, qualified}` 且已进入 `evidence_map.json` 映射。封面、目录、章节分隔、结尾和附录分隔页可免除证据区数量，但仍须有标题、核心信息和页面存在理由。

`finance-dense` 普通内容页还必须声明 `density_budget`。预算复用既有四个参数，不新增第二套密度状态：`effective_body_chars_hard_min>=300`、`effective_body_chars_target_min>=hard_min`、`effective_body_chars_target_max>=target_min`，并提供不少于页面类型下限和所声明 `quantitative_facts_min` 较大值的可用 `quantitative_fact_ids`。需要偏离默认公司/行业页时，在同一 `density_budget` 内声明 `density_profile=company-industry|investment-committee|capital-markets|valuation-comparables|execution-timeline`；对应量化事实下限分别为8、8、10、12、6。未声明时按 `presentation_spec.scenario` 推导，无法分类则使用 `company-industry`。生成前 scale readiness 与生成后 content density 必须调用同一解析规则；Agent 不能通过填写6项让公司研究页先通过再返工。可用事实总量不足时报告 `context_thin`；事实充足但逐页分配不足时报告 `plan_thin`，两者均不得进入绘制。

逐页达标之外还必须满足 deck 级规模预算，避免少量事实跨页重复：`finance-dense` 每个普通内容页至少对应 2.0 条全稿唯一的可用事实，`standard/custom` 至少 1.5 条，`roadshow-lean/light/presentation-light` 至少 1.0 条；每页证据落点下限分别为 3、3、2。单条事实不得覆盖超过 `max(4, ceil(content_pages × 35%))` 页。页数必须落在用户已确认的固定值或范围内；不足时先补研究、合并页面或缩短已确认页数，不能靠重复事实扩页。

`analysis/context_package_report.json` 必须由当前输入重新计算且为 `passed`。`deck_plan.json.source_fingerprints.context_package_report` 必须绑定该报告 SHA-256；研究包变化会立即使页纲失效。仅 `full-create` 另外要求 `analysis/strategist_decision.json.source_fingerprints.context_package_report`。

`full-create` 的 Strategist 必须写入 `analysis/strategist_decision.json`，记录唯一设计依据、选择理由、章节节奏、页面逻辑和视觉语言，并用当前偏好、事实、证据和页纲的 SHA-256 证明新鲜度。`direct-create` 复用 `deck_plan.json` 作为最小页纲/页面 brief：每页至少写页面目标、逻辑线、核心观点、可见证据、来源、版式 recipe 和结论；不生成完整 Strategist 决策或 layout-signatures。

`full-create` 在 Strategist 完成后必须按 [deck-storyboard-contract.md](deck-storyboard-contract.md) 生成 `deck_storyboard.md`，并在展示前以 `--storyboard-draft-only` 完成本合同全部事实数量/密度、证据映射、重复事实、source binding 与 Planning fingerprint 检查；失败必须先修语义输入，不得让用户批准未通过的规划。其批准产物绑定当前 Storyboard、Planning semantic input、页纲和 Strategist 决策。`direct-create` 不要求这些批准文件，由门禁记录 `not-required: direct-create`。两条路线都不允许 Executor 在绘制时改写已锁定的页面目的、观点、证据与结论。

## 2. 模板真实性门禁

正常新建有模板时，Create 编译器固定产生 `template_adherence=brand-recompose`；历史 `strict` 项目和明确的既有页填充仍按结构化模板验证。结构化模板必须完整执行 [template-inheritance-contract.md](template-inheritance-contract.md)，并隔离来源证明与安装后的模板。`template_graph_policy=compiled-frame-pack` 的当前 Workbench 任务必须包含 Frame Pack 清单、Core registry receipt、`template_manifest.json`、`import/native_structure.json`、task-local profile、materialized prototypes、`template_execution_manifest.json` 和 `analysis/template_inheritance_plan.json`；它不得要求任务中不存在的原始 PPTX。历史 `preserve-complete` / `approved-subset` 路线仍必须在 `<project>/template_source/` 保留用户模板 PPTX 与 `import/source_template.pptx`。此外还必须有 Strategist 的 `template_mode=structured`、每页一条 `prototype_mapping` 和 `analysis/template_inheritance_plan.json`。

`strict` 映射为导出器 `mirror + structured + strict`；`brand-recompose` 映射为 `layout + structured + adaptive`。历史源模板默认 `template_graph_policy=preserve-complete`；Frame Pack 使用 `compiled-frame-pack` 并通过编译后的 native contract 保留可用 Theme/Master/Layout 图谱。此前允许 `brand-recompose` 写成 `style-only` 的行为属于错误降级，现已禁止。

只有用户明确确认 `template_adherence=style-only` 时才允许平面重构；没有模板的项目使用 `not-applicable`。不得把 strict 或 brand-recompose 静默改成 style-only/flat。计划阶段必须运行 `template_inheritance_gate.py --phase plan`；最终导出后还必须运行 `--phase post-export`，检查 Master/Layout 数量与父子关系、逐页 Layout 引用、受保护版式形状/资产以及继承品牌资产是否被重复画到 Slide 层。

## 3. 严格串行证据

页面必须按 `P01 context → scaffold → author lease begin → 主 Agent 直接创作一页 → author lease freeze → render → review → author lease complete → P02 ...` 串行执行。`author-page begin` 在发生时写入 context/scaffold；`freeze` 运行预完成门禁、冻结候选并写入 author 事件，但保持租约未完成；render 只能由 `render-review-surface <project> --pages P<NN>` 写入 `analysis/renders/P<NN>.png`，随后通过 `execution-event` 立即记录；主 Agent逐页复核后运行 `author-page review`，只有 review 后 `complete` 才签发最终 receipt 并写入 complete 事件。若 review 失败或最终 receipt 后仍需更正，只能对最后一张已创作页执行 `author-page ... reopen`，由工具归档旧租约、receipt、事件和证据并回到 scaffold 之后，禁止手工移动文件或补写历史。`analysis/execution_journal.json` 默认必须声明 `recording_mode=live`，记录项目内相对 artifact 路径及 SHA-256。项目级脚本不得写入 `svg_output/`；先批量生成全部 context、scaffold 或空 SVG，再回填内容，均不属于严格串行。

普通生产不得事后回填日志。只有用户明确授权恢复、且 `recovery_authorization.json` 同时声明 `authorization_type=user-explicit`、`scope=execution-evidence-reconstruction` 和 `disclosure=post-hoc-reconstruction` 时，才允许使用 `recording_mode=reconstructed-authorized`；最终交付必须明确披露该事实。这是恢复例外，不是正常生成路径。

## 4. 可见验收

`analysis/visible_acceptance_report.json` 必须基于最终渲染逐页记录 `density_status`、`font_status`、`craft_status`、模板项目的 `template_fidelity_status`、render 路径及 SHA-256；Hard 失败和字体替换仍必须为零。Soft/Advisory warning 按 `evidence-status-contract.md` 分类并披露，不得仅因 warning 触发整页或整稿重跑。

## 5. 命令与最终绑定

```bash
python3 "<skill-dir>/scripts/validate/scale_readiness_gate.py" <project>
python3 "<skill-dir>/scripts/validate/deck_storyboard_gate.py" <project>
python3 "<skill-dir>/scripts/validate/execution_fidelity_gate.py" <project>
python3 "<skill-dir>/scripts/validate/authoring_provenance_gate.py" <project>
python3 "<skill-dir>/scripts/validate/benchmark_parity_gate.py" <project>
python3 "<skill-dir>/scripts/validate/generation_route_gate.py" <project>
```

最终路由会重新执行上述门禁并比较指纹；计划、模板、SVG、渲染、导出 PPTX 或验收证据变化后，旧报告不能复用。实际 PPTX 还必须具备通过的首/中/末 Office 截图抽查，不得用 SVG render 或 `officecli issues=0` 代替。

最后一次修订后必须运行 `catalyst_ppt_engine.py refinement-closeout <project>`。该命令固定按“最终 SVG 质量 → 容器/几何 → 金融文本 → 实时执行保真 → 可编辑 PPTX 导出/postflight → 最终生成路由”收口；任一步失败即停止，不能挑选旧报告继续导出。

所有确定性命令通过 `catalyst_ppt_engine.py` 进入：`page-scaffold` 和 `template-fill apply` 会先重算 scale readiness；后者必须显式携带 `--catalyst-project <project>`。`notes-split`、`finalize` 和 `export` 会先重算 execution fidelity。任何前置门禁失败时命令不转发到生成内核。
