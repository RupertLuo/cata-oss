<!-- Boundary: Standalone Skill runtime reference; defines deterministic DCF and sensitivity reconciliation, not forecast authorship, valuation-method selection, UI, or server behavior. -->

# DCF与敏感性矩阵契约

用于公司研究、投委会、投行 Pitch 和董事会材料中的 DCF。门禁复算作者已声明的现金流和假设，不选择预测、WACC、永续增长率或估值方法。

## 1. 必须闭合的计算链

基础案例至少形成以下连续证据：

1. 每期 FCF 的 `present_value`；
2. 使用未舍入单元格的 `discounted_sum`；
3. `terminal_value_gordon = terminal FCF × (1+g)/(WACC-g)`；
4. 终值折现到估值日；
5. 预测期现值与终值现值形成 Enterprise Value；
6. `EV - debt + cash - NCI + investments` 形成 Equity Value；
7. Equity Value 除以摊薄股数形成每股价值。

不得把页面已舍入的逐年现值再次相加替代模型未舍入总值。报告中的 `calculation_trace` 必须保留逐期 FCF、折现期、现值、终值、终值现值、EV、Equity桥和每股值。

## 2. 输入与有效域

- 预测现金流与债务、现金、NCI、投资使用相同币种和金额单位；
- WACC与g使用小数比例 `ratio`，且 WACC > g，二者均大于-1；
- 预测期序号为严格递增的正整数，数量与现金流数量一致；
- 债务、现金、NCI、投资使用非负幅度，方向由顶层 `sign_convention` 决定；
- 摊薄股数为正且单位为 `million shares`；
- 多期数组用 `fact_period_path` 将每个输入绑定到对应期间。

## 3. 敏感性矩阵

每个 WACC×g 单元格使用独立 `dcf_per_share` 检查，声明：

- `result_metric_id`, `result_currency`, `result_unit`, `result_period`, `result_basis`；
- `chart_series_id` 对应矩阵行，`chart_category_id` 对应矩阵列；
- 与实际页面精度相同的 `display_decimals`。

热力图 `chart_bindings[].series[]` 使用 `check_ids`，不得再复制一套输入或期望值。实际绘图数据继续写入 `catalyst.chart-data-manifest.v1`；门禁逐格比较复算后的展示值、行列坐标、单位、期间、口径和来源范围。

## 4. 示例与交付门禁

- `templates/dcf-sensitivity.example.json`：27个虚构输入、11项基础链检查、9个敏感性单元格；
- `templates/dcf-sensitivity-chart-data.example.json`：3×3实际热力图数据清单。

运行 `financial_model_gate.py` 后，模型、事实、证据和图表清单全部进入报告哈希；最终 `generation_route_gate.py` 只接受当前文件对应的 `passed` 报告。复制结构，不复制示例预测或估值结论。
