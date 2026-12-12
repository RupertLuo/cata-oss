# 学术方法案例独立复核

## Reviewer identity

- Reviewer: `academic_case_reviewer`（独立复核子代理；未参与生产者文件编写）
- 复核时间: 2026-09-07 04:41:57 +08:00（Asia/Shanghai）
- 复核对象: 生产者的复算脚本、实际输出、支持材料与实际研究报告
- 判定口径: 固定来源与字段映射、公式和数值、共同效应演算、结论范围、RoB/GRADE、不合并与不能核验分支

## 固定来源核对

复核者独立打开 `wviechtb/metafor` 固定提交 `7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319`，没有依赖生产者转述：

- 固定提交 `DESCRIPTION` 的 `Version` 为 `5.1-17`，`Date` 为 `2026-08-27`。
- 同一 [`DESCRIPTION`](https://github.com/wviechtb/metafor/blob/7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319/DESCRIPTION) 第 1–4 行把产品定义为 R 的 meta-analysis package；第 6 行列出 `R >= 4.0.0` 与 `Depends`，第 7 行列出 `Imports`，第 10 行是 `GPL (>=2)`，第 16 行是分发入口；原件未提供采用量、份额、价格、工作流成本或兼容竞争数据。
- [`README.md` 第 69–70 行](https://github.com/wviechtb/metafor/blob/7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319/README.md#L69-L70) 确认为两行输入：Aronson 为 `4,119,11,128`，Ferguson & Simes 为 `6,300,29,274`。
- [`README.md` 第 85–98 行](https://github.com/wviechtb/metafor/blob/7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319/README.md#L85-L98) 明确 treated/control 字段方向；第 104–105 行调用 `escalc(measure="RR", ...)`；第 111–112 行输出 `-0.8893/0.3256` 与 `-1.5854/0.1946`。
- 固定提交 [`R/escalc.r` 第 329–354 行](https://github.com/wviechtb/metafor/blob/7f9160cbd7b3fca64d76bab67e90ebbb7d8ae319/R/escalc.r#L329-L354) 实现相同 `yi/vi` 公式。两行没有零单元格，不触发默认校正。

## 独立执行与重算

复核者重新运行生产者脚本，并在不导入它的独立 Python 表达式中按原始计数重算：

| 项目 | 独立复算值 |
|---|---:|
| Aronson `yi` / `vi` | -0.8893113339202054 / 0.32558476500396133 |
| Ferguson & Simes `yi` / `vi` | -1.5853886572014306 / 0.19458112139814385 |
| 权重 `w1`, `w2` | 3.0713967835314198, 5.13924471610913 |
| 共同效应 `log RR` / RR | -1.3250034422448758 / 0.26580204413162745 |
| variance / SE | 0.12179316318265491 / 0.34898877228738306 |
| RR 95% CI | 0.13412154110762076–0.5267664394629991 |
| Q(df=1) / p | 0.9314790774491557 / 0.33447888244281354 |

这些值与报告精度一致；未发现字段反向、分母、方差、加权或 Q/p 错误。

## 方法与范围审查

报告没有冒充系统综述或临床结论，明确两行截取只用于算法验收。`alloc="random"` 不足以完成研究级 RoB；不完整证据体也不能获得 GRADE 等级，均正确记录为不可评价。潜在样本重叠、PICO/随访/结局不相容和共同效应假设不成立均被识别为不合并条件；零事件被显式列为不能核验，未静默选择 continuity correction。

Market 侧实际核对了包用途、许可、运行依赖和分发入口，并把原件未支持的采用、
份额、价格、成本与竞争比较留作明确缺口。未将这些缺口编造成数值，也未强制执行
TAM、预测或财务模型；该边界与固定原件一致。

## 发现、修复与结论

核心错误：无。初审发现一个非核心接口缺口：生产者的通用 `common_effect(estimates)` 接受任意长度，但 Q 的 p 值只适用于本案例的 `df=1`。正式 [`reproduce.py`](./reproduce.py) 已将输入限制为恰好两行，并保留来源冲突、零事件和不可比维度分支，消除了三行以上被误用的路径。

独立结论：产物支持固定版本下的两行算法复现和机械共同效应演算，不支持系统综述、BCG 临床效应、研究可合并性、低 RoB 或任何 GRADE 等级。审查状态：核心通过，非核心接口缺口已复查关闭。

### Repair recheck

- 命令：运行正式 `reproduce.py` 的默认输入；另以同一固定记录复制一行构造三行输入并调用 `analyze()`。
- 结果：默认输入返回 `status="pooled"`；三行输入返回 `status="cannot_verify"` 和 `the reviewed case requires exactly two source rows`，没有执行 `df=1` 的 Q 检验。
- 判定：通过；初审接口缺口已关闭。
