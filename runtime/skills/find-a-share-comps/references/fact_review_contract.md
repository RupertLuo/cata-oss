<!-- Boundary: A-share comps fact-review contract; owns research evidence requirements, not DOCX formatting or market-data fetching. -->

# A股可比公司事实门禁合同

正式报告在进入 Word 格式门禁前，必须生成一份 schema v2 内容批准 JSON，并由
`scripts/verify-content-approval.mjs` 验证。批准文件只记录研究证据、事实状态和交付处置，
不得包含字体、表格、页面或段落格式参数。

## 必需对象

- `frozen_content`：冻结 Markdown 的绝对路径和 SHA-256。
- `sources[]`：唯一来源、原始 URL、来源类型、实际打开状态和页码/章节定位。
- `claims[]`：主体、期间、指标、范围、单位、数值/结论、事实状态、交付处置和来源引用。
- `peer_decisions[]`：主可比、相邻参照或排除决定，以及支持业务重合的 claim ID。

`claims[].status` 只允许 `verified`、`inference`、`unverified`；
`claims[].disposition` 只允许 `confirmed`、`context`、`excluded`。

## 硬规则

1. 事实唯一键为“主体—期间—指标—范围—单位”；同一键的交付内容不得出现冲突值，冲突条目必须 `excluded`。
2. 财务事实必须由年报、交易所或监管披露支持，并提供具体定位。
3. 只有 `verified + confirmed` 的事实可以进入确认结论，且必须由一手来源直接支持；搜索摘要和媒体不能单独支撑。
4. `inference` 只能作为明确标注的 `context` 或被 `excluded`；`unverified` 和未核实财务数据必须 `excluded`。
5. 主可比必须至少有一条 `verified + confirmed` 的业务重合 claim；证据不足的公司降为相邻参照或排除。
6. 冻结 Markdown 路径和 SHA-256 必须匹配；正文变化后旧批准失效。
7. 单条证据不足不阻断整份文件，但不得把降级或剔除条目写回确认表、主可比结论或财务结论。
8. 内容批准前必须校验冻结 Markdown 的最终表格矩阵：至少一张表、每张表至少一行正文、最多 6 列且没有空单元格；宽表先拆表，缺失值写 `—` 或 `未披露`。

## 交付状态

- 3–5 家主可比：`verified_complete`。
- 1–2 家主可比：`verified_partial`，如实说明覆盖缺口。
- 0 家主可比：`evidence_gap`，只交付检索范围、排除原因和待补证据，不给出伪造的可比结论。

三个状态都可在内容安全且表格矩阵可交付后进入原有 Word 格式链；`content_approved` 表示没有未验证内容越权进入正式结论，且冻结 Markdown 的表格结构已通过前置门禁。

通过内容门禁只表示证据合同满足，不代表 Word 格式通过；Word 仍执行原有格式链。
