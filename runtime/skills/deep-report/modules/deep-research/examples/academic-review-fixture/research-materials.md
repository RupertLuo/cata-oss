# 方法案例支持材料

## 已接受问题与回复

- 计划：复现锁定 `metafor` README 前两行的 log RR、sampling variance 和两行共同效应演算，并核对官方包原件能支持的工具生态与选择边界；不执行完整系统综述，不作临床或无依据的市场推断。
- 实际回复：`I approve the fixed-source calculation and package-market plan.`
- 方法选择：计算复现适用；系统综述、PRISMA 流程、临床 meta-analysis 和 GRADE 评级不适用，因为没有执行完整检索和原研究评价。

## Market 规划、实际检查与缺口

确认前，Market Analysis 规划核对产品用途、许可、运行环境、依赖、分发入口、
替代工具和采用证据；Market Modeling 规划核对采用量、份额、价格、成本与可比
口径。确认后，两角色实际读取固定提交的 [`DESCRIPTION`](https://github.com/wviechtb/metafor/blob/7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319/DESCRIPTION)：第 1–4 行确认 `metafor 5.1-17` 是 R
meta-analysis package；第 6 行列出 `R >= 4.0.0` 与 `Depends`，第 7 行列出
`Imports`，第 10 行是 `GPL (>=2)`，第 16 行是项目、GitHub 与文档入口。原件没有采用时序、市场份额、价格、工作流成本或
兼容竞争数据；这些输入保留为证据缺口及后续取得项，不编造数值，也不执行不受
输入支持的市场模型。

## 注释书目、原文定位与证据卡

唯一核心来源是 `wviechtb/metafor` 固定提交 `7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319`，版本 `5.1-17`。2026-09-07 完整读取 README，并核对 `DESCRIPTION` 与 `R/escalc.r`；数据、方向、展示结果和公式定位分别为 `README.md#L69-L70`、`README.md#L85-L98`、`README.md#L111-L112`、`R/escalc.r#L329-L354`；包身份、运行与 `Depends`、`Imports`、许可、分发入口分别定位为 `DESCRIPTION#L1-L4`、`#L6`、`#L7`、`#L10`、`#L16`。

| 主张 | 原始依据 | 支持判断 | 限定 |
|---|---|---|---|
| 两行计数及字段方向 | 固定 README 上述行 | 直接支持 | 只覆盖公开汇总计数 |
| log RR 与 LS variance 公式 | 固定 `R/escalc.r#L329-L354` | 直接支持 | 零事件需另定方法 |
| 四位数复现 | 原计数 + 实际脚本输出 | 独立计算支持 | 是算法复现，不是临床结论 |
| 包用途、运行环境、`Depends`/`Imports`、许可与分发入口 | 固定 `DESCRIPTION#L1-L7`、`#L10`、`#L16` | 直接支持 | 只说明包元数据与取得路径，不说明采用或竞争地位 |
| `DESCRIPTION` 未提供采用、份额、价格、工作流成本或兼容竞争输入 | 完整固定 `DESCRIPTION#L1-L17` | 直接支持该原件的字段缺口 | 不证明其他来源也无数据；未取得兼容原始数据前不能执行市场规模、成本或竞争结论 |

## 文献矩阵、Timeline 与 RoB

| 记录 | 人群/干预/结局 | 可用数据 | 版本状态 | RoB |
|---|---|---|---|---|
| Aronson, 1948 | README 只提供标签与 2×2 计数 | 4/119 vs 11/128 | 固定提交未见更正标记 | 原研究信息不足，不可评价 |
| Ferguson & Simes, 1949 | README 只提供标签与 2×2 计数 | 6/300 vs 29/274 | 固定提交未见更正标记 | 原研究信息不足，不可评价 |

Timeline baseline 是固定提交及其 2026-08-27 `DESCRIPTION`。RoB 的不可评价结论在共同效应数字被解释前作出；`alloc="random"` 不能替代设计域评价。GRADE 也因证据体不完整而不可评价。

## 数据、计算、假设与方法记录

原始计数和上游展示值在 [`source-record.json`](./source-record.json)，实际转换和共同效应输出在 [`calculation-output.json`](./calculation-output.json)。[`reproduce.py`](./reproduce.py) 使用 Python 标准库执行公式、验证固定提交与四位数上游结果；来源冲突或零事件返回 `cannot_verify`，结局/尺度/比较不一致返回 `do_not_pool`。

共同效应数字只在两项估计独立、PICO/随访/方向可比、共同真实 log RR 合理且两行选择不由结果驱动时可解释。这些假设不能从 README 核验，因此合并值仅用于方法验收。

## 主张图、反证与缺口

- 问题 → 固定原计数与公式 → 实际复算吻合 → 支持“算法可复现”。
- 限定 → 只取 13 行中的前两行，缺原研究方法 → 不支持完整证据体或临床结论。
- 替代解释 → 字段互换会反转符号；固定 README 的字段定义排除此计算错误。
- 反证 → `k=2` 的非显著 Q 检验不能证明同质；研究重叠或临床不相容会推翻合并解释。
- 非核心有界缺口 → 原研究设计信息不足，不影响窄算法复现，但阻止 RoB、GRADE 和临床解释。
- 核心停止条件 → 固定来源计数、方向、公式或展示值若不能核对，算法复现结论阻断，不能写成局限后继续。

## Task-scoped freshness pass

`pass_count: 1`。主分析完成后、最终内部复核前，于 2026-09-07 依 Timeline baseline 检查固定提交的版本、README、DESCRIPTION、公式实现及更正/撤回信号；未发现影响本案例的变化。未建立订阅，也未移动研究截止日。

## 内部修订记录与交接

生产者首先复算并写成实际报告；独立复核者重新运行脚本、核对原文和范围。复核发现通用函数没有把 `df=1` 限制到两行，正式案例将入口限制为恰好两行后复核关闭；`research_rounds_used: 1`。若技术中断，继续同一复核动作且不增加或重置轮次；最多两轮后仍存在核心来源或计算错误时，保留报告、计算和意见，撤回受影响的结论并记录缺口。

交给 Paper 的实际主结果是 [`research-report.md`](./research-report.md)，并同时传递本文件、固定来源记录、脚本、实际输出和独立复核。Paper 可据此写作，但不得把方法案例升级为系统综述或临床有效性结论。
