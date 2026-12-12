---
# Boundary: Standalone due-diligence-checklist Skill; owns business workflow and delivery semantics, not spreadsheet, storage, or UI implementations.
name: dd-checklist
description: >-
  Create or update a due-diligence request list, evidence log, and closure
  tracker with owners, priorities, statuses, deadlines, evidence links,
  completion criteria, and escalation actions. Use for DD checklists,
  data-room gap lists, or evidence tracking; not for narrative conclusions or
  meeting questions.
  中文触发词：尽调清单。
---

# 尽调检查清单（DD Checklist）

<!-- delivery-profile-contract:start -->
## 交付格式合同

默认正式交付为可打开、可复核的 XLSX。执行前依次读取本包内的 `assets/delivery-profile.yaml`、`assets/tracker-profile.yaml` 与 `assets/xlsx-profile.yaml`；Sheet、公式、输入/输出、检查项和视觉格式只以这些 YAML 为准。使用已声明依赖的 `xlsx` Skill 物化并验证文件；本 Skill 不自行发现或替换电子表格实现。

用户明确要求且 `delivery-profile.yaml` 声明支持的格式优先于默认格式。只有实际工作簿已生成，并完成严格打开、公式/错误、Sheet 合同和每个客户可见 Sheet 的渲染检查后，才能声明 XLSX 已交付；静态 Markdown/CSV 不得冒充可重算模型或完整工作簿。

`examples/format-fixture.yaml` 只用于验证 Sheet、公式、格式和检查项，不是业务结论样本或 Golden Output。

面向中文客户或中文材料时，客户可见标题、字段、说明、状态和检查项默认采用中文主导，仅保留必要英文专业术语或缩写；只有用户明确要求时才逐项中英双语或使用纯英文。正文与数据区必须显式使用白底，浅色仅用于表头、分区、输入、状态和异常提示。列宽优先扩展到足以容纳表头和关键正文，标题与表头在合理宽度下保持单行；正文确需换行时同步增加行高，不得截断或与相邻行重叠。Dashboard 的 P0 启动动作区必须按 profile 中的专属最小列宽生成，其中状态和截止日保持单行，P0 动作、完成信号、升级规则及控制检查发生换行时必须同步提高整行高度，表间空白列必须压缩为窄间隔。DD 明细页的“优先级理由”“请求 / 核验动作”“完成标准”和“下一步”属于长文本主列，必须给予额外列宽并同步提高整行高度，状态文本不得因窄列被拆成多行。无信息空行应删除或压成紧凑间隔，末尾无效格式必须清理到实际内容边界。
<!-- delivery-profile-contract:end -->

## 语言规则

交付语言按以下优先级确定：用户明确指定 > 既有交付物或用户材料的主语言 > 用户 prompt 的主语言 > 中文。用户未指定且无法判定时默认中文。标题、正文、表格、图表、状态和说明保持同一主语言；法定名称、品牌名、证券代码、英文专业术语、缩写、Skill ID、文件名、API 和代码标识可保留原文。对应 delivery profile 对语言有更具体要求时，以 profile 为准。

## 目标与边界

把交易范围、行业风险和已有资料盘点转换为可执行的尽调请求与审阅清单。每个条目都要说明请求或核验什么、为何重要、完成标准、当前状态、资料依据、负责人和下一步；不得把“文件已收到”写成“已经完成尽调”，也不得把资料缺失直接写成已证实红旗。

本 Skill 负责清单内容、行业适配、优先级和状态解释，不负责作出法律、税务、财务或投资决定，不拥有应用状态服务、数据库、registry、spreadsheet writer 或文件下载能力。

## 组合边界

**REQUIRED SUB-SKILL:** Use evidence-draft when checklist 状态、finding 或完成判断依赖用户文件、网页、数据房材料、合同条款、财务数据或其他可核验事实。

## 可选结构化数据补充

当 `tushare-financial-data` 已安装且可用时，仅可按需查询 A 股公司公告元数据和文档线索，不构成本 Skill 的前置依赖：

- 先通过权威来源核验准确证券代码；公告线索可用于补充待请求、待核验事项，形成 finding 前必须读取并核验实际公告内容，记录来源与截至日。
- 公开公告不得证明任何数据房文件已经“收到”“审阅中”或“审阅完成”，也不得替代项目文件盘点和真实审阅记录。
- 该 Skill 不可用、返回空值或权限不足时只记录公开信息缺口，不得改变清单状态或阻断清单工作流。

## 按需读取资源

| 文件 | 何时读取 | 用途 |
| --- | --- | --- |
| `references/scope-and-prioritization.md` | 新项目、范围变化、行业适配或重排 P0/P1/P2 时 | 工作流、行业条件、优先级和条目写法 |
| `references/state-evidence-and-findings.md` | 新建或更新 tracker、解释状态、记录 finding 时 | 状态、证据、owner 和 finding 边界 |
| `references/delivery-and-failure.md` | 用户要求 Excel/CSV/周报，或材料、Evidence、文件生成失败时 | 交付格式、降级和真实完成条件 |

## 输入

开工前确认或从材料中提取：

1. 标的、主体范围、行业和商业模式；
2. 交易类型、拟收购比例、当前阶段和关键决策点；
3. LOI、签约或交割时间表，以及已知 deal breaker；
4. 已有数据房/资料清单及其盘点时间；
5. 需要覆盖的财务、商业、法律、税务、运营、HR、IT/数据、ESG 等工作流；
6. 已确认的 owner、reviewer 和日期，以及仍待确认的项目；
7. 交付语言、是否更新既有清单、是否需要 Excel/CSV/周报。

缺少会显著改变范围或优先级的信息时先追问；用户要求立即出稿时，以明确假设生成工作稿，并把未知 owner、日期、材料和口径标为“待确认”，不能代填。

## 工作流

1. **冻结范围。** 记录交易、主体、阶段、地区、行业和排除项；为每个工作流判断适用、不适用或待确认，并说明理由。
2. **盘点资料。** 把“未提供、已请求、已收到、审阅中、审阅完成”分开。文件名、目录或卖方说明不能替代内容审阅。
3. **生成定制条目。** 从基础工作流出发，加入当前行业和交易真正需要的项目；每项写请求/核验动作、对象、期间、口径和完成标准。
4. **分配优先级。** 按 `P0/P1/P2` 排序并写理由。P0 只用于可能阻断签约/交割、显著影响价值或结构、或有长前置时间的事项。
5. **设置责任与下一步。** 区分已确认 owner/date 与建议 owner/date；未确认时保持空值或“待确认”。
6. **绑定证据。** 状态更新和 finding 只引用真实材料、审阅记录或已核验来源。资料缺失先记录为 gap；审阅发现的事实才进入 finding。
7. **汇总行动。** 输出 P0 首周动作、资料请求/缺口、各工作流进展和需要专业人员判断的事项。
8. **生成交付。** 先形成结构化核心表；用户要求文件时再按交付 reference 生成 Excel、CSV 或周报，并只声明实际生成和验证成功的格式。

## 核心字段

用户可见表至少包含：

`检查项 / 工作流 / 适用性 / 优先级 / 状态 / 完成标准 / 资料依据 / 负责人 / 截止日期 / 下一步 / 备注`

建议状态：

`未开始 → 已请求 → 已收到 → 审阅中 → 审阅完成`

红旗或 finding 单独记录，不作为工作进度状态。finding 表至少包含事实、来源、潜在影响、待判断问题、专业 owner、处置建议和当前结论状态；严重程度未经有权专业人员确认时保持“待评估”。

## 交付

默认交付：

- 分工作流的尽调清单；
- P0 首周动作和资料缺口；
- finding / 红旗事项表；
- 各工作流进度摘要；
- 适合交易团队更新的周报格式。

如用户要求 Excel，通常包含财务、商业、法律、运营、HR、IT/技术、ESG、Dashboard 和 Red Flags tabs；只保留适用工作流。Dashboard 完成率只统计达到“审阅完成”且满足完成标准的条目。

## 最低质量检查

- 范围、行业、交易阶段和适用性是否一致；
- 每项是否有具体核验动作和完成标准，而不是泛化主题词；
- P0 是否有明确交易影响或时间理由；
- “已收到”是否没有被误算为“审阅完成”；
- gap、finding、严重程度和处置是否分开；
- owner/date 是否区分已确认与建议；
- 来源、文件、完成状态和链接是否都是真实的；
- 清单是否没有冒充正式尽调结论或专业意见。
