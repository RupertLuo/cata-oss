<!-- Boundary: Investment-agreement-review finding data contract; defines evidence and action provenance, not legal conclusions or customer-specific drafting. -->

# v1.3 finding 唯一事实契约

正式审阅只允许存在一份 `finding-ledger.json`。报告、批注和修订都消费其中同一组已批准 finding；不得另外维护“报告问题表”“批注问题表”或脚本私有问题清单。

## 目录

- [1. 顶层结构](#1-顶层结构)
- [2. finding 最低字段](#2-finding-最低字段)
- [3. 结论和反证](#3-结论和反证)
- [4. 动作分流](#4-动作分流)
- [5. 原始标记处置](#5-原始标记处置)

## 1. 顶层结构

```json
{
  "schema_version": 2,
  "type": "investment-agreement-review-finding-ledger",
  "source_inspection_sha256": "...",
  "review_context": {
    "perspective": "买方",
    "applicable_law": "中华人民共和国法律；效力问题由交易律师复核",
    "transaction_routes": [
      {"type": "equity_transfer", "reason": "交易实质包含老股转让"}
    ]
  },
  "inputs": [],
  "review_layers": [],
  "coverage": [],
  "findings": [],
  "source_dispositions": {
    "comments": [],
    "revisions": [],
    "missing_cross_references": [],
    "placeholders": []
  }
}
```

`source_inspection_sha256` 必须是本轮 `source-inspection.json` 的实际哈希。`inputs` 必须与清点文件的源文件集合完全一致，并逐一记录源文件哈希、控制版本状态、审阅视图、OCR 状态和附件/嵌入对象处置。

`review_layers` 精确覆盖：

- `transaction_structure`：交易闭环、主体、标的、资金与控制权；
- `document_system`：主协议、补充协议、附件、批注、修订及文件优先级；
- `clause_text`：定义、公式、交叉引用、权利义务和文字一致性。

`coverage` 精确覆盖 `content-trust-gate.md` 规定的 15 类专业审阅范围；正式交付不允许 `blocked`。保密、信息义务与救济为 `reviewed` 时，必须包含该 reference 规定的 7 个专项检查键。

## 2. finding 最低字段

每个 finding 必须包含：

- `finding_id`、`priority`、`conclusion_type`、`evidence_strength`；
- `source_refs`：涉及文件的 `source_id` 与原件 SHA-256；
- `primary_location`：源文件、哈希、条款定位、短引文；
- `fact_components`：可分别回到原文的事实分量及证据；
- `counterevidence`：原词检索、同义词二次检索、相关命中及处理结论；
- `claim`、`risk`、`consequence`、`recommendation`；
- `legal_authority`：是否需要法源、核验状态、官方来源、效力状态和核验日；
- `cross_file_links`：跨文件冲突的双向 finding 引用；
- `action`：`report_only`、`comment` 或 `tracked_edit`；
- `approval`：finding 是否获准进入正式交付；
- `human_review`：复核角色、理由、最晚节点和状态。

P0/P1 的每个事实分量都必须有至少一条逐字可检索的短引文。来源清点同时生成 `source-*.located-records.jsonl`；校验器不仅检查引文是否在整份文件中出现，还要求引文确实位于所填 `word/...#pN` 或 `word/comments.xml#comment[id]` 定位符。空表格单元格不能用一句“表格为空”代替证据：在行标题引文之外，须在对应 evidence 的 `structural_checks` 中逐格登记 `word/...#tblN/trN/tcN` 和 `empty_table_cell`，由清点索引验证。引文只能证明其所在事实分量，不能替代复合结论中的其他事实。

## 3. 结论和反证

`conclusion_type` 只允许：

- `confirmed_text_error`：可由文本本身确定的错误；
- `drafting_defect`：编号、交叉引用或表达层面的确定性缺陷；
- `cross_file_conflict`：两个或以上文件事实不一致；
- `risk_gap`：已有安排保护不足或存在风险；
- `confirmed_absence`：全语料两轮检索均无相关命中；
- `qualified_absence`：检索范围、版本或相关文字使缺失结论只能限定表达；
- `legal_interpretation`：依赖法律效力或适用判断；
- `commercial_choice`：需要当事人决定的商业变量；
- `structural_risk`：不能靠局部文字替换解决的交易结构问题。

“没有、未约定、不存在”等绝对缺失结论只能使用 `confirmed_absence`，并且原词与同义词两轮检索均无命中。只要发现相关文字，就必须使用 `risk_gap`、`qualified_absence` 或冲突结论并解释命中。

`cross_file_conflict` 至少拆成两个事实分量，覆盖至少两个不同源文件；相关 finding 必须在双方 `cross_file_links` 中互相引用。

`legal_interpretation` 必须至少登记一个官方来源，并写明发布机关、标题、URL、效力状态和核验日期。无法核验时只能保留为待核验、限定结论并要求人工复核，不能输出确定性法律意见。

## 4. 动作分流

- `report_only`：重大结构问题、法律效力判断或无法可靠锚定的事项；
- `comment`：未知金额、比例、期限、主体、附件、谈判选择，以及需要客户/律师确认的事项；
- `tracked_edit`：仅限 `confirmed_text_error` 或 `drafting_defect`，证据强度必须为 `confirmed`，精确锚点只能命中一次，查找和替换文本均不得含未决占位符。

`commercial_choice`、`structural_risk`、`legal_interpretation`、任何缺失结论、未核实结论和跨文件冲突都不得直接执行修订。

生成器只能执行 `approval.status = approved` 的 finding。批准状态不等于人工法律确认；是否需要人工复核由 `human_review` 独立记录。不得伪造批准人、审阅人或完成时间。

## 5. 原始标记处置

清点器发现的每条批注、修订、占位符和候选无效交叉引用必须在 `source_dispositions` 中逐条处置，并引用现有 `finding_id` 或写明不升级理由。批注是否属于 `material_economic` 必须由审阅者结合交易语境在台账中判断；脚本中的词语命中只能产生复核警告，不能替代实质性分类。台账一旦标为 `material_economic`，必须升级到 P0/P1 或填写 `not_escalated_reason`。缺项、重复项、未知项或空理由都会阻断正式完成。

校验命令：

```text
node "<SKILL_ROOT>/scripts/validate-finding-ledger.mjs" --inspection "<PRIVATE_WORK>/source-inspection.json" --ledger "<PRIVATE_WORK>/finding-ledger.json" --output "<PRIVATE_WORK>/finding-ledger-approval.json"
```

校验器只能证明台账结构、哈希、定位符—引文绑定、覆盖和动作规则闭合，不能证明法律或商业判断本身正确。
