# 美国居民零售电力市场支持材料

## 已接受问题与产出边界

问题：用真实一手来源完成一个从市场定义到 sizing/growth、竞争、定位和壁垒的
市场研究切片，并把可复算输入、计算、判断与独立复核交给同一份研究报告。
焦点实体为 FPL；不做证券估值、投资建议或美国电力全产业链研究。

## 来源账本

| ID | 原始来源与定位 | 实际使用 |
|---|---|---|
| EIA-EPA-1.2 | Electric Power Annual table 1.2，2014–2024 annual rows | 客户、销量、收入、平均价格、全部历史 |
| EIA-EPA-4.10 | Electric Power Annual table 4.10，2014–2024 annual rows | 住宅净计量客户数，作为采用率分子 |
| EIA-EPA-2.3 | Electric Power Annual table 2.3，2024 residential | 2024 收入交叉核对 |
| BLS-CE-2024 | BLS CE 2024 veteran-status 明细表的 All consumer units 栏 | 135,760,053 个 consumer units 和每单位年均电费 1,833 USD；独立 bottom-up 的两个原表显示输入 |
| BLS-CE-ELECTRICITY-2024 | BLS CE electricity series（FRED 分发） | 1,833 USD 的分发交叉核对；不替代 BLS 一手明细表 |
| EIA-861-2024 | `Sales_Ult_Cust_2024.xlsx/States` rows 4–2819；`Mergers_2024.xlsx` | 实体、州、所有权、服务、客户、收入、并购落地 |
| EIA-861-2020..2024 | 每年 `Sales_Ult_Cust_YEAR.xlsx/States` | 五个年度的地区/分部历史与 2020–2024 份额变化 |
| CENSUS-NAICS-221122 | 2022 NAICS detail 221122 | 分类边界 |
| FERC-MARKETS / RETAIL-BOUNDARY / POWER-MARKETERS | FERC 原始说明页 | 地区结构、州零售管辖、垂直整合和进入条件 |
| FERC-ORDER-2222 | FERC implementation explainer | DER、metering、communications 与进入壁垒 |
| FERC-ORDER-2222-FACT-SHEET | FERC Order No. 2222 fact sheet | effective timing、100 kW 门槛、4 million MWh 小 utility 例外 |
| NASA-TRL | NASA TRL definitions | 九级 maturity 定义；用 commercial operation 支持 TRL 9 |
| GARTNER-HYPE-METHOD | Gartner Hype Cycle methodology | 五阶段方法；本案例的 placement 仍是分析者判断 |
| IRS-RESIDENTIAL-CLEAN-ENERGY | IRS Residential Clean Energy Credit | 2024 观察期内合格住宅清洁能源 30% credit 及 2025 expiry |
| USTR-SECTION-301-SOLAR-2024 | USTR 2024 Section 301 determination | solar-cell tariff 50% 与 transition 条件 |
| EPA-POWER-PLANT-GHG-2024 / CURRENT | EPA final-rule supporting page 与 current rule page | 2024 final/effective 状态与 2025 proposed repeal |
| OMB-CPS-REPEAL-2026 | 2026 Regulatory Plan | repeal 截至 2026-08-14 处于 Final Rule Stage |
| SCOTUS-WV-EPA-STAY-2024 | Supreme Court 24A95 order | 2024-10-16 驳回 emergency stay |
| VISTRA-ENERGY-HARBOR | Vistra 2024-03-01 completion release | 并购实施、4,000 MW 与约 100 万零售客户扩张 |
| NEE-2024-10K | SEC 2024 Form 10-K, FPL section | FPL 服务区域、资产、客户、监管、收入/成本/折旧、8,506m OCF 与 7,992m cash capex |
| DUK-2024-10K | SEC 2024 Form 10-K, Duke Energy Florida section | 同州 regulated utility 的营业利润率 comparator |
| FL-PSC-2024-0078 | Florida PSC Order PSC-2024-0078-FOF-EI | FPL 管辖、2021 settlement、rate effective dates、2026 term 与服务区合并 |
| FPL-MONARCH-2024 | FPL 2024-08-13 project release | 74.5 MW 项目落地与 grid connection |
| FPL-EV-2024 | FPL 2024 ten-year site plan, EV efforts | host-customer pilot partnership 与 2024 端口计划 |
| Top10 2024 10-K set | NEE, PCG, EIX, ED, SO, Dominion, DUK, EXC, VST SEC filings | legal/reporting entity、business/service model、technology/channel、entity economics boundary、risks |

读取日期均为 2026-09-07。EIA 2020–2024 文件完整读取 States 工作表；按 utility
number 聚合所有州和 service part，排除无正居民收入行及 `99999 Adjustment`。
官方全国收入 244,367m 是唯一份额分母；真实报告实体收入 238,214.9434m，
覆盖 97.4825%。`region_states` 明列五区州归属；脚本验证 51 州/DC 不重不漏并
从州值逐年复算区域值。51 个州/DC、三种 service、九类 ownership、五区、四个深研州
及 Top 10 的固定汇总保存在 `source-record.json`；逐维度历史和年度预测保存在
`calculation-output.json`。允许时应保留下载的原始 XLSX/ZIP，不把汇总称为独立来源。

Tushare 不覆盖本案例所需的美国 EIA-861 公用事业级原始表，因此没有用别的
数据源替代 EIA。Top 10 的实体/母公司 2024 10-K 已用于补齐主体、模式、
技术/渠道、economics 口径和风险；任何母公司数均未替代 EIA 目标市场收入。

## 数据字典与计算

- `revenue_usd_m`：目标市场名义美元百万，flow，calendar year。
- `customers`：EIA residential customer account count；不同 service component
  可能对应同一最终账户，仅用于行政数据内部检查，不作为独立 bottom-up 人口。
- `bottom_up_consumer_units`：BLS Consumer Expenditure Survey consumer units；
  与 EIA customer account 不同，乘 BLS 户均电费形成独立调查路径。
- `sales_million_kwh`：向 residential ultimate customers 销售的百万 kWh。
- `share`：实体目标收入 / 244,367m；不按已观察实体重新归一。
- `HHI lower bound`：所有 1,436 个真实实体收入平方和 / 官方分母平方 ×
  10,000。未覆盖额的内部结构未知，所以只能是下界。

`reproduce.py` 是共同复算入口，但每项计算只有一个 owner：Analysis 实算
YoY/CAGR、地区/分部/竞争者份额、CR4/CR8、HHI 和定位分数；Modeling 生产
双 TAM、SAM/SOM、五年财务预测、情景、敏感性、盈亏平衡和回报。Analysis 另拥有市场定义、五力、战略群组和
壁垒解释。二者共享本文件和同一报告，不各写一套数据或报告。

边界测试包括：11 个观察值使用 10 个 CAGR 区间；起点为零或负数时返回
`not_meaningful`；已证实总人口为 7 且找到 7 家才是
`true_population_below_10`，总人口未知而只找到 7 家是
`evidence_gap_keep_researching`。

客户经济边界另用一个固定例子检查：月 ARPU 200 与年 ARPU 2,400 在 CAC
1,200、gross margin 75% 时都得到 8 个月 payback；年口径必须除以 12。
LTV/CAC 必须严格大于 3，等于 3 不通过。真实市场切片披露 2024 FPL customer
revenue/customer 1,856.4427 USD；收入和账户均为同一 FPL segment/period。
FPL 受监管 service territory 不存在可识别的自愿获客漏斗；NEE 10-K
与 FL-PSC-2024-0078 共同支持商业 acquisition/retention 口径的 CAC、LTV、churn、
payback、LTV-CAC 为 true N/A，连接费和公司利润不冒充 cohort 输入。

## 六类显式假设

所有数值均标为 analyst scenario assumption；它们是透明压力区间，不是 EIA
预测。2014–2024 实际客户 CAGR 为 1.0709%，实际户均收入 CAGR 为 2.2311%，
是 growth/price 情景中心的依据。

| 家族 | 值/范围 | basis/source | dependencies | sensitivity/trigger | owner | replacement evidence |
|---|---|---|---|---|---|---|
| growth | 客户 0.8/1.2/1.5% | EIA-EPA-1.2 实际 CAGR 1.0709%，向两侧压力测试 | 电气化、效率、DER | 每 ±0.1pp 通过同一乘法链重算；年度客户数偏离触发 | Modeling | 后续 EIA 实际或正式负荷预测 |
| share | FPL 2030 可得 95/98/100% | EIA-861 当前服务区域收入 + SEC 服务区域边界 | 监管、客户留存、竞争反应 | 每 ±1pp 直接改变 SOM；特许区域变化触发 | Modeling | FPSC rate/service-territory 原件 |
| price | 户均收入 1.5/2.5/4.0% | EIA-EPA-1.2 实际 CAGR 2.2311%，含上下压力带 | 燃料、资本回收、需求 mix | 每 ±0.5pp 重算；实际平均价偏离触发 | Modeling | EIA 实际与州 rate case |
| cost | 公司 proxy：gross margin 75.3922%、EBITDA margin 54.7564%、OCF 8,506m、cash capex 7,992m | NEE-2024-10K；住宅值按收入比例转移，标 estimate | fuel、capex、financing、recovery lag | capital intensity 0.9×/1.0×/1.1×；住宅披露会替代 proxy | Modeling | FPL 住宅成本／现金流原表 |
| timing | 市场 2025–2030；财务 2025–2029，新增确认 25/50/75% | 接受窗口与年内确认假设 | 项目/监管落地时点 | 延迟改变复合区间和现金流折现期 | Modeling | 后续正式计划与实施日期 |
| competition | 1,436 实体；全国份额不归一；地方结构分化 | EIA-861 + FERC 市场/零售原文 | entry、switching、service territory、rival response | 覆盖或州规则变化即重算 HHI/SOM | Analysis | 更新 EIA-861、州 regulator 原件 |

边界假设另固定居民终端售电、50 州+DC、名义美元和 2024 分母；改变任何一项
先重开 market definition，而不是在上述六族中静默吸收。

## 主张图、反证与停止条件

- EIA 行政收入 + BLS consumer units/户均电费 → 两条独立 TAM 路径；raw gap
  1.8337898%，报告按输入精度显示约 1.83%。BLS 整美元输入自身对应 ±67.88m
  显示舍入带，尚未含抽样误差。EIA 客户×销量/户×均价仅作表内舍入检查。
- EIA-861 全部实体收入 → 覆盖、HHI/CR4/CR8 → 支持全国集中度描述；地方
  服务区域反证“全国低集中=居民充分选择”。
- 2020/2024 同一 utility number → 四年份额变化；重组或编号变化会破坏可比，
  必须回查源表。
- 仅有 Top 10 不能重算 HHI；原始全表或经独立复核的平方和汇总缺失时，集中度
  是核心阻断，不得改名为限制后交接。
- Top 10 economics 只在 reporting-entity 口径兼容时进入画像；FPL 公司 margin
  转移到住宅分部时明确标为 estimate。若问题升级为证券估值，住宅利润与现金流
  原始拆分仍是核心输入。

## Porter 全因素筛选记录

Analysis 先检查方法表的全量因素，再从每力选 3–5 个报告因素；`screened` 不等于
每项都成为结论。

| 力 | 已全量检查 | 报告选择依据 |
|---|---|---|
| Rivalry | number/strength, growth, concentration, fixed cost, differentiation, switching, exit barriers | 选择实体数、增长/集中度、service differentiation、switching；固定成本/退出在壁垒合并解释 |
| New entrants | scale, capital, channels, regulation, IP, learning, retaliation | 选择资本、渠道、州监管、网络接入；IP/learning/retaliation 未成为 load-bearing |
| Supplier power | concentration, uniqueness, substitution, switching, integration, input importance | 选择批发电源/燃料、设备、资本、vertical integration；供应商集中度无兼容分母故不评分 |
| Buyer power | concentration, information, switching, price sensitivity, backward integration, product importance | 选择居民分散、州级 switching、DER/aggregation、需求响应；价格敏感性证据不足不单列 |
| Substitutes | performance/price, availability, switching, adoption friction, buyer propensity | 选择 DER、storage、efficiency、fuel substitution、electrification；方向相反所以不机械合计 |

## Timeline、freshness 与动态

Timeline baseline 为 EIA 2024 final data 与 2020 archive；`pass_count: 1`。
2026-09-07 在主分析后、最终复核前检查 EPA 页面、861 下载和 NAICS 页面可达，
并确认 2024 Mergers 表的落地日期。没有建立订阅，也没有移动研究截止日。

动态状态：Vistra 原始完成公告与 Mergers 表共同支持 `implemented`，并披露
容量/客户扩张；对全国居民市场份额的 `observed effect` 未核验。FPL Monarch
项目支持发布和落地，ten-year site plan 支持 EV host-customer partnership
pilot；价格从 16.00 到 16.48 cents/kWh 和份额变化是观察结果，但没有被
机械归因给并购、合作、发布或扩张。

## 生态、价值链与 PESTLE 账本

固定输入保存四个生态阶段、联邦/州两层监管及产品／服务流、信息流、资金流。
九项价值链活动逐项保留行业适配、利润贡献、竞争含义和来源；活动级成本均为
证据缺口，行业平均与最佳同类缺少兼容成本／利润口径，所以不计算差距。复现脚本
会拒绝跨活动重复的成本 ID 和主体、期间、单位、指标不一致的 benchmark。

PESTLE 35 项如下；括号为状态：`M`=material，`G`=证据缺口。所有 G 均在
`source-record.json` 写明缺少的证据。

- Political：government stability (M)、trade policies (G)、tax regulations (G)、
  government support (M)、political relations (G)。
- Economic：GDP growth (G)、interest rates (M)、inflation (M)、exchange rates
  (G)、consumer spending (M)、unemployment (G)。
- Social：demographics (M)、cultural attitudes (G)、consumer behavior (M)、
  education levels (G)、health consciousness (G)、work-life balance (G)。
- Technological：R&D activity、technology adoption、automation、digital
  infrastructure、innovation rate、disruptive technology（均 M）。
- Legal：industry regulations (M)、data protection (G)、employment law (G)、
  consumer protection (M)、IP rights (G)、antitrust (M)。
- Environmental：climate change (M)、sustainability requirements (M)、resource
  availability (M)、waste management (G)、carbon regulations (G)、
  environmental awareness (G)。

状态合计为 M=19、G=16。本案例没有证据充分的低影响项，也没有真正不适用项；
若出现，低影响必须有完成研究的证据，真正不适用必须证明适用前提不存在，不能
用二者代替证据缺口。

## 驱动、趋势与抑制账本

8 项驱动为 customer growth、revenue per account、West、South Atlantic、
Delivery、Energy、CCA 和 Behind the Meter；固定输入逐项保留机制、观测值、
单位、概率/影响 1–5 及各自理由、当前影响、三档时间和模型项，并保存概率与
影响两套完整 1–5 图例。6 项趋势逐项保留内容、
时间线、类别、领先地区/企业、observed 或 forecast/announced 状态及来源。
五类抑制因素逐项对应 growth、adoption、resource、competition 和 regulation。
`forecast_linkage` 为全部 driver ID 和 inhibitor category 指定 `base_input`、
`diagnostic_no_addition`、`scenario_constraint` 或 `som_constraint` 及公式／影响；
无可核对输入时不虚构数值，也不把相关驱动重复加总。

## 客户、技术与监管账本

- 客户：五视角切分、六因子吸引力、需求／购买角色、BLS Consumer Expenditure
  Survey 风险评估、六阶段 journey 和 value proposition 使用同一份
  `customer_analysis`。公司规模／行业对住宅账户是真实 N/A；情绪、社会需求、
  WTP、预算、quote 是证据缺口；FPL CAC/LTV/churn 由 service-territory、tariff
  与 acquisition/retention 前提复核支持为 true N/A。购买触发、流程、角色、标准、
  渠道、周期、价格敏感度、WTP、实际支付、预算、quote 均有逐字段 observation / survey /
  inference / gap 标签。吸引力比较收窄为同州、同监管模式的 FPL 与 Duke Energy
  Florida；住宅收入支持规模／增长，同年 utility-company operating margin 支持盈利，
  总分 28/19，排序为 FPL、Duke Energy Florida；不从排序推出投资结论。
- 技术：`technology_analysis` 保留 core/infrastructure/integration、六类技术
  适用性、NASA TRL、创新投入与结果、1–2 / 3–5 / 5–10 年路线、采用分母和六类
  barrier。AI/ML、cloud、automation gap 保留 checked sources、missing evidence
  和 impact boundary。EIA 住宅净计量客户 / 同年住宅账户形成 2014–2024 adoption
  curve，2024 为 3.6160%；10% analyst threshold 按 2020–2024 相对 CAGR 外推的
  mainstreaming time 为 2031，明确不是官方预测。0.9185% 是 revenue-share proxy，
  不是 adoption rate；Hype
  placement 逐项保留 phase evidence/source/confidence，是分析者判断，不是 Gartner 官方定位。
- 监管：FERC Order No. 2222 和州零售管辖均保留 jurisdiction、entity、product、
  conduct、requirement、enforcement、penalty、exception、threshold、transition、
  source date/version。区域表保留 CAISO、NYISO、ISO-NE、PJM、MISO、SPP 与
  ERCOT 例外；旧 August 2024 快照和后录入 November 2024 CAISO 完成信息同时
  保留并说明采用后者的理由。funding、trade、environmental、industry policy
  分别核对 IRS、USTR、EPA、FERC 原文。EPA 2024 GHG rule 的 final/effective 与
  Supreme Court stay denial 已核对；2025 repeal proposal 的 comment 截止及 2026
  Final Rule Stage 另列，截至 2026-09-07 未检得 final repeal 发布，故按 2024
  operative baseline 并保留 pending-change 风险。
- 分工：Market Analysis 拥有客户判断、技术 maturity/adoption/hype 区分和监管
  适用性／影响及商业条件；Market Modeling 独占生产模型，计算同
  cohort/segment/period 的客户经济性、财务预测和回报并接收条件更新；独立 reviewer
  从原始输入复算公式并挑战判断。模型结果不生成推荐。

## 五年财务预测、收入双路径与回报账本

2024 FPL 住宅收入 9,720.848m、账户 5,236,277 是 actual。FPL company
17,019m revenue、4,188m fuel/purchased power、6,492m operating income、
2,827m depreciation/amortization、8,506m operating cash flow 和 7,992m cash
capital expenditures 是公司级 actual；住宅 gross margin、EBITDA、分配后的
4,858.4249m OCF 和 4,564.8403m 投入均为
estimate。2025–2029 五年财务预测及三情景全为 scenario，输入为 assumption。

| 假设 | 保守 / 基准 / 乐观 | 依据与失效条件 |
|---|---|---|
| gross additions / exits | 1.6/2.0/2.3%；exits 均 0.8% | 围绕 EIA 实际净账户 CAGR 的 analyst 拆分；取得 FPL gross-add/exit 原表即替换 |
| price growth | 1.5/2.5/4.0% | 围绕 EIA 实际 revenue/customer CAGR；新 tariff/rate case 触发替换 |
| new recognition / share | 25/50/75%；Y5 share 95/98/100% | 年内时点与服务区压力假设；实际接入月份／服务区变化触发 |
| gross / EBITDA margin | 74.5/53.0%；75.4/54.8%；76.0/56.0% | 围绕同年 FPL company proxy；住宅成本披露触发替换 |
| capital cost factor | 1.1×/1.0×/0.9× | 围绕 2024 FPL cash capex/revenue 强度；资本计划或 cash-flow actual 更新触发 |
| discount rate | 8%，决策前测试 6–10% | analyst comparison hurdle，不是 FPL WACC；可验证 WACC/要求回报率触发替换 |
| break-even cost | fixed 2,005.9709m；variable 24.6078% | 10-K 非燃料 cash opex 按住宅收入分配、燃料占收入；住宅固定/变动成本披露即替换 |

收入双路径为：

```text
driver revenue = (opening accounts - exits × exit recognition
                  + gross additions × new recognition)
                 × annual revenue/account × served share
recursive revenue = prior revenue × (1 + separately owned annual growth input)
```

每年保留 opening/existing accounts、gross additions、account exits、确认时点、
ending accounts、price、share、两路收入和差额；递推 growth series 保存在输入且不
调用驱动公式。保守／基准／乐观使用独立市场增长 2.312% / 3.73% / 5.56%，2029
递推收入相对主路径差额为 -627.0533m / -301.3136m / -21.9671m。差额由整年市场
净增长与客户确认、served-share 路径的口径差异解释，标为
`explained_method_difference`；财务结果采用主路径，不强制两路相等。
gross profit = revenue × gross margin；EBITDA = revenue × EBITDA margin；收入
不充当 gross contribution。客户商业 CAC/LTV 对真实 FPL 案例仍为 true N/A，
公式边界继续验证 `CAC = acquisition spend / new paying customers`、月/年 ARPU、
`monthly churn = 1-(1-annual churn)^(1/12)`、stable geometric LTV 和严格
`LTV/CAC > 3`；不稳定 churn 必须改用 cohort contribution cash flows。

ROI / NPV / IRR 使用增量现金流而非 EBITDA：t=0 投入是 2024 cash capex 的住宅
收入份额，作为前瞻资本项目 proxy；无项目反事实把 2024 住宅 revenue、估算
EBITDA margin 和 capital intensity 固定至 2029。年度情景与反事实 FCF 均按同年
FPL actual ratios 映射，回报使用二者差额，t=1..5 年末确认且无终值。discount
rate 8%。ROI 为增量回报减投入再除投入；NPV
逐期折现；IRR candidates 及解数由 NumPy 2.5.2 roots 求得并由复现器核对数量、
验证 NPV=0；project
payback 只在年末确认。保守／基准／
乐观的 Y5 revenue、EBITDA、share、ROI 分别为
`10,270.7013/5,443.4717/95%/-161.9459%`、
`11,372.8572/6,232.3257/98%/-96.4054%`、
`12,718.9608/7,122.6181/100%/-12.4126%`。三情景均 unrecovered；多 IRR
10%/20%、无解、未回收和不可比 multiple/ROI 分母另有固定边界测试。

敏感性单独控制其他基准输入，只改变 gross additions、price growth 或新增确认
timing；联合情景不冒充敏感性。盈亏平衡以 10-K 公司非燃料 cash opex 按住宅
收入分配为 fixed-cost proxy 2,005.9709m，以 fuel/purchased power 占收入
24.6078% 为 variable-cost proxy，得到 2,660.7141m revenue 和 1,433,233 个账户；
住宅成本行为或分部 cash opex 披露即替换。三组敏感性均单调向上；growth/
price 的 ±0.5pp 影响大于只改变新账户年内确认。EBITDA 不是现金流；缺少兼容的
terminal enterprise value，三情景 valuation multiple 为 not computable。

## 风险与策略材料

`source-record.json.risk_strategy_analysis` 是 Analysis 生产、Modeling 消费的共同
材料：12 项七类风险登记、Top 10 缓释、SWOT/TOWS、BCG、六项机会、四路径比较
和六项 impact×effort 建议都只保留一份。每项风险带 trigger/consequence/exposed
actor/horizon/contributors/warnings、P/I 理由、interaction、scenario link 与来源；
Top 10 再带 prevention/detection/response/recovery/contingency、effect/cost/
prerequisites/residual impact。R10 的 1×5=5 不因 low band 被隐藏。注册表不设上限，
热图只展示 10 个最高优先且含严重低分项的 ID。
每项 `model_links` 必须解析到既有 `forecast:*`、`financial:*` 或
`forecast_linkage` 条目，不能用任意说明文字冒充 Modeling 联动。

BCG 输入是 2024 FPL/PG&E 同口径全国居民收入份额和 2014–2024 全国市场 CAGR；
`3.9779708389 / 3.3713946646 = 1.179918`，growth 3.3259% 相对 10% midpoint，
所以是 Cash Cow。share denominator、period、log-axis midpoint、单元收入份额、
candidate strategy、cash flow/synergy/exit-cost checks 全部留在输入。100% 只指一个
可比单元的分析组合。六项机会各保留 size/basis/value/limits/growth/success factors/
capabilities/investment/return/time-to-value/decision window 及来源；O2 的 low
attractiveness/high ability 是 `Selective Investment`，O3 的 high attractiveness/low
ability 是 `Build Capabilities`。
O1–O5 均缺项目级投资、回报或准入这一承重证据；状态由独立的 records/population/
core-input 字段计算，不能靠改写标签放行。matrix label 仍保留研究含义，但
`decision_status=blocked_pending_core_evidence` 明确阻断对应投资/扩张结论。

三种证据状态不可互换：检索后零记录=`no_data_found`；已找到记录但总体/覆盖未闭合
=`overall_insufficient`；缺少会改变核心结论的输入=`core_evidence_gap`。后两者不能
用“没有数据”掩盖，核心缺口不能通过结论。策略输出到研究时点和成功条件为止，未
加入 owner、实施团队、预算、日程、roadmap 或 Gantt。
报告另给实际 5×5 risk heatmap、2×2 opportunity matrix 与 2×2 impact-effort
matrix；结构化输出为每个图保留坐标和 10/6/6 个 cell，而非只有轴名称。

## 交接

向 Paper 交付 `research-report.md`、本材料、`source-record.json`、
`reproduce.py`、`risk_strategy.py`、固定 `calculation-output.json` 和 `independent-review.md`。
Paper 可压缩表述，不能更改分母、把 HHI 下界写成完整 HHI、把场景写成预测
披露，或把全国结构替代州级竞争判断。客户分部／吸引力和 journey 可直接制表；
技术 roadmap、adoption、Hype 分开呈现；监管 timeline 标 history/current/future、
effective date、region 与 status；财务图保留五年 revenue/growth 和三情景 Y5
revenue/EBITDA/share/ROI 的单位，EBITDA 与 cash flow 分开；方法和明细证据进入附录。
