<!-- Boundary: Standalone Skill runtime reference; defines optional deterministic return calculations, not investment assumptions, exit forecasts, visual assets, UI, or server behavior. -->

# MOIC与IRR可选契约

本能力没有内置项目、现金流、退出倍数或页面素材。只有用户材料、模型或已获准研究结果同时提供投入、回收和时点时才启用；否则不生成 `financial_model_map.json`，最终路由记录 `not-applicable`。

## 1. 启用条件

至少具备可追溯的：

- 初始及追加投资金额；
- 分红、回收或退出权益价值；
- 每笔现金流对应的年度时点；
- 毛回报/净回报、币种和金额单位口径。

缺一项就向用户说明资料不足，不得从行业惯例、模板或虚构回归数字补齐。

## 2. MOIC

使用 `moic`：

- `groups.investments` 引用负数投资现金流；
- `groups.proceeds` 引用非负分红、回收和退出现金流；
- 结果为 `sum(proceeds) / abs(sum(investments))`，展示单位为 `x`。

门禁拒绝正数投资、负数回收和零投入。MOIC不考虑时间价值，因此持有期变化不能改变同一组现金流的MOIC。

## 3. IRR

使用 `irr`：

- `input_ids` 按时间顺序引用带符号现金流；
- `period_input_ids` 一一对应来源绑定的整年时点，必须从0开始并严格递增；
- 所有现金流币种和单位一致，时点单位为 `years`；
- 当前确定性求解器只接受常规现金流：首个非零值为负、最后一个为正且仅发生一次符号反转。

多次正负反转可能产生多个IRR，不得强行输出单一答案；此类模型应披露限制并改用经人工审阅的XIRR/现金流分析。门禁输出的IRR为年化百分比，并在 `calculation_trace` 中保存现金流、来源时点和根处NPV。

## 4. 图表与虚构回归

MOIC条形图和IRR敏感性热力图使用 `check_ids` 绑定复算结果，并由独立图表数据清单验证实际展示值、行列和来源范围。

`templates/moic-irr.example.json` 与 `templates/moic-irr-chart-data.example.json` 只提供虚构 Project Nova 的最小回归结构，用于证明计算和错误门禁；不得作为真实任务的数据、默认回报或视觉模板。
