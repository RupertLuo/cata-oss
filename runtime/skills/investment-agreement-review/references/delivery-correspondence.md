<!-- Boundary: Investment-agreement-review delivery-correspondence contract; defines cross-artifact traceability, not legal conclusions or document prose. -->

# 报告—批注—修订对应门禁

正式交付前建立 `delivery-map.json`，把最终独立报告和协议派生件绑定到同一份 `finding-ledger.json`：

```json
{
  "schema_version": 1,
  "type": "investment-agreement-review-delivery-map",
  "finding_ledger_sha256": "...",
  "report": {"path": "<CUSTOMER_OUTPUT>/report.docx", "sha256": "..."},
  "agreement_delivery_manifest": {"path": "<PRIVATE_WORK>/agreement-delivery-manifest.json", "sha256": "..."},
  "report_entries": [
    {
      "finding_id": "P1-001",
      "document_locator": "word/document.xml#tbl1/tr2/tc1",
      "quote": "P1-001"
    }
  ]
}
```

门禁要求：

- 每个 `approval.status = approved` 的 finding 恰有一条报告落点；报告落点实际存在并包含 ID；
- 报告落点使用 skill-local OOXML 清点器给出的 `word/document.xml#tblN/trN/tcN` 定位，不依赖宿主或外部文档 CLI 的私有 path 语法；
- `report_only` 不应生成协议动作；`comment` 恰有一条原生批注；`tracked_edit` 恰有一条批注及一组删除/插入修订；
- 报告、协议执行清单和所有派生件哈希保持当前；协议执行清单的源文件集合与清点文件完全一致；
- 独立报告包含审阅范围、总体判断、八列条款核对表、跨文件冲突、补充材料、人工复核、审阅视角及“不构成正式法律意见”边界；
- 未批准、被拒绝或不存在的 finding 不得混入报告、批注或修订映射；
- 任一映射或哈希失败即阻断正式完成，不得把局部成功说成完整交付。

`delivery-map.json` 和协议执行清单属于私有运行证据，包含内部绝对路径，不得直接交付客户。客户要求对应清单时，运行 `export-customer-summary.mjs` 生成只含文件名、哈希、finding ID 和动作状态的脱敏副本。

校验命令：

```text
node "<SKILL_ROOT>/scripts/validate-delivery-correspondence.mjs" --inspection "<PRIVATE_WORK>/source-inspection.json" --ledger "<PRIVATE_WORK>/finding-ledger.json" --delivery-map "<PRIVATE_WORK>/delivery-map.json" --output "<PRIVATE_WORK>/delivery-correspondence-approval.json"
```
