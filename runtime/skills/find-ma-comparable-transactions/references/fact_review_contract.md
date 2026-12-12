<!-- Boundary: Comparable-transactions content-gate contract; owns sample, evidence and calculation requirements, not Word formatting. -->

# 并购可比交易内容门禁

正式 Word 生成前必须提交 schema v2 内容批准 JSON，并通过
`scripts/verify-content-approval.mjs`。门禁验证案例身份、窗口、纳排、来源、倍数和统计，
不选择案例、不改写正文，也不包含任何 Word 格式参数。

## 必需结构

- 冻结 Markdown 路径及 SHA-256 和检索截止日。
- `window_years`：仅允许 3 或 5；扩展至 5 年必须记录三年窗口合格案例数不足 5。
- 唯一来源台账：官方公告、重组/交易报告、估值报告、完成公告或监管文件。
- 稳定 `case_id` 案例台账：公告日、控制权、纳排决定、来源和可计算倍数。
- 统计台账：每种倍数分别列入样本、最小值、最大值和中位数。

## 硬规则

1. 正式样本必须取得控制权、位于声明窗口内并有一手交易文件。
2. 排除案例、窗口外案例和不可靠倍数不得进入任何统计。
3. 每个倍数必须保留同口径分子、分母、期间、币种和各自来源。
4. PE、EV/EBITDA、PS、EV/Sales 等不得混合统计。
5. 区间和中位数由门禁根据列入案例重新计算。
6. 证据不足、窗口外、控制权不成立或披露过薄的案例必须 `exclude` 并记录 `exclusion_reason`；单个案例被排除不阻断其余合格案例交付。
7. 冻结 Markdown 路径和 SHA-256 必须匹配；正文变化后旧批准失效。
8. 内容门禁通过后仍须执行原有 Word 格式门禁。

## 交付状态

- 5–10 个合格案例且至少一组可靠统计：`verified_complete`。
- 1–4 个合格案例，或虽有合格案例但没有可可靠统计的倍数：`verified_partial`。
- 0 个合格案例：`evidence_gap`，只交付检索范围、排除台账和待补证据，不提供估值区间。

三个状态都可在安全纳排后进入原有 Word 格式链；统计始终只能读取 `include` 且倍数可靠的案例。
