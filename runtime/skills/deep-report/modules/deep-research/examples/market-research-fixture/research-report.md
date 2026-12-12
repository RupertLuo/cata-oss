# 美国居民零售电力市场：固定 EIA 数据切片

## 结果对应表

| 项目 | 内容 | 状态 | 报告位置 |
|---|---|---|---|
| 用户原话 | 本受控切片没有单独保存用户原话；已接受问题见[支持材料](./research-materials.md) | — | — |
| 核心问题 | 用真实一手来源完成从市场定义到规模与增长、竞争、定位和壁垒的市场研究切片 | — | 结论 |
| 受众与用途 | 交给 Paper 写作的市场研究切片；不做证券估值或投资建议 | — | 证据边界与交接 |
| 范围 | 2024 年美国 50 州和 DC 居民终端售电收入，名义 USD million；焦点实体 FPL；排除商业、工业、批发、领地与美国电力全产业链 | — | 1. 市场定义 |
| 市场定义与规模 | top-down TAM `244,367m USD`；BLS bottom-up 约 `248,848m USD`，高约 1.83%；2014–2024 名义 CAGR 3.3259% | 已回答 | 结论；1. 市场定义；2. 规模、SAM/SOM 与增长 |
| SAM/SOM 与增长 | FPL 服务地域 SAM `9,720.848m USD`；2030 SOM 三情景为透明情景而非官方预测 | 已回答 | 2. 规模、SAM/SOM 与增长；3. 地区与所有权分部 |
| 竞争、定位与壁垒 | HHI 下界 90.4477、CR4 12.4309%；全国碎片化与地方服务区高度集中同时成立，监管、配电网络与服务区域是主要壁垒 | 已回答 | 4. 结构、五力与 Top 10；5. 定位、战略群组、动态与壁垒 |
| 问题之外的内容 | 生态、价值链、PESTLE、驱动与抑制因素、客户、技术、监管、财务回报、风险登记、SWOT/TOWS 与机会 | — | 6–16 节 |
| 与计划的偏离 | 无 | — | — |
| 保留的缺口及影响 | 价值链成本分配与同口径利润不可得，差距不计算；PESTLE 16 项缺证据，不进入基准预测；支付意愿、价格弹性与切换意图缺失；住宅分部财务只有公司比率估计；O1–O5 的投资或扩张结论不作出，未关闭的核心缺口是项目级准入、投资与回报输入，取得 FPL 住宅分部成本、现金流与具体机会投资原件并重算回报后才能关闭 | 有界缺口；撤回的结论 | 7. 九项价值链活动；8. PESTLE 35 项；10. 客户、需求与购买；14. 五年财务预测、情景与投资回报；16. SWOT/TOWS、BCG 与战略机会 |
| 完整报告 | [research-report.md](./research-report.md) | — | — |

## 结论

按 2024 年美国本土居民终端售电收入定义，市场规模（top-down TAM）为
2,443.67 亿美元。独立的 BLS Consumer Expenditure Survey 路径用
1.35760053 亿 consumer units × 年均电费 1,833 美元估算约 2,488.48 亿美元，
高约 1.83%。该差异来自 consumer unit 与 EIA customer account 的人口定义、
调查估计与公用事业行政收入口径，而非强行调平。2014–2024 年名义收入 CAGR 为
3.3259%（11 个观察值、10 个区间）。

全国收入集中度低，但不能据此推断每个消费者面对充分竞争：EIA-861 中
1,436 个正居民收入的真实报告实体覆盖官方分母 97.4825%，按未归一化份额
计算 HHI 下界 90.4477、CR4 12.4309%、CR8 19.2169%。全国碎片化与地方
服务区域高度集中可以同时成立；监管、配电网络和服务区域是主要进入与
迁移壁垒。

## 1. 市场定义

- **包含**：美国 50 州和 DC，向 residential ultimate customers 销售或
  配送电力所形成的 2024 年名义美元收入；客户、销量、价格和收入均取 EIA
  Electric Power Annual / Form EIA-861 的 residential 栏。
- **排除**：商业、工业、交通、批发、美国领地、发电后自用、非电商品，
  以及 EIA 的 `Utility 99999, Adjustment 2024` 伪实体竞争者行。
- **分类**：核心活动对应 2022 NAICS 221122 Electric Power Distribution；
  发电、输电、批发与户后发电是相邻而非本报告分母内市场。
- **焦点实体**：Florida Power & Light Co（FPL）。全国 TAM 不等于 FPL
  可服务市场；Florida 全州收入只是 geographic opportunity，FPL 自身服务
  区域的实际居民收入才是本案例的 SAM 基础。
- **生命周期判断**：客户基数和成熟网络表明市场成熟；电气化、分布式资源、
  价格上涨和零售结构变化使其处于转型期。这是依据数据的分析推断，不是 EIA
  的原文评级。

同一分母贯穿规模、份额和集中度：2024 年、美国本土、居民终端售电、名义
USD million。不得用母公司总收入替代这一目标市场收入。

## 2. 规模、SAM/SOM 与增长

Top-down 直接取 EIA 2024 居民收入 244,367 million USD。Bottom-up 独立使用
BLS Consumer Expenditure Survey 的消费单元数和户均电费：

```text
raw calculation = 135,760,053 consumer units × $1,833/year
                = $248,848.177149 million
displayed bottom-up TAM ≈ $248,848m
displayed gap ≈ (248,848 / 244,367 - 1) = 1.83%
```

BLS consumer unit 是共同作出消费决策的家庭/个人单位，不等于 EIA 电表或客户
账户；BLS 电费还是抽样调查均值，而 EIA top-down 是售电企业行政报送收入。
由于 BLS 把单位支出报到整美元，仅输入显示舍入就对应约 ±67.88m，另有抽样
不确定性；raw 值只为复算，不能解释为相同精度的市场事实。因此这条路径足够
独立，差额也具有可解释性。EIA 自身客户、销量和均价相乘得到
244,377.64m，只保留为表内舍入检查，不再称为 bottom-up TAM。

Florida 全州 19,507.3924 million USD 是 geographic opportunity，不是 FPL
可服务 SAM。FPL 的 2024 服务地域 SAM 取其实际居民收入 9,720.848 million；
SEC 10-K 证实 FPL 的受监管服务区域覆盖 Florida 部分地区而非全州。2030 SOM
在同一服务地域内计算：保守市场增长 2.312% 且保留 95% 可得份额，为
10,592.23m；基准增长 3.730%、可得 98%，为 11,867.42m；乐观增长 5.560%、
可得 100%，为 13,449.32m。增长后的 SOM 可高于 2024 SAM，但不超过各自
2030 serviceable-market 情景；没有假定跨州或收购其他 Florida 特许区域。

来源模板中的数字保留为**算术示例，不是本市场事实**：
`SAM = 25B × 40% × 60% = 6B`；SOM 取 5%/10%/15% 时为
300M/600M/900M。

### 实际历史（名义 USD million）

| 年 | 收入 | YoY |
|---:|---:|---:|
| 2014 | 176,178 | — |
| 2015 | 177,624 | 0.8208% |
| 2016 | 177,077 | -0.3080% |
| 2017 | 177,661 | 0.3298% |
| 2018 | 189,033 | 6.4010% |
| 2019 | 187,436 | -0.8448% |
| 2020 | 192,663 | 2.7887% |
| 2021 | 200,834 | 4.2411% |
| 2022 | 226,990 | 13.0237% |
| 2023 | 231,993 | 2.2041% |
| 2024 | 244,367 | 5.3338% |

### 透明情景预测（名义 USD million）

| 年 | 保守 | 基准 | 乐观 |
|---:|---:|---:|---:|
| 2025 | 250,016.77 | 253,481.89 | 257,953.81 |
| 2026 | 255,797.15 | 262,936.76 | 272,296.04 |
| 2027 | 261,711.18 | 272,744.30 | 287,435.70 |
| 2028 | 267,761.95 | 282,917.67 | 303,417.12 |
| 2029 | 273,952.60 | 293,470.50 | 320,287.11 |
| 2030 | 280,286.39 | 304,416.95 | 338,095.08 |

预测不是 EIA 官方预测。2014–2024 实际客户 CAGR 1.0709%、户均收入 CAGR
2.2311% 为情景中心依据；保守/基准/乐观分别采用客户增长
0.8%/1.2%/1.5% 与户均收入增长 1.5%/2.5%/4.0%，组合 YoY 为
2.312%/3.730%/5.560%，亦即 2024–2030 的各情景 CAGR。驱动项是客户数、电气化和价格/资本回收；抑制项是
效率提升、户后发电、监管限价和需求响应。任一价格、客户或政策假设反转时，
按同一公式重算，不把情景写成披露事实。

## 3. 地区与所有权分部

五个研究区的完整 `region_states` 州归属保存在固定输入，脚本验证每州/DC 恰好
出现一次并从州值逐年复算区域值。五区因此覆盖 EIA-861 的全部 50 州和 DC
报告行；份额使用官方全国分母，
因此合计为 97.4825% 而非强制归一到 100%。固定输入逐州保留 51 个州/DC、
五大区、三种 service 和九类 ownership 的 2020–2024 精确年度值；固定计算输出
逐项保留 2025–2030 六个年度基准值。下表压缩展示起止、四区间 CAGR 和按全国
基准 3.73% 外推的 2030 情景。这个预测假定份额不变，地区监管或需求分化会
推翻它。

| 研究区 | 2020 USD m | 2024 USD m | CAGR | 2030 基准 USD m |
|---|---:|---:|---:|---:|
| Northeast | 31,614.1321 | 40,559.9628 | 6.4276% | 50,527.04 |
| Midwest | 35,561.8962 | 41,642.7608 | 4.0252% | 51,875.92 |
| South Atlantic | 43,243.9933 | 55,080.2787 | 6.2350% | 68,615.53 |
| South Central | 38,083.0717 | 49,171.2848 | 6.5970% | 61,254.48 |
| West | 38,523.7684 | 51,760.6563 | 7.6633% | 64,480.15 |

深研四州按规模、结构和焦点实体选择；全部 2020–2024 年值和 2025–2030
年度基准预测由脚本保留。2030 同样是假定全国基准增速、州份额不变的可比
基线，不是州级官方预测。

| 州 | 2020 USD m | 2024 USD m | 全国份额 | CAGR | 2030 基准 USD m | 主要驱动/抑制 |
|---|---:|---:|---:|---:|---:|---|
| CA | 19,268.6688 | 27,366.6117 | 11.1990% | 9.1672% | 34,091.59 | 规模与 delivery/bundled 并存；监管与价格约束 |
| TX | 18,126.6566 | 24,451.1199 | 10.0059% | 7.7693% | 30,459.66 | 零售选择与 marketer 进入；采购/切换规则约束 |
| FL | 14,951.4994 | 19,507.3924 | 7.9828% | 6.8756% | 24,301.08 | 客户增长与 solar 扩产；特许服务区域约束 |
| NY | 9,543.3650 | 12,324.9909 | 5.0436% | 6.6035% | 15,353.69 | delivery/energy 拆分；州级监管与转换摩擦 |

所有权分部完整保留九类。2024 份额/2020–24 CAGR 分别为：Investor Owned
60.5075%/6.3448%、Cooperative 13.4545%/5.0379%、Retail Power Marketer
9.7376%/7.0040%、Municipal 7.6610%/4.2295%、Political Subdivision
2.4790%/4.5054%、Community Choice Aggregator 1.6657%/23.0132%、State
1.0392%/2.6725%、Behind the Meter 0.9185%/16.3855%、Federal
0.0194%/11.0960%。2025–2030 全部年度基准外推保存在脚本输出；这些是目标
市场收入，不是企业利润率或发电量。

Service 分部也独立保留，避免把 delivery 和 energy 行都吞进 bundled。全部年度
精确值及 2025–2030 预测在固定计算输出；其驱动只是同一全国基准增长率，不能
替代各州监管/零售结构预测。

| Service | 2020 | 2021 | 2022 | 2023 | 2024 | CAGR | 2030 基准 |
|---|---:|---:|---:|---:|---:|---:|---:|
| Bundled | 168,404.8324 | 175,964.6629 | 200,305.4640 | 203,101.4742 | 211,194.3038 | 5.8234% | 263,092.50 |
| Delivery | 9,903.6897 | 10,696.9286 | 10,857.3558 | 11,502.6831 | 14,422.5930 | 9.8529% | 17,966.75 |
| Energy | 8,718.3396 | 8,480.1644 | 9,887.7495 | 11,655.0304 | 12,598.0466 | 9.6396% | 15,693.85 |

## 4. 结构、五力与 Top 10

完整实体集并非不足 10 家，因此必须展示 Top 10；只找到少于 10 家时应继续
检索。调整伪实体被排除，剩余 2.5175% 未覆盖使 HHI 只能称下界。

| 排名 | EIA 实体 | 2024 收入 USD m | 收入 CAGR | 全国份额 | 份额变化 pp | 客户 | 区域/模式 |
|---:|---|---:|---:|---:|---:|---:|---|
| 1 | Florida Power & Light | 9,720.848 | 9.8935% | 3.9780% | +0.5184 | 5,236,277 | FL / bundled |
| 2 | Pacific Gas & Electric | 8,238.576 | 8.8299% | 3.3714% | +0.3231 | 5,047,461 | CA / bundled+delivery |
| 3 | Southern California Edison | 7,745.773 | 9.5204% | 3.1697% | +0.3753 | 4,594,415 | CA / bundled+delivery |
| 4 | Consolidated Edison NY | 4,671.811 | 7.9312% | 1.9118% | +0.1249 | 3,064,038 | NY / bundled+delivery |
| 5 | Georgia Power | 4,509.931 | 6.9532% | 1.8456% | +0.0566 | 2,452,488 | GA / bundled |
| 6 | Virginia Electric & Power | 4,269.147 | 2.8957% | 1.7470% | -0.2297 | 2,492,204 | NC/VA / bundled |
| 7 | Duke Energy Carolinas | 4,138.377 | 8.4404% | 1.6935% | +0.1402 | 2,487,958 | NC/SC / bundled |
| 8 | Duke Energy Florida | 3,665.224 | 6.0683% | 1.4999% | -0.0031 | 1,793,067 | FL / bundled |
| 9 | Commonwealth Edison | 3,652.389 | 4.2624% | 1.4946% | -0.1096 | 3,727,675 | IL / bundled+delivery |
| 10 | TXU Energy Retail | 3,494.663 | 6.6011% | 1.4301% | +0.0255 | 1,446,391 | TX / marketer/bundled |

所有实体的目标产品/客户分部均为 EIA residential retail electricity，数值
as-of 为 2024；收入经济性只使用 EIA 目标市场收入，不以母公司总收入补位。
完整画像另核对各 reporting entity/parent 的 2024 10-K：

| 实体 | 主体原件 | 模式、技术/渠道 | economics 边界 | partnership/dynamic | 强项 / 弱项（分析推断） |
|---|---|---|---|---|---|
| FPL | NEE-2024-10K | 受监管一体化电网；35,052 MW、约91,000线路英里；特许服务 | FPL net income 有披露，但非居民收入利润率 | FPL-EV pilot；Monarch solar 已投运 | 最大收入与高增长 / 单州监管集中 |
| PG&E | PCG-2024-10K | 北/中 California sale+delivery 公用事业；受监管渠道 | filing economics 与 EIA 居民收入分开 | 本画像无 load-bearing partnership | 规模、delivery 能力 / 单州与资产风险 |
| SCE | EIX-2024-10K | California 受监管电力公用事业与 delivery 网络 | filing economics 与目标分母分开 | 本画像无 load-bearing partnership | 规模与增长 / 单州监管集中 |
| ConEd NY | ED-2024-10K | NY electric delivery/bundled；受监管渠道 | CECONY filing economics 与目标分母分开 | clean-energy programs 不用于份额归因 | 都市规模 / 地域集中 |
| Georgia Power | SO-2024-10K | Southeast traditional vertically integrated utility | operating-company economics 与 EIA 口径分开 | 本画像无 load-bearing partnership | bundled integration / 单州集中 |
| Virginia Electric | D-2024-10K | VA/NC 受监管 bundled utility | VEPCO filing economics 与目标分母分开 | 本画像无 load-bearing partnership | 双州规模 / 份额下降 |
| Duke Carolinas | DUK-2024-10K | NC/SC bundled generation/distribution | 2024 operating income 在 filing；非居民利润率 | 资本计划不用于本次份额归因 | 收入增长 / 区域集中 |
| Duke Florida | DUK-2024-10K | Florida bundled utility | entity economics 与 EIA 居民收入分开 | 本画像无 load-bearing partnership | integration / 全国份额近乎不变 |
| ComEd | EXC-2024-10K | Illinois delivery utility；EIA 同时记录 delivery/bundled parts | ComEd filing economics 与目标分母分开 | grid plans 不用于本次份额归因 | 客户规模 / 收入份额下降 |
| TXU | VST-2024-10K | Texas competitive retail channel，母公司 integrated generation/retail | Vistra economics 不替代 TXU 居民利润率 | Energy Harbor acquisition 已实施 | marketer 模式 / 单州、无配电特许资产 |

`本画像无 load-bearing partnership` 是查阅相应 2024 主体原件后对本问题的
genuine N/A，不是“只找到不足 10 家”。利润值只在报告实体口径兼容时使用，
因此表中明确 economics 边界比填入不可比母公司数更完整。

五力均作市场特定判断，但不机械求和。FERC 的市场/零售管辖、power marketer
和 DER 原文与 EIA 的价格、服务和所有权数据共同支持以下因素：

- **现有竞争：全国低、地方高。** 依据为 1,436 个实体、CR8 19.2169%、
  FERC 所述传统地区垂直一体化、以及 EIA 的 bundled/delivery 州际差异。
  含义是全国排名不能替代州级竞争图。
- **新进入者威胁：售电中等、配电低。** 依据为 marketer/CCA 已占收入、
  FERC power-marketer 进入测试、州级零售管辖、网络资本和服务区域四项。
  含义是 energy-only 进入通常比复制配电网容易。
- **供应商力量：中高。** 依据为批发电源、燃料、设备、资本四项投入，且
  FERC/EIA 显示市场结构和受监管回收路径各异。含义是价格预测须连接投入情景。
- **买方力量：低至中。** 依据为居民单户分散、零售切换依州而异、聚合/需求
  响应、户后资源四项。含义是客户数不能直接当可自由争夺客户数。
- **替代威胁：中等且双向。** 依据为 DER、储能、效率、燃料替代和电气化五项；
  FERC Order 2222 还要求计量/通信条件。含义是销量与收入不能同率外推。

## 5. 定位、战略群组、动态与壁垒

定位轴只使用可观察 EIA 字段。规模分=`round(全国份额/0.4)` 后限制在 1–10，
所以 1≈0.4%、5≈2%、10≈4%。报告服务模型分箱为：energy-only=1、
delivery-only=5、retail marketer 且 bundled=6、investor-owned 且同时报告
delivery/bundled=8、investor-owned bundled=10。
FPL 为 10/10；PG&E 与 SCE 为 8/8；ConEd 为 5/8；Georgia Power 为
5/10；Virginia Electric、Duke Carolinas、Duke Florida 为 4/10；ComEd
为 4/8；TXU 为 4/6（EIA 标为 retail marketer 且 service 为 bundled）。
分数用于相对定位，证据是表中份额、ownership 和 service，不代表质量评级。

| 战略群组 | 成员（固定源表中的代表） | 定义特征 | 2024 合计份额 | 移动壁垒 | 组内竞争 |
|---|---|---|---:|---|---|
| 大型 investor-owned utilities | FPL、PG&E、SCE、ConEd、Georgia Power、Virginia Electric、Duke Carolinas、Duke Florida、ComEd | investor-owned；bundled 或 bundled/delivery；地方网络资产 | 60.5075%（全部 IOU） | 资本、州许可、服务区域和 rate-base 治理 | 全国收入排名竞争，但居民争夺主要受地方服务区约束 |
| Retail power marketers | TXU、Reliant、Direct Energy | 采购并面向开放零售州销售；无须复制全部配电网 | 9.7376% | 州准入、批发采购、渠道、获客和切换规则 | 在可选择州按价格、套餐和品牌直接竞争 |
| 公共/合作制主体 | Los Angeles DWP、Pedernales Electric Coop、Salt River Project、Long Island Power Authority、USBIA 项目 | Municipal、Cooperative、Political Subdivision、State、Federal 治理 | 24.6532% | 所有权/治理转换、地域授权、既有网络 | 同类型主体地域重叠有限，成本与服务基准竞争强于直接抢客 |
| CCA / behind-the-meter | Clean Power Alliance（EIA 名称字段截断）、San Diego Community Power、Marin Clean Energy、Sunrun、Tesla、Sunnova | 聚合采购或户后供给；依赖并网/计量与政策 | 2.5842% | 州法、聚合授权、互联标准、融资、渠道和安装规模 | CCA 争地方授权，户后企业争融资、安装能力和客户 |

群组以 ownership/service model 为主轴；改用州级可选择性或网络资产轴时，IOU
内部会拆成 bundled monopoly 与 delivery-only 两簇，所以全国群组不替代州级分析。

动态记录严格分层：Vistra 2024-03-01 原始公告和 EIA-861 merge date 均支持
Energy Harbor 交易已实施；Vistra 同时披露约 4,000 MW 和约 100 万零售客户
扩张，但本报告没有把全国居民份额变化归因给该交易。FPL 2024 Monarch
74.5 MW solar center 是已落地发布/扩产；其 2024 ten-year site plan 记录 EV
充电 host-customer partnership pilot 和当年在建端口。2023–2024 居民平均
价格从 16.00 升至 16.48 cents/kWh，是已观察定价效果。对每项都分别保存
announced、implemented、observed effect；没有效果证据的状态仍为未核验。
全部壁垒筛选如下；“非关键”仍保留依据，不从清单中静默删除：

| 壁垒 | 判断与依据 | 受影响 actor / region | 时限与情景连接 |
|---|---|---|---|
| capital | 关键；SEC 10-K 显示网络/发电资产和 rate-base 资本密集 | IOU、公共主体；各服务区 | 长期；cost/price |
| regulation | 关键；FERC 明确零售由州监管，power marketer 仍需适用准入 | 所有进入者；各州 | 进入前及持续；timing/competition |
| data | 次要但存在；EIA/FERC 要求报告、计量与通信，未见专有数据单独封锁全国市场 | marketer、DER；开放零售州 | 中期；cost/timing |
| distribution | 关键；复制或取得配电网络使用权困难 | 新 entrant、CCA/DER；地方网络 | 长期；cost/competition |
| service territory | 关键；FPL/其他受监管实体按授权地域运营 | IOU、公共主体；州内 | 长期；share/competition |
| supply access | marketer 的关键壁垒；需批发电源、燃料/容量和风险管理，bundled utility 已垂直整合 | marketer；RTO/州 | 短中期；price/cost |
| installed base | 关键规模壁垒；既有网络、账户和 rate base 降低 incumbent 服务成本 | incumbent vs entrant；地方 | 长期；share/cost |
| standards | DER/CCA 的关键壁垒；Order 2222 明列 interconnection、metering、communications | DER/aggregator；RTO/州 | 中期；timing/cost |
| brand | 非 load-bearing；开放零售市场可影响获客，但封闭服务区不能靠品牌跨越授权边界 | marketer；开放零售州 | 短期；competition/share |
| customer acquisition | marketer/户后关键；渠道、销售与安装容量限制扩张 | marketer、Sunrun/Tesla/Sunnova；开放州 | 短中期；cost/share |
| switching / mobility | 关键且州异质；居民切换、群组跨越还需资产、牌照或治理变化 | 居民、所有群组；州级 | 短期切换/长期群组迁移；competition/share |

## 6. 生态与市场关系

生态分为四段：燃料、设备、资本和发电／DER 输入；RTO/ISO、输电业主及双边
交易构成的批发与输电；一体化公用事业、配电企业、零售售电商和 CCA 构成的
零售与配电；居民用电、户后资源和聚合商构成的终端。FERC 管批发与州际输电，
州监管零售和地方配电，两层规则共同决定准入和收益回收。

产品／服务流、信息流、资金流分别是电能从发电经网络到居民并可能由 DER
反向参与，计量／遥测／调度／账单在居民、企业和系统运营商之间传递，以及
居民账单向上游支付、批发或 DER 补偿向资源所有者返回。网络所有权、服务区域、
批发接入和聚合规则因而决定议价权与价值捕获。相邻结构包括发电、输电、批发、
商业/工业售电与户后设备；计量、通信、储能和聚合是使能技术。成熟网络与增长中
的 CCA/户后资源共同支持“成熟但转型”的生命周期判断。

## 7. 九项价值链活动

| 类别 | 活动 | 本行业适配 | 利润／竞争含义 |
|---|---|---|---|
| 主要 | Inbound logistics | 燃料、购电、设备与容量采购 | 投入价格和垂直整合影响成本回收 |
| 主要 | Operations | 发电调度、电网运行、平衡与可靠性 | 资产利用率和规模形成壁垒 |
| 主要 | Outbound logistics | 输配电、计量和居民交付 | 网络形成受监管收入与进入约束 |
| 主要 | Marketing and sales | 费率方案、注册、渠道与获客 | 只在可切换市场形成直接争夺 |
| 主要 | Service | 账单、停电响应、互联和需求项目 | 账户与现场服务规模影响留存 |
| 支持 | Infrastructure | 财务、法律、监管、规划与治理 | 融资与费率回收决定资本经济性 |
| 支持 | Human resources | 工程、运行、客服和合规人才 | 专业能力限制扩张与可靠性 |
| 支持 | Technology development | 电网数字化、DER、自动化和分析 | 技术改变效率、替代与聚合价值 |
| 支持 | Procurement | 设备、燃料、合同服务与资本项目采购 | 规模和供应链影响成本与交付 |

现有一手材料没有把 FPL 居民业务成本可靠分配到上述活动，故九项均保留为
`evidence_gap`，未重复分摊同一成本。9,720.848m 是收入而非活动利润。
行业平均与最佳同类也没有同活动、主体、期间、单位和会计口径的可比成本／利润，
因此差距为 `not_computable`；没有用母公司利润率或别期指标补位。

## 8. PESTLE 35 项

完整逐项记录见支持材料和固定输入。19 项有实质证据，另外 16 项因现有材料
不能支持影响判断而明确记录下一步所需原件；本案例没有把“尚未证实”降格写成
低影响，也没有真正不适用项。政治面由批发/州零售分权和政府支持决定准入；经济面由收入增长、
利率、通胀、消费和就业通过价格、资本成本或需求传导；社会面仅在人口与行为有
行政或规则证据时进入结论；技术面突出计量、自动化、DER 和分阶段市场接入；
法律面保留数据保护、雇佣和 IP 的证据缺口；环境面支持气候韧性、资源与可持续
项目，但把碳规则、环保意识和废弃物成本保留为证据缺口。任何缺口都没有进入
基准预测。

## 9. 驱动、趋势与抑制因素

8 项驱动全部进入概率×影响矩阵，并覆盖即时、1–3 年和 3–5 年：客户数 CAGR
1.0709% 与户均收入 CAGR 2.2311% 是即时基线；West 7.6633%、South Atlantic
6.2350%、Delivery 9.8529% 和 Energy 9.6396% 的 2020–2024 CAGR 是中期结构
信号；CCA 23.0132% 和 Behind the Meter 16.3855% 是较长周期、低基数变化。
`customer_growth` 和 `revenue_per_customer_growth` 实际进入全国乘法基线；地区、
service 和 ownership 项作为 constant-share 基线诊断，不与全国增长重复相加；
DER 采用作为有证据触发才调整户均收入的情景约束。固定计算输出保存每个 driver
ID、处理方式和公式／影响连接。

概率图例：1=当前证据下很低，2=可能但证据弱，3=有实质约束的 plausible，
4=重复观测或生效机制支持的 likely，5=观测序列中的持续直接机制。影响图例：
1=对选定分母可忽略，2=限于小分部，3=分部或假设层面实质，4=大规模池或影响
多个预测项，5=直接作用于全国基线。每项 1–5 分都在固定输入中保存单独理由。

6 项趋势均带时间与状态：2014–2024 全国名义收入增长；2020–2024 West
相对领先、delivery 快于 bundled、CCA 和户后收入低基数快增；以及 Order 2222
在 2024–2030 的地区分阶段接入。前五项来自 EIA 行政数据的已观察行业变化，
后一项是监管原文中的 announced/ordered 时间线；公司宣传没有被当作行业趋势。

五类抑制因素全部连接到预测：效率和户后发电形成 growth resistance；计量、
遥测、协调和最低规模形成 adoption barriers；发电、输电、设备、燃料和人才形成
resource constraints；marketer、CCA 和 DER 形成 competitive pressure；服务
区域与分地区实施形成 regulatory hurdles。它们分别连接
`revenue_per_customer_growth`、`distributed_resource_adoption`、
`cost_and_capacity`、`competition_and_share` 和 `timing_and_access`：前者约束
全国基线，竞争约束 SOM attainable share，其余在出现可核对输入或生效日期时
触发情景重算，而不是另行虚构折减率。

## 10. 客户、需求与购买

五种客户切分视角使用同一份 EIA 861 实际数据。公司规模、行业两种视角对住宅
账户缺少成立前提，经内部复核记为真实 N/A；不能把家庭硬套成企业。其余三种
视角使用 2024 年已观测收入 238,214.9434m 为分母：

| 视角 | 2024 分部 | 规模 / 份额 | 2020–2024 增长 | 特征 |
|---|---|---:|---:|---|
| 地理 | Northeast | 40,559.9628m / 17.0266% | 6.4276% | delivery 与 retail-choice 并存 |
| 地理 | Midwest | 41,642.7608m / 17.4812% | 4.0252% | vertically integrated 与 organized-market 混合 |
| 地理 | South Atlantic | 55,080.2787m / 23.1221% | 6.2350% | 最大区域池，含 FPL 焦点区域 |
| 地理 | South Central | 49,171.2848m / 20.6416% | 6.5970% | 含 Texas retail-choice 例外 |
| 地理 | West | 51,760.6563m / 21.7286% | 7.6633% | 五区最快增长 |
| 购买行为 | bundled | 211,194.3038m / 88.6570% | 5.8234% | 同一主体供电与配送 |
| 购买行为 | delivery-only | 14,422.5930m / 6.0544% | 9.8529% | 能源另购、网络仍由 utility 配送 |
| 购买行为 | energy-only | 12,598.0466m / 5.2885% | 9.6396% | 仅在州规则允许时选择供应商 |
| 需求／用途 | reliable bundled supply | 211,194.3038m / 88.6570% | 5.8234% | 计量住宅用电与受监管配送 |
| 需求／用途 | network delivery | 14,422.5930m / 6.0544% | 9.8529% | 保留配送需求、能源另购 |
| 需求／用途 | competitive energy supply | 12,598.0466m / 5.2885% | 9.6396% | 仅在州规则允许时选择供应商 |

以 “Florida Power & Light within its current regulated residential service
area” 为焦点，1–5 分吸引力复核如下。盈利统一使用 2024 operating margin：负数
为 1 分，正数但低于 15% 为 3 分，高于 15% 为 5 分。比较范围收窄为 Florida
investor-owned regulated electric utilities：规模／增长都用住宅收入，盈利都用同年
utility-company operating margin。FPL 为 `6,492 / 17,019 = 38.1456%`，Duke
Energy Florida 为 `1,700 / 6,595 = 25.7771%`；两者都比住宅收入口径更宽，但业务、
地域、监管模式、期间和利润层级一致。总分 28 与 19，排序为 FPL 现有监管住宅账户、
Duke Energy Florida 监管住宅账户。分数用于暴露证据，不自动生成投资结论。

| 分部 | 规模 | 增长 | 盈利 | 竞争 | 可进入 | 战略匹配 |
|---|---:|---:|---:|---:|---:|---:|
| 现有监管住宅账户 | 5 | 4 | 5 | 4 | 5 | 5 |
| Duke Energy Florida 监管住宅账户 | 3 | 3 | 5 | 4 | 1 | 3 |

功能需求有持续供电、计量账单与故障服务；情绪、社会需求缺少代表性态度证据。
BLS Consumer Expenditure Survey 只支持 consumer unit 数量及实际电费，不能
回答支付意愿、切换意图或情绪／社会需求；其 consumer unit 与 EIA customer
account 不是同一总体。未满足需求“账单更可控、DER 参与更简单”仅为推断。
用户是家庭成员，buyer/payer/decision-maker 通常为账户持有人，并受房东、州及
service territory 限制。逐字段证据标签显示：触发、角色、标准为 inference；流程为
监管观察与推断混合；utility、supplier、DER installer/aggregator 渠道为
administrative observation。全国可比购买周期、价格弹性、支付意愿、预算和供应商
报价均为 evidence gap；只有 BLS 的 1,833 USD 是 survey observation 的实际支付。
这些字段分别记录，不能互相替代。

六阶段 journey 与 value-proposition canvas 同时保留：

| 阶段 | activities | pains | touchpoints |
|---|---|---|---|
| awareness | 发现账单、停电或 DER 机会 | 可比信息不足 | bill、utility website、installer |
| consideration | 核验资格并比较可用服务 | 州和服务区限制 | regulator、supplier、utility |
| decision | 选 tariff、supplier 或 DER offer | 合同与价格难比较 | enrollment / interconnection application |
| implementation-onboarding | enroll、connect、meter、配置 billing | interconnection、telemetry、coordination | utility operations、aggregator |
| usage | 用电、发电或提供 flexibility | outage 与账单波动 | meter、bill、support |
| advocacy-renewal | renew、switch、expand 或 recommend | 留存和满意度证据缺失 | renewal notice、support、community |

Canvas 的 Jobs 是可靠供电、管理总成本、连接合格 DER；Pains 是停电、账单波动和
接入复杂；Gains 是可靠服务、透明账单和 DER access。监管住宅服务映射网络运行、
故障恢复、计量与账单；Order 2222 聚合映射小资源聚合及区域实施后的批发市场准入。

## 11. 客户经济性

2024 年 FPL EIA 口径的 customer revenue / customer 为 1,856.4427 USD；收入、
账户、FPL segment 与年度已经对齐，它不是交易额。FPL 住宅业务在划定 service territory 内按 Florida
PSC 批准 tariff 提供服务，不存在可识别的自愿获客漏斗；NEE 10-K 与 PSC order
共同支持将 CAC 及其 payback、LTV/CAC 比率记为 true N/A，并经内部复核，而不是
“数据难找”。同一商业 acquisition/retention 口径下，LTV 没有自愿 acquisition
cohort，account move/service exit 也不是 subscription churn；两者分别留存 absent
prerequisite、来源和内部复核，均为 true N/A。公司总利润或连接费不能代替它们。

边界复算只验证公式：CAC 1,200、月 ARPU 200、gross margin 75% 的 payback 为
8 个月；年 ARPU 2,400 时用 `CAC / (annual ARPU × gross margin) × 12`，仍为
8 个月。LTV 3,600 时 LTV/CAC = 3，因规则是严格大于 3，所以不通过并报告
差距；这一阈值只是客户经济性诊断，不是投资门槛。

## 12. 技术栈、成熟度、路线与采用

技术栈分三层：core（generation、distribution、DER aggregation）、
infrastructure（grid assets、meters、telemetry/communications）、integration
（RTO/ISO interface、distribution coordination、billing/settlement）。领域技术和
IoT 有直接证据；AI/ML、cloud、automation/robotics 已检查 NEE 10-K、FERC 与
FPL pilot/operation 材料，仍缺可比部署与结果证据，因此不得改变增长、成本、采用、
劳动力或可靠性判断；
blockchain 在控制性材料中没有必要前提，经复核为真实 N/A，未虚构应用。

按 NASA TRL 九级定义，FPL Monarch 74.5 MW solar 已 commercial operation，
判定 TRL 9。R&D、patent、startup funding、corporate innovation、university
partnership 是活动／投入，不是结果；本切片只有 solar operation 与 EV pilot
活动证据，未把活动次数写成性能、收入或采用成果。

路线图使用 1–2 / 3–5 / 5–10 年：前窗看 ISO-NE/NYISO 2026 计划及 tariff、
metering、coordination；中窗看 PJM/MISO/SPP 分阶段实施；远窗保存采用情景及其
依赖。EIA 同年口径的“住宅净计量客户 / 全部住宅 customer accounts”采用率曲线为：

| 年 | 净计量住宅客户 | 全部住宅账户 | 采用率 |
|---:|---:|---:|---:|
| 2014 | 648,512 | 128,680,416 | 0.5040% |
| 2015 | 965,058 | 129,811,718 | 0.7434% |
| 2016 | 1,341,796 | 131,068,760 | 1.0237% |
| 2017 | 1,647,404 | 132,579,747 | 1.2426% |
| 2018 | 1,937,068 | 133,893,321 | 1.4467% |
| 2019 | 2,311,899 | 135,249,616 | 1.7094% |
| 2020 | 2,690,115 | 136,682,001 | 1.9682% |
| 2021 | 3,191,982 | 138,308,772 | 2.3079% |
| 2022 | 3,823,732 | 139,854,178 | 2.7341% |
| 2023 | 4,617,159 | 141,282,713 | 3.2680% |
| 2024 | 5,176,025 | 143,144,185 | 3.6160% |

采用 10% 作为分析者 tracking threshold（不是通用“主流”定义），按 2020–2024
采用客户 CAGR 相对住宅账户 CAGR 外推，mainstreaming time 在 2031 年越过阈值；
这是情景，不是 EIA 官方预测。Behind the Meter 收入占 top-down 市场 0.9185%
仍只作 revenue-share proxy，不是采用率。采用障碍覆盖 complexity、integration、
cost、skills、security/privacy、change management。

Hype Cycle 另外表达可见度：battery-storage aggregation、rooftop-solar aggregation、
residential DER aggregation、EV managed charging、advanced metering/telemetry、
utility-scale solar PV 六项分别置于五阶段。每项保存触发／预期／延迟／试点学习／
运行信号、来源和 low/medium confidence。全部是分析者判断，不是 Gartner 官方定位；
Hype、TRL 与采用率三者互不替代。

## 13. 监管状态、区域差异与影响

FERC Order No. 2222 的 proposed/comment 是历史阶段，2020-09-17 passed，
effective 为 Federal Register 发布后 60 天；enforced 体现为获批 tariff compliance，
实际准入仍按 RTO/ISO 区域实施。适用对象、energy/capacity/ancillary products、
metering/telemetry/coordination、100 kW 聚合门槛均按 FERC 原文记录。小 utility
选择加入的例外以此前财年销售不超过 4 million MWh 为界；ERCOT 不在 FERC
管辖内。未从该事实表提取独立罚则金额，故处罚强度不量化。

焦点主体另核对 Florida Public Service Commission 的
`PSC-2024-0078-FOF-EI`：该 order 重申 2021 settlement，确认 PSC 在 Florida
Statutes Chapter 120、366.04、366.05、366.06 下的管辖，2022-01-01 与
2023-01-01 rate steps 已 effective，minimum term 延续至 2026-12-31；former
FPL/Gulf territories 自 2022 年统一 FPL rates。故 FPL SAM 是受监管服务区收入，
不是可自由争夺的 Florida retail-choice 池；rate step/term 进入 price/timing 假设。

| 区域 | 当前记录状态 | 日期／例外 |
|---|---|---|
| CAISO | implemented | 2024-11；仍受区域 tariff 与 distribution coordination 约束 |
| NYISO | scheduled | 2026 年末；时间表不是采用率 |
| ISO-NE | scheduled | 2026-11-01；capacity 处理依区域设计 |
| PJM | scheduled/proposed | 2027–2028；不同产品日期不同 |
| MISO | scheduled | 2027–2029 两阶段 |
| SPP | proposed | 2030 Q2；不是已生效准入 |
| ERCOT | outside scope | FERC jurisdiction 例外 |

FERC 页面较旧的 “as of August 2024” 与同一官方页面后录入的 CAISO November
2024 完成信息发生版本冲突：保留旧快照，以较新的官方实施事件为当前口径。规则
影响链是：metering/telemetry/coordination 增加成本，区域日期约束 market access，
aggregation 改变竞争，RTO/ISO—distribution utility 协调改变 operations。
政策检查另回到各自一手来源：2024 观察期内，IRS residential clean-energy credit
对合格住宅 clean-energy property 为 30%（适用于 2022–2025 安装，不能外推至
2026+）；USTR 2024 Section 301 将 solar-cell tariff 提至 50%，适用产品分类和
过渡条款决定成本。EPA 2024 power-plant GHG rule 于 2024-07-08 effective；最高法院
2024-10-16 驳回紧急 stay。EPA 2025-06-11 提出 repeal，comment 已于 2025-08-07
截止；2026-08-14 Regulatory Plan 将 repeal 列为 Final Rule Stage，但截至
2026-09-07 未检得 final repeal 的 Federal Register 发布。因此本切片以 2024 已发布
规则为 operative baseline，同时把 repeal 标为未完成变更；缺少 FPL unit-level
适用性与成本输入，故不把政策方向虚构成 FPL 成本。industry policy 的 Order 2222
进入 DER access timing。服务市场只传入州零售资格、FPL tariff/term、ERCOT
例外和区域日期；没有经验方法时不报监管概率百分比。

## 14. 五年财务预测、情景与投资回报

财务主体保持为 FPL 受监管住宅服务、名义 USD million。2024 年收入
9,720.848m 和 5,236,277 个账户是 EIA 实际值；住宅分部没有披露完整成本表，
因此毛利率 75.3922% 用 FPL 公司 17,019m 收入减 4,188m fuel/purchased power
估计，EBITDA margin 54.7564% 用 6,492m operating income 加回 2,827m
depreciation/amortization 估计。对应住宅 gross profit 7,328.7620m、EBITDA
5,322.7911m 都是同年公司 margin 转移估计，不是披露事实。

基准五年财务预测如下。收入双路径中，主路径按存量账户、新增、退出、年内确认、户均收入和
served share 计算；独立递推路径使用 EIA 市场预测对应的年增长输入，不复用驱动
公式。保守／基准／乐观递推增长分别为 2.312% / 3.73% / 5.56%，其 2029 收入为
10,897.7546m / 11,674.1708m / 12,740.9280m；相对主路径差额为
-627.0533m / -301.3136m / -21.9671m。差额来自递推路径按整年市场净增长、主路径
另计新增／退出确认和 served share，故标为 `explained_method_difference`，不强行
归零；财务输出采用粒度更细的主路径。基准新增账户确认 50%，退出影响确认 50%；
gross additions 2.0%、account exits 0.8%、户均收入增长 2.5%，served share 从
100% 线性降至 98%。

| 年 | 收入 | 增长 | 毛利率 | EBITDA | EBITDA margin |
|---:|---:|---:|---:|---:|---:|
| 2025 | 9,983.5578 | 2.7025% | 75.4% | 5,470.9897 | 54.8% |
| 2026 | 10,314.3544 | 3.3134% | 75.4% | 5,652.2662 | 54.8% |
| 2027 | 10,655.9383 | 3.3117% | 75.4% | 5,839.4542 | 54.8% |
| 2028 | 11,008.6542 | 3.3100% | 75.4% | 6,032.7425 | 54.8% |
| 2029 | 11,372.8572 | 3.3083% | 75.4% | 6,232.3257 | 54.8% |

三种联合情景同时改变账户增长、份额、价格、margin、投入与年内确认时点；它们
是分析假设，不是 FPL forecast。FPL company 2024 operating cash flow 8,506m、
cash capital expenditures 7,992m 来自同一 10-K；按住宅收入占公司收入比例
分配为 4,858.4249m 和基准投入 4,564.8403m，仍是 estimate。投入被明确建模为
前瞻资本项目 proxy；无项目反事实把 2024 住宅收入、估算 EBITDA margin 与资本
强度固定至 2029。预测现金流桥用
公司实际 `OCF/(operating income + D&A)` 转换率与 `capex/revenue` 强度作用于
情景 EBITDA 和收入；保守／乐观仅把资本成本强度压力为 1.1×/0.9×。每年都
分别输出 OCF、capex、free cash flow、反事实 FCF 与二者增量；回报只使用增量
FCF，EBITDA 不是现金流。8% 只是 analyst
comparison hurdle、不是 FPL WACC，NPV 按年末现金流折现，project payback
按未折现累计现金流；ROI / NPV / IRR 与 CAC payback 分开。

| 情景 | 2029 收入 | 2029 EBITDA | served share | 初始投入 | ROI | NPV | IRR | project payback |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| 保守 | 10,270.7013 | 5,443.4717 | 95% | 5,021.3243 | -161.9459% | -7,502.6675 | no solution | unrecovered |
| 基准 | 11,372.8572 | 6,232.3257 | 98% | 4,564.8403 | -96.4054% | -4,440.3169 | -55.1521% | unrecovered |
| 乐观 | 12,718.9608 | 7,122.6181 | 100% | 4,108.3563 | -12.4126% | -1,268.3984 | -4.0655% | unrecovered |

一因素敏感性与联合情景分开：控制其他基准输入不变，gross additions
1.5%/2.0%/2.5% 对应 2029 收入 11,122.0493/11,372.8572/11,628.1137m；
price growth 2.0%/2.5%/3.0% 对应 11,098.1635/11,372.8572/11,652.9634m；
新增账户年内确认 25%/50%/75% 对应 11,316.3321/11,372.8572/11,429.3823m。
三组均单调向上；customer growth 和 price 的 ±0.5pp 分别使 Y5 revenue 相对基准
变化约 -250.8/+255.3m 与 -274.7/+280.1m，timing 只改变新增账户的年内贡献，
所以 25%→75% 的跨度较小、约 113.1m。
盈亏平衡用 10-K 公司非燃料 cash opex 按住宅收入分配得 fixed-cost proxy
2,005.9709m，fuel/purchased power 占收入 24.6078% 为 variable-cost proxy，
contribution margin 75.3922%；结果为 revenue 2,660.7141m、约 1,433,233 个
2024 户均收入等价账户。住宅固定/变动成本或分部 cash opex 披露即替换该估计。

IRR candidates 由 NumPy 2.5.2 roots 独立求得，固定输入保留候选值及解数，标准库
复现器核对候选数量并验证每个候选都使 NPV 为零，因此 CI 不新增运行依赖。固定边界另验证
两解 10%/20%、无解、未回收、ROI 零/负投资分母和 valuation multiple 零/负
EBITDA 分母。未取得同主体 terminal enterprise value，三情景 valuation multiple
均明确为 not computable，不用假设倍数制造回报。模型只给出条件、现金流和回报
结果，不作证券估值或投资建议。

## 15. 七类风险登记、Top 10 与缓释

登记册保留 12 项风险，覆盖 market、competitive、regulatory、technology、
operational、financial、reputational 七类，不以 Top 10 截断。概率 1–5 分别表示
rare、unlikely、possible、likely、near-certain；影响 1–5 分别表示 minor、limited、
material、major、conclusion-invalidating。每项均保留触发器、后果、受影响主体、
期限、贡献因素、预警、评分理由、交互和情景链接。`P×I` 的 1–7/8–14/15–25
分别为 low/medium/high；5×5 三色热图展示 R6、R1、R12、R3、R5、R7、R8、
R4、R9、R10。R10 虽仅 1×5=5，仍因可能使服务市场结论失效而强制保留。

**5×5 risk heatmap**（H/M/L 为 15–25 / 8–14 / 1–7）：

| impact \ probability | 1 | 2 | 3 | 4 | 5 |
|---:|---|---|---|---|---|
| 5 | L:R10 | M:R9 | H:R3,R5 | H:R6 | — |
| 4 | — | — | M:R7,R8 | H:R1,R12 | — |
| 3 | — | — | — | M:R4 | — |
| 2 | — | — | — | — | — |
| 1 | — | — | — | — | — |

| ID | 类别 | P/I/分级 | 触发与后果 | Top 10 缓释效果 | 剩余影响 |
|---|---|---|---|---|---|
| R6 | financial | 4/5/20 high | 成本先涨、回收滞后；margin/NPV/payback 恶化 | 阻断没有正现金回报的建议 | 分部代理误差仍在 |
| R1 | market | 4/4/16 high | 客户或户均收入低于基准；收入与回报下降 | 显示收入反转点 | 宏观与天气波动仍在 |
| R12 | financial | 4/4/16 high | 公司比率不代表住宅分部；回报和盈亏平衡错判 | 保留计量不确定性 | 等待分部披露 |
| R3 | regulatory | 3/5/15 high | 控制性规则变化；价格、成本回收或 SAM 改变 | 规则条件进入全部相关计算 | 未来监管裁量仍在 |
| R5 | operational | 3/5/15 high | 极端天气/资产故障；中断与恢复成本 | 降低持续时间和后果 | 超设计灾害仍在 |
| R7 | reputational | 3/4/12 medium | 停电或账单冲击；信任与监管关注受损 | 避免无证据客户价值宣称 | 情绪未测量 |
| R8 | market | 3/4/12 medium | 价格、客户、DER 重复入模；增长被高估 | 关联机制只计一次 | 未建模相关性仍在 |
| R4 | technology | 4/3/12 medium | telemetry/interconnection 延迟；价值推迟 | 不把接入时间当收入 | 接入后采用仍不确定 |
| R9 | competitive | 2/5/10 medium | 份额或服务权收缩；SOM/强势地位下降 | 显示决策反转阈值 | 市场设计仍可能变 |
| R10 | regulatory | 1/5/5 low | 丧失服务法律基础；SAM 与核心结论失效 | 把法律基础设为前置条件 | 极低概率灾难后果保留 |

每项 Top 10 在固定输入中分别列出 prevention、detection、response、recovery、
contingency，以及 effect、cost、prerequisites、residual impact；没有虚构风险 owner
或实施进度。共同因果链为监管/技术接入→竞争与份额→收入→现金回报，R1/R8/R9
不得重复累计；R6/R12 共用住宅成本代理，联合下行情景由 Modeling 统一重算。

## 16. SWOT/TOWS、BCG 与战略机会

焦点主体固定为 FPL regulated residential electricity service。内部 S/W 是 EIA
规模、现有受监管网络，与单州集中、住宅经济性使用公司比率；外部 O/T 是韧性/
managed load/DER 的条件机会，与资本回收、替代零售结构。SO 以现有网络验证韧性
与 managed-load 价值；WO 要求取得住宅分部经济性后再扩张；ST 在验证 DER/零售
替代时保留 delivery value；WT 在权限和正现金回报出现前忽略区外扩张。四项都在
固定输入中保留来源、依赖和 falsifier。

BCG 使用 2024 EIA 全国居民收入份额：FPL 3.9779708389% / 最大兼容竞争者 PG&E
3.3713946646% = 1.179918。份额轴以 1.0 为 log midpoint，增长轴使用同口径全国
2014–2024 CAGR 3.3259%，低于参考 midpoint 10%，故该兼容单元为 Cash Cow。
候选策略是 maintain/harvest while validating selective resilience investment；但当前
增量现金流情景均为负 NPV 且 payback unrecovered，网络协同未单独估值、退出成本高。
组合收入份额 100% 只表示“本案例唯一可比单元”，不能外推为 FPL 全业务组合。

| ID | 机会与证据规模 | 价值/边界 | attraction / ability | 矩阵结论 |
|---|---|---|---:|---|
| O1 | 9,720.848m 当前收入 | 保护现有价值；需项目级增量经济性 | 5/5 | Pursue with Validation |
| O2 | 5,236,277 当前账户 | 费率/服务优化；缺客户偏好与回报 | 3/5 | Selective Investment |
| O3 | 全国 5,176,025 net-metering 户 | DER 灵活性；本地规则/收入未闭合 | 5/3 | Build Capabilities |
| O4 | FPL EV pilot/port 证据 | 测试 managed load；无收入池 | 4/3 | Build Capabilities |
| O5 | marketer 23,795.3878m + CCA 4,070.398m | 伙伴接入；非 FPL 可得 SAM | 4/2 | Build Capabilities |
| O6 | Florida 与 FPL 收入差 9,786.5444m | 当前权限下无可得价值 | 2/1 | Ignore or Monitor |

**opportunity attractiveness × ability matrix**：

| attractiveness \ ability | low 1–3 | high 4–5 |
|---|---|---|
| high 4–5 | O3, O4, O5 — Build Capabilities | O1 — Pursue with Validation |
| low 1–3 | O6 — Ignore or Monitor | O2 — Selective Investment |

O1–O5 均标为 `core_evidence_gap`，对应投资/扩张结论为
`blocked_pending_core_evidence`；象限只决定研究方向，不构成投资放行。O6 的现有
证据只足以支持“当前条件下忽略”，不是永久排除。状态由 records found、verified
population 与 core-input missing 计算，不能由机会条目的自报标签覆盖。

六项均在固定输入中保留 basis、growth、success factors、capabilities、investment、
return、time-to-value 与 decision window。路径比较同时覆盖 Build、Buy、Partner、
Ignore 的证据基础、成本、成功条件、时点与窗口；impact×effort 也只给六个研究期
建议及验证条件，不延伸为企业实施 roadmap、团队、预算、排期或 Gantt。

**recommendation impact × effort matrix**（high=4–5，low=1–3）：

| impact \ effort | low 1–3 | high 4–5 |
|---|---|---|
| high 4–5 | O4 — validate then decide | O1,O3 — major project, blocked pending evidence |
| low 1–3 | O2 — selective quick win | O5 selective；O6 avoid |

## 证据边界与交接

来源、抽取口径、完整假设、计算输出和唯一一次 task-scoped freshness pass
在 [`research-materials.md`](./research-materials.md)；标准库复算脚本为
[`reproduce.py`](./reproduce.py) 与 [`risk_strategy.py`](./risk_strategy.py)，固定输入为 [`source-record.json`](./source-record.json)，
独立复核为 [`independent-review.md`](./independent-review.md)。本案例支持真实
来源下的完整方法切片和算术复现，不把场景预测、定位分数或生命周期判断冒充
EIA 披露。Paper 可直接取客户切分／吸引力表和 journey；技术 roadmap、adoption
与 Hype 必须分图；监管 timeline 必须同时标 history/current/future、effective
date、region、status。财务图表使用五年 revenue 柱与 growth 线，并单列三情景
2029 revenue、EBITDA、share、ROI；不要把不同单位放在同一无标度轴上。方法、
详细数据、假设和证据缺口进入附录。
