# 学术与 Market 共同研究独立内审

## EIC 综合判断

EIC context `agent:root/exec_eic` 未参与 `agent:root/exec_analysis`、
`agent:root/exec_model`、`agent:root/exec_synthesis` 或 `agent:root/exec_compiler`
的生产。它读取同一版
`research-report.md`、BLS/EIA/FERC/SEC/PSC 原件定位、`source-record.json`、
`calculation-output.json`、一次 freshness 记录和旧 finding 后，提出两个具体问题：

1. BLS consumer unit 与 EIA customer account 是否能作为同一总体，使调查 TAM
   成为行政 TAM 的确认值？
2. 基准 NPV 是否从原始现金流、8% 折现率和 t=0..5 时点独立成立；负回报是否在
   报告中被市场规模或机会矩阵弱化？

EIC 分别委派未参与生产的 Market Analysis context
`agent:root/exec_analysis_review` 和 Market Modeling context
`agent:root/exec_model_review`，消费下面的实际结果后形成意见。它没有自行模拟专业复核。

## 独立 Market Analysis 判断

`agent:root/exec_analysis_review` 从 original inputs 读取 BLS 的 135,760,053 consumer
units、每单位 1,833 USD 年均电费，以及 EIA 的 143,144,185 residential customer
accounts 和 244,367m USD 行政收入。BLS 的统计单元是共同消费决策单位；EIA 是
utility 报告账户。二者不是一对一总体，且调查路径保留抽样和整美元舍入限制。

结论：旧表述“BLS independently confirms EIA TAM”过强。可支持的表述是“BLS
提供不同总体和方法的独立 survey estimate，结果高 1.8337898%，差异需要保留和
解释”。EIA 行政收入继续作为市场份额、HHI、CR4/CR8 的唯一分母。该判断关闭
`joint-finding-01` 的定义部分；若未来取得同总体、同期间的独立原件，再重开分母
判断。

## 独立 Market Modeling 复核

`agent:root/exec_model_review` did not rerun `reproduce.py`。它直接读取 original inputs，
按 `135,760,053 × 1,833 / 1,000,000` 得 `248,848.177149m USD`，再按
`(248,848.177149 / 244,367 - 1) × 100` 得 `1.8337898%`。这验证了算术，也确认
不同总体不能被强制调平。

对回报复核，它直接读取基准增量现金流
`[-4564.8403, 11.9029, 22.0249, 32.4771, 43.2699, 54.4141]`，按
`Σ CF_t/(1+0.08)^t, t=0..5` 得 **-4,440.3169m USD**。2029 driver revenue
`11,372.8572m USD` 与 recursive cross-check `11,674.1708m USD` 的
`-301.3136m USD` 差异来自客户确认和 served-share 时点；报告已保留为
`explained_method_difference`，没有把它伪装成计算误差或强制改成同值。

结论：模型算术通过，输入边界没有通过。FPL 住宅分部成本/现金流仍是公司级 proxy，
O1–O5 的项目投资、回报或准入输入仍缺；core gaps remain blocked。市场规模、增长、
BCG 或机会矩阵均不能把负回报情景改写为投资批准。

## Devil's Advocate 与 Integrity

DA context `agent:root/exec_da` 检查最强反论：全国低集中可能掩盖地方垄断边界；
收入增长可能与资本回报为负同时成立；BLS 与 EIA 的接近可能只是不同总体的偶合。
报告已经保留三项张力、反转条件和对应缺口，无需制造额外 finding。

Integrity context `agent:root/exec_integrity` 检查来源、定位、actual/estimate/
forecast 标签和负面结果。BLS 调查估计没有被称为 EIA 披露，住宅 margin/现金流
proxy 没有被称为 FPL 住宅实际，EPA repeal 的 proposed/final-rule-stage/final
publication 状态分开。未发现伪造、错误归因或隐藏反证。

## 修订、复核与交接意见

第一轮只修改受 `joint-finding-01` 影响的 TAM 定义、差异解释和依赖主张；未受
影响的市场分母、集中度、客户/技术工作、风险登记和已验证财务算术保持不变。
两个专业复核 context 都打开了修订后的共同报告并对照原 finding，状态为 closed。
Integrity 要求补录 EPA 否定性时效判断的查询入口；该项已定向修复到市场
`source-record.json#/freshness_check`，EIC 与 DA 消费后均 PASS。
已用内部轮次仍为 1/2，一次 Monitoring 没有重置预算。

EIC 最终意见：共同研究问题及适用方法已完成；bounded survey-precision gap 的影响
已限于 bottom-up 精度；投资/扩张 core gaps 继续阻断对应结论而非阻断本报告的
负面/条件性回答。当前共同报告和支持材料可交 Paper，Paper 不得把这里的 ready
误作投资、Paper 内评、外部五席或最终交付 PASS。
