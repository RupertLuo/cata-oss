<!-- Boundary: Company-research content-approval contract; owns claim/source/disposition semantics, not model orchestration, search transport, renderer, server, or UI implementation. -->
# 公司研究内容审批合同

## 一、目的

引用存在只能证明陈述有来源入口，不能证明陈述与来源一致。正式公司研究报告必须在研究过程中形成可追溯来源台账，并在格式生成前完成决策事实台账，按证据强度逐条保留、降级或剔除。

Skill 自带的确定性 workflow 校验结构、来源等级、事实状态、交付动作、冻结文件与本地图示哈希、净正文篇幅、bullet 正文占比、段落上限、章节结论框、表图数量以及明确禁用的口语、第一人称和模板化方法标签，不判断公司好坏、不生成正文，也不要求额外复核上下文或任何外部子 Skill。

## 二、三份冻结输入

### 1. Evidence-backed master

最终正文的唯一内容源。Markdown 引用的本地 PNG/JPEG 也作为冻结输入记录路径与 SHA-256。正文或任一图示需要修改时必须重新初始化并审批；远程图片和待生成占位符不得进入正式 master。

### 2. Source registry

JSON 顶层包含 `schema_version: 1` 和 `sources[]`。每项至少包含：

- `source_id`、`title`、`publisher`；
- `published_at`、`retrieved_at`；
- `url_or_file`；
- `source_class`、`read_status`；
- `applicable_entity`、`applicable_period`。

一手来源类别为 `primary_regulator`、`primary_exchange`、`primary_filing`、`primary_company`、`primary_contractual`、`primary_official_statistics`。二手来源类别为 `secondary_research`、`secondary_media`、`secondary_database`；用户材料使用 `user_material`。

搜索摘要不是已读取来源。`read_status` 只能是 `full_text_read` 或 `structured_data_received`。同一规范化 URL 或同一本地文件只能登记一次。source registry 从第一次读取来源时持续维护，不得等正文完成后反向补录；支持解释层来源不要求仅为满足台账而重复搜索。

### 3. Claim ledger

JSON 顶层包含 `schema_version: 1` 和 `claims[]`。只有可能改变核心观点、Bull/Base/Bear、历史—预测桥、估值输入、`thesis breakpoint`、重大治理判断或下一步投资动作的决策事实必须登记。财务数字、比例、数量、同比/环比、客户或供应商集中度、分部/地区数据、股权与重大交易只有被用于上述判断、计算或情景时才进入 claim ledger；用于背景解释且不参与决策推导的一般数字保留在 source registry 和正文 citation 中。

claim ledger 是高影响事实的严格门禁，不是正文中每个事实和数字的穷举索引。不得为了扩大 claims 数量而重新检索，也不得把 B/C 层信息机械升级为决策事实。

每项至少包含：

- `claim_id`、`claim_text`、`claim_type`、`critical`；
- `entity`、`period`、`metric`、`scope`；
- `source_ids[]`、`locators[]`、`status`；
- `delivery_action`。

有数值时增加 `value` 和 `unit`。`entity + period + metric + scope` 是唯一指标键，不得把 `top_1`、`top_5`、不同年度或不同合并范围合并成一个叙述性指标。

## 三、证据分级与交付动作

`claim_type` 使用 `verified_fact`、`management_claim`、`analysis`、`assumption`、`unknown`。

- `verified_fact`：此处仅指进入 claim ledger 的决策事实；`delivery_action` 必须是 `retain`，且至少绑定一个已读取来源和一个具体定位。`verified_primary` 至少绑定一个已读取的一手来源及其页码、章节、表格或字段定位；`verified_secondary` 至少绑定两个不同的二手来源，并分别提供具体定位。定量决策事实必须为 `verified_primary`。
- `management_claim`、`analysis`、`assumption`、`unknown`：只能选择 `retain_with_disclosure` 或 `exclude`。
- `retain_with_disclosure`：必须提供 `decision_use_disclosure`，说明证据边界和不得如何用于决策。
- `exclude`：必须提供 `exclusion_reason`，并从正式 master 的事实和结论中剔除。

二手来源可以解释背景或发现线索，不能单独支撑 claim ledger 内的定量决策事实。来源冲突可以作为 `unknown/conflicted` 披露后保留，也可以剔除；不得继续作为确定事实使用。支持解释层中的普通事实可由一个与问题匹配、已完整读取的权威来源支撑；只有冲突、推介动机、关键预测或升级为决策事实时才补第二来源。

单个条目被安全降级或剔除不阻断其他合格内容。只有下列情况阻断 `content_approved`：

1. claim ledger 内任一 `verified_fact` 缺少适用来源或定位，或者未验证内容仍标为关键或定量 `verified_fact`；
2. 事实等级、状态与 `delivery_action` 不兼容；
3. 降级条目缺少使用边界，或剔除条目缺少理由；
4. 来源、定位、唯一指标键或冻结哈希不合法；
5. 内容审批后修改任一冻结输入；
6. 中文正式报告净正文少于 10,000 个汉字，英文少于 6,000 words，正式报告的 bullet 正文占比超过 20%，存在中文超过 320 个汉字或英文超过 180 words 的正文段落，少于 8 个标准章节结论框、6 张决策型 Markdown 表格或 2 张本地 PNG/JPEG 图示，或者命中明确禁用的口语、第一人称或模板化方法标签；
7. 状态为 `evidence_gap`，即不存在任何可作为已核验事实保留的条目。

## 四、正文结构门禁

workflow 从冻结 Markdown 计算净正文，排除 YAML frontmatter、标题、目录、表格、来源/参考文献章节、URL、citation node、代码块、HTML 注释和 Markdown 标记。中文按汉字计数，英文按 Latin word 计数。所有正式报告执行同一最低篇幅和 bullet 比例门禁，不提供较短正式报告或质量豁免。`evidence_gap` 不得取得 `content_approved`，只能输出资料缺口清单。

正式报告的 bullet 正文占比不得超过 20%。该比例是结构门禁，不替代人工写作质量判断；业务、行业、竞争、财务、预测、治理和估值等核心章节仍必须以连续分析段落完成“判断—证据—机制—反证/限制—投资含义”。至少 8 个决策关键章节用标准结论框明确增强、削弱或限制核心投资观点；中文段落目标为 120–250 个汉字且硬上限为 320 个汉字，英文硬上限为 180 words。至少 6 张 Markdown 表格和 2 张本地图示必须服务于决策，不得用装饰内容凑数。冻结 master 前必须完成一次分析 critic、一次展示 critic、一次纠偏修订和一次跨章节一致性检查；workflow 只验证可确定的正文结构、资产完整性和证据状态，不伪装成专业判断器。

决定投资判断的结论句或结论分句应在冻结 Markdown 中用 `**...**` 选择性强调，通常每 2–3 个正文段落一次、每段最多一处；这是人工写作和 Word 字符样式合同，不设置机械数量门槛，避免为通过检测而制造无意义加粗。客户正文不得出现 workflow 明确列出的模板化方法标签。

## 五、交付状态

- `verified_complete`：存在已核验事实，且没有降级、剔除或未解决冲突条目。
- `verified_partial`：保留了已核验事实，同时存在披露后保留、剔除或冲突条目。
- `evidence_gap`：没有可作为已核验事实保留的条目；只能输出资料缺口清单、来源范围、明确标注的主张/未知项和后续补证动作，不能生成正式报告。

只有 `verified_complete` 和 `verified_partial` 可以在安全处置并通过统一正文结构门禁后取得 `content_approved`。`evidence_gap` 必须在内容审批处阻断，不能取得 `artifact_approved` 或正式 Word。状态表示证据强度，不是排版完成度。

## 六、双状态完成定义

### `content_approved`

同时满足：交付状态不是 `evidence_gap`，冻结输入及本地图示未变化、来源与指标键有效、claim ledger 内所有已核验决策事实具备与状态相符的来源和定位、定量决策事实具备一手来源和定位、所有弱证据条目均已披露后保留或剔除，并且净正文篇幅、bullet 比例、段落上限、章节结论框、表图数量和机构文风通过统一门禁。审批回执记录主语言、正文计数单位、净正文计数、bullet 计数及比例、段落/表图/结论框指标、本地图示哈希和适用阈值，不记录或接受报告档位。

### `artifact_approved`

只能在 `content_approved` 后执行。DOCX、HTML、PDF 或 Markdown 必须绑定同一 master 和内容批准回执。默认 DOCX 由 `documents` 完成 `validate`、全包结构检查、可见内容等价和最终哈希绑定；`issues` 与 `outline` 只在回答具体问题时作为可选诊断，不要求 warning 清零或提供 `page_count`。HTML/PDF 按各自 delivery profile 继续完成链接、浏览器、打印和视觉 QA。

冻结 Markdown 引用的本地 PNG/JPEG 是报告正文内容资产，继续受数量、路径、哈希和嵌入完整性门禁保护；它们不是 DOCX 页面截图或页面视觉验收证据，两类语义不得混用。

没有 `artifact_approved` 不得声明正式文件完成；文件可打开或排版正常不能替代内容与产物两个批准状态。

## 七、来源与正文质量报告

workflow 报告来源登记数、唯一资源数、唯一一手来源数、来源类别分布、事实数量、降级数量、剔除数量、冲突数量，以及关键事实的一手来源和具体定位覆盖率；同时报告主语言、净正文计数、bullet 正文占比、段落上限、结论框、表格、图示、本地图示哈希和统一适用阈值。数量门禁只防止退化为纯文字墙，正式通过仍取决于表图是否真实压缩决策信息。
