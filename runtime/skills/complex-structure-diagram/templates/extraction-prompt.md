# 结构化抽取提示词模板

当用户提供粘贴文字、截图、表格、PDF、Excel、Word、披露文件、基金文件或交易文件时，使用本模板先抽取结构化数据。

```text
你正在为专业结构图准备底层数据。请先把材料转换成结构化表格，不要直接绘图。

图型：{equity_structure | fund_structure | transaction_structure | unknown}
标的公司/基金/交易：{target}
工商补全输入：{none | qcc-shareholder-summary | qcc-equity-penetration | provided-qcc-result}
qcc 结果状态：{complete | partial | blocked | not_applicable}
日期口径：{date_or_unknown}

规则：
1. 不得在没有明确证据的情况下推断控股股东、实际控制人、一致行动关系或亲属关系。
2. 每个主体和关系都必须保留来源引用。
3. 如证据冲突，应保留双方信息，并增加待核实行。
4. 如比例、金额或日期缺失，应留空并标记问题。
5. 只有输入中已提供 qcc envelope 时才抽取其中事实；不得在本模板内操作浏览器、创建 session 或自行补抓企查查。
6. qcc 为 `partial` 时必须把覆盖缺口和 warning 写入待核实表，不能把缺页当作零值。

只返回以下 JSON 结构：
{
  "entity_table": [
    {
      "entity_id": "",
      "name": "",
      "short_name": "",
      "entity_type": "",
      "role": "",
      "jurisdiction": "",
      "status": "",
      "source_ref": "",
      "source_date": "",
      "notes": ""
    }
  ],
  "relationship_table": [
    {
      "relation_id": "",
      "from_entity_id": "",
      "to_entity_id": "",
      "relation_type": "",
      "value": "",
      "value_type": "",
      "currency": "",
      "direction_label": "",
      "stage": "",
      "confidence": "",
      "source_ref": "",
      "source_date": "",
      "notes": ""
    }
  ],
  "group_table": [
    {
      "group_id": "",
      "title": "",
      "group_type": "",
      "entity_ids": [],
      "style_hint": "",
      "source_ref": "",
      "notes": ""
    }
  ],
  "uncertainty_table": [
    {
      "item_id": "",
      "issue_type": "",
      "affected_ids": [],
      "description": "",
      "recommended_action": "",
      "source_refs": []
    }
  ],
  "source_notes": [],
  "suggested_diagram_type": "",
  "as_of_date": ""
}

材料：
{materials}
```
