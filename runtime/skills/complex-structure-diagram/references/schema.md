# 标准数据结构

本文件定义从原始资料到最终结构图之间的中间层。所有可见结论都应能追溯到行级来源。

## 主体表

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| entity_id | 是 | 本次任务内唯一、稳定的主体 ID。 |
| name | 是 | 法定名称或资料披露名称。保留原始中英文表述。 |
| short_name | 否 | 图中展示简称。仅在全称过长时使用。 |
| entity_type | 是 | company, natural_person, fund, partnership, spv, asset, trust, government_body, other。 |
| role | 是 | shareholder, issuer, target, subsidiary, LP, GP, manager, buyer, seller, asset_owner, lender, guarantor, custodian 等。 |
| jurisdiction | 否 | 国家、省市、离岸地、交易所市场等。 |
| status | 否 | active, existing, deregistered, proposed, historical, unknown。 |
| source_ref | 是 | 来源编号、页码、表名、行号、URL、截图，或 qcc envelope 的 profile/module/row 定位。 |
| source_date | 否 | 披露日、查询日、协议日、截图日或 unknown。 |
| notes | 否 | 仅写事实备注，不写无证据结论。 |

## 关系表

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| relation_id | 是 | 本次任务内唯一、稳定的关系 ID。 |
| from_entity_id | 是 | 关系起点。 |
| to_entity_id | 是 | 关系终点。 |
| relation_type | 是 | equity_holding, indirect_holding, control, voting_arrangement, concert_party, management, GP_of, LP_of, fund_manager_of, investment, acquisition, transfer, payment, loan, guarantee, asset_ownership, agreement, subscription, other。 |
| value | 否 | 比例、金额、股数、交易对价、资产或文字值。 |
| value_type | 否 | percent, amount, shares, agreement, asset, unknown。 |
| currency | 否 | CNY, USD, HKD, EUR 等。 |
| direction_label | 否 | 图中连接线标签，例如“持股 22.70%”“出资 3亿元”“转让 60%股权”。 |
| stage | 否 | before, step_1, step_2, after, current, historical, proposed。 |
| confidence | 是 | confirmed, likely, conflicting, unclear。 |
| source_ref | 是 | 来源编号、页码、表名、行号、URL、截图，或 qcc envelope 的 profile/module/row 定位。 |
| source_date | 否 | 与主体表一致。 |
| notes | 否 | 简要说明冲突、假设或限制。 |

## 分组表

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| group_id | 是 | 本次任务内唯一、稳定的分组 ID。 |
| title | 是 | 图中分组标题，例如“前十大股东”“基金投资人”“交易前结构”。 |
| group_type | 是 | shareholder_block, subsidiary_block, fund_layer, transaction_stage, jurisdiction_lane, related_party_cluster, other。 |
| entity_ids | 是 | 有序主体 ID 列表。顺序对应图中从左到右或从上到下。 |
| style_hint | 否 | dashed_box, swimlane, bracket, none。谨慎使用。 |
| source_ref | 否 | 只有分组本身来自资料披露时必填。 |
| notes | 否 | 聚合口径或未解决分组问题。 |

## 待核实表

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| item_id | 是 | 本次任务内唯一、稳定的问题 ID。 |
| issue_type | 是 | stale_source, missing_percentage, conflicting_percentage, ambiguous_entity, suspected_relationship, control_not_proven, missing_date, extraction_limit。 |
| affected_ids | 是 | 相关主体、关系或分组 ID。 |
| description | 是 | 明确说明不确定事项。 |
| recommended_action | 否 | 询问用户、查最新披露、开启企查查、复核协议等。 |
| source_refs | 否 | 相关来源。 |

## RelationshipGraph

最终渲染使用以下统一对象：

```json
{
  "diagram_type": "equity_structure | fund_structure | transaction_structure",
  "title": "string",
  "as_of_date": "string or unknown",
  "entities": [],
  "relationships": [],
  "groups": [],
  "uncertainties": [],
  "source_notes": [],
  "render_options": {
    "orientation": "top_down | left_right | before_after",
    "aggregate_threshold": "string",
    "show_uncertainty_badges": true
  }
}
```

## 规范化规则

- 百分比：内部保留来源精度；展示时通常保留 2 位或 4 位小数，取决于来源风格。
- 股东排序：除非用户另有要求，按直接持股比例从高到低排序。
- 长尾聚合：股权图统一命名为`其余【N】名股东`。只有直接股东全集完整时才计算 N；比例仅允许 `sum-remaining-rows`、满足完整分母证明后的 `residual-to-100`，或 `unknown`，并说明展示精度和四舍五入尾差。
- 主体合并：名称相似不能自动合并，必须有证据证明为同一主体。
- 历史/当前：`stage` 和 `source_date` 要与图中展示标签分开处理。
