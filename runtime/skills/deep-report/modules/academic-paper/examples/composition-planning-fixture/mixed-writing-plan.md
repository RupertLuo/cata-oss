# Writing Plan — BLS/EIA evidence and FPL conclusions

## Actual inputs read

- [Accepted Research Plan](../../../deep-research/examples/academic-market-joint-fixture/accepted-plan.json)
- [Reviewed research report](../../../deep-research/examples/academic-market-joint-fixture/research-report.md)
- [Research materials and locators](../../../deep-research/examples/academic-market-joint-fixture/research-materials.md)
- [Independent research review](../../../deep-research/examples/academic-market-joint-fixture/independent-review.md)
- [Revision history](../../../deep-research/examples/academic-market-joint-fixture/revision-history.json)

## 受众、语言、用途与范围

- 用途：回答 BLS、EIA、监管与公司证据共同支持哪些美国居民电力市场、FPL
  增长与回报结论；受众为 researcher 与 strategy reviewer。
- 范围：2024 美国 50 州和 DC，并区分 Florida 与 FPL service territory；财务期
  2025–2029，市场期 2025–2030。consumer unit 与 customer account 不互换。
- 授权：仅公开和已提供材料；不购买权限、不采集新的人类参与者数据。
- 投入：monograph-scale；正文以 200000 字为规划和写作目标，但不以字数、页数
  或图数代替问题闭环。
- 正文语言：批准计划未单列语言；本例沿既有研究报告使用中文，属于普通 Paper
  表达选择，不需要局部，未改变用途、范围或授权，不触发新确认。

## 文献定位与贡献

本报告不是以更多规模数字宣称市场新颖性，而是把四类证据按可支持的命题重新定位：
BLS Consumer Expenditure Survey 支持不同总体的 household/consumer-unit survey
estimate；EIA 表 1.2 与 EIA-861 支持行政收入分母和实体集中度；FERC 与 Florida
PSC 支持全国结构不能替代地方准入；SEC/company-level inputs 只能形成明确标注的
proxy 情景，不能冒充 FPL 住宅分部实际现金流。贡献是保留三组不能被平均掉的张力：
调查估计与行政总量、全国低集中与地方准入约束、收入增长与负回报。

定位受以下限制约束：BLS 微观抽样误差与完整设计字段不可得；FPL 住宅分部成本/
现金流和 opportunity-specific access/investment inputs 不足；EPA repeal 只到 Final
Rule Stage，未找到同标题 final publication。相关依据见研究报告“缺口、限制与放行
边界”、独立内审和 market fixture 的 original locators。

## 详细大纲

以下五个实质主章节的正文计划合计 200000 字；分配依据是问题、证据、推理和未完
写作工作，不是固定百分比、每节下限或容差。研究概要和附录材料不计作正文计划。

### 1. 问题、定义与证据边界

- **正文计划：26000 字**。
- **目的**：让读者先理解共同问题、用途、时空范围和证据总体。
- **内容**：定义 residential retail electricity market、consumer unit、customer
  account、全国与 FPL service territory；交代 actual/estimate/scenario 分类。
- **主要论点**：相近数字不能消除总体、方法和用途差异。
- **证据与实际承载材料**：accepted-plan `scope`；research-report“研究问题与结论”；
  joint research-materials“接受范围与证据入口”；market research-materials“来源账本”
  及 source-record `#/market`、`#/sources`。
- **反证、假设与限制**：数字接近不能证明总体相同；EIA account 与 BLS consumer
  unit 的定义、调查舍入和抽样限制随主张保留。
- **复用材料与未完写作**：复用报告定义和证据卡；写作者只需整合开篇问题、统一
  术语并添加对附录 A 的导航。
- **衔接**：定义完成后，第二章才能检验两条规模路径为何只能互证而不能互换。

### 2. 调查估计、行政总量与方法可比性

- **正文计划：42000 字**。
- **目的**：解释两条 TAM 的输入、复算、偏倚限制和不合并决定。
- **内容**：EIA `244,367m USD`；BLS `135,760,053 × 1,833 =
  248,848.177149m USD`；差异 `1.8337898%`；至少 `±67.88m USD` 显示带；RoB
  与 Meta-analysis 不合并理由。
- **主要论点**：两条路径方向一致但对象不同，EIA 仍是份额与集中度唯一分母。
- **证据与实际承载材料**：research-report“同一计划下的方法与输入”；
  research-materials“计算与口径核对”；independent-review 的原始单位比较和独立复算。
- **反证、假设与限制**：最强反论是 1.8337898% 接近足以相互确认；不同总体、
  rounding 与缺失设计字段使该推断不成立，显示精度不等于来源精度。
- **复用材料与未完写作**：复用两条公式、复算值与不合并判断；写作者将明细表放入
  附录 B，并在正文保留分母选择所需数值。
- **衔接**：确定全国分母后，第三章区分全国结构与地方可进入性。

### 3. 全国竞争结构与地方准入条件

- **正文计划：52000 字**。
- **目的**：避免由全国低集中跳到 FPL 服务区自由竞争。
- **内容**：1,436 entities、97.4825% coverage、HHI lower bound 90.4477、CR4
  12.4309%、CR8 19.2169%；Porter、战略群组、生态与价值链；PESTLE、驱动、
  趋势与抑制；客户需求与经济性；技术成熟度与采用；FERC/PSC authority、
  service territory 与规则状态。
- **主要论点**：全国 fragmentation 与受监管地方 access constraints 可以同时成立。
- **证据与实际承载材料**：research-report“跨方向综合”；market fixture 的 EIA-861、
  FERC Order 2222 与 Florida PSC locators；revision-history freshness entry。
- **反证、假设与限制**：1,436 entities 可能被误读为普遍客户选择；全国 HHI 下界、
  州级管辖与 FPL 服务区并非同一地理或机制，地方选择证据仍限定结论。
- **复用材料与未完写作**：复用 Top 10、Porter、群组、PESTLE、客户/技术/监管表；
  写作者压缩正文比较并将全量表导向附录 B/C。
- **衔接**：地方边界成为第四章收入、份额、时点和现金流模型的约束。

### 4. 增长情景、财务模型与回报

- **正文计划：50000 字**。
- **目的**：展示市场增长为什么不能自动成为价值判断。
- **内容**：2029 driver revenue `11,372.8572m USD`、公司级 proxy、基准 NPV
  `-4,440.3169m USD`、ROI `-96.4054%`、未回收，以及三情景和敏感性。
- **主要论点**：增长与负回报可并存；proxy 情景不是公司披露或投资建议。
- **证据与实际承载材料**：research-report 结论和“模型反馈”；market fixture
  source-record/calculation-output；independent-review 的 t0..5 独立 NPV 复算。
- **反证、假设与限制**：收入增长可能被当作价值证据；但 margin、cost、investment
  和 access 使用 proxy 或缺失，场景只支持负面/条件性判断而非项目真实经济性。
- **复用材料与未完写作**：复用五年双路径、三情景、敏感性、break-even 与回报表；
  写作者统一 actual/estimate/scenario 标签并解释方法差异。
- **衔接**：第五章综合三组张力并明确什么证据会反转结论。

### 5. 综合结论、反证与决策边界

- **正文计划：30000 字**。
- **目的**：直接回答批准问题，并把能答与不能答的决策分开。
- **内容**：三组张力、最强反证、EPA 时效条件、bounded survey gap 与 core
  investment/access boundaries、七类风险、SWOT/TOWS、BCG 与六项机会的
  evidence status；不预设进入或投资建议。
- **主要论点**：现有材料支持有条件的市场/增长描述和负面回报情景，不支持投资或
  扩张批准；后者已由批准计划明确排除，不把排除项改写成新的研究任务。
- **证据与实际承载材料**：research-report“反证、缺口、限制”；independent-review
  的 EIC final opinion；market fixture“七类风险登记”“SWOT/TOWS、BCG 与战略机会”；
  `mixed-challenge.md`。
- **反证、假设与限制**：缺项目数据不等于整个报告不可答；它只阻断明确排除的正面
  批准命题。机会矩阵和负 NPV 也不能升级为最终投资建议。
- **复用材料与未完写作**：复用风险登记、机会状态、反转条件与 EIC 意见；写作者
  形成综合摘要、统一参考文献并把所有条件性结论回链到正文。
- **衔接**：正文结束后由附录提供完整方法、明细和公司级 proxy 导航。

### 附录 A：方法与来源

承载 BLS/EIA 数据定义、市场分析/建模方法、原文定位、复算公式、假设、RoB、
不合并决定、时效查询和限制；正文保留理解结论必需的总体差异、公式结果与限制。

### 附录 B：详细市场数据

承载年度/区域/细分、Top 10+Others、集中度、客户、技术、监管、风险、三情景、
敏感性和五年财务明细，保留单位、期间、分母和 actual/estimate/forecast 标签。

### 附录 C：公司档案

承载 FPL/NextEra 及比较对象的身份、目标市场收入与公司收入区别、服务区域、产品、
已公布/已实施动态和来源；不把 company-level proxy 写成住宅分部实际值。

## Market 实质职责承载图

以下映射消费已经完成的 Market 研究，不把指南标题复制成正文目录。每项正文位置
承载影响结论的分析，附录位置承载相应全量明细。

| Market 职责 | 正文/附录承载位置 | 实际材料与主张用途 |
|---|---|---|
| Market definition | §1 | market report §1 与 accepted-plan `scope`；固定分母、地理、客户和排除项 |
| Market size and growth | §2、§4、附录 B | market report §§2–3、calculation-output；TAM/SAM/SOM、历史与三情景 |
| Drivers, PESTLE, trends, inhibitors | §3、附录 B | market report §§8–9、materials §§“生态、价值链与 PESTLE”“驱动、趋势与抑制”；约束预测与反转条件 |
| Competitive landscape | §3、附录 B/C | market report §§4–6；Top 10、五力、战略群组、生态与壁垒，限定全国/地方推断 |
| Customer analysis | §3、附录 B | market report §§10–11；客户分部、需求、购买、retention/acquisition 与经济性 |
| Technology and innovation | §3、附录 B/C | market report §12；技术栈、TRL、采用与已公布/已实施动态 |
| Regulation and policy | §3、§5、附录 A | market report §13 与 source-record freshness；管辖、规则状态、区域差异和 EPA 时效 |
| Risk | §5、附录 B | market report §15；七类登记、Top 10、情景触发、缓释有效性/成本/条件与 residual risk |
| Strategic opportunities | §5、附录 B | market report §16；SWOT/TOWS、BCG、O1–O6 和证据状态，不升级为投资批准 |
| Financial projections and returns | §4、附录 B | market report §14 与 calculation-output；五年双路径、三情景、敏感性、NPV/IRR/ROI |
| Methodology and data sources | §1–§4 必要方法、附录 A 全量 | materials §§“来源账本”“数据字典与计算”“六类显式假设”；保留定位、公式和限制 |
| Detailed market data | 各章摘要、附录 B 全量 | calculation-output 与 materials 账本；年度/地区/分部/实体/客户/技术/风险/策略明细 |
| Company profiles | §3 比较结论、附录 C 全量 | market report §§4–5 与 SEC/EIA source records；FPL/NextEra 和 Top 10 身份、模式、经济性边界、动态 |

Front matter 计划标题、范围/地理/日期、目录以及图表导航；正文完成后写一份回链
§1–5 的整合摘要。统一 References 收录正文和附录实际引用的政府/监管原件、公司
filing、学术/行业材料和必要新闻来源，不把 URL 清单当作支持判断。

## Drafting handoff

第 1–5 章可直接按上述 locators 起草。投资/扩张批准命题保持为明确的范围外边界，
不触发 Deep Research，也不阻断“现有证据支持什么”的条件性回答。只有用户通过
Pipeline 实质扩展批准问题后，才为新增命题制定对应研究计划。
