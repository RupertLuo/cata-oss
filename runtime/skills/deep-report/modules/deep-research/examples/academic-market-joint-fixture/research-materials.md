# 学术与 Market 共同研究支持材料

## 接受范围与证据入口

同一接受问题是：BLS 家庭支出调查与 EIA/监管/公司材料能够共同支持哪些美国居民
电力市场、FPL 增长和回报结论？输入沿用已核验的
[完整市场材料](../market-research-fixture/research-materials.md)及其原始整理数据、
计算输出和独立复核；没有重新检索所有已核实原文，也没有把旧示例数字冒充现实
结果。

本共同材料保留一个生产 owner 对每项计算：Market Analysis 生产份额、集中度和
简单评分；Market Modeling 生产双 TAM、预测、情景、财务与回报；RoB/方法评价
限制 BLS 调查的解释；Synthesis 只整合依赖和冲突。所有结果进入 one shared report，
不产生两个角色各自的公共报告。

## 十六项角色的实际关系

下表记录本案例实际委派的 canonical subagent task context、读取输入和返回输出，
不是只列角色名称，也不是固定并发槽位。一个角色可在不同阶段再次使用；要求独立的
复核 context 不参与被复核的生产。Runner 场景另以实际 plan/reply 文件和这些材料
完成 `RESEARCH → COMPOSE` 交接；测试回复只授权该受控场景，不是现实研究授权。
为保持发布包可移动，`agent:` 后记录 canonical task path 时省略 UI 的 leading slash。

| 角色 / context | 实际输入 | 实际输出及消费者 |
|---|---|---|
| Research Question / `agent:root/exec_question` | 研究请求、FPL 决策用途、2024/2025–2030 时间边界 | 一个共同核心问题、学术证据子问题、市场/回报子问题 → Mentor、Architect |
| Socratic Mentor / `agent:root/exec_mentor` | Question 的实际输出 | 暴露 consumer unit/customer account、全国/服务区、规模/价值混淆 → Architect |
| Research Architect / `agent:root/exec_architect` | 修正后的 Brief、两 Market 角色的计划前意见 | 同一计划、依赖、一个数值 owner、完成/停止条件 → DA、受控确认 |
| Devil's Advocate / `agent:root/exec_da` | Brief、Blueprint、六类假设；修复后再消费 EIC 结果 | 反对“规模=价值”和总体偷换；定向修复后 PASS → Synthesis、EIC |
| Bibliography / `agent:root/exec_bibliography` | 接受问题、来源族、既有合格检索记录 | BLS/EIA/FERC/SEC/PSC 等注释来源与已执行查询/缺口 → Verification |
| Source Verification / `agent:root/exec_source` | 原件、整理数据、候选主张 | 原文定位、版本、lineage、支持/不支持关系 → Timeline、RoB、方法 owner |
| Timeline / `agent:root/exec_timeline` | 证据卡、EIA/监管原件 | 2024 数据与法规状态基线、supersession 判断 → 方法 owner、Monitoring |
| Risk of Bias / `agent:root/exec_rob` | BLS CE 调查表、拟用 consumer-unit 主张 | 调查均值可用于估计但不可替代行政总体；WTP/态度不受支持 → Synthesis |
| Market Analysis / `agent:root/exec_analysis` | 共同定义、证据卡；再消费 Modeling 实际反馈 | 唯一 EIA 分母、竞争/客户/技术/监管判断与定向修复 → Modeling、Synthesis |
| Market Modeling / `agent:root/exec_model` | 同一分母、假设、Analysis 条件、原始数值 | 双 TAM、SAM/SOM、预测、财务/回报；总体冲突反馈 → Analysis、Synthesis |
| Meta-analysis / `agent:root/exec_meta` | BLS 调查均值、EIA 行政总量、RoB 判断 | 统计对象不可合并的有依据决定；没有伪造共同效应 → Synthesis |
| Synthesis / `agent:root/exec_synthesis` | 所有实际角色输出、方法输出、计算、缺口 | 三项跨方向张力、反证、依赖和定向返工 → DA、Compiler |
| Report Compiler / `agent:root/exec_compiler` | Synthesis 实际输出、原件定位、方法/计算/假设、缺口 | 一份共同可读报告及本支持材料 → Monitoring、独立内审 |
| Monitoring / `agent:root/exec_monitor` | Timeline 基线、主要主张、原件状态 | `pass_count: 1`；发现 2026 repeal stage，只重开受影响监管链 → producer/review |
| Editor in Chief / `agent:root/exec_eic` | 同一报告、一次 freshness、两项 fresh specialist 结果、Integrity | 提问、委派、消费结果并关闭 finding → repair / Paper handoff |
| Research Integrity / `agent:root/exec_integrity` | 报告、原件定位、actual/estimate/forecast 标签 | 未发现伪造/错引；要求并复核 EPA freshness locator → EIC |

## Analysis ↔ Modeling 依赖与定向更新

1. Analysis 固定 `2024 / United States 50 states + DC / residential ultimate
   customer revenue / nominal USD million`；Modeling 才能使用 `244,367m` 做 TAM、
   share 和 forecast 输入。
2. Modeling 从原始 BLS 输入得到 `248,848.177149m`，发现 consumer unit 与
   customer account 不同，触发 **Modeling feedback → Analysis repair**：BLS
  路径改为不同总体的 survey estimate；两种单位 **not interchangeable**，EIA
  保持唯一份额分母。
3. Analysis 把 FPL service territory、州监管、客户/竞争、技术和规则状态送回
   Modeling，后者据此限制 SAM、served share、时间和现金流，不把全国 TAM 当成
   FPL 可得收入。
4. Monitoring 发现监管状态变化时，只重开 Source Verification → Timeline →
   Analysis → 受影响 Modeling scenario → Synthesis → Compiler → independent
   recheck；未受影响的 BLS 乘积、EIA 2024 分母和集中度结果保留。
   查询定位见市场 `source-record.json#/freshness_check`，不是无入口的否定断言。

## 计算与口径核对

| 结果 | 输入 / 方法 | owner | 状态 |
|---|---|---|---|
| EIA TAM `244,367m USD` | EIA EPA 1.2, 2024 residential revenue | Modeling | actual administrative total |
| BLS TAM `248,848.177149m USD` | `135,760,053 × 1,833 / 1e6` | Modeling | survey estimate |
| 差异 `1.8337898%` | `(BLS/EIA - 1) × 100` | Modeling | derived; populations differ |
| HHI/CR4/CR8 | EIA-861 实体收入 / EIA 官方分母 | Analysis | HHI lower bound / shares |
| FPL 2029 base revenue `11,372.8572m` | customer-price-share driver model | Modeling | scenario forecast |
| FPL base NPV `-4,440.3169m` | incremental cash flows, 8%, t=0..5 | Modeling | estimate/scenario |

## 冲突、缺口与预算

- `joint-finding-01`（major）：初稿把 BLS 路径称为 EIA 的确认值，隐含总体等同。
  根因属于 Analysis 的定义/表述并影响 Modeling 分母。第一轮定向修复改为独立
  survey estimate，保留 1.8337898% 差异和 RoB 限制；独立 Analysis/Modeling
  recheck 均关闭该 finding。
- 非核心 bounded gap：BLS 微观抽样误差和完整设计字段不在固定材料；影响
  bottom-up 精度，不影响行政分母与总体不可互换结论。
- 核心 gaps：住宅分部成本/现金流和具体机会投资/准入仍缺；相应投资/扩张结论
  blocked。不能用机会矩阵、限制段落或 N/A 放行。
- 内部修订按 research work batch 0 计：`research_rounds_used: 1`，`research_limit: 2`。Monitoring、换 reviewer、换 worker、
  技术恢复和本次跨方向整合没有重置或增加轮次。

## 八份 Market 来源义务去向核对

| Market 来源 | 本次核对后的研究去向 |
|---|---|
| Market Skill 总说明 | 完整 Market 适用要求、单一报告与角色边界由 DR Skill 和本共同报告承接。 |
| Data Analysis Patterns | 因素、评分、公式、单位与算例分别保留在共享 Analysis/Modeling 方法；实际输入、计算与 owner 见上表及市场计算输出。 |
| Report Structure Guide | 研究对象、指标、假设、反证和缺口已进入本报告/材料；最终章节结构仍交 Paper，不把研究义务整份后推。 |
| Visual Generation Guide | 图所需的时间序列、分母、标签、actual/estimate/forecast 和限制已交接；选图与制作属于 Paper。 |
| Market Research Style | 框、表、标记所表达的风险、机会、比较尺度与限定已在研究材料中给值和依据；视觉样式属于 Paper。 |
| Market Report Template | 模板涉及的规模、竞争、客户、技术、监管、财务、风险与策略对象已由市场报告和本共同导航覆盖。 |
| Formatting Guide | 单位、来源、口径、情景标签、proxy 和负面结论边界随 Research package 交接；排版规则属于 Paper。 |
| Visual Generation Script | 旧 AI 视觉执行链已排除；它不含待补的 DR 研究义务，也未被改造成常驻 Agent。 |

这八项核对的是内容与职责去向，不新增第二套模板、视觉链、计算引擎或市场研究包。

## Paper 消费定位

Paper 从[共同报告](./research-report.md)读取共同结论，从本文件定位角色输入输出、
模型依赖、finding 与预算，从[独立内审](./independent-review.md)读取具体复核问题
和处置，从[角色执行记录](./role-execution.json)读取实际 context 的输入、返回输出与
消费者边，并从[修订历史](./revision-history.json)读取旧/新表述及 recheck。市场各方向
明细、原件定位、原始/整理数据、计算、方法假设、风险与策略矩阵继续由既有市场
报告和支持材料承载；本文件仅提供共同论证的导航和更新关系。
