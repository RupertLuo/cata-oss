# 两条公开 2×2 计数能否复现 `metafor` 的 log risk ratio，并支持怎样的工具选择？

## 结果对应表

| 项目 | 内容 | 状态 | 报告位置 |
|---|---|---|---|
| 用户原话 | “Reproduce the fixed metafor README log risk ratios and bound what they establish.” | — | — |
| 核心问题 | 固定 README 计数能否复现公布的 log risk ratio 与 sampling variance，包原件又支持怎样的实践者选择判断 | — | 研究问题与结论 |
| 受众与用途 | 方法复核者；核验计算及其实践者市场背景 | — | — |
| 范围 | 包含锁定 `metafor` 提交中 `dat.bcg` 前两行与包元数据；排除系统综述完整性与临床效应推断 | — | 方法 |
| 学术侧：两行能否复现 | 能；两行 `yi`/`vi` 四舍五入后与 README 完全一致 | 已回答 | 结果与论证 |
| Market 侧：包原件支持的选择判断 | 只支持用途、`GPL (>=2)` 许可、`R >= 4.0.0` 运行依赖与分发入口；采用量、份额、价格、成本与竞争数据缺失 | 有界缺口 | Market 工具生态与选择边界 |
| 问题之外的内容 | 两行逆方差共同效应的算法演示，不解释为疫苗有效性 | — | 研究问题与结论；结果与论证 |
| 与计划的偏离 | 无 | — | — |
| 保留的缺口及影响 | 原研究设计信息不足，RoB、GRADE 与临床解释无法进行；市场输入缺失，不计算 TAM、份额或采购建议 | 有界缺口 | 偏倚风险、GRADE 与结论边界；Market 工具生态与选择边界 |
| 完整报告 | [research-report.md](./research-report.md) | — | — |

## 研究问题与结论

本报告回答同一计划下的学术与 Market 两边问题：使用 `metafor` 官方 README 中 `dat.bcg` 的第一、二行公开 2×2 计数，能否独立复现对应的 log risk ratio 及 sampling variance，并界定仅合并这两行时必须满足的前提；固定包原件又能支持怎样的工具生态与选择判断？

答案是能。实际复算得到第一行 `yi=-0.889311333920, vi=0.325584765004`，第二行 `yi=-1.585388657201, vi=0.194581121398`；四舍五入到四位小数，与 README 的 `-0.8893/0.3256` 和 `-1.5854/0.1946` 完全一致。若纯粹演示逆方差共同效应算法，两行合并为 `log RR=-1.325003442245`，即 `RR=0.265802044132`（正态近似 95% CI `0.134121541108–0.526766439463`）。这个合并值不能被解释成 BCG 疫苗有效性结论：选取前两行不是系统综述的纳入过程，且公开计数不足以核验临床可比性、偏倚风险和完整证据体。

## 方法

来源锁定为 `wviechtb/metafor` 提交 [`7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319`](https://github.com/wviechtb/metafor/commit/7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319)，读取日期为 2026-09-07。该版本 `DESCRIPTION` 标记 `metafor 5.1-17`。原始两行及字段方向分别定位于 [`README.md` 第 69–70 行](https://github.com/wviechtb/metafor/blob/7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319/README.md#L69-L70)和[第 85–98 行](https://github.com/wviechtb/metafor/blob/7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319/README.md#L85-L98)。

第一行 Aronson (1948) 的 treated TB+/TB− 为 4/119，control TB+/TB− 为 11/128；第二行 Ferguson & Simes (1949) 相应为 6/300 和 29/274。对每行令 `a,b,c,d` 为上述四格，`n1=a+b`、`n2=c+d`，计算：

```text
yi = ln[(a/n1)/(c/n2)]
vi = 1/a - 1/n1 + 1/c - 1/n2
```

这是官方文档对 `measure="RR"` 的定义，且与锁定版本 [`R/escalc.r` 第 329–354 行](https://github.com/wviechtb/metafor/blob/7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319/R/escalc.r#L329-L354)的实现一致。两行没有零单元格，因此默认只对含零表格加 0.5 的规则未触发。所有计算由 [`reproduce.py`](./reproduce.py) 实际执行，固定输出见 [`calculation-output.json`](./calculation-output.json)。仅两行的共同效应演算使用 `wi=1/vi`，`mu=sum(wi*yi)/sum(wi)`，`Var(mu)=1/sum(wi)`；这一步是方法验收，不等同于证明两项研究可合并。

## Market 工具生态与选择边界

Market Analysis 与 Market Modeling 同时读取锁定提交的完整 [`DESCRIPTION`](https://github.com/wviechtb/metafor/blob/7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319/DESCRIPTION)。
原件第 1–4 行把 `metafor 5.1-17` 定义为 R 的 meta-analysis package；第 6 行要求
`R >= 4.0.0` 并列出 `Depends`，第 7 行列出 `Imports`，第 10 行采用
`GPL (>=2)`，第 16 行列出项目网站、GitHub 与文档网站。
这些事实支持的市场侧结论限于产品用途、开放许可、运行依赖与分发入口：维护者经
这些入口提供软件与信息，R 环境及依赖包构成使用前提。

同一原件没有采用量、装机量、份额、价格、工作流成本或可比竞争产品数据。计划的
两 Market 角色实际检查这些输入后，将其保留为具体证据缺口；因此本报告不计算
TAM/SAM/SOM、采用率、价格、成本或竞争份额，也不把“可复现”推成市场领先或
采购建议。取得兼容口径的采用时序、用户调查、成本与替代工具原始资料后，才可
开展相应比较。这是按问题和证据选择方法，不是取消 Market 侧研究。

## 结果与论证

第一行得到 `RR=0.410938654841`、`log RR=-0.889311333920`、variance `0.325584765004`；第二行得到 `RR=0.204868154158`、`log RR=-1.585388657201`、variance `0.194581121398`。两行共同效应权重分别为 `3.071396783531` 与 `5.139244716109`，合并 variance 为 `0.121793163183`、SE 为 `0.348988772287`。描述性异质性统计为 `Q(1)=0.931479077449, p=0.334478882443`。

这个 p 值不构成同质性证据：两项研究时检验效能很低，而原始 log RR 相差约 0.696。共同效应合并只有在研究估计独立、PICO 与随访窗口足够可比、结局方向一致、共同真实 log RR 假设合理、计数定义一致且两行选择不受结果驱动时才可解释。README 只能支持方向映射和算术复现，不能支持这些临床与设计判断。

## 反证、不能合并与不能核验

最直接的反证是人为截取：`dat.bcg` 在 README 中共有 13 行，本报告只取前两行验收算法。因此，即使两行共同效应区间偏离 RR=1，也不能外推到完整研究集合、目标人群或临床效益。

若任一研究存在零事件格，当前 log RR 和大样本方差式不直接定义；continuity correction 会改变结果，必须预先指定，不能静默选择。脚本将此路径设为显式 `cannot_verify`。若两行来自重叠样本，独立逆方差权重不成立；若结局定义、随访、人群或干预不可比，则返回 `do_not_pool`，并应取得原研究全文核实。字段方向也是可证伪点：若 treated/control 被互换，log RR 会变号；README 已明确本次映射。

## 偏倚风险、GRADE 与结论边界

这两行计数不足以完成 Risk of Bias。`alloc="random"` 只是一项数据标签，不能证明随机序列生成、分配隐藏、盲法、缺失数据处理和选择性报告均为低风险。在真正的证据综合中，RoB 应在使用研究证据前完成；本方法案例的状态只能是“无法从现有材料评价”。

GRADE 面向某一结局的完整证据体。本报告既没有系统检索形成的证据体，也没有原研究层面的必要信息，因此不能授予 GRADE 等级。“不可评价”不等同于“低 certainty”。

最终可支持的结论是：在锁定的官方版本和明确字段方向下，公开 2×2 计数足以复现 README 前两行 log RR 与大样本 sampling variance，共同效应数值也可机械计算；包原件同时支持其用途、许可、运行依赖与分发入口。不能支持的结论包括完整系统综述、BCG 疫苗有效性、临床因果效应、证据确定性等级、两项研究在临床上应当合并，以及采用、份额、价格、成本、竞争领先或采购判断。来源审读、证据卡、Timeline、主张图、反证、唯一新鲜度检查与修订记录见 [`research-materials.md`](./research-materials.md)，独立复核见 [`independent-review.md`](./independent-review.md)。
