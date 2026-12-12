<!-- Boundary: Standalone Skill reference; defines machine-readable finance layout recipe and instance contracts, not Catalyst UI, server, model routing, or release behavior. -->

# 金融版式配方契约

版式配方把已验证的金融页面语法转成可选择、可填充、可校验的结构化输入。配方不保存客户原页、品牌、交易事实或坐标复刻；它只约束问题类型、证据形态、数据字段、页面槽位、构图签名和质量门禁。

## 目录

1. 适用边界
2. 选择流程
3. 配方文件
4. 页面实例
5. 密度与构图
6. 金融完整性门禁
7. 失败与回退
8. 验证

## 1. 适用边界

- 将页面的金融问题映射到 [financial-layout-grammar.md](financial-layout-grammar.md) 的顶层家族和已验证子语法。
- 将业务材料规范成机器可读的 `recipe instance`，再由生成工作流完成文案、构图和原生 PPTX 输出。
- 将事实核验、交易判断、风险评级和内容取舍留在 Skill 工作流；确定性校验器只检查声明是否完整、引用是否存在、数字是否可勾稽。
- 不从私有材料复制公司名、Logo、配色、原句、交易条款或绝对坐标。
- 不把配方当成固定模板。相同配方仍应根据内容量、状态数、风险数和用户偏好改变比例、留白和辅助证据区。

## 2. 选择流程

1. 从 `deck_plan.json` 读取页面的 `role`、`key_message`、`supporting_fact_ids`、`financial_visual_type` 和 `density_target`。
2. 先选择顶层 `layout_family`，再在该家族中匹配 `recipe_id`。
3. 只有满足配方 `trigger.all` 且不命中 `trigger.reject_when` 时才可使用；`prefer_when` 只用于排序，不得覆盖硬条件。
4. 将已经核实的可计算条件写入页面的 `recipe_signals`；确定性路由器仅按配方 `selector` 匹配，不能从标题或自然语言猜测法律关系、问题数量或证据完备性。
5. 填充 `required_inputs`；无法补齐的字段设为 `null` 并在 `open_decisions` 解释，禁止伪造。
6. 检查 `financial_integrity_gates`、`density_budget` 和 `diversity_signature` 后才进入绘制。
7. 若配方不适用，按 `fallbacks` 返回更通用的顶层家族，而不是压缩、删减或强行套版。

高优先级选择规则：

- 同一所有权树在两个以上法律状态间发生股权线、控制权、资金或实体变化 → `legal-entity-mutation-sequence`。
- 三项以上尽调问题均需要展示事实、报表/金额影响、整改、责任和时间 → `issue-impact-resolution-ledger`。
- 只有单一交易完成态 → 使用普通 `transaction-structure-and-sources-uses`。
- 主要问题是概率与影响排序而非逐项整改 → 使用普通 `risk-heatmap-and-decision-conditions`。

## 3. 配方文件

每个 `assets/templates/layout-recipes/<recipe-id>.json` 至少包含：

| 字段 | 说明 |
| --- | --- |
| `schema_version` | 当前为 `1` |
| `boundary` | 说明该文件只拥有版式输入与质量约束 |
| `recipe_id` | 小写连字符 ID |
| `top_level_family` | 12个顶层家族之一 |
| `decision_job` | 页面帮助受众做出的判断 |
| `trigger` | `all`、`prefer_when`、`reject_when` |
| `selector` | 对 `recipe_signals` 的机器条件和选择优先级 |
| `required_inputs` | 字段、类型、必填性和用途 |
| `evidence_contract` | 主证据、辅助证据区和来源要求 |
| `slot_contract` | 标题、主证据、辅助区、结论和来源槽位 |
| `composition` | 阅读路径、轮廓、视觉中心和连接方式 |
| `alignment_contract` | 标题/主体网格锚点、并排模块共享基线、空间利用和有意留白理由；新建或升级配方必须声明 |
| `density_budget` | 字符、量化事实、证据区和内容占用范围 |
| `financial_integrity_gates` | 生成前必须通过的专业完整性检查 |
| `fallbacks` | 不适用时的回退条件和目标 |
| `diversity_signature` | 五个反同质化维度 |
| `qa_checks` | 渲染后人工与确定性检查 |

`slot_contract` 只表达信息职责，不保存绝对坐标。至少包含：

- `title`：单一结论；
- `hero`：主证据载体；
- `decision`：对交易、风险或行动的含义；
- `sources`：口径、日期与来源。

## 4. 页面实例

页面实例保存在任务或私有测试目录，不打包客户事实。共同字段：

```json
{
  "schema_version": 1,
  "recipe_id": "recipe-id",
  "instance_id": "stable-instance-id",
  "page_context": {
    "title": "结论式标题",
    "audience": "受众",
    "as_of_date": "YYYY-MM-DD",
    "source_policy": "page-and-notes"
  },
  "data": {},
  "source_ids": ["source-id"]
}
```

实例中的实体、问题、事实和来源必须使用稳定 ID。可见名称只作为标签，不能承担引用关系。

自动路由时，`deck_plan.json` 的页面还需包含 `layout_family`、`recipe_signals` 和 `recipe_instance_file`。路由器输出标准化 `design_source`，只汇总配方、构图、槽位、密度、实例绑定和 QA 字段，不生成新的交易事实或正文：

```bash
python3 "<skill-dir>/scripts/plan/select_layout_recipe.py" <task>/deck_plan.json \
  --recipes templates/layout-recipes \
  --output <task>/page-design-sources.json \
  --diversity-output <task>/layout-signatures.json \
  --require-all-selected
```

## 5. 密度与构图

- `density_budget.mode` 默认是 `finance-dense`，并遵守 [financial-density-contract.md](financial-density-contract.md)。
- `visible_chars` 是告警范围，不是堆字目标；表格、所有权树和数字标签可用量化事实数量补足证据密度。
- `slot_contract` 至少包含两个辅助证据区；主证据区不得缩成页面中央的小图标或装饰卡片。
- 页面实例必须落实通用 `alignment_contract`：主证据默认与模块标题左缘对齐，并排证据区共享顶部或底部基线；若一侧内容较短，优先调整合理行高、绘图区或证据间距吃满正文带，不保留无功能空白。
- `alignment_contract` 不保存客户原页的绝对坐标，只保存相对锚点和基线关系；显著留白必须给出 `whitespace_reason`。
- `diversity_signature` 必须声明 `silhouette`、`reading_path`、`hero_evidence`、`visual_center` 和 `connection_form`。
- 多页法律结构序列允许重复底图，但每页必须突出状态差异；这属于因果连续性，不视为同质化。序列前后相邻页面仍需在 `hero_evidence` 或 `connection_form` 中标出新增、删除、转移或完成状态。

## 6. 金融完整性门禁

### 法律实体变更序列

- 实体 ID 在所有状态中稳定；更名、注销和新设用显式操作表示。
- 每个状态声明所有权边，完整口径下同一目标实体的已声明持股合计为100%。
- 每个操作引用存在的前后状态和实体；现金对价必须有金额、币种、资金来源和收款方。
- 每一步显示审批、备案、税务、外汇、交割或注销条件；未知事项进入 `open_decisions`。
- 前一页完成态必须等于后一页起始态，不能静默改变股权比例或实体。

### 问题—影响—解决台账

- 每条问题同时具备事实/证据、财务或报表影响状态、解决方案、责任人、时间和决策门。
- `not_quantified` 表示尚未量化，不能用数值零代替；`not_applicable` 必须说明不适用原因。
- 量化影响包含数值、单位、币种/口径、期间和来源，并与 `facts.json` 勾稽。
- 同一问题的解决方案必须能够关闭其证据缺口；只写“持续关注”不能视为关闭。
- 问题超过8项时按法律、财务、业务、税务或工作流拆页；不要通过缩小字号维持单页。

## 7. 失败与回退

- 状态少于2个，或只有最终股权结构 → 回退到 `transaction-structure-and-sources-uses`。
- 法律实体关系尚未核实 → 暂停绘制并要求法律结构来源，不使用猜测连线。
- 问题少于3项，或缺少整改责任/期限 → 回退为单项风险页或补齐材料。
- 主要目标是风险排序而非整改闭环 → 回退到 `risk-heatmap-and-decision-conditions`。
- 表格内容超过配方容量 → 按工作流拆分，并保留跨页汇总条和一致的列定义。

## 8. 验证

使用确定性门禁验证配方与实例：

```bash
python3 "<skill-dir>/scripts/validate/layout_recipe_gate.py" templates/layout-recipes --json
python3 "<skill-dir>/scripts/validate/layout_recipe_gate.py" templates/layout-recipes \
  --instances <task>/layout-recipe-instances --json
```

门禁只验证结构、引用、状态连续性和明确公式，不替代金融专业判断或逐页全尺寸视觉复核。任何输出仍需通过 [financial-quality-contract.md](financial-quality-contract.md)。
