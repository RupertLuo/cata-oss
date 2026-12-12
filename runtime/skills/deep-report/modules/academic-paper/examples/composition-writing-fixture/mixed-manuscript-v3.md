# BLS/EIA 证据与 FPL 市场、增长和回报判断

版本：v3，已集成 12 组真实 Market 图并重新独立复核。研究截止日：2026-09-07。
引用格式：APA 7（计划未指定其他格式）。

## 综合摘要

本报告以 2024 年美国 50 州和 DC 的居民终端售电为边界，比较 EIA 行政收入与
BLS Consumer Expenditure Survey，并检验全国结构能否支持 FPL 地方准入及回报
判断。EIA top-down TAM 为 `244,367m USD`；BLS 的不同总体 survey estimate 为
`248,848.177149m USD`，高 `1.8337898%`。consumer unit 与 utility customer
account 不可互换，故接近不构成独立确认。全国 HHI 下界 90.4477 与地方服务区
约束可以同时成立；2024 Top 3 为 FPL、PG&E、SCE，最大区域是 South Atlantic，
最大 service segment 是 Bundled。FPL 基准情景 2029 收入为 `11,372.8572m USD`，但使用公司级
proxy 的 NPV 为 `-4,440.3169m USD`、ROI 为 -96.4054%，项目期内未回收（Figure 12）。
结论是增长不等于价值：现有证据支持有条件的市场描述和负面情景，不支持项目
投资或跨服务区扩张；决定反转需要住宅分部真实现金流与项目级准入/投入。
Figure 2 将 2014–2024 actual 与 2025–2030 scenarios 视觉分界；这项语义同步到
摘要、正文、表格与结论，不能把预测柱误读为历史观察。

**关键词：** 居民电力；BLS；EIA；FPL；市场规模；情景回报

> **Executive Summary Box.** 结论为有条件持有与定向验证，不是投资批准：
> 全国规模与 FPL 收入增长都不能替代服务区准入和项目现金流。

> **Key Insight Box.** 244,367m 与 248,848.177149m 的接近只能说明两条
> 路径量级相近，不能消除统计总体和误差结构差异。

## 1. 问题、定义与证据边界

研究问题是：BLS、EIA、监管和公司材料能够共同支持哪些美国居民电力市场、FPL
增长与回报结论？市场观察期为 2024 年，市场预测到 2030 年，FPL 财务情景到
2029 年。分析包含居民终端售电收入，排除商业、工业、批发、领地与 EIA 调整行。
研究直接消费已通过复核的 [Research package](../../../deep-research/examples/academic-market-joint-fixture/research-report.md)、
[Writing Plan](../composition-planning-fixture/mixed-writing-plan.md)和
[Argument Blueprint](../composition-planning-fixture/mixed-argument-blueprint.md)，
并保留其范围、反证、计算和核心缺口。

> **Definition Box.** consumer unit 是共同承担支出的家庭/个人单位；utility
> customer account 是售电企业行政记录。二者不是同一测量单位。

![Market definition and ecosystem](figures/figure-01-market-definition.png)

Figure 1. Market definition and ecosystem boundary for the 2024 US residential electricity analysis.
Unit/boundary: nominal USD millions; US residential ultimate-customer revenue，排除商业、
工业、批发、领地和 EIA adjustment rows。来源：EIA-EPA-1.2；
FERC-RETAIL-BOUNDARY；NEE-2024-10K。四阶段流、相邻市场、 enabling technologies
和联邦/州监管层均来自已复核材料；结构位置不表示金额比例。

Figure 1 把 2024 US residential boundary、四阶段 actors/roles、真实 flow direction 与
power/value capture 放在同一证据边界内。

该定义决定后文的推理顺序：先判断全国分母，再区分全国结构与地方可进入性，
最后把可得市场、收入与现金回报连接起来。observed actual、survey estimate 与
forecast/scenario 分开标注；一个来源或表格位置不能替代支持关系。

: Table 1. Market Size and Forecast

| 年/口径 | actual/estimate | 保守 forecast | 基准 forecast | 乐观 forecast | YoY/累计 CAGR、份额与边界 |
|---|---:|---:|---:|---:|---|
| 2014 | 176,178 | — | — | — | actual; history start |
| 2015 | 177,624 | — | — | — | YoY 0.8208% |
| 2016 | 177,077 | — | — | — | YoY -0.3080% |
| 2017 | 177,661 | — | — | — | YoY 0.3298% |
| 2018 | 189,033 | — | — | — | YoY 6.4010% |
| 2019 | 187,436 | — | — | — | YoY -0.8448% |
| 2020 | 192,663 | — | — | — | YoY 2.7887% |
| 2021 | 200,834 | — | — | — | YoY 4.2411% |
| 2022 | 226,990 | — | — | — | YoY 13.0237% |
| 2023 | 231,993 | — | — | — | YoY 2.2041% |
| 2024 | 244,367 | — | — | — | YoY 5.3338%; 2014–2024 CAGR 3.3259%; EIA TAM |
| 2025 | — | 250,016.77 | 253,481.89 | 257,953.81 | forecast/scenario |
| 2026 | — | 255,797.15 | 262,936.76 | 272,296.04 | forecast/scenario |
| 2027 | — | 261,711.18 | 272,744.30 | 287,435.70 | forecast/scenario |
| 2028 | — | 267,761.95 | 282,917.67 | 303,417.12 | forecast/scenario |
| 2029 | — | 273,952.60 | 293,470.50 | 320,287.11 | forecast/scenario |
| 2030 | — | 280,286.39 | 304,416.95 | 338,095.08 | CAGR 2.312% / 3.730% / 5.560% |
| 2024 BLS comparison | 248,848.177149 | — | — | — | survey estimate; EIA gap 1.8337898% |
| 2024 FPL SAM | 9,720.848 | — | — | — | current service territory; 3.9780% of TAM |
| 2030 FPL SOM | — | 10,592.23 | 11,867.42 | 13,449.32 | share 95% / 98% / 100% of scenario serviceable market |

> **Market Data Box.** 份额、HHI 与 CR 均只用 EIA `244,367m USD` 作分母；
> BLS 路径用于总体差异检查，不参与份额计算（U.S. Energy Information
> Administration, 2025a；Bureau of Labor Statistics, 2025）。

![Historical and forecast growth](figures/figure-02-growth.png)

Figure 2. US residential revenue history (2014–2024 actual) and 2025–2030 scenarios.
Unit: nominal USD billions；year。来源：EIA-EPA-1.2。深色柱为 actual，斜线柱与
折线为 analyst scenarios；红色断点位于 2024/2025，2014–2024 CAGR 为 3.3259%。

![TAM SAM SOM](figures/figure-03-market-scope.png)

Figure 3. TAM, current-territory SAM and scenario-based 2030 SOM definitions.
Unit: nominal USD millions。来源：EIA-EPA-1.2；EIA-861-2024；NEE-2024-10K。
TAM/SAM 是 2024 actual boundary，SOM 是 2030 scenario；圆面积为结构示意，
不按金额比例缩放，且不能替代三情景表。

Figure 3 将 2024 TAM/SAM actual 与 scenario-based 2030 SOM 分开呈现，圆面积不代表
金额比例。

## 2. 调查估计、行政总量与方法可比性

EIA 的 `244,367m USD` 是企业行政报送的居民收入。BLS 路径按
`135,760,053 consumer units × 1,833 USD/year ÷ 1e6 =
248,848.177149m USD` 复算；差异公式为
`(248,848.177149 / 244,367 - 1) × 100 = 1.8337898%`。BLS 以整美元显示户均
支出，仅显示舍入就对应约 ±67.88m USD，且固定材料没有完整抽样设计字段。
因此，consumer unit 与 utility customer account 不可互换；两条结果可作量级
参照，却不能被合并为共同效应或互称精确验证。

> **Market Data Box.** 2024 EIA actual = 244,367m USD；BLS estimate =
> 248,848.177149m USD；gap = 1.8337898%。

: Table 2. Regional Market Breakdown

| 区域 | 2020 | 2021 | 2022 | 2023 | 2024 USD m / share | CAGR | 2030 base USD m | 边界 |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| Northeast | 31,614.1321 | 32,732.9568 | 37,011.1979 | 38,538.2033 | 40,559.9628 / 17.0266% | 6.4276% | 50,527.04 | EIA entity rollup |
| Midwest | 35,561.8962 | 37,110.8136 | 40,407.8184 | 40,095.2964 | 41,642.7608 / 17.4812% | 4.0252% | 51,875.92 | EIA entity rollup |
| South Atlantic | 43,243.9933 | 44,656.3158 | 50,819.9905 | 52,763.0271 | 55,080.2787 / 23.1221% | 6.2350% | 68,615.53 | 含 Florida，不等于 FPL SAM |
| South Central | 38,083.0717 | 40,280.5723 | 48,209.9940 | 47,722.5329 | 49,171.2848 / 20.6416% | 6.5970% | 61,254.48 | EIA entity rollup |
| West | 38,523.7684 | 40,361.0974 | 44,601.5685 | 47,140.1280 | 51,760.6563 / 21.7286% | 7.6633% | 64,480.15 | constant-share scenario |

: Table 3. Market Segmentation

| service segment | 2020 | 2021 | 2022 | 2023 | 2024 USD m / share | CAGR | 证据边界 |
|---|---:|---:|---:|---:|---:|---:|---|
| Bundled | 168,404.8324 | 175,964.6629 | 200,305.4640 | 203,101.4742 | 211,194.3038 / 88.6570% | 5.8234% | observed actual |
| Delivery-only | 9,903.6897 | 10,696.9286 | 10,857.3558 | 11,502.6831 | 14,422.5930 / 6.0544% | 9.8529% | observed actual |
| Energy-only | 8,718.3396 | 8,480.1644 | 9,887.7495 | 11,655.0304 | 12,598.0466 / 5.2885% | 9.6396% | state-choice dependent |

![Regions and segments](figures/figure-04-regions.png)

Figure 4. 2024 regional composition and 2020–2024 ownership-segment growth.
Unit: regional percent share、ownership-segment CAGR and nominal USD millions。来源：
EIA-861-2020；EIA-861-2024。区域图使用 238,214.9434m USD mapped denominator
（97.4825% coverage）；条形按真实 2020–2024 CAGR 排出最快七类并标出 mapped-market
average，未展示的完整 ownership 表仍保留在研究包。

Figure 4 同时显示 2024 区域金额/份额和 2020–2024 ownership-segment CAGR。

从全国规模进入竞争结构时，关键不是实体数量本身，而是地理、服务模式和管辖机制
是否相同。全国 1,436 个正收入实体覆盖官方分母 97.4825%，未覆盖部分使 HHI 只能
报告为下界。

## 3. 全国竞争结构与地方准入条件

: Table 4. Top 10 + Others

| 排名 | EIA entity | 2024 revenue USD m | 全国份额 | YoY / supported trend | 区域/模式 |
|---:|---|---:|---:|---:|---|
| 1 | Florida Power & Light | 9,720.848 | 3.9780% | YoY unavailable; CAGR 9.8935% | FL / bundled |
| 2 | Pacific Gas & Electric | 8,238.576 | 3.3714% | YoY unavailable; CAGR 8.8299% | CA / bundled+delivery |
| 3 | Southern California Edison | 7,745.773 | 3.1697% | YoY unavailable; CAGR 9.5204% | CA / bundled+delivery |
| 4 | Consolidated Edison NY | 4,671.811 | 1.9118% | YoY unavailable; CAGR 7.9312% | NY / bundled+delivery |
| 5 | Georgia Power | 4,509.931 | 1.8456% | YoY unavailable; CAGR 6.9532% | GA / bundled |
| 6 | Virginia Electric & Power | 4,269.147 | 1.7470% | YoY unavailable; CAGR 2.8957% | NC/VA / bundled |
| 7 | Duke Energy Carolinas | 4,138.377 | 1.6935% | YoY unavailable; CAGR 8.4404% | NC/SC / bundled |
| 8 | Duke Energy Florida | 3,665.224 | 1.4999% | YoY unavailable; CAGR 6.0683% | FL / bundled |
| 9 | Commonwealth Edison | 3,652.389 | 1.4946% | YoY unavailable; CAGR 4.2624% | IL / bundled+delivery |
| 10 | TXU Energy Retail | 3,494.663 | 1.4301% | YoY unavailable; CAGR 6.6011% | TX / marketer/bundled |
| — | Others (1,426 entities) | 184,108.2049 | 75.3409% | YoY unavailable in retained inputs; not invented | observed competitor entities outside Top 10 |
| — | EIA adjustment row (excluded) | 6,152.0566 | 2.5175% | not an observed competitor | denominator reconciliation only |

: Table 5. Customer Concentration and Economics

| population/period | customer size | growth | average annual transaction | CAC | concentration |
|---|---:|---:|---:|---|---|
| US residential, 2024 | 143,144,185 accounts | 2014–2024 CAGR 1.0709% | 1,707.14 USD/account | true N/A: no voluntary funnel | 1,436 entities; HHI 90.4477 lower bound; CR4 12.4309%; CR8 19.2169%; 97.4825% coverage |
| FPL service territory, 2024 | 5,236,277 accounts | revenue CAGR 9.8935% | 1,856.4427 USD/account | true N/A under regulated service | local access cannot be inferred from national HHI |

全国低集中不推出地方可争夺性。FERC 指出零售管辖主要在州层级；Florida PSC
tariff 和 FPL service territory 限制了当地账户的可得性（Federal Energy
Regulatory Commission, n.d.-b；Florida Public Service Commission, 2024）。
因此 Florida 全州 19,507.3924m USD 只是地域池，FPL 2024 实际居民收入
9,720.848m USD 才是当前服务地域基准（NextEra Energy, Inc., 2025）。

: Table 6. Competitive Positioning Matrix

| entity | relative size 1–10 | service-model 1–10 | 依据 | 含义 |
|---|---:|---:|---|---|
| FPL | 10 | 10 | share 3.9780%; bundled IOU | 大型地方受监管 incumbent |
| PG&E | 8 | 8 | share 3.3714%; delivery+bundled | 大型 California network utility |
| TXU | 4 | 6 | share 1.4301%; marketer | 开放州渠道，不可直接类比 FPL |

: Table 7. Strategic Group Map

| group | representative members | 2024 share | mobility barrier | rivalry boundary |
|---|---|---:|---|---|
| Large IOUs | FPL, PG&E, SCE, Duke | 60.5075% | capital, license, territory | local rather than national account rivalry |
| Retail marketers | TXU, Reliant, Direct | 9.7376% | state access, procurement, acquisition | direct only in choice markets |
| Public/cooperative | municipal, coop, state/federal | 24.6532% | governance and geography | limited overlap |

该分组的 regional market structure 与 Texas retail switching 边界来自监管者
原始页面（Federal Energy Regulatory Commission, n.d.-a）；它不把地方服务权
转换成全国竞争。

: Table 8. Competitor Profiles

| entity | original filing | target-market economics | development status | strategic boundary |
|---|---|---|---|---|
| FPL | NEE 2024 10-K | residential revenue actual; margin proxy | Monarch solar implemented; EV pilot | single-state regulation |
| PG&E | PCG 2024 10-K | filing economics kept separate | no load-bearing partnership | California concentration |
| TXU | VST 2024 10-K | parent economics kept separate | Energy Harbor deal implemented | no distribution franchise asset |

### Drivers and trends evidence synthesis

Figure 5 仅用可比的 probability/impact scores 定位 drivers，并在真实 calendar-year
轴上区分 observed 与 announced trends。

![Drivers and trends](figures/figure-05-drivers.png)

Figure 5. Evidence-bounded driver matrix and observed/announced market trend timeline.
Unit: probability 1–5、impact 1–5、period/status。来源：EIA-EPA-1.2；
EIA-861-2020；EIA-861-2024；FERC-ORDER-2222。D1–D8 重叠坐标合并标号并使用
等大标记；current impact 单位不兼容，故不编码为 bubble area。四象限具名，PESTLE
六维各显示两个 material factor；timeline 使用真实 calendar-year 轴，标出 2026-09-07
cutoff，并区分 category、observed 与 announced/ordered status。

: Table 9. Porter's Five Forces

| force | rating/star expression | evidence/mechanism | implication |
|---|---|---|---|
| Existing rivalry | national ★★☆☆☆ / local ★★★★☆ | 1,436 entities plus territories | national rank cannot replace state map |
| New entry | retail ★★★☆☆ / distribution ★☆☆☆☆ | marketer access versus network duplication | model energy and wires separately |
| Supplier power | ★★★★☆ | power, fuel, equipment, capital | connect input costs to scenario |
| Buyer power | ★★☆☆☆ | dispersed households; state-specific choice | accounts are not free-choice prospects |
| Substitution | ★★★☆☆ | DER, efficiency, electrification | volume and revenue need separate drivers |

> **Porter Box.** 全国 rivalry 低与地方 rivalry 高并不矛盾；评分依据是共同分母、
> 服务区和监管机制，Writer 不重新设分。

### Competition visual synthesis

Figure 6 将 Top 10、真实 Others、单列 adjustment、Porter evidence/implication 与具名
strategic groups 放在同一全国结构视图。全国低集中不推出地方可争夺性。

![Competition](figures/figure-06-competition.png)

Figure 6. National concentration, entity positioning and observed strategic groups in residential electricity.
Unit: 2024 national revenue share (%)、HHI lower bound、retained 1–10 position scores。
来源：EIA-861-2020；EIA-861-2024。Porter ratings 来自 Table 9 的共同口径；研究只
支持 3 个具名战略群组，故未为满足示例数量补造第四组。Top 10 与真实 Others 使用
238,214.9434m USD observed entity total；6,152.0566m USD EIA adjustment row 单列且
不当作竞争者，三者合计与 244,367m USD official denominator 对账。position bubble area
表示全国份额，战略群组仅在成员进入 Top 10 时报告可观测份额。图中全国结构不代表地方准入。

: Table 10. PESTLE

| factor | controlling evidence/status | effect | limit |
|---|---|---|---|
| Political | federal wholesale and state retail split | access/timing | jurisdiction-specific |
| Economic | customer and revenue/account growth | revenue/capital | nominal scenario, not causality |
| Social | administrative population evidence only | demand baseline | no sentiment or WTP claim |
| Technological | DER telemetry/interconnection | cost and access | adoption evidence separate |
| Legal | tariffs, service territories, privacy/IP evidence gaps | access/compliance | operative authority required |
| Environmental | operative 2024 rule; repeal unfinished at cutoff | regulatory risk | no FPL unit-cost input |

> **Risk Box.** Regulatory change, cost recovery, extreme weather and proxy error
> connect through access, revenue and cash return; correlated risks are not double-counted.

> **Opportunity Box.** DER and managed-load paths merit evidence gathering, but
> opportunity size is not FPL-accessible SAM or project return (Federal Energy
> Regulatory Commission, 2020).

> **Porter Box.** FPL is nationally the largest reported entity by residential
> revenue, yet its obtainable market is still bounded by its regulated territory.

> **Case Study Box.** FPL's implemented Monarch solar facility and EV pilot show
> activity, not independently measured residential revenue or return.

### Customer evidence synthesis

Figure 7 显示 bundled service 占 mapped revenue 88.7%，并把真实
size/growth/company-margin proxy、journey 与 value mapping 连起来。

![Customers](figures/figure-07-customers.png)

Figure 7. Customer segmentation, attractiveness, journey and evidence-bounded value proposition.
Unit: nominal USD millions/billions、percent share/CAGR、company operating-margin proxy
and evidence status。来源见 figure-index 的 retained source IDs。buying-behavior shares
使用 238,214.9434m USD denominator；size × growth 比较以 broader utility-company
margin 为 bubble area。journey 同时呈现 activity、pain、touchpoint 和 evidence status，
并连接三条 value-proposition mapping；inference/evidence gap 不能被图形当作观测事实。

### Technology evidence synthesis

Figure 8 将 observed adoption、三段 roadmap、实际 core/infrastructure/integration stack
与 maturity evidence/confidence 分开呈现。retained inputs 不支持把 stack 进一步划为
emerging/enabling tracks，因此图内明确保留这一 evidence gap。

![Technology](figures/figure-08-technology.png)

Figure 8. Technology adoption, roadmap, barriers and analyst-judgment maturity placement.
Unit: percent of same-year residential accounts、year、evidence status。来源：
EIA-EPA-1.2；EIA-EPA-4.10；FERC-ORDER-2222；FPL-EV-2024；FPL-MONARCH-2024。
10% 是 analyst tracking threshold，不是 official forecast；maturity placement 不是采用率。
roadmap 的每个窗口保留 milestone、inflection、dependency 和 official-schedule/
analyst-scenario 状态；maturity placement 同时显示 phase evidence 与 confidence，实际
stack 保留 core、infrastructure、integration 三层。

### Regulatory evidence synthesis

Figure 9 把有日期的 Order 2222 regional events 放在真实时间轴，并把无日期的 ERCOT
留在轴外。这避免把缺失日期误写成实施时点。

![Regulation](figures/figure-09-regulation.png)

Figure 9. Regulatory layers, operative status and region-specific Order 2222 timing.
Unit: calendar date、legal status、jurisdiction。来源：FERC-ORDER-2222；
FERC-RETAIL-BOUNDARY；FERC-MARKETS；FL-PSC-2024-0078。implemented、scheduled、
proposed 与 outside-scope 保持原状态，红线标出 2026-09-07 current cutoff；ERCOT 因
无日期而放在时间轴外，未被赋予伪日期，也未把 regional schedule 改写为 adoption。

> **Pull Quote.** “Retail sales of electricity are typically regulated by state
> authorities” (Federal Energy Regulatory Commission, n.d.-b, Retail Markets section).

> **Stat Box.** FPL 2024 residential revenue: 9,720.848m USD; 5,236,277 accounts;
> source: EIA-861 entity record, actual (U.S. Energy Information Administration,
> 2025b).

## 4. 增长情景、财务模型与回报

收入主路径按存量账户、新增、退出、年内确认、户均收入和 served share 建模；
独立递推路径仅作方法差异检查。2024 FPL 收入与账户为 actual，毛利率和 EBITDA
margin 是公司级 estimate，2025–2029 是 forecast/scenario。收入不能替代现金流。

: Table 11. SWOT/TOWS

| element | evidence | TOWS implication | condition |
|---|---|---|---|
| Strength | installed regulated network, 9,720.848m revenue | SO: validate resilience/managed load | project economics required |
| Weakness | company-level cost proxy | WO: obtain residential segment inputs | do not present proxy as actual |
| Opportunity | DER and managed-load pathways | ST: preserve delivery value | local access/tariff evidence |
| Threat | capital recovery and retail alternatives | WT: avoid expansion approval | positive cash return required |

> **SWOT Box.** Network scale supports validation; company-level cost allocation
> and local access gaps prevent an investment conclusion.

: Table 12. BCG Matrix

| unit | relative share | growth | quadrant | interpretation/limit |
|---|---:|---:|---|---|
| FPL regulated residential | 1.179918 vs PG&E | 3.3259% | Cash Cow under recorded axes | maintain while validating; not a portfolio-wide investment signal |

: Table 13. Value Chain

| activity | class | evidence-based role | profit/competition implication | industry/benchmark gap |
|---|---|---|---|---|
| Inbound logistics | primary | fuel, purchased power, equipment | input price and integration affect recovery | comparable activity margin unavailable |
| Operations | primary | generation dispatch and grid operation | asset utilization and reliability | residential activity cost unavailable |
| Outbound logistics | primary | transmission/distribution, metering | local network is value and barrier | network benchmark not comparable |
| Marketing and sales | primary | tariffs, enrollment, acquisition | direct rivalry only in choice markets | FPL voluntary funnel true N/A |
| Service | primary | billing, outage and interconnection | retention and service quality | outcome benchmark unavailable |
| Infrastructure | support | finance, legal, regulation, planning | funding and rate recovery | company-level evidence only |
| Human resources | support | engineering, operations, support | skills constrain reliability/expansion | comparable cost unavailable |
| Technology development | support | grid digitization, DER, automation | possible efficiency/access | outcome not established |
| Procurement | support | equipment, fuel and capital projects | scale and supply affect cost | segment allocation unavailable |

: Table 14. Risk Assessment

| ID/category | trigger | P × I | consequence | mitigation/condition | research/mitigation cost | residual |
|---|---|---:|---|---|---|---|
| R6 financial | costs precede recovery | 4 × 5 = 20 high | NPV/payback worsen | block positive recommendation | financial analysis; selected financing/hedging cost | segment proxy remains |
| R1 market | customer or revenue/account misses base | 4 × 4 = 16 high | revenue/return decline | show reversal point | analytical refresh; selected program cost | weather/macro remains |
| R2 competitive | marketer/CCA/aggregator gains relevant access | 3 × 3 = 9 medium | customer value or attainable share shifts | test state eligibility and rebase share | research; selected partnership economics | competitor response uncertain |
| R12 financial | company ratio differs from residential segment | 4 × 4 = 16 high | return/break-even misread | preserve proxy label | financial restatement analysis | segment disclosure needed |
| R3 regulatory | controlling rule changes | 3 × 5 = 15 high | SAM/cost changes | retain operative dates | legal-source review and model refresh | future discretion |
| R4 technology | telemetry/interconnection delay | 4 × 3 = 12 medium | value timing slips | do not book access as revenue | integration research; selected enabling capability | later adoption unknown |
| R5 operational | extreme weather/asset failure | 3 × 5 = 15 high | outage and recovery cost | resilience validation | selected capital and operating cost | beyond-design event |
| R7 reputational | outage or bill shock | 3 × 4 = 12 medium | trust/regulatory scrutiny | avoid unsupported value claim | permitted evidence collection | sentiment unmeasured |
| R8 market | correlated drivers counted twice | 3 × 4 = 12 medium | growth overstated | one integrated model | analytical reconciliation | correlation unmodeled |
| R9 competitive | share/service right contracts | 2 × 5 = 10 medium | SOM declines | show reversal threshold | market and regulatory refresh | design may change |
| R10 regulatory | legal service basis lost | 1 × 5 = 5 low | SAM conclusion fails | make authority prerequisite | full affected-scope re-research | catastrophic residual |
| R11 technology | telemetry/customer-data controls fail | 2 × 4 = 8 medium | service/compliance/adoption delay | require applicable control evidence | control assessment; selected remediation | incident likelihood unavailable |

Figure 10 保留 R1–R12 的 probability-impact score、category、mitigation、residual impact
与 evidence。

![Risk](figures/figure-10-risk.png)

Figure 10. Twelve-risk probability-impact matrix with the approved three-band thresholds.
Unit: probability 1–5、impact 1–5、score 1–25；bands: 1-7 low、8-14 medium、
15-25 high。来源：EIA-861-2024；NEE-2024-10K；FL-PSC-2024-0078；
FERC-ORDER-2222。R1–R12 全部保留，右侧 response 来自 registry mitigation；
每项同时列出 name、category、prevention、response、residual impact 和 retained evidence；
R10 的低分并未隐藏其 conclusion-invalidating consequence。

### Strategy visual synthesis

Figure 11 显示 BCG/opportunity/priority 象限和 Build/Buy/Partner/Ignore 条件，但不伪造
缺失的 compatible opportunity value。

![Strategy](figures/figure-11-strategy.png)

Figure 11. SWOT and opportunity-positioning synthesis for the bounded FPL decision.
Unit: attractiveness 1–5、ability to win 1–5、relative share (log)、growth (%)、
effort/impact 1–5。来源：EIA-861-2024；NEE-2024-10K；FL-PSC-2024-0078；
FERC-ORDER-2222。图中同时保留 SWOT/TOWS、BCG、O1–O6、Build/Buy/Partner/Ignore
及 priority；BCG、opportunity 和 priority 象限均具名，四条路径显示 cost 与 success
conditions。机会值没有 compatible retained value，故使用等大标记而不伪造 bubble；
`Selective Investment`、`Build Capabilities` 是定位标签，不是批准。

: Table 15. Five-Year Financial Forecast

| year | revenue USD m | growth | gross margin estimate | EBITDA estimate | label |
|---:|---:|---:|---:|---:|---|
| 2025 | 9,983.5578 | 2.7025% | 75.4% | 5,470.9897 | forecast/scenario |
| 2026 | 10,314.3544 | 3.3134% | 75.4% | 5,652.2662 | forecast/scenario |
| 2027 | 10,655.9383 | 3.3117% | 75.4% | 5,839.4542 | forecast/scenario |
| 2028 | 11,008.6542 | 3.3100% | 75.4% | 6,032.7425 | forecast/scenario |
| 2029 | 11,372.8572 | 3.3083% | 75.4% | 6,232.3257 | forecast/scenario |

: Table 16. Three-Scenario Analysis

| scenario | 2029 revenue USD m | EBITDA USD m | served share | initial proxy investment | ROI | NPV USD m | IRR/payback |
|---|---:|---:|---:|---:|---:|---:|---|
| conservative | 10,270.7013 | 5,443.4717 | 95% | 5,021.3243 | -161.9459% | -7,502.6675 | no solution/unrecovered |
| base | 11,372.8572 | 6,232.3257 | 98% | 4,564.8403 | -96.4054% | -4,440.3169 | -55.1521%/unrecovered |
| optimistic | 12,718.9608 | 7,122.6181 | 100% | 4,108.3563 | -12.4126% | -1,268.3984 | -4.0655%/unrecovered |

Figure 12 同时展示 scenario assumptions、revenue/growth/EBITDA/share/ROI 与
293.5846m USD/year counterfactual FCF。

![Financials](figures/figure-12-financials.png)

Figure 12. Five-year revenue, growth, EBITDA, served share and ROI across three scenarios.
Unit: nominal USD billions（左轴）与 annual growth percent（右轴）；Y5 panel 分列
revenue/EBITDA amount，并直接标注 share 与 ROI。来源：EIA-861-2024；NEE-2024-10K。
三情景均为 2025–2029 analyst scenario，ROI 负值完整显示；EBITDA 不等于 cash flow。
图内同时列出 gross additions、account exits、price growth、ending served share、capital
cost factor 和 `293.5846m USD/year` counterfactual FCF，避免只呈现结果而隐藏假设。

: Table 17. Formula and Benchmark

| measure | formula | operands/benchmark | interpretation |
|---|---|---|---|
| YoY growth | `YoY = V_t / V_(t-1) - 1` | adjacent annual actuals | direction and annual change |
| cumulative growth | `CAGR = (V_end / V_begin)^(1/n) - 1` | n=10 for 2014–2024 national series | period must accompany rate |
| top-down TAM | `TAM = reported residential revenue` | EIA 2024 = 244,367m | administrative denominator |
| bottom-up TAM | `TAM = consumer units × annual expense` | 135,760,053 × 1,833 / 1e6 | BLS estimate; different population |
| FPL SOM | `SOM = serviceable-market scenario × attainable share` | 95% / 98% / 100% | current territory only |
| driver revenue | `ending accounts × revenue/account × served share` | additions, exits and recognition timing | main 2025–2029 path |
| NPV | `NPV = Σ CF_t/(1+r)^t` | t=0..5; r=8% analyst hurdle | incremental cash flow, not revenue |
| ROI | `ROI = (Σ inflow - investment)/investment` | scenario cash flows | not a security return |
| IRR | `IRR: solve NPV(r) = 0` | retain no-solution/multiple-solution cases | roots verified against cash flows |
| project payback | first period cumulative undiscounted cash flow ≥ 0 | all scenarios unrecovered | distinct from CAC payback |
| CAC payback | `CAC / (annual ARPU × gross margin) × 12` | formula benchmark = 8 months | true N/A for regulated FPL funnel |
| LTV/CAC | `LTV / CAC` | formula benchmark 3.0; rule is strictly >3 | diagnostic only; true N/A for FPL |
| break-even | `fixed cost / contribution margin` | proxy 2,005.9709 / 75.3922% | 2,660.7141m revenue proxy |
| concentration | `HHI = Σ share_i²` | EIA denominator | lower bound because coverage <100% |
| valuation multiple | `enterprise value / EBITDA` | compatible terminal value absent | not computable; no assumed multiple |

: Table 18. Sensitivity Analysis

| one-factor input | low | base | high | 2029 revenue effect/limit |
|---|---:|---:|---:|---|
| gross additions | 1.5% | 2.0% | 2.5% | 11,122.0493 / 11,372.8572 / 11,628.1137m |
| price growth | 2.0% | 2.5% | 3.0% | 11,098.1635 / 11,372.8572 / 11,652.9634m |
| within-year recognition | 25% | 50% | 75% | 11,316.3321 / 11,372.8572 / 11,429.3823m |

> **Critical Risk Box.** All scenario NPVs remain negative; revenue growth is not a
> warrant for project approval, and EBITDA is not cash flow.

> **Opportunity Box.** Better customer or price assumptions move 2029 revenue but
> do not fill the missing residential cost, cash-flow, investment and access inputs.

> **Recommendation Box.** Preserve the current service value and research specific
> project economics before any Build/Buy/Partner decision; do not approve expansion.

## 5. 综合结论、反证与决策边界

三组张力共同回答研究问题。第一，EIA 与 BLS 的量级接近，但总体不同；第二，
全国低集中与地方准入约束并存；第三，收入增长与负回报并存。最强反证也因此
明确：同总体、同期间的独立居民收入原件可能要求重开 TAM 分母；住宅分部真实
成本、现金流及项目准入/投资数据会替换 proxy 并重算 NPV/ROI。更多全国规模
数据本身不会关闭项目回报缺口。
Figure 1–12 把该结论的边界展开为实际图形：尤其 Figure 2 的 actual/forecast 分界、
Figure 10 的风险阈值和 Figure 12 的负 ROI 均与摘要、正文、表格及引文一致；图形
未提供新的准入、现金流或投资证据，因此不改变“不批准扩张”的结论。

> **Callout Box.** EPA repeal 在 2026-09-07 截止日仍未检得同标题 final rule
>（U.S. Environmental Protection Agency, 2025；Office of Management and Budget,
> 2026；Federal Register, n.d.）；
> 只重开相关监管链，不重跑未受影响的 BLS/EIA、集中度或财务算术。

核心缺口阻断的是投资或扩张批准，而非本报告“现有证据支持什么”的条件性回答。
机会矩阵、限制段落、新 worker 或新 reviewer 都不能把核心缺口改写成已关闭。

## References

Bureau of Labor Statistics. (2025). *Consumer Expenditure Surveys, 2024*.
https://www.bls.gov/cex/tables/calendar-year/mean/cu-vets-2024.htm

Consolidated Edison, Inc. (2025). *2024 annual report*.
https://www.sec.gov/Archives/edgar/data/1047862/000104786225000011/ed-20241231.htm

Dominion Energy, Inc. (2025). *2024 annual report*.
https://www.sec.gov/Archives/edgar/data/103682/000095017025028387/0000950170-25-028387-index.htm

Duke Energy Corporation. (2025). *2024 annual report*.
https://www.sec.gov/Archives/edgar/data/1326160/000132616025000072/duk-20241231.htm

Edison International. (2025). *2024 annual report*.
https://www.sec.gov/Archives/edgar/data/92103/000082705225000022/eix-20241231.htm

Exelon Corporation. (2025). *2024 annual report*.
https://www.sec.gov/Archives/edgar/data/22606/000110935725000043/0001109357-25-000043-index.htm

Federal Energy Regulatory Commission. (2020). *Participation of distributed
energy resource aggregations in markets operated by regional transmission
organizations and independent system operators (Order No. 2222)*.
https://www.ferc.gov/ferc-order-no-2222-explainer-facilitating-participation-electricity-markets-distributed-energy

Federal Energy Regulatory Commission. (n.d.-a). *Electric power markets*.
https://www.ferc.gov/electric-power-markets

Federal Energy Regulatory Commission. (n.d.-b). *An introductory guide to
electricity markets regulated by the Federal Energy Regulatory Commission*.
https://www.ferc.gov/introductory-guide-electricity-markets-regulated-federal-energy-regulatory-commission

Federal Register. (n.d.). *Search results for Repeal of Greenhouse Gas Emissions
Standards for Fossil Fuel-Fired Electric Generating Units*. Retrieved September 7,
2026, from
https://www.federalregister.gov/api/v1/documents.json?per_page=20&order=newest&conditions%5Bterm%5D=Repeal%20of%20Greenhouse%20Gas%20Emissions%20Standards%20for%20Fossil%20Fuel-Fired%20Electric%20Generating%20Units

Florida Public Service Commission. (2024). *Order PSC-2024-0078-FOF-EI*.
https://www.psc.state.fl.us/library/Orders/2024/01294-2024.pdf

NextEra Energy, Inc. (2025). *2024 annual report*.
https://www.sec.gov/Archives/edgar/data/37634/000075330825000011/nee-20241231.htm

Office of Management and Budget. (2026). *2026 Regulatory Plan: Carbon
Pollution Standards Repeal*.
https://www.govinfo.gov/content/pkg/FR-2026-08-14/pdf/2026-16603.pdf

PG&E Corporation. (2025). *2024 annual report*.
https://www.sec.gov/Archives/edgar/data/75488/000100498025000010/pcg-20241231.htm

Southern Company. (2025). *2024 annual report*.
https://www.sec.gov/Archives/edgar/data/41091/000009212225000018/so-20241231.htm

U.S. Environmental Protection Agency. (2025). *Greenhouse gas standards and
guidelines for fossil fuel-fired power plants*.
https://www.epa.gov/stationary-sources-air-pollution/greenhouse-gas-standards-and-guidelines-fossil-fuel-fired-power

U.S. Energy Information Administration. (2025a). *Electric Power Annual 2024*.
https://www.eia.gov/electricity/annual/table.php?t=epa_01_02.html

U.S. Energy Information Administration. (2025b). *Form EIA-861 detailed data
files, 2020–2024*.
https://www.eia.gov/electricity/data/eia861/archive/zip/f8612020.zip
https://www.eia.gov/electricity/data/eia861/archive/zip/f8612021.zip
https://www.eia.gov/electricity/data/eia861/archive/zip/f8612022.zip
https://www.eia.gov/electricity/data/eia861/archive/zip/f8612023.zip
https://www.eia.gov/electricity/data/eia861/zip/f8612024.zip

Vistra Corp. (2025). *2024 annual report*.
https://www.sec.gov/Archives/edgar/data/1692819/000169281925000013/vistra-20241231.htm

### 附录 A：方法与 Source Register

: Table 19. Source Register

| source ID | original | supported use | locator/limit |
|---|---|---|---|
| EIA-EPA-1.2 | EIA Electric Power Annual 2024 | 244,367m national denominator | residential revenue table |
| BLS-CE-2024 | BLS Consumer Expenditure Survey | consumer units and 1,833 USD expense | survey estimate, design fields incomplete |
| EIA-861-2020/2021/2022/2023/2024 | annual EIA entity records | entity revenue, accounts, concentration | 97.4825% coverage in 2024 |
| FERC-2222 | FERC Order 2222 | DER wholesale participation conditions | regional implementation differs |
| FERC-MARKETS | FERC electric-power-markets page | market structure and Texas retail switching | not state service-area authority |
| FERC-RETAIL-BOUNDARY | FERC introductory jurisdiction guide | wholesale/retail boundary and Pull Quote | state implementation differs |
| FL-PSC | Florida PSC orders | FPL tariff/service-area boundary | not nationwide choice evidence |
| NEE-10K | NextEra 2024 filing | company inputs and service description | not residential segment actuals |
| PCG/EIX/ED/SO/D/DUK/EXC/VST-10K | eight 2024 company filings | competitor identity, model and economics | parent/company scope stays separate from target market |
| EPA/FEDERAL-REGISTER/OMB | current rule page, targeted search and Regulatory Plan | repeal freshness as of 2026-09-07 | final rule not inferred from final-stage status |

Meta-analysis was not performed because a survey mean product and administrative
revenue total have different units and error structures. Figures 1–12 retain their
source tables, units and scenario labels.

### 附录 B：Data Tables

正文 Tables 1–18 retain the complete report-required fields. The retained
[source record](../../../deep-research/examples/market-research-fixture/source-record.json)
and [calculation output](../../../deep-research/examples/market-research-fixture/calculation-output.json)
remain auditable inputs, not substitutes for the delivered tables. Governing labels
are `actual | estimate | forecast/scenario`.

: Table 20. Data Families, Units and Status Labels

| family | unit/denominator | period | status labels | calculation/source locator |
|---|---|---|---|---|
| national/region/segment | nominal USD m / EIA 244,367m | 2014–2030 | actual/forecast | market calculation output |
| entity/customer | revenue, accounts / EIA denominator | 2020–2024 | actual | EIA-861 source record |
| technology/regulation | account rate, dates/status | 2014–2030 | observed/announced/implemented | source record freshness |
| finance/return | nominal USD m, %, years | 2024–2029 | actual / estimate / forecast/scenario | calculation output |

#### 51-state/DC actual revenue history (nominal USD m)

: Table 21. 51-State/DC Actual Revenue History (nominal USD m)

| state/DC | 2020 | 2021 | 2022 | 2023 | 2024 | status/source |
|---|---:|---:|---:|---:|---:|---|
| AK | 423.6514 | 419.799 | 419.2155 | 435.7775 | 458.9784 | actual / EIA-861 |
| AL | 3849.4662 | 4002.5082 | 4594.0793 | 4489.2289 | 4886.5794 | actual / EIA-861 |
| AR | 1836.0228 | 2093.1914 | 2278.2662 | 2210.6654 | 2246.509 | actual / EIA-861 |
| AZ | 4710.5661 | 4614.6978 | 4949.8805 | 5413.8877 | 5977.218 | actual / EIA-861 |
| CA | 19268.6688 | 20489.1871 | 23064.4617 | 24378.6383 | 27366.6117 | actual / EIA-861 |
| CO | 2447.2209 | 2612.6284 | 2836.8229 | 2770.9717 | 2996.5281 | actual / EIA-861 |
| CT | 2884.3056 | 2838.364 | 3212.9959 | 3701.9421 | 3683.9577 | actual / EIA-861 |
| DC | 282.2459 | 303.5408 | 326.8986 | 357.7249 | 396.0357 | actual / EIA-861 |
| DE | 612.4692 | 632.7545 | 691.0499 | 749.96 | 826.9543 | actual / EIA-861 |
| FL | 14951.4994 | 15446.6688 | 18579.4935 | 20570.2132 | 19507.3924 | actual / EIA-861 |
| GA | 6792.5187 | 7140.1821 | 8211.4584 | 7797.5491 | 8496.3288 | actual / EIA-861 |
| HI | 862.7613 | 946.1996 | 1182.548 | 1141.7011 | 1136.5775 | actual / EIA-861 |
| IA | 1517.7607 | 1565.7184 | 1684.067 | 1625.4469 | 1619.4416 | actual / EIA-861 |
| ID | 848.735 | 899.3018 | 986.7387 | 1035.3499 | 1084.0588 | actual / EIA-861 |
| IL | 5762.2849 | 5903.3942 | 6992.7627 | 6507.2754 | 6753.2702 | actual / EIA-861 |
| IN | 3987.1386 | 4244.2607 | 4723.942 | 4477.1676 | 4599.7246 | actual / EIA-861 |
| KS | 1468.3914 | 1490.7014 | 1707.8336 | 1545.4478 | 1646.4656 | actual / EIA-861 |
| KY | 2786.791 | 3008.1755 | 3433.7502 | 3074.0088 | 3296.3338 | actual / EIA-861 |
| LA | 2891.7607 | 3297.2518 | 4006.3313 | 3609.1628 | 3573.9491 | actual / EIA-861 |
| MA | 4325.7544 | 4527.9994 | 5075.0219 | 5690.2087 | 5841.5678 | actual / EIA-861 |
| MD | 3578.66 | 3699.6987 | 4103.9493 | 4328.5342 | 4858.1777 | actual / EIA-861 |
| ME | 811.6636 | 849.6541 | 1132.0785 | 1338.139 | 1179.7709 | actual / EIA-861 |
| MI | 5753.2792 | 6207.0213 | 6167.7215 | 6042.6719 | 6378.1946 | actual / EIA-861 |
| MN | 2654.1708 | 2768.0421 | 2951.9234 | 3009.9639 | 3038.3038 | actual / EIA-861 |
| MO | 3626.1419 | 3766.6465 | 4065.1561 | 4079.0304 | 4212.1102 | actual / EIA-861 |
| MS | 1958.812 | 2093.6854 | 2293.3447 | 2397.4448 | 2433.6778 | actual / EIA-861 |
| MT | 498.1639 | 515.1208 | 553.8064 | 608.4968 | 606.1645 | actual / EIA-861 |
| NC | 6481.1742 | 6698.2016 | 7051.1456 | 7387.8454 | 8507.6811 | actual / EIA-861 |
| ND | 489.3524 | 494.7831 | 537.2138 | 519.5837 | 526.2988 | actual / EIA-861 |
| NE | 889.5027 | 886.6655 | 931.4468 | 964.9328 | 976.0158 | actual / EIA-861 |
| NH | 903.2355 | 950.7402 | 1214.2628 | 1304.5134 | 1121.857 | actual / EIA-861 |
| NJ | 4690.9361 | 4857.9487 | 4980.1195 | 4962.4926 | 5672.2257 | actual / EIA-861 |
| NM | 890.3595 | 907.3519 | 956.9012 | 962.1015 | 987.5663 | actual / EIA-861 |
| NV | 1612.1849 | 1641.741 | 1961.4703 | 2240.5924 | 2181.7372 | actual / EIA-861 |
| NY | 9543.365 | 10074.8486 | 11427.4196 | 11013.3994 | 12324.9909 | actual / EIA-861 |
| OH | 5934.242 | 6236.9019 | 6840.784 | 7342.9404 | 7870.6972 | actual / EIA-861 |
| OK | 2213.3079 | 2470.4616 | 3010.7813 | 2740.2159 | 2838.016 | actual / EIA-861 |
| OR | 2106.9829 | 2218.5021 | 2274.4953 | 2508.0072 | 2809.3117 | actual / EIA-861 |
| PA | 7375.6639 | 7550.4617 | 8831.948 | 9302.6154 | 9463.1205 | actual / EIA-861 |
| RI | 690.5206 | 697.0254 | 735.3754 | 807.4462 | 841.1659 | actual / EIA-861 |
| SC | 3828.3238 | 3923.7251 | 4270.6016 | 4109.3975 | 4496.2881 | actual / EIA-861 |
| SD | 444.954 | 465.0276 | 484.5205 | 488.2114 | 497.8639 | actual / EIA-861 |
| TN | 4420.2545 | 4741.6059 | 5339.4948 | 5041.363 | 5445.0998 | actual / EIA-861 |
| TX | 18126.6566 | 18573.6925 | 23253.9462 | 24160.4433 | 24451.1199 | actual / EIA-861 |
| UT | 1019.3328 | 1057.2954 | 1137.6112 | 1164.8235 | 1333.2034 | actual / EIA-861 |
| VA | 5446.2011 | 5482.2274 | 6126.3479 | 6037.2335 | 6396.9895 | actual / EIA-861 |
| VT | 388.6874 | 385.9147 | 401.9763 | 417.4465 | 431.3064 | actual / EIA-861 |
| WA | 3561.8929 | 3762.3585 | 3992.4796 | 4190.4648 | 4503.3598 | actual / EIA-861 |
| WI | 3034.6776 | 3081.6509 | 3320.447 | 3492.6242 | 3524.3745 | actual / EIA-861 |
| WV | 1270.901 | 1329.3168 | 1459.0457 | 1424.5693 | 1594.4311 | actual / EIA-861 |
| WY | 273.248 | 276.914 | 285.1372 | 289.3156 | 319.3409 | actual / EIA-861 |

### 附录 C：Competitor Profiles

FPL、PG&E、SCE、ConEd、Georgia Power、Virginia Electric、Duke Carolinas、
Duke Florida、ComEd 与 TXU 的 full profiles retain entity identity, location,
target-market revenue versus parent revenue, accounts where supported, position,
service model, filing, dated development status and strategic focus. Table 8 shows
the decision-bearing comparison. The complete delivered profile register is:

: Table 22. Complete Competitor Profile Register

| entity/parent | location | target-market vs parent/company revenue | employees | products/services | recent status/source | strategic focus/boundary |
|---|---|---|---|---|---|---|
| FPL / NextEra | FL | 9,720.848m residential; FPL company 17,019m | not retained; not used | regulated generation, distribution and retail service | Monarch implemented; EV pilot (NextEra Energy, Inc., 2025) | maintain current territory; validate resilience; residential margin unavailable |
| PG&E / PG&E Corp. | CA | 8,238.576m residential; parent/company revenue not retained | not retained; not used | regulated bundled and delivery service | 2024 filing (PG&E Corporation, 2025) | California service; parent economics separate |
| SCE / Edison International | CA | 7,745.773m residential; parent/company revenue not retained | not retained; not used | regulated bundled and delivery service | 2024 filing (Edison International, 2025) | California service; parent economics separate |
| ConEd / Consolidated Edison | NY | 4,671.811m residential; parent/company revenue not retained | not retained; not used | regulated bundled and delivery service | 2024 filing (Consolidated Edison, Inc., 2025) | retain CECONY scope; no national access inference |
| Georgia Power / Southern Company | GA | 4,509.931m residential; parent/company revenue not retained | not retained; not used | vertically integrated bundled service | 2024 filing (Southern Company, 2025) | state service; single-state concentration |
| Virginia Electric / Dominion Energy | VA/NC | 4,269.147m residential; parent/company revenue not retained | not retained; not used | regulated bundled service | 2024 filing (Dominion Energy, Inc., 2025) | validate share decline; service-area boundary |
| Duke Carolinas / Duke Energy | NC/SC | 4,138.377m residential; parent/company revenue not retained | not retained; not used | regulated generation, distribution and retail service | 2024 filing (Duke Energy Corporation, 2025) | Carolinas service; company economics separate |
| Duke Florida / Duke Energy | FL | 3,665.224m residential; company 6,595m | not retained; not used | regulated bundled service | 2024 filing (Duke Energy Corporation, 2025) | FPL comparator; not open access |
| ComEd / Exelon | IL | 3,652.389m residential; parent/company revenue not retained | not retained; not used | regulated delivery and bundled service | 2024 filing (Exelon Corporation, 2025) | delivery territory; filing economics separate |
| TXU / Vistra | TX | 3,494.663m residential; parent/company revenue not retained | not retained; not used | competitive retail backed by integrated generation | Energy Harbor acquisition implemented (Vistra Corp., 2025) | choice-market retail; no distribution franchise asset |
