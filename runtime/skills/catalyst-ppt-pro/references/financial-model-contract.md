<!-- Boundary: Standalone Skill runtime reference; defines deterministic finance-model inputs and validation evidence, not investment assumptions, UI, server behavior, or model routing. -->

# 财务模型与数字勾稽契约

存在交易模型、估值桥、财务预测或大量派生数字时，建立 `financial_model_map.json`，并在绘页前运行确定性数字门禁。门禁只复算已声明公式；不得在脚本中选择估值方法、补造假设或替代金融判断。

## 1. 三层可信链

每个进入勾稽的输入必须同时满足：

1. `value` 通过 `fact_id` 和 `fact_value_path` 精确绑定到 `facts.json`；
2. `source_ids` 在 `evidence_map.json.sources` 中存在，且每个 `(fact_id, source_id)` 都有映射；
3. 事实状态为 `verified`，或为带有页面可见 `qualification` 的 `qualified`。`unverified` 与 `conflicted` 不得进入关键数字。

`currency`、`unit`、`period` 必须在输入和事实之间一致。派生事实也要保留来源与 `derivation`，不能因经过公式就失去证据链。

## 2. 顶层字段

`financial_model_map.json` 使用 `catalyst.financial-model-map.v1`，至少包含：

- `model_id`, `as_of_date`, `currency`, `unit`；
- `model_source.location`, `model_source.refreshed_at`, `model_source.source_ids`；
- `sign_convention`；
- 非空 `inputs` 与 `checks`。

EV→Equity 固定使用正数输入和以下符号约定：债务、少数股东权益为扣减项；现金、联营/其他投资为加回项。不要通过输入负数来隐式反转符号。

## 3. 输入字段

每个 `inputs[]` 至少包含：

- `input_id`, `label`, `value`；
- `fact_id`, `fact_value_path`, `source_ids`；
- `currency`, `unit`, `period`；
- 仅当事实为 `qualified` 时使用的非空 `qualification`。

`fact_value_path` 使用 JSON Pointer，例如标量事实为 `/value`，对象内字段可为 `/value/revenue_mn_cny/0`。
当一个事实数组的各元素期间不同，额外使用 `fact_period_path` 精确绑定同一元素的期间，例如 `/value/0/period`；不得只依赖事实顶层的期间范围。

## 4. 校验字段与运算

每个 `checks[]` 必须输出 `check_id`, `operation`, `formula`, `expected`, `actual`, `display_decimals`, `tolerance`, `critical`, `status`。其中：

- `expected` 是按 `display_decimals` 使用 half-up 舍入后的公式值；
- `actual` 是页面、表格或图表实际展示值，不是未经展示的模型中间值；
- 当展示值本身也是事实或另一条桥的输入时，用 `actual_input_id` 绑定，避免相同数字在两条链中各自漂移；
- `status` 是作者声明，门禁会重新计算，声明与结果不一致仍失败；
- `formula` 必须使用人可读表达，不能只写“见模型”。

支持的确定性运算：

| operation | 结构 | 计算规则 |
| --- | --- | --- |
| `sum` | `input_ids` | 所有输入相加 |
| `mean` | `input_ids` | 所有输入的算术平均值 |
| `median` | `input_ids` | 排序后的中位数；偶数项取中间两项平均 |
| `moic` | `groups.investments`, `groups.proceeds` | 总回收除以投入资本绝对值 |
| `irr` | `input_ids`, `period_input_ids` | 来源绑定的年度现金流与时点对应的年化IRR（百分比） |
| `difference` | `input_ids` | 首项依次减去后续项 |
| `ratio` | 两个 `input_ids` | 首项除以第二项 |
| `cagr` | 两个 `input_ids` + `parameters.periods` | `(end/start)^(1/periods)-1` |
| `balance` | `groups.sources`, `groups.uses` | Sources 合计减 Uses 合计 |
| `discounted_sum` | `groups.values` + `roles.discount_rate` + `parameters.periods` | 各期数值折现后的未舍入总和 |
| `present_value` | `roles.value`, `roles.discount_rate` + `parameters.periods` | `value/(1+r)^periods` |
| `terminal_value_gordon` | `roles.cash_flow`, `roles.discount_rate`, `roles.growth_rate` | `FCF×(1+g)/(r-g)`，且 `r>g` |
| `dcf_per_share` | 预测现金流组、WACC/g、完整EV桥与摊薄股数 | 逐期折现、终值折现、EV→Equity并计算每股价值 |
| `ev_to_equity` | 五个具名 `roles` | `EV - debt + cash - NCI + investments` |
| `per_share` | `roles.equity_value`, `roles.diluted_shares` | 股本价值除以摊薄股数 |

禁止任意表达式执行或 `eval`。新增运算必须在确定性脚本与错误注入测试中显式实现。

同业统计可额外声明 `required_period`、`required_basis`、`required_unit`、`required_currency`，以及 `population.included_entity_ids` / `excluded_entity_ids`。门禁会拒绝混用期间、口径、单位或错误纳入目标公司。涉及图表时继续执行 [comparable-chart-binding-contract.md](comparable-chart-binding-contract.md)。

DCF与敏感性矩阵继续执行 [dcf-sensitivity-contract.md](dcf-sensitivity-contract.md)。`dcf_per_share` 要求预测期序号严格递增，WACC与g使用`ratio`，WACC必须大于g，现金流和EV桥币种/单位一致，桥接项使用非负幅度，摊薄股数为正。

MOIC/IRR继续执行 [moic-irr-contract.md](moic-irr-contract.md)。没有来源绑定的投入、回收及现金流时点时，不创建占位模型、不套用虚构示例，按无模型任务记录为 `not-applicable`。

## 5. 容差纪律

`tolerance` 同时声明非负的 `absolute` 与 `relative`。绝对容差不得超过展示最小单位的一半，例如一位小数最多 `0.05`、两位小数最多 `0.005`；相对容差不得超过 `0.000001`。容差只吸收展示舍入，不得掩盖模型错误。

## 6. 执行与新鲜度

生成报告：

```bash
python3 "<skill-dir>/scripts/validate/financial_model_gate.py" \
  financial_model_map.json facts.json evidence_map.json \
  --output analysis/financial_model_report.json
```

报告使用 `catalyst.financial-model-gate.v1`，逐项保存公式、输入事实/来源、复算值、展示期望值、实际值、容差和失败原因，并保存模型、事实和证据三份输入文件的 SHA-256；若声明图表绑定，还会保存实际图表数据清单的 SHA-256。交付前重新验证报告新鲜度：

```bash
python3 "<skill-dir>/scripts/validate/financial_model_gate.py" \
  financial_model_map.json facts.json evidence_map.json \
  --verify-report analysis/financial_model_report.json
```

任一输入变化都会使旧报告失效。最终 `generation_route_gate.py` 按项目条件执行：不存在 `financial_model_map.json` 时记录 `not-applicable`，不得阻断普通任务；存在模型时必须同时存在 `facts.json`、`evidence_map.json` 和 `analysis/financial_model_report.json`，且报告为 `passed`、全部已声明输入哈希新鲜，否则禁止交付。
