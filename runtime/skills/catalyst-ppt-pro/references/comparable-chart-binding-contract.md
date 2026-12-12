<!-- Boundary: Standalone Skill runtime reference; defines comparable-statistic and rendered-chart data reconciliation, not valuation selection, visual authorship, UI, or server behavior. -->

# 可比公司统计与图表数据绑定契约

用于 Trading Comps、公司研究同业定位和投行 Pitch 中的同业表、散点图、气泡图。门禁只验证作者已经选择的公司集合、口径和图表数据是否一致；不替作者选择可比公司，也不判断估值结论。

## 1. 可比输入

每个进入同业统计或图表的 `inputs[]` 除基础事实绑定外，还必须声明：

- `entity_id`, `entity_label`：稳定公司标识和展示名称；
- `metric_id`：如 `revenue-growth`, `ebitda-margin`, `ev-revenue`；
- `period`, `basis`, `unit`：比较期间、可比口径和单位。

均值和中位数检查必须声明 `required_period`、`required_basis`、`required_unit`，并通过 `population.included_entity_ids` 精确列出统计样本；目标公司或其他排除对象写入 `excluded_entity_ids`。不得把不同期间、reported 与 adjusted 口径或 `%` 与 `x` 混入同一统计值。

## 2. 模型绑定与实际渲染数据分离

当 `financial_model_map.json` 包含 `chart_bindings` 时，顶层必须声明同目录内的项目相对路径 `chart_manifest_path`。该文件使用 `catalyst.chart-data-manifest.v1`，代表绘图程序实际消费或从最终图表导出的数据，而不是模型作者重复填写的一份期望值。

每个绑定与清单中的图表必须按 `chart_id` 一一对应，并完全一致：

- `chart_type`, `period`, `basis`；
- `category_ids` 与 `category_labels` 的数量、顺序和标签；
- 每个 `series_id` 的 `role`, `metric_id`, `unit`, `display_decimals`；
- 实际渲染 `values` 与对应模型输入按展示精度 half-up 舍入后的值。

气泡图必须同时具备唯一的 `x`、`y`、`size` 三个系列。系列输入顺序必须与类别顺序一致；不得把标签、数值或气泡大小独立手填进 SVG/PPTX。

直接事实图表的系列使用 `input_ids`。敏感性矩阵等派生图表改用 `check_ids`，每个检查必须声明结果元数据、`chart_series_id` 和 `chart_category_id`；同一系列不得同时声明两种绑定。热力图允许多行共享 `row` 角色，实际单元格值仍必须来自已通过的复算检查。

## 3. 来源范围

每个 `chart_bindings[]` 必须声明 `source_range.fact_ids` 和 `source_range.source_ids`，且集合必须与所有系列实际使用的输入完全一致。遗漏一个指标来源或加入未使用来源都会失败。

## 4. 新鲜度与失败条件

`financial_model_gate.py` 会同时哈希模型、事实、证据和图表数据清单。任何类别顺序、标签、系列元数据或实际值变化后，旧 `financial_model_report.json` 都会过期，并由最终生成路由阻断交付。

虚构结构示例：

- `templates/comparable-chart-binding.example.json`：19个同业输入、8项均值/中位数复算和一个气泡图绑定；
- `templates/comparable-chart-data.example.json`：该气泡图的实际渲染数据清单。

复制字段结构，不复制示例公司、数字或估值判断。
