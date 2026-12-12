# 美国居民零售电力市场固定案例：独立复核

## 结论

**通过。** 本复核实例未参与材料生产，完整读取 `source-record.json`、
`reproduce.py`、`research-report.md`、`research-materials.md` 和
`calculation-output.json`，独立运行生产脚本，并以未导入 `reproduce.py` 的
Python 表达式及单独调用 NumPy roots 复算关键结果。复核也直接读取 EIA-861 2020–2024 原始
工作簿逐行聚合，并核对 BLS 一手明细页。未发现核心缺口或影响结论的非核心
错误。

## 来源、市场定义与分母

- BLS 2024 CE 一手明细页 `cu-vets-2024.htm` 的 “All consumer units” 栏
  同页明确给出 135,760,053 个 consumer units 和每单位年均 Electricity
  1,833 USD；二者是原表显示输入，不代表无抽样或舍入不确定性的真实总体值。
  FRED 仅作为 1,833 USD 的分发交叉核对，不承担关键输入来源。
- BLS Consumer Expenditure Survey 的 consumer unit 是共同消费决策、共同
  支出的家庭或财务独立个人单位，属于抽样调查的人口/支出单位；EIA customer
  account 是公用事业行政报表中的居民客户账户，不等于家庭或 BLS consumer
  unit，不同 service component 还可能对应同一最终账户。BLS 路径估计调查
  支出，EIA top-down 是行政报告收入，因此 raw 差异 1.8337898%（正式显示约
  1.83%）有清楚的口径原因，不能要求二者机械相等。
- EIA Electric Power Annual 1.2/2.3 给出 2024 residential revenue
  244,367 million USD；1.2 同时给出 143,144,185 个客户、1,482,874 million
  kWh 和 16.48 cents/kWh。报告始终使用 2024 年美国 50 州及 DC 的居民终端
  售电、名义 USD million 作为市场和份额分母，没有用公司总收入替代目标
  市场收入。
- 市场定义完整说明纳入/排除、NAICS 221122、邻接市场、焦点主体、生命周期、
  期间、币种和单位。Florida 全州 19,507.3924m 正确标为 geographic
  opportunity；FPL 当前服务区域的 2024 实际居民收入 9,720.848m 才是 SAM
  基础，SEC 10-K 支持其服务区域仅覆盖 Florida 部分地区。
- 实际历史、算术示例和分析预测分别标注；全国预测、州/地区/分部基准外推、
  定位分和生命周期均未冒充官方披露事实。

## 规模与增长独立复算

未导入生产脚本的独立表达式得到：

- BLS bottom-up TAM：
  `135,760,053 × 1,833 / 1,000,000 = 248,848.177149m`，四舍五入为
  raw calculation **248,848.177149m**；按输入精度正式显示为约
  **248,848m**，而不是把 raw 小数位解释成同等精度的市场事实。
- 相对 EIA top-down 244,367m 的差异：
  `(248,848.177149 / 244,367 - 1) × 100 = 1.8337898116%`；输出保存 raw
  **1.8337898%**，正式显示约 **1.83%**。
- BLS 年均电费只显示到整美元。按四舍五入半单位，单项输入区间为
  1,833 ± 0.5 USD；仅此显示舍入带传导为
  `135,760,053 × 0.5 / 1,000,000 = 67.8800265m`，正式记录 **±67.88m**。
  这只是整美元显示造成的半宽，尚未计入 CE 抽样调查本身的不确定性；报告已
  明确这一边界。
- EIA volume × price：
  `143,144,185 × (1,482,874m kWh / 143,144,185) × 0.1648 USD/kWh`
  `= 244,377.6352m`，保存为 244,377.64m。该式的 customer account 数在
  代数上抵消，销量和均价又都来自 EIA，故它只是对 EIA 表内平均价舍入的
  内部检查，不是第二条独立 TAM，也不替代 BLS bottom-up。
- 2014–2024 共 11 个观察值、10 个实际区间，CAGR 为 3.3259%。2024–2030
  是六个复合区间；保守/基准/乐观情景 CAGR 独立复算为
  2.3120% / 3.7300% / 5.5600%，2030 全国规模分别为
  280,286.39m / 304,416.95m / 338,095.08m。
- 预测基准起止值与 EIA 1.2 一手表一致：2014/2024 居民客户数为
  128,680,416 / 143,144,185，居民收入为 176,178m / 244,367m。独立得到
  户均收入 1,369.1128 / 1,707.1389 USD、客户 CAGR **1.0709%**、户均收入
  CAGR **2.2311%**；两项原始 CAGR 按
  `(1 + customer CAGR) × (1 + revenue/customer CAGR) - 1` 分解回收入
  CAGR 3.3259%。因此 0.8%/1.2%/1.5% 客户增长与
  1.5%/2.5%/4.0% 户均收入增长是围绕可复算历史基准的透明情景，而非无来源
  猜测或 EIA 官方预测。
- 2030 SOM 将 9,720.848m 服务区域 SAM、六年情景增长和
  95% / 98% / 100% 可得比例相连，复算为
  10,592.23m / 11,867.42m / 13,449.32m。来源模板算术示例另行保留为
  `25B × 40% × 60% = 6B` 和 300m / 600m / 900m，没有冒充真实市场值。
- YoY 对零/负前期返回 `not_meaningful`，CAGR 对零/负端点或非正区间不强算。
  已证实总体为 7 且找到全部 7 家时才返回 `true_population_below_10`；总体
  未知、已知总体与找到数不一致或已知总体不少于 10 均走
  `evidence_gap_keep_researching` / `top_10_required`，没有把 missing data
  冒称真实总体不足十家。

## 51 州/DC、service 与其他分部

- 独立读取 2020–2024 五份 EIA-861 `Sales_Ult_Cust_YEAR.xlsx/States`，排除
  utility 99999，并按 utility number 聚合正居民收入。2024 得到 1,436 个
  实体、238,214,943.4 thousand USD；全部实体收入平方和为
  540,110,382,791,067.56（thousand USD squared），与固定输入一致。
- 未调用生产脚本的 `aggregate_regions`，另以硬编码的美国 50 州+DC 标准缩写集
  检查 `region_states`。五区州归属为：Northeast 9 个（CT、MA、ME、NH、NJ、
  NY、PA、RI、VT）；Midwest 12 个（IA、IL、IN、KS、MI、MN、MO、ND、NE、
  OH、SD、WI）；South Atlantic 9 个（DC、DE、FL、GA、MD、NC、SC、VA、WV）；
  South Central 8 个（AL、AR、KY、LA、MS、OK、TN、TX）；West 13 个（AK、
  AZ、CA、CO、HI、ID、MT、NM、NV、OR、UT、WA、WY）。并集恰为 51，重复、
  遗漏和额外缩写均为 0，每个州/DC 恰好归属一区。
- 用上述映射直接对州级固定输入求和，五个年度的五区结果如下；25 个值逐项等于
  `regional_history`，也等于保存输出中 `regional_series` 的历史值。每年五区
  合计还分别与当年 51 州/DC 合计勾稽一致。另对映射注入重复州、遗漏州及对
  `regional_history` 注入不一致值，生产校验均按预期拒绝，没有静默继续。

| 年 | Northeast | Midwest | South Atlantic | South Central | West | 五区合计 |
|---:|---:|---:|---:|---:|---:|---:|
| 2020 | 31,614.1321 | 35,561.8962 | 43,243.9933 | 38,083.0717 | 38,523.7684 | 187,026.8617 |
| 2021 | 32,732.9568 | 37,110.8136 | 44,656.3158 | 40,280.5723 | 40,361.0974 | 195,141.7559 |
| 2022 | 37,011.1979 | 40,407.8184 | 50,819.9905 | 48,209.9940 | 44,601.5685 | 221,050.5693 |
| 2023 | 38,538.2033 | 40,095.2964 | 52,763.0271 | 47,722.5329 | 47,140.1280 | 226,259.1877 |
| 2024 | 40,559.9628 | 41,642.7608 | 55,080.2787 | 49,171.2848 | 51,760.6563 | 238,214.9434 |

- 五个年度均完整包含 50 州及 DC。固定输入共 255 个州级历史点，输出逐项保留
  相同历史值、四区间 CAGR 和 2025–2030 六年基准预测，共 306 个州级预测点；
  没有漏州、漏 DC、漏年或把重点四州代替完整州覆盖。
- Bundled、Delivery、Energy 三种 service 的 2020–2024 固定输入共 15 个点，
  全部与原始工作簿一致；输出保留三组历史、四区间 CAGR 和 18 个 2025–2030
  预测点。各年三类 service 合计与 51 州/DC 合计勾稽一致。复算 CAGR 为
  5.8234% / 9.8529% / 9.6396%，2030 基准值为
  263,092.50m / 17,966.75m / 15,693.85m。
- 州、service、五大区、四个深研州和九个 ownership 分部使用的是上述已观察
  正收入实体口径，合计对应 97.4825% 覆盖而非强制归一到官方分母。五大区、
  四州、九个 ownership 的 2020–2024 每年值、四区间 CAGR 与 2025–2030
  基准外推也逐项复算一致。

## 集中度、Top 10 与定位独立复算

以 244,367m 官方全国收入为唯一分母，不对已观察实体重新归一：

- coverage = **97.4825%**；CR4 = **12.4309%**；CR8 = **19.2169%**。
- `540,110,382,791,067.56 / (244,367,000)^2 × 10,000`
  = **90.4477**。由于剩余 2.5175% 的实体内部分布未知，将其称为 HHI 下界
  是正确边界。
- Top 10 的 2024 全国份额、2020–2024 份额变化、四区间收入 CAGR 及定位分
  均由固定原始字段独立重算如下。

| 实体 | 2024 份额 | 份额变化 pp | 收入 CAGR | 定位 |
|---|---:|---:|---:|---:|
| Florida Power & Light | 3.9780% | +0.5184 | 9.8935% | 10/10 |
| Pacific Gas & Electric | 3.3714% | +0.3231 | 8.8299% | 8/8 |
| Southern California Edison | 3.1697% | +0.3753 | 9.5204% | 8/8 |
| Consolidated Edison NY | 1.9118% | +0.1249 | 7.9312% | 5/8 |
| Georgia Power | 1.8456% | +0.0566 | 6.9532% | 5/10 |
| Virginia Electric & Power | 1.7470% | -0.2297 | 2.8957% | 4/10 |
| Duke Energy Carolinas | 1.6935% | +0.1402 | 8.4404% | 4/10 |
| Duke Energy Florida | 1.4999% | -0.0031 | 6.0683% | 4/10 |
| Commonwealth Edison | 1.4946% | -0.1096 | 4.2624% | 4/8 |
| TXU Energy Retail | 1.4301% | +0.0255 | 6.6011% | 4/6 |

定位规模轴按 `round(全国份额 / 0.4)` 后限制到 1–10；service 轴完整筛分
Retail Power Marketer + Bundled、IOU + Delivery、Bundled、Delivery 与其他
五个分支。十家定位分均与独立重算一致，且报告明确这些分数只描述可观察的
份额、ownership 和 service，不是质量评级。

## 竞争判断、群组、动态与壁垒

- Porter 五力逐力给出显式评级、3–5 个市场特定支持因素、来源依据和战略含义，
  没有机械综合分。EIA、FERC 与公司一手材料支持全国碎片化、地方垂直整合、
  州级零售管辖、power marketer 和 DER 进入条件；“全国低集中不等于本地
  充分竞争”的推断没有越过证据边界。
- 四个战略群组均完整提供成员、定义特征、2024 份额、移动壁垒和组内竞争。
  固定输入中的 `Clean Power Alliance of Southern Califor` 与 EIA 原始字段的
  截断值一致，报告使用可读显示名并明确标注字段截断；其余代表也与 EIA
  ownership/service 记录相符。
- 方法清单中的 capital、regulation、data、distribution、service territory、
  supply access、installed base、standards、brand、customer acquisition 已
  全部筛选，另显式处理 switching/mobility；每项均有判断依据、受影响
  actor/region、时限和 scenario 连接，非关键项也未被静默删除。
- Vistra/Energy Harbor、FPL Monarch solar、EV host-customer pilot 和价格
  变化都有列明的一手来源。报告分别保留 announced、implemented 与 observed
  effect 状态，没有把缺少效果证据的并购、合作、发布或扩产强行归因于份额。
- 六类假设、单一计算 owner、共享报告和核心缺口停止条件完整；关键判断明确
  区分事实、分析推断和场景假设。

## 完整框架与失败路径复核

- 四阶段生态、两层监管及产品／服务流、信息流、资金流均可回溯到 EIA、FERC
  或公司原件；关系图与市场定义、竞争及预测使用同一交易边界。
- 九项价值链活动为五项主要活动和四项支持活动。成本分配为空且明确标为证据
  缺口，行业平均与最佳同类缺少兼容 benchmark，故 `not_computable` 正确；
  注入重复成本 ID 或不可比 benchmark 时脚本均拒绝。
- PESTLE 35 项数量和名称完整，状态独立复数为 material 19、证据缺口 16；现有
  材料不足以支持的八项（含碳规则和环保意识）已纠正为证据缺口。合成低影响项清空来源、
  证据缺口清空 missing evidence 均会失败；真正不适用另要求明确不存在的前提。
- 8 项驱动均有机制、量化影响、单位、概率/影响评分及理由、两套 1–5 图例、
  当前影响、三档时间和模型连接；6 项趋势均有时间、类别、领先者、状态和来源。把公司 promotion 改标为
  observed industry change 会被拒绝。
- 五类抑制因素完整并连接 forecast term；连接表区分实际进入全国基线、只做
  constant-share 诊断、约束 SOM 和等待可核对输入再触发情景，避免虚构折减率。
  独立性检查使用 EIA 行政来源与 BLS
  调查来源两个 origin；把转载或同源记录当作第二来源会被拒绝。

## 客户、技术与监管独立复核

客户复核逐项核对五种客户切分视角。公司规模和行业对住宅 account 缺少成立前提，
source record 有 absent prerequisite 和 internal review，不是把未查到写成 N/A。
地理、购买行为和需求／用途的每条分部使用 238,214.9434m 同一分母；复算
South Atlantic 份额 23.1221%、bundled 88.6570%、network delivery
6.0544%，与报告一致；三个 applied view 的分部总和均与分母相等。六因子 rubric
与逐因子 evidence 完整。比较范围收窄为 Florida investor-owned regulated electric
utilities：规模／增长均用 residential revenue，盈利均用 2024 utility-company
operating margin。复算 FPL `6,492/17,019=38.1456%`、Duke Energy Florida
`1,700/6,595=25.7771%`；总分 28/19，排序为 FPL、Duke Energy Florida。两者利润
口径均比住宅收入宽但层级一致，未从分数或象限推出投资结论。

BLS Consumer Expenditure Survey 只被用于实际支出与 consumer-unit 路径，
没有用于 WTP 或态度。buying trigger、process、roles、criteria、channels、cycle、
price sensitivity、WTP、actual payment、budget、quote 均有逐字段 observation、survey、
inference 或 gap 证据，且彼此分离。journey 顺序严格为 awareness、consideration、decision、
implementation-onboarding、usage、advocacy-renewal，每阶段均有 activities、pains、
touchpoints；另有 Jobs/Pains/Gains 与产品映射，二者没有相互替代。

客户经济性复算通过：月 ARPU 200 和年 ARPU 2,400 在 CAC 1,200、gross margin
75% 时均为 8 个月；年口径等价式含乘 12。LTV/CAC = 3 的布尔结果为 false，
验证了严格大于 3 的边界。EIA 的 FPL revenue 9,720.848m / 5,236,277 accounts
= 1,856.4427 USD，cohort、segment、period 一致。NEE 10-K 的 service territory 与 Florida PSC 的受监管
tariff/order 共同证明 FPL 当前住宅服务不存在可识别的自愿获客漏斗；商业
acquisition/retention 口径的 CAC、LTV、churn、payback 与 LTV/CAC 都有各自 absent
prerequisite、来源和内部复核，均为 true N/A。reviewer 未把连接费、公司总利润或
worked example 冒充真实输入。

技术复核确认三层 stack、六类 applicability 和 NASA TRL 原始定义。FPL Monarch
commercial operation 支持 TRL 9；innovation activity 与 outcome 分开。路线窗口为
1–2 / 3–5 / 5–10 年，包含 milestone、inflection、dependency。EIA Table 4.10
净计量住宅客户除以 Table 1.2 同年住宅账户得到 11 点 adoption curve；2024
`5,176,025 / 143,144,185 = 3.6160%`。10% analyst threshold 按 2020–2024 相对
CAGR 外推的 mainstreaming time 为 2031，明确为情景而非官方预测。0.9185% 的字段
仍明确为 revenue-share proxy，不是采用率。
六类 barrier 齐全。AI/ML、cloud、automation gaps 均列 checked sources 和影响边界。
五阶段、六技术的 Hype placement 每项列 phase evidence/source/confidence，是分析者判断，不是 Gartner 官方定位，
没有被当成 TRL 或 adoption curve。

监管复核回到 FERC 原文。Order 2222 的 passed、effective、enforced 分开；
100 kW threshold、小 utility 的 4 million MWh opt-in 条件、州零售边界和 ERCOT
例外均保留。区域记录覆盖 CAISO、NYISO、ISO-NE、PJM、MISO、SPP、ERCOT，
scheduled/proposed 没有写成已生效。August 2024 旧快照与 November 2024 CAISO
完成信息的冲突保留并选用较新官方事件。cost/access/competition/operations 的
影响链成立。funding/trade/environmental/industry policy 分别回到 IRS、USTR、
EPA、FERC 原文；30% credit 限 2022–2025 安装，50% solar-cell tariff 保留适用
与过渡边界。EPA 2024 rule 的 final/effective、最高法院 2024 emergency-stay denial、
2025 proposed repeal/comment 截止及 2026 Regulatory Plan Final Rule Stage 已分别
核对；截至 2026-09-07 未检得 final repeal 发布，故当前采用 2024 operative baseline，
同时不在缺少 unit-level 适用性／成本时量化 FPL 影响。没有
无方法的概率百分比。

焦点主体复核读取 Florida Public Service Commission Order
PSC-2024-0078-FOF-EI。该 order 给出法定 jurisdiction、2022/2023 effective rate
steps、minimum term through 2026-12-31 及 former FPL/Gulf unified rates；所以
FPL SAM 保持为受监管服务区收入，未被扩大成开放零售池。交换 Order 2222 的
effective/enforced 字段会被 fixture 拒绝。

失败路径独立检查：篡改客户分母或分部合计、删除 usage、移除 TRL/Hype evidence、
把收入份额标成 adoption、交换 effective/enforced、删除规则 exception、移除 ERCOT 或选择旧版，
`reproduce.py` 均拒绝完成。

## 五年财务预测、敏感性、盈亏平衡与回报独立复核

复核从 EIA 输入独立得到 FPL 2024 revenue/customer
`9,720.848m / 5,236,277 = 1,856.4427 USD`。从 NEE 10-K 公司级输入另算
gross margin `(17,019 - 4,188) / 17,019 = 75.3922%`、EBITDA margin
`(6,492 + 2,827) / 17,019 = 54.7564%`；FPL cash-flow statement 的 OCF
8,506m 与 capex 7,992m 按住宅收入份额分配得 4,858.4249m / 4,564.8403m。
报告正确把住宅 margin、EBITDA 和分配现金流标为 estimate，而非公司披露的
住宅事实。

复核未调用生产 projection helper，按 opening accounts、gross additions、account
exits、各自年内确认、price 和 served share 逐年重建 revenue-driver path；再从
固定输入的独立 annual growth series 重建 recursion path，未复用驱动因子。独立
市场增长为 2.312% / 3.73% / 5.56%；复算的三情景 2029 递推收入为
10,897.7546m / 11,674.1708m / 12,740.9280m，相对 driver path 差额为
-627.0533m / -301.3136m / -21.9671m，与输出一致。差额源于整年市场净增长与
客户确认、served-share 路径的口径差异，输出正确保留为
`explained_method_difference`，财务结果采用 driver path。基准五年
revenue/EBITDA 与报告表一致，三情景 Y5 revenue、EBITDA、share、investment、ROI
也与固定输出一致。

独立按无项目反事实（2024 住宅 revenue、估算 EBITDA margin 与 capital intensity
固定）重建 FCF，并以情景 FCF 减反事实 FCF。按 `NPV = Σ CF_t/(1+r)^t`、t=0..5、
8% 和年末现金时点复算：保守／基准／乐观 NPV 为 -7,502.6675m /
-4,440.3169m / -1,268.3984m；ROI 为 -161.9459% / -96.4054% / -12.4126%。
NumPy roots 独立复算 base/optimistic IRR 为 -55.1521% / -4.0655%，固定输入记录
解数，复现器核对数量和各解 NPV；保守现金流全负、无 IRR，三情景均未回收。
EBITDA 不是现金流；现金流明确由同年 FPL actual OCF/EBITDA 与
cash-capex/revenue 比率映射，未加入无依据终值。固定例
`[-100, 230, -132]` 返回两解
10%/20%，全负序列无解；零/负投资或 EBITDA denominator 不产生伪 ROI/multiple。
因没有兼容 terminal enterprise value，三情景 valuation multiple 均为 not computable。

敏感性独立控制其他基准输入，gross additions、price 和 new-customer timing 三组
Y5 revenue 与输出一致，均为单调正向；growth/price 的 ±0.5pp 影响大于只改变
new-customer timing，符合作用基数。未与联合情景混称。盈亏平衡以 10-K 公司
非燃料 cash opex 3,512m 按住宅收入分配为 2,005.9709m，以 fuel/revenue
24.6078% 计算：`2,005.9709 / (1 - 24.6078%) = 2,660.7141m`，再除 2024
revenue/customer 得 1,433,233 equivalent customers；这是公司代理估计，不是
披露的住宅成本或投资门槛，住宅成本拆分一旦取得即替换。模型提供条件和回报，
不作推荐。

## 风险与战略独立复核

复核从固定输入独立重算 12 项 `score=P×I`，确认 1/7=low、8/14=medium、
15/25=high，P/I 只能取整数 1–5。按 score、impact、ID 排序后，严重低分 R10
被强制纳入 Top 10，登记册仍保留 R2/R11；5×5 热图显示 10 个 ID。所有七类存在，
每项有评分依据、预警、交互、情景链接和来源；Top 10 的五阶段缓释、效果、成本、
前置条件、剩余影响完整。R1/R8/R9 与 R6/R12 的共同原因/依赖已明示，未将相关
风险机械相加。输出不含 risk owner 或 implementation timeline。
另构造第二个 1×5 严重低分项时，R9 与 R10 同时保留在 Top 10；不存在的
`forecast:not-a-scenario` 会失败，实际 `model_links` 均解析到共同 forecast、
financial scenario 或 forecast-linkage ledger。
把全部 12 项设成 1×5 时，Top 10 仍固定为 10，另由
`severe_outside_top_10_ids` 明列其余 2 项，因此不扩张 Top 10 也不掩盖严重项。

SWOT 的 S/W 均为焦点主体内部证据，O/T 为外部证据；SO/WO/ST/WT 各自有来源、
依赖与 falsifier。独立按 2024 同口径份额计算 `3.9779708389 / 3.3713946646 =
1.179918`，按全国 2014–2024 CAGR 3.3259% 与 10% midpoint 判为 Cash Cow；
denominator、period、1.0 log midpoint、portfolio revenue share、candidate strategy、
cash-flow/synergy/exit-cost check 均可定位，且 100% 的一单元覆盖限制明确。

六项机会字段齐全且有来源；按 attraction/ability 的 4 分分界独立确认 O2
`Selective Investment`、O3 `Build Capabilities`，Build/Buy/Partner/Ignore 四路径
及六项 impact×effort 建议完整，没有越界生成企业实施计划。固定边界还分别触发
`no_data_found`、`overall_insufficient`、`core_evidence_gap`；篡改 P/I、score、
严重标记、BCG 分母或机会象限均被复现器拒绝。
三份矩阵分别有 10/6/6 个定位 cell，报告的 5×5 与两个 2×2 表逐格一致。
O1–O5 的承重证据缺口全部由结构化 evidence input 计算并阻断对应投资或扩张
结论；把 O4 改为 `passed`，或把自报状态改为 `sufficient`，均会被拒绝，矩阵位置
不再被误读为投资批准。

## 复核执行记录

- 独立运行 `reproduce.py`：成功；标准输出与 `calculation-output.json` 完全一致。
- 独立表达式复算：BLS/EIA 双 TAM、raw/display 精度与 ±67.88m 舍入带、
  预测基准客户/户均收入 CAGR、SAM/SOM、五区州归属及五年逐年汇总、
  51 州/DC、service、coverage、CR4/CR8、HHI、Top 10 份额变化/收入增长和
  定位、七类风险、SWOT/TOWS、BCG、机会与路径全部一致；财务收入双路径、五年表、三情景、敏感性、盈亏平衡、
  ROI / NPV / IRR、project payback 和 multiple 边界一致。
- 聚焦测试：
  `python -m pytest academic-pipeline/tests/test_market_research_slice.py -q`
  → `10 passed`。

保留边界不构成阻断：HHI 是 97.4825% 覆盖下的下界；州、service、地区和
ownership 预测是份额不变的透明基准情景；公司级利润率、技术和合作披露只有
在未来升级为战略或投资判断的关键输入时，才需要追加相应原始证据。
