# 美国家庭电力支出证据能否支持 FPL 市场与回报判断？

## 结果对应表

| 项目 | 内容 | 状态 | 报告位置 |
|---|---|---|---|
| 用户原话 | “Jointly assess household evidence, the FPL market, and returns.” | — | — |
| 核心问题 | BLS、EIA、监管与公司证据共同能支持什么 | — | 研究问题与结论 |
| 受众与用途 | 研究者与战略复核者；界定可支持的市场、增长与回报结论 | — | — |
| 范围 | 包含 2024 BLS 家庭支出与 EIA 居民收入证据；美国全国，区分 Florida 与 FPL 服务区；排除缺少项目级成本、现金流与准入数据的投资批准 | — | 研究问题与结论；同一计划下的方法与输入 |
| 市场规模与分母 | EIA `244,367m USD` 为唯一分母；BLS 路径 `248,848.177149m USD` 高 `1.8337898%`，两总体不可互换 | 已回答 | 研究问题与结论；跨方向综合、冲突与模型反馈 |
| 竞争结构 | 全国低集中不等于 FPL 服务区可自由竞争；开放竞争判断缺州级选择证据，不作出，取得各州零售选择原件后才能关闭 | 已回答；开放竞争判断为撤回的结论 | 研究问题与结论 |
| 增长与回报情景 | 基准 2029 收入 `11,372.8572m USD`，增量 NPV `-4,440.3169m USD`，项目期内未回收 | 已回答 | 研究问题与结论 |
| 投资或扩张判断 | 不作出；未关闭的核心缺口是 FPL 住宅分部实际成本与现金流、项目投资与准入输入，取得这些原件并重算 NPV/ROI 后才能关闭 | 撤回的结论 | 缺口、限制与放行边界 |
| 问题之外的内容 | 无 | — | — |
| 与计划的偏离 | 无 | — | — |
| 保留的缺口及影响 | BLS 微观抽样误差与完整设计字段缺失，只限制 bottom-up 精度；住宅分部成本、项目回报与州级选择证据缺失，投资或扩张判断撤回 | 有界缺口；撤回的结论 | 缺口、限制与放行边界 |
| 完整报告 | [research-report.md](./research-report.md) | — | — |

## 研究问题与结论

本报告在同一问题下消费既有学术方法工作与完整市场工作：BLS Consumer
Expenditure Survey 的家庭支出估计能否与 EIA 行政收入共同支持美国居民零售
电力市场规模，并进一步支持 FPL 的增长与回报判断？研究截止日为 2026-09-07，
市场观察期以 2024 年为基准，预测期为 2025–2029（财务）和 2025–2030
（市场）。

结论分三层。第一，EIA 2024 年美国 50 州和 DC 的居民终端售电收入
`244,367m USD` 是本报告的市场分母。BLS 调查的 `135,760,053 consumer units ×
1,833 USD/year` 得到 `248,848.177149m USD`，高 `1.8337898%`。两条路径相互
参照，但 consumer unit 与 utility customer account **not interchangeable**；调查
估计不能被改写成 EIA 行政收入的独立精确复现。

第二，全国低集中不等于 FPL 所在服务区可自由竞争。EIA-861 的 1,436 个正收入
实体覆盖官方分母 97.4825%，对应 HHI 下界 90.4477、CR4 12.4309%、CR8
19.2169%；FERC 与 Florida PSC 原文同时表明州级管辖、配电网络和服务区域约束。
因此全国结构结论不能直接替代地方准入与份额判断。

第三，市场规模不能自动变成投资价值。基准情景的 2029 driver-model revenue 为
`11,372.8572m USD`，但在住宅分部成本和现金流只能由公司级数据按收入份额估计
时，增量 NPV 为 `-4,440.3169m USD`、ROI 为 `-96.4054%`，项目期内未回收。
这些是透明情景而非公司披露或投资建议；O1–O5 仍缺项目级准入、投资或回报核心
输入，对相应投资/扩张结论保持阻断。

## 同一计划下的方法与输入

调查路径读取 BLS 2024 Consumer Expenditure Survey 的 all-consumer-units 数量和
年均电费，并在进入市场规模综合前完成结果适用性评价。该表可支持样本加权的消费
单位数量和平均实际支出，不支持支付意愿、情绪需求、供应商切换意图，也不能证明
与 EIA customer-account 总体相同。缺少调查微观抽样误差与完整设计字段时，
`1,833 USD` 的整美元舍入至少对应约 `±67.88m USD` 的输入显示带；因此 raw 乘积
只用于复算，不能获得超出来源的精度。

市场路径复用已核验的 EIA、FERC、SEC、Florida PSC、IRS、USTR、EPA、OMB、
Supreme Court、NASA 与 Gartner 方法原件，以及完整的
[市场报告](../market-research-fixture/research-report.md)、
[支持材料](../market-research-fixture/research-materials.md)、
[原始整理数据](../market-research-fixture/source-record.json)和
[计算输出](../market-research-fixture/calculation-output.json)。市场定义、双 TAM、
SAM/SOM、历史预测、区域/细分、竞争、生态、价值链、PESTLE、客户、技术、监管、
财务、风险与战略方向均保留；本报告只综合会改变共同结论的依赖，不复制一份平行
市场报告。

Meta-analysis 不适用于把一个调查均值与一个行政收入总量合并为共同效应：二者的
统计对象、误差结构和目的不同。这个有依据的不合并决定不是缺少输入的替代说法；
调查的设计限制仍由 RoB/方法评价进入综合，市场数值仍由其生产 owner 复算。

## 跨方向综合、冲突与模型反馈

Market Modeling 的早期复算发现，把 BLS consumer units 当作 EIA customer
accounts 会让两条 TAM 路径看似可互换，并把调查抽样/舍入误差错误传播到份额分母。
该反馈返回 Market Analysis；后者保留 EIA 行政收入为唯一份额、HHI 和 CR4/CR8
分母，把 BLS 路径改为使用不同总体的独立估计，并在共同报告中保留 1.8337898%
差异而不强制调平。这是 **Modeling feedback → Analysis repair**，不是等所有分析
结束后的孤立模型附件。

反向依赖也成立。Market Analysis 给出的 FPL 受监管服务区、Florida PSC 管辖、
Order 2222 分地区实施、客户留存与竞争边界，限制了 Modeling 的 SAM、served
share、时间和现金流假设。全国 TAM 不能进入 FPL 收入模型作为可得收入；Florida
全州 `19,507.3924m USD` 只是地域机会，FPL 2024 实际居民收入
`9,720.848m USD` 才是当前服务区基准。

共同综合保留三个不能被平均掉的张力：

1. BLS 调查路径较 EIA 高 1.8337898%，差异可由总体定义、调查估计和舍入解释，
   不能据此断言任一来源错误；
2. 全国低集中与地方服务区高约束同时成立，不能从 HHI 下界推出居民自由选择；
3. 收入增长与负回报情景同时成立，增长不充分证明资本投入创造价值。

最强反证是：若取得同总体、同期间、同定义的独立居民收入原件并显著偏离 EIA，
则市场分母需要重开；若取得 FPL 住宅分部实际成本、现金流、项目准入和投资数据，
则公司级 proxy 必须替换，NPV/ROI 与机会状态重新计算。相反，更多市场规模数据
本身不会关闭投资回报缺口。

## 一次时效检查与定向更新

主要分析形成后，Monitoring 复用 Timeline 的 2024 EIA 与监管版本基线，完成
一次 task-scoped freshness pass。检查发现 2025 EPA repeal proposal 后，2026-08-14
Regulatory Plan 已把 repeal 列为 Final Rule Stage；截至 2026-09-07 未检得 final
repeal publication。定位为 EPA current rule-history 页面及 Federal Register API 对
该 repeal 标题的 newest-first 前 20 条定向查询；查询保留 2025 proposed rule 和
2026 Unified Agenda notice，未出现同标题 final rule。定向更新只重开 EPA
operative-status、监管风险、相关情景
限定及共同结论；市场分母、BLS 调查计算、竞争集中度和未受影响财务算术没有重跑。
研究 cutoff 未被静默滚动，也未创建第二次例行监测。

## 缺口、限制与放行边界

非核心有界缺口是 BLS 微观抽样误差与完整设计字段未进入固定材料。它限制 bottom-up
TAM 的精度和调查外推，但不改变 EIA 行政收入作为唯一市场/份额分母，也不阻断
“两总体不可互换”的核心结论。

核心缺口包括 FPL 住宅分部实际成本与现金流、具体机会的项目投资/回报、若要作
开放竞争判断所需的州级选择证据。它们阻断投资或扩张判断，不能通过限制段落、
机会矩阵位置或更换 worker 放行。学术与 Market 两边都实际研究；具体方法按问题
和证据适用性选择，不强制每个方法或固定两边比例。

## 交给 Paper 的研究材料

Paper 消费本受控场景的[接受计划](./accepted-plan.json)、本报告及
[共同支持材料](./research-materials.md)、
[独立内审](./independent-review.md)和
[修订历史](./revision-history.json)、[角色执行记录](./role-execution.json)，并可沿链接
定位既有市场原件、整理数据、计算、
方法、假设与完整方向报告。这是 one shared report 的普通可修订 Research package，
不新增市场平行报告、sealed schema、hash、批准边界或第二套内审。

Paper 可以把两条 TAM、全国/地方竞争张力和增长/回报张力写入正文与图表，但必须
保留 consumer unit/customer account 区别、EIA 分母、actual/estimate/forecast
标签、公司 proxy、核心缺口和反转条件。它不能把负 NPV 软化成正面投资结论，也
不能把本研究报告冒称为 Paper 内评或外部五席审查已经完成。
