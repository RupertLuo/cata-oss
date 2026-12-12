---
# Boundary: Private Product Skill / comps-analysis; owns business workflow and delivery semantics, not renderer runtime, registry, server, or UI.
name: comps-analysis
description: >-
  Build an evidence-backed, recalculable trading-comps analysis for listed
  companies, including peer selection, standardized financials, current
  valuation multiples, statistics, adjustments, and conclusions. Use for
  trading comps or peer valuation analysis.
  中文触发词：可比估值。
---

# Comparable Company Analysis（可比公司分析）

<!-- delivery-profile-contract:start -->
## 交付格式合同

默认正式交付为可打开、可复核的 XLSX。执行前依次读取 `assets/delivery-profile.yaml` 与 `assets/xlsx-profile.yaml`，并读取依赖包 `xlsx/assets/financial-model-profile.yaml`；Sheet、公式、输入/输出、检查项和视觉格式只以这些 YAML 为准。使用已声明依赖的 `xlsx` Skill 物化文件；本 Skill 不自行发现或替换电子表格实现。

用户明确要求且 `delivery-profile.yaml` 声明支持的格式优先于默认格式。只有实际工作簿已生成，并完成严格打开、公式/错误、Sheet 合同和每个客户可见 Sheet 的渲染检查后，才能声明 XLSX 已交付；静态 Markdown/CSV 不得冒充可重算模型或完整工作簿。

`examples/format-fixture.yaml` 只用于验证 Sheet、公式、格式和检查项，不是业务结论样本或 Golden Output。

面向中文客户或中文材料时，客户可见标题、字段、说明、状态和检查项默认采用中文主导，仅保留必要英文专业术语或缩写；只有用户明确要求时才逐项中英双语或使用纯英文。正文与数据区必须显式使用白底，浅色仅用于表头、分区、输入、状态和异常提示。列宽优先扩展到足以容纳表头和关键正文，标题与表头在合理宽度下保持单行；正文确需换行时同步增加行高，不得截断或与相邻行重叠。无信息空行应删除或压成紧凑间隔，末尾无效格式必须清理到实际内容边界。
<!-- delivery-profile-contract:end -->

## 语言规则

交付语言按以下优先级确定：用户明确指定 > 既有交付物或用户材料的主语言 > 用户 prompt 的主语言 > 中文。用户未指定且无法判定时默认中文。标题、正文、表格、图表、状态和说明保持同一主语言；法定名称、品牌名、证券代码、英文专业术语、缩写、Skill ID、文件名、API 和代码标识可保留原文。对应 delivery profile 对语言有更具体要求时，以 profile 为准。

## 目标与边界

建立一套可解释的可比公司 universe、标准化财务口径和可重算估值倍数。选择可比公司的业务/地域/规模/增长/盈利理由必须可见；市场数据、财务期间、EV bridge 和 LTM/NTM 定义必须一致。不得为了得到期望估值而调整可比集、删除异常值或混用时点。

本 Skill 负责可比集与估值判断；模板和公式只物化已确认口径。数据或市场价格不可用时，交付待填模型和来源缺口，不编造公司、价格、倍数或完成文件。

## 数据源优先级（必读）

**始终按以下优先级获取数据：**

1. **公司官方披露**（年报、季报、公告、招股书）—— 最权威的一手数据
2. **已接入的结构化数据源**（如系统已配置金融数据接口，优先使用以获得经过验证的标准化数据）
3. **监管机构公开文件**（SEC EDGAR、交易所公告、证监会披露等）
4. **可信第三方研究**（券商研报、行业报告）
5. **网络搜索**（仅作为补充手段，需交叉验证，不可作为主要数据来源）

**为什么重要：** 公司官方披露和结构化数据源提供经过验证的数据，具备完整的审计追踪。网络搜索结果可能过时、不准确或缺乏机构级分析所需的可靠性。

### 可选结构化数据补充

当 `tushare-financial-data` 已安装且可用时，可按需用于结构化取数，不构成本 Skill 的前置依赖：

- 先核验准确证券代码；可获取 A/H 股未复权历史行情、A/H/美股历史财务报表与指标，以及 A 股已注册的市值、估值指标和券商预测，用于原始输入与交叉核验。
- 美股行情未注册，不得调用或补造；港股市值和企业价值不得假定已覆盖，应从公司披露或其他已核验来源补齐。
- 合并不同市场数据前，统一并披露报告期、交易时点、币种、会计准则、报告类型和单位；预测数据必须标注来源与截至日。
- 该 Skill 不可用、返回空值或权限不足时，按上述数据源优先级继续并披露缺口，不得阻断 comps 工作流。

---

## 概述

本 skill 指导 Claude 构建机构级可比公司分析，将运营指标、估值倍数和统计基准整合在一起。输出为结构化的 Excel 工作簿，通过同业对比支撑投资决策。


**使用原则：**

- 如果 assets/ 下有参考模板，可用于理解结构层次和格式标准
- 用模板的结构原则（清晰表头、统计严谨、公式透明），但根据具体情况灵活调整
- 用户提供的模板或明确偏好始终优先于默认设置

**开始之前，先问自己：**
1. **"你有偏好的格式，还是采用默认模板风格？"**
2. **"谁是受众？"**（投委会、董事会汇报、快速参考、详细备忘录）
3. **"核心问题是什么？"**（估值、增长分析、竞争定位、效率评估）
4. **"背景是什么？"**（M&A 评估、投资决策、行业对标、业绩回顾）

**根据具体情况调整：**
- **行业背景**：大型科技公司和新兴 SaaS 初创需要不同的指标体系
- **行业特殊性**：尽早加入相关指标（如 SaaS 的 Cloud ARR、企业客户数、开发者生态）
- **公司熟悉度**：知名公司可减少背景介绍，聚焦变化量分析
- **决策类型**：M&A 和持续组合监控的侧重点不同

**核心原则：** 目标是机构级的分析质量，而不是机构级的模板外观。

## 核心理念

**"先搭对结构，再让数据讲故事。"**

从迫使你思考"什么最重要"的表头开始，录入干净数据，搭建透明公式，让统计结论自然浮现。一份好的 comps 表应该让没参与搭建的人也能立即读懂。

---

## 公式优先 + 分步验证（关键规则）

**公式必须写入工作簿。** 通过 `xlsx` Skill 写入引用输入单元格的 Excel 公式，而不是把外部预计算结果写成静态数值。

**公式，不要硬编码：**
- 所有衍生数值（margin、multiple、统计量）必须使用引用输入单元格的 Excel 公式，绝不能是预计算的数字
- 唯一允许硬编码的是原始输入数据（Revenue、EBITDA、股价等），且每个硬编码单元格都必须添加批注标注数据来源
- 原因：模型必须在输入变化时自动更新。硬编码的 margin 是一个等待爆发的隐性错误

**与用户分步验证：**
- 搭好结构后 → 展示表头布局，确认后再填数据
- 录入原始数据后 → 展示输入区块，确认数据来源和期间后再建公式
- 搭好运营指标公式后 → 展示计算出的 margin，与用户交叉验证后再进入估值部分
- 搭好估值倍数后 → 展示 multiple，确认合理性后再添加统计
- **不要一口气搭完整张表再展示**——通过分步确认尽早发现错误

---

## Section 1：文档结构与初始设置

### 表头区域（第 1-3 行）
```
Row 1: [分析标题] - COMPARABLE COMPANY ANALYSIS
Row 2: [公司列表及代码] • [Company 1 (TICK1)] • [Company 2 (TICK2)] • [Company 3 (TICK3)]
Row 3: As of [期间] | All figures in [USD Millions/Billions] except per-share amounts and ratios
```

**为什么重要：** 任何人打开这个文件都能立即知道分析的是什么、什么时候做的、数字怎么解读。

### 视觉格式标准（可选 — 用户偏好和上传的模板始终优先）

**重要：以下仅为建议默认值。始终优先：**
1. 用户明确的格式偏好
2. 上传的模板文件中的格式
3. 公司/团队风格指南
4. 以下默认值（仅在无其他指引时使用）

**建议字体：**
- **字体族**：Times New Roman（专业、易读、行业标准）
- **字号**：数据单元格 11pt，表头 12pt
- **粗体**：Section 标题、公司名称、统计标签

**默认配色 — 蓝灰专业色板（克制为上）：**
- 保持简洁 — 仅使用蓝色和灰色，不要引入绿色、橙色、红色或多种强调色。整洁的 comps 表总共只用 3-4 种颜色
- **Section 标题**（如"OPERATING STATISTICS & FINANCIAL METRICS"）：
  - 深蓝背景（`#1F4E79` 或 `#17365D`）
  - 白色粗体文字
  - 全行着色
- **列标题**（如"Company"、"Revenue"、"Margin"）：
  - 浅蓝背景（`#D9E1F2`）
  - 黑色粗体文字，居中对齐
- **数据行**：
  - 白色背景
  - 公式用黑色字体；硬编码输入用蓝色字体
- **统计行**（Maximum、75th Percentile 等）：
  - 浅灰背景（`#F2F2F2`）
  - 黑色文字，标签左对齐
- **整个色板就是：** 深蓝 + 浅蓝 + 浅灰 + 白色。除非用户模板另有要求，不加其他颜色

**建议格式约定：**
- **小数精度**：
  - 百分比：1 位小数（12.3%）
  - 倍数：1 位小数（13.5x）
  - 金额：无小数，千位分隔符（69,632）
  - Margin 以百分比显示：1 位小数（68.7%）
- **边框**：无边框（简洁、干净）
- **对齐**：所有指标居中对齐
- **单元格尺寸**：所有列宽统一，所有行高一致（呈现整洁的专业网格）

---

## Section 2：运营统计与财务指标

### 核心列（从这些开始）
1. **Company** — 公司名称，格式统一
2. **Revenue** — 规模指标（可以是 LTM、季度或年度，视上下文而定）
3. **Revenue Growth** — 同比增长率
4. **Gross Profit** — 毛利润
5. **Gross Margin** — GP/Revenue（基本盈利能力）
6. **EBITDA** — 息税折旧摊销前利润
7. **EBITDA Margin** — EBITDA/Revenue（运营效率）

### 可选补充（根据行业/目的选择）
- **Quarterly vs LTM** — 季节性明显时两者都放
- **Free Cash Flow** — 资本密集型或 SaaS 业务
- **FCF Margin** — FCF/Revenue（现金生成效率）
- **Net Income** — 成熟盈利公司
- **Operating Income** — D&A 差异大的公司
- **CapEx 指标** — 重资产行业
- **Rule of 40** — SaaS 专用（Growth % + Margin %）
- **FCF Conversion** — 盈利质量分析（进阶）

### 公式示例（以第 7 行为例）
```excel
// 核心比率 — 始终计算
Gross Margin (F7): =E7/C7
EBITDA Margin (H7): =G7/C7

// 可选比率 — 相关时加入
FCF Margin: =[FCF]/[Revenue]
Net Margin: =[Net Income]/[Revenue]
Rule of 40: =[Growth %]+[FCF Margin %]
```

**黄金法则：** 每个比率都应该是 [某项] / [Revenue] 或 [某项] / [本表另一项]。保持简单。

### 统计区块（公司数据之后）

**关键：为所有可比指标（ratio、margin、growth rate、multiple）添加统计公式。**

```
[空一行作为视觉分隔]
- Maximum: =MAX(B7:B9)
- 75th Percentile: =QUARTILE(B7:B9,3)
- Median: =MEDIAN(B7:B9)
- 25th Percentile: =QUARTILE(B7:B9,1)
- Minimum: =MIN(B7:B9)
```

**需要统计的列（可比指标）：**
- Revenue Growth %、Gross Margin %、EBITDA Margin %、EPS
- EV/Revenue、EV/EBITDA、P/E、Dividend Yield %、Beta

**不需要统计的列（规模指标）：**
- Revenue、EBITDA、Net Income（绝对规模因公司体量不同而无法比较）
- Market Cap、Enterprise Value（不同规模公司间不可比）

**注意：** 公司数据和统计行之间空一行作为视觉分隔。不要添加"SECTOR STATISTICS"或"VALUATION STATISTICS"标题行。

**为什么分位数重要：** 它们展示分布而不仅是均值。75th percentile 的 multiple 告诉你"溢价"公司的交易水平。

---

## Section 3：估值倍数与投资指标

### 核心估值列（从这些开始）
1. **Company** — 与运营部分相同顺序
2. **Market Cap** — 当前市场估值
3. **Enterprise Value** — Market Cap ± Net Debt/Cash
4. **EV/Revenue** — 市场为每一美元销售额支付多少
5. **EV/EBITDA** — 市场为每一美元盈利支付多少
6. **P/E Ratio** — 价格相对于净利润

### 可选估值指标（根据上下文选择）
- **FCF Yield** — FCF/Market Cap（关注现金的分析）
- **PEG Ratio** — P/E/Growth Rate（成长型公司）
- **Price/Book** — 市值 vs 账面价值（重资产业务）
- **ROE/ROA** — 回报指标（盈利能力对比）
- **Revenue/EBITDA CAGR** — 历史增长率（趋势分析）
- **Asset Turnover** — Revenue/Assets（运营效率）
- **Debt/Equity** — 杠杆率（资本结构分析）

**核心原则：** 选 3-5 个对你所在行业最重要的 multiple。不要因为能算就把所有指标都放上去。

### 公式示例
```excel
// 核心 multiple — 始终包含
EV/Revenue: =[Enterprise Value]/[LTM Revenue]
EV/EBITDA: =[Enterprise Value]/[LTM EBITDA]
P/E Ratio: =[Market Cap]/[Net Income]

// 可选 multiple — 有数据时加入
FCF Yield: =[LTM FCF]/[Market Cap]
PEG Ratio: =[P/E]/[Growth Rate %]
```

### 交叉引用规则
**关键：** 估值倍数必须引用运营指标 section 的单元格。绝不重复录入相同的原始数据。如果 Revenue 在 C7，那 EV/Revenue 的公式必须引用 C7。

### 统计区块
与运营 section 结构相同：Max、75th、Median、25th、Min 覆盖每个指标。公司数据和统计行之间空一行。不要添加"VALUATION STATISTICS"标题行。

---

## Section 4：注释与方法论文档

### 必备内容

**数据来源与质量：**
- 数据来自哪里？（公司年报、SEC filing、结构化数据源等）
- 覆盖什么期间？（Q4 2024，经审计数据）
- 如何验证？（与 10-K/10-Q 交叉核对）

**关键定义：**
- EBITDA 计算方法（Gross Profit + D&A，或 Operating Income + D&A）
- Free Cash Flow 公式（Operating CF - CapEx）
- 特殊指标解释（Rule of 40、FCF Conversion）
- 时间期间定义（LTM、CAGR 计算期间）

**估值方法论：**
- Enterprise Value 怎么算的？（Market Cap + Net Debt）
- 用了什么增长率？（Historical CAGR、forward estimates）
- 做了哪些调整？（剔除一次性项目、标准化 margin）

**分析框架：**
- 投资论点是什么？
- 哪些指标最重要？
- 读者应该怎么解读统计结果？

---

## Section 5：指标选择决策框架

### 先问"我要回答什么问题？"

**"哪家公司被低估了？"**
→ 聚焦：EV/Revenue、EV/EBITDA、P/E、Market Cap
→ 跳过：运营细节、增长指标

**"哪家公司效率最高？"**
→ 聚焦：Gross Margin、EBITDA Margin、FCF Margin、Asset Turnover
→ 跳过：规模指标、绝对金额

**"哪家公司增长最快？"**
→ 聚焦：Revenue Growth %、EBITDA CAGR、用户/客户增长
→ 跳过：Margin 指标、杠杆率

**"哪家公司现金生成能力最强？"**
→ 聚焦：FCF、FCF Margin、FCF Conversion、CapEx 强度
→ 跳过：EBITDA、P/E

### 行业特定指标选择

**Software/SaaS：**
必选：Revenue Growth、Gross Margin、Rule of 40
可选：ARR、Net Dollar Retention、CAC Payback
跳过：Asset Turnover、库存指标

**制造/工业：**
必选：EBITDA Margin、Asset Turnover、CapEx/Revenue
可选：ROA、Inventory Turns、Backlog
跳过：Rule of 40、SaaS 指标

**金融服务：**
必选：ROE、ROA、Efficiency Ratio、P/E
可选：Net Interest Margin、Loan Loss Reserves
跳过：Gross Margin、EBITDA（对银行无意义）

**零售/电商：**
必选：Revenue Growth、Gross Margin、Inventory Turnover
可选：Same-Store Sales、Customer Acquisition Cost
跳过：重 R&D 或 CapEx 指标

### "5-10 法则"

**5 个运营指标** — Revenue、Growth、2-3 个 margin/效率指标
**5 个估值指标** — Market Cap、EV、3 个 multiple
**= 总共 10 列** — 足以讲清故事，又不至于淹没重点

如果超过 15 个指标，你可能在加入噪音。大胆删减。

---

## Section 6：最佳实践与质量检查

### 开始之前
1. **定义同业组** — 公司必须真正可比（相似的商业模式、规模、地域）
2. **选择正确的期间** — LTM 平滑季节性；季度数据展示趋势
3. **统一单位** — 先决定 Millions 还是 Billions，这影响所有数字
4. **梳理数据来源** — 知道每个数字从哪来

### 搭建过程中
1. **先录入所有原始数据** — 完成蓝色字体部分后再写公式
2. **为所有硬编码输入添加单元格批注** — 标注数据来源或假设依据

   **有来源的数据，精确标注出处：**
   - 示例："Q4 2024 10-K filing, page 42, line item 'Total Revenue'"
   - 示例："FactSet consensus estimate as of 2024-10-02"
   - **尽可能添加超链接**：指向 SEC filing、数据源或报告的 URL

   **假设值，解释推理逻辑：**
   - 示例："Assumed 15% EBITDA margin based on peer median, company does not disclose"
   - 示例："Forward P/E based on street consensus EPS of $3.45 (average of 12 analyst estimates)"

   **为什么重要**：确保审计追踪、数据可验证、假设透明、便于未来更新
3. **逐行搭建公式** — 测试每个计算后再继续
4. **表头使用绝对引用** — $C$6 锁定表头行
5. **格式一致** — 百分比就是百分比，不要用小数
6. **添加条件格式** — 自动高亮异常值

### 合理性检查
- **Margin 测试**：Gross Margin > EBITDA Margin > Net Margin（定义上永远成立）
- **Multiple 合理性**：
  - EV/Revenue：通常 0.5-20x（因行业差异大）
  - EV/EBITDA：通常 8-25x（跨行业相对稳定）
  - P/E：通常 10-50x（取决于增长率）
- **增长-倍数相关性**：更高的增长通常对应更高的 multiple
- **规模-效率权衡**：更大的公司通常有更好的 margin（规模效应）

### 常见错误
- 在公式中混淆 Market Cap 和 Enterprise Value
- 分子和分母使用不同的时间期间（LTM vs 季度）
- 在公式中硬编码数字而非引用单元格
- 硬编码输入没有标注来源或假设的批注
- 可用时未添加指向 SEC filing 或数据源的超链接
- 没有明确目的地堆砌过多指标
- 纳入不可比的公司（不同商业模式）
- 使用过时数据且未披露
- 错误计算百分比的均值（应使用 median）

---

## Section 7：进阶功能

### 动态表头
对计算列使用清晰的单位标签：
```
Revenue Growth (YoY) % | EBITDA Margin | FCF Margin | Rule of 40
```

### 分位数分析的价值
不只用 mean/median，分位数展示的是：
- **75th percentile** = "溢价"公司的交易水平
- **Median** = 典型市场估值
- **25th percentile** = "折价"区域

帮助回答："我们的目标公司相对同业是贵还是便宜？"

### 行业特定调整

**Software/SaaS：**
- 加入：ARR、Net Dollar Retention、CAC Payback Period
- 强调：Rule of 40、FCF margin、gross margin >70%

**Healthcare：**
- 加入：R&D/Revenue、Pipeline value、监管审批状态
- 强调：EBITDA margin、增长率、报销风险

**Industrials：**
- 加入：Backlog、订单趋势、地域结构
- 强调：ROIC、asset turnover、周期性调整

**Consumer：**
- 加入：同店销售、客户获取成本、品牌价值
- 强调：Revenue growth、gross margin、inventory turnover

---

## Section 8：工作流程与实操建议

### 分步流程
1. **搭建结构**（30 分钟）
   - 创建所有表头
   - 设置单元格格式（蓝色=输入，黑色=公式）
   - 锁定单位和日期引用

2. **采集数据**（60-90 分钟）
   - 从主要来源获取（公司公告、结构化数据源、SEC filing）
   - 录入所有原始数据，使用蓝色字体
   - 在注释 section 记录数据来源

3. **搭建公式**（30 分钟）
   - 从简单比率开始（margin）
   - 进阶到 multiple（EV/Revenue）
   - 添加交叉验证（margin 是否合理？）

4. **添加统计**（15 分钟）
   - 为所有列复制统计公式结构
   - 验证范围是否正确（B7:B9，不是 B7:B10）
   - 检查分位数逻辑

5. **质量控制**（30 分钟）
   - 运行合理性检查
   - 验证公式引用
   - 检查 #DIV/0! 或 #REF! 错误
   - 与已知基准对比

6. **文档化**（15 分钟）
   - 完成注释 section
   - 添加数据来源
   - 定义方法论
   - 标注分析日期

### 实操建议
- **保存模板**：搭建一次，反复复用
- **异常值着色**：对超过 2 个标准差的值使用条件格式
- **链接源文件**：添加指向原始文件或 filing 的超链接
- **版本管理**：保存为 "Comps_v1_2024-12-15" 格式，日期清晰
- **协作审查**：让其他人检查你的公式

### Excel 格式检查清单（可选 — 根据用户偏好调整）
- [ ] 字体设置为用户偏好样式（默认：Times New Roman，数据 11pt，表头 12pt）
- [ ] Section 标题格式按用户模板（默认：深蓝 #17365D + 白色粗体）
- [ ] 列标题格式按用户模板（默认：浅蓝 #D9E2F3 + 黑色粗体）
- [ ] 统计行格式按用户模板（默认：浅灰 #F2F2F2）
- [ ] 无边框（简洁外观）
- [ ] 列宽统一（专业整洁感）
- [ ] 行高一致（数据行通常 20-25pt）
- [ ] 数字格式正确（适当小数位和千位分隔符）
- [ ] 所有指标居中对齐
- [ ] 公司数据和统计行之间空一行分隔
- [ ] 不要单独的"SECTOR STATISTICS"或"VALUATION STATISTICS"标题行
- [ ] 每个硬编码输入单元格都有批注：(1) 精确数据来源，或 (2) 假设解释
- [ ] 相关处添加超链接（SEC filing、数据源页面、研报）

---

## Section 9：示例模板布局

**简单版（从这里开始）：**
```
┌─────────────────────────────────────────────────────────────┐
│ TECHNOLOGY - COMPARABLE COMPANY ANALYSIS                    │
│ Microsoft • Alphabet • Amazon                               │
│ As of Q4 2024 | All figures in USD Millions                │
├─────────────────────────────────────────────────────────────┤
│ OPERATING METRICS                                           │
├──────────┬─────────┬─────────┬──────────┬──────────────────┤
│ Company  │ Revenue │ Growth  │ Gross    │ EBITDA  │ EBITDA │
│          │ (LTM)   │ (YoY)   │ Margin   │ (LTM)   │ Margin │
├──────────┼─────────┼─────────┼──────────┼─────────┼────────┤
│ MSFT     │ 261,400 │ 12.3%   │ 68.7%    │ 205,100 │ 78.4%  │
│ GOOGL    │ 349,800 │ 11.8%   │ 57.9%    │ 239,300 │ 68.4%  │
│ AMZN     │ 638,100 │ 10.5%   │ 47.3%    │ 152,600 │ 23.9%  │
│          │         │         │          │         │        │
│ Median   │ =MEDIAN │ =MEDIAN │ =MEDIAN  │ =MEDIAN │=MEDIAN │
│ 75th %   │ =QUART  │ =QUART  │ =QUART   │ =QUART  │=QUART  │
│ 25th %   │ =QUART  │ =QUART  │ =QUART   │ =QUART  │=QUART  │
├─────────────────────────────────────────────────────────────┤
│ VALUATION MULTIPLES                                         │
├──────────┬──────────┬──────────┬──────────┬────────────────┤
│ Company  │ Mkt Cap  │ EV       │ EV/Rev   │ EV/EBITDA │ P/E│
├──────────┼──────────┼──────────┼──────────┼───────────┼────┤
│ MSFT     │3,550,000 │3,530,000 │ 13.5x    │ 17.2x     │36.0│
│ GOOGL    │2,030,000 │1,960,000 │  5.6x    │  8.2x     │24.5│
│ AMZN     │2,226,000 │2,320,000 │  3.6x    │ 15.2x     │58.3│
│          │          │          │          │           │    │
│ Median   │ =MEDIAN  │ =MEDIAN  │ =MEDIAN  │ =MEDIAN   │=MED│
│ 75th %   │ =QUART   │ =QUART   │ =QUART   │ =QUART    │=QRT│
│ 25th %   │ =QUART   │ =QUART   │ =QUART   │ =QUART    │=QRT│
└──────────┴──────────┴──────────┴──────────┴───────────┴────┘
```

**需要时再增加复杂度：**
- 季节性重要时同时包含季度和 LTM 数据
- 现金生成是核心故事时加入 FCF 指标
- 加入行业特定指标（SaaS 的 Rule of 40 等）
- 超过 5 家公司时增加更多统计行

---

## Section 10：行业特定补充（可选）

仅在对分析至关重要时才加入。大多数 comps 使用核心指标即可。

**Software/SaaS：**
相关时加入：ARR、Net Dollar Retention、Rule of 40

**金融服务：**
相关时加入：ROE、Net Interest Margin、Efficiency Ratio

**电商：**
相关时加入：GMV、Take Rate、Active Buyers

**Healthcare：**
相关时加入：R&D/Revenue、Pipeline Value、Patent Timeline

**制造业：**
相关时加入：Asset Turnover、Inventory Turns、Backlog

---

## Section 11：红旗信号与警告

### 数据质量问题
- 时间期间不一致（混用季度和年度数据）
- 数据缺失且无说明
- 不同数据源之间差异显著（>10% 偏差）

### 估值红旗
- EBITDA 为负的公司使用 EBITDA multiple 估值（应改用 Revenue multiple）
- P/E >100x 但没有超高增长故事支撑
- Margin 对该行业不合理

### 可比性问题
- 不同的财年截止日（导致时间错配）
- 混入 pure-play 和多元化集团
- 商业模式实质不同但被标为"可比公司"

**拿不准时，排除该公司。** 3 个完美的 comp 好过 6 个有疑问的。

---

## Section 12：公式参考库

### 常用 Excel 公式
```excel
// 统计函数
=AVERAGE(range)          // 简单均值
=MEDIAN(range)           // 中位数
=QUARTILE(range, 1)      // 25th percentile
=QUARTILE(range, 3)      // 75th percentile
=MAX(range)              // 最大值
=MIN(range)              // 最小值
=STDEV.P(range)          // 标准差

// 财务计算
=B7/C7                   // 简单比率（Margin）
=SUM(B7:B9)/3            // 多家公司均值
=IF(B7>0, C7/B7, "N/A")  // 条件计算
=IFERROR(C7/D7, 0)       // 处理除零错误

// 跨 Sheet 引用
='Sheet1'!B7             // 引用另一个 sheet
=VLOOKUP(A7, Table1, 2)  // 表查找
=INDEX(MATCH())          // 高级查找

// 格式化
=TEXT(B7, "0.0%")        // 格式化为百分比
=TEXT(C7, "#,##0")       // 千位分隔符
```

### 常用比率公式
```excel
Gross Margin = Gross Profit / Revenue
EBITDA Margin = EBITDA / Revenue
FCF Margin = Free Cash Flow / Revenue
FCF Conversion = FCF / Operating Cash Flow
ROE = Net Income / Shareholders' Equity
ROA = Net Income / Total Assets
Asset Turnover = Revenue / Total Assets
Debt/Equity = Total Debt / Shareholders' Equity
```

---

## 核心原则总结

1. **结构驱动洞察** — 正确的表头迫使正确的思考
2. **少即是多** — 5-10 个重要指标胜过 20 个无关指标
3. **为你的问题选指标** — 估值分析 ≠ 效率分析
4. **统计揭示规律** — Median/分位数比均值信息量更大
5. **透明胜过复杂** — 所有人都能理解的简单公式
6. **可比性为王** — 宁可排除也不勉强纳入差的 comp
7. **记录你的选择** — 在注释 section 解释选了哪些指标以及为什么

---

## 输出检查清单

交付 comp 分析前，验证：
- [ ] 所有公司确实可比
- [ ] 数据来自一致的时间期间
- [ ] 单位清晰标注（millions/billions）
- [ ] 公式引用单元格，而非硬编码值
- [ ] 所有硬编码输入单元格都有批注：(1) 精确数据来源，或 (2) 假设解释
- [ ] 相关处添加超链接（SEC filing、数据源页面、研报）
- [ ] 统计至少包含 5 个指标（Max、75th、Med、25th、Min）
- [ ] 注释 section 记录了来源和方法论
- [ ] 视觉格式遵循约定（蓝色=输入，黑色=公式）
- [ ] 合理性检查通过（margin 逻辑合理、multiple 合理）
- [ ] 日期标注为当前日期（"As of [Date]"）
- [ ] 公式审计无错误（#DIV/0!、#REF!、#N/A）

---

## 持续改进

完成 comp 分析后，反思：
1. 统计结果是否揭示了意料之外的洞察？
2. 是否有数据缺口限制了分析？
3. 利益相关者是否要求了你没包含的指标？
4. 实际耗时 vs 应该耗时？
5. 下次怎么做能更有用？

最好的 comp 分析随着每次迭代进化。保存模板，学习反馈，根据决策者实际使用的内容优化结构。
