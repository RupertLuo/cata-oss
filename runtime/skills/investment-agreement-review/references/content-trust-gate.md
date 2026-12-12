<!-- Boundary: Investment-agreement-review source-coverage contract; defines inspection and fail-closed evidence rules, not legal conclusions or document formatting. -->

# 来源覆盖与内容信任门禁

本门禁防止两类致命错误：协议已有文字却被报告说成“没有”，以及只读了正文一部分却声称完成全文审阅。

## 目录

- [1. 先清点，后判断](#1-先清点后判断)
- [2. 覆盖状态进入唯一 finding 台账](#2-覆盖状态进入唯一-finding-台账)
- [3. 原始标记不能静默消失](#3-原始标记不能静默消失)
- [4. 否定性结论必须真实复检](#4-否定性结论必须真实复检)
- [5. 正式门禁](#5-正式门禁)

## 1. 先清点，后判断

对本轮全部 DOCX 一次运行：

```text
node "<SKILL_ROOT>/scripts/inspect-source.mjs" --input "<AGREEMENT_A.docx>" --input "<AGREEMENT_B.docx>" --output "<PRIVATE_WORK>/source-inspection.json"
```

清点器只读取 OOXML，不接受/拒绝修订，不作法律判断。必须阅读：

- `source-inspection.json`；
- 每个 `source-*.visible-text.txt`；
- 有内容时的 `source-*.deleted-text.txt` 和 `source-*.comments-text.txt`。

清点范围包括正文、表格、页眉页脚、脚注尾注、批注、未接受插入/删除、突出显示、占位符、空表、签署标记、嵌入对象、外部关系及候选无效交叉引用。正文表格已进入 visible corpus；批注和删除内容保留独立语料，防止最终视图静默掩盖谈判信息。

下列情形不能正式完成：

- 文件损坏、加密或不是受支持的 DOCX；
- 扫描件需要 OCR 但 OCR 未完成；
- 存在嵌入对象/附件而未审阅；
- 控制版本无法确定且未并列审阅；
- 清点后原件、可见文本、删除文本或批注文本哈希变化。

## 2. 覆盖状态进入唯一 finding 台账

v1.3 不再建立第二份 `review-evidence.json`。全部覆盖状态写入 `finding-ledger.json`：

- `inputs`：源文件哈希、控制版本状态、审阅视图、OCR 和嵌入对象处置；
- `review_layers`：交易结构、文件体系、条款文字；
- `coverage`：15 类专业覆盖；
- `source_dispositions`：批注、修订、占位符和候选无效交叉引用逐项处置；
- `findings`：证据、反证、法源、动作和人工复核。

15 类覆盖必须精确包括：

1. 文件版本与范围；
2. 主体与交易范围；
3. 经济条款与 cap table；
4. 付款、交割与先决条件；
5. 治理与控制；
6. 业绩调整与公式；
7. 转让、退出与后续收购；
8. 陈述保证与承诺；
9. 赔偿、违约与救济；
10. 保密、信息义务与救济；
11. 终止、争议与通用条款；
12. 附件、占位符、批注与修订；
13. 跨文件冲突；
14. 算术、税基与交叉引用；
15. 法律、监管与人工复核。

正式台账不允许 `blocked` 覆盖。`not_applicable` 必须说明基于本轮交易事实的不适用理由，不能用来跳过审阅。

保密、信息义务与救济另行逐项记录：义务主体/范围、例外与强制披露、存续期、赔偿与责任限制、禁令/保全、返还/销毁、违约后果与对称性。

## 3. 原始标记不能静默消失

清点器发现的每条批注、修订、占位符和候选无效交叉引用都必须在 `source_dispositions` 中使用唯一 key 处置。处置为问题时关联现有 `finding_id`；不升级时写明原因。

批注含金额、比例、价格、估值、分红、回购、赎回、收购、补偿、赔偿、违约金、对赌、现金、口头默契或 side letter 等经济信号时：

- 标记 `materiality: material_economic`；并且
- 关联至少一个 P0/P1 finding，或写 `not_escalated_reason`。

仅把重大经济批注放在附表而不进入核心风险，门禁必须失败。

## 4. 否定性结论必须真实复检

每个涉及缺失的 finding 在 `counterevidence` 中记录：

- `scope_source_ids`：缺失结论必须覆盖本轮全部源文件；
- `original_queries`：原词检索；
- `synonym_queries`：至少一组不同的同义表达；
- `matches`：相关命中、定位、短引文和源文件哈希；
- `status`：`checked_no_conflict`、`found` 或明确不适用。

`validate-finding-ledger.mjs` 会亲自对可见正文、删除内容和批注语料执行两轮逐字检索，不只相信台账写了“已检索”。

- `confirmed_absence`：全源文件两轮均无命中；
- `qualified_absence`：有相关文字、版本/范围受限或证据不足，只能写“当前可检索范围内未定位到”等限定表述；
- 找到相关条款：禁止“没有、未约定、不存在”等绝对结论，应改为保护不足、主体/范围不同或跨文件冲突。

独立报告中每条否定性文字所在段落/表格行必须带 `〔NEG-finding_id〕`。`validate-delivery-correspondence.mjs` 会再次检查最终 DOCX：无标记、引用未批准 finding、限定 finding 却写绝对“没有”，均阻断正式交付。

## 5. 正式门禁

```text
node "<SKILL_ROOT>/scripts/validate-finding-ledger.mjs" --inspection "<PRIVATE_WORK>/source-inspection.json" --ledger "<PRIVATE_WORK>/finding-ledger.json" --output "<PRIVATE_WORK>/finding-ledger-approval.json"
```

最终业务门禁必须重新核对冻结哈希并运行报告—批注—修订对应检查；Word 的 artifact-bound 结构结果由 `documents` Skill 提供。截图、页面图像或视觉质量不改变来源状态、否定性结论、finding 批准或内容可信度。旧 schema v1 仅作为历史回归兼容，不是 v1.3 正式完成路径。

门禁能证明来源、覆盖、检索和映射闭合，不能证明法律判断本身必然正确；效力、监管、税务、会计、登记实践和重大计算仍需相应专业人士复核。
