---
name: map-industry-chain
description: >-
  Map an industry, product, or technology value chain, including upstream and
  downstream segments, subsegments, representative companies, and source
  boundaries. Use for value-chain or industry-ecosystem requests; do not
  present representative companies as exhaustive rankings.
  中文触发词：产业链、产业图谱。
metadata:
  short-description: 梳理产业链结构与代表公司
---

# 产业链分析与行业图谱

<!-- delivery-profile-contract:start -->
## Word 交付职责（唯一流程）

**文档职责边界：业务 Skill 冻结内容和格式契约；`documents` Skill 独占 DOCX 的创建、修改和结构校验。**

1. 本 Skill 完成研究、专业判断、正文结构、来源表达和业务门禁，冻结为普通 Markdown；不得在本 Skill 内创建或修改 DOCX。
2. 在 Codex Private 中，如需读取本包附件，调用 `private_skills.materialize`，`package` 使用 `skills.list` 返回的本包精确标识；返回的 `root` 就是本包 `SKILL_ROOT`，无需选择脚本或推导父目录。文件系统安装则从当前 `SKILL.md` 所在目录解析。
3. Word 交付时完整加载 `documents` Skill；若它也是私有包，则单独物化该包并把返回的 `root` 直接作为 `DOCUMENTS_SKILL_ROOT`。
4. 将冻结 Markdown、`references/word_delivery_format.md` 和 `assets/docx-profile.yaml` 一并交给 `documents` 工作流。后二者是本业务场景的显式格式契约，优先于 `documents` 的通用设计预设；如两者不一致，先修正契约，不得自行择一。
5. 只能在 `documents` 工作流内创建或修改 DOCX；其结构回执必须绑定最终绝对路径和 SHA-256。随后运行本 Skill 的内容审批、公司归类、来源、图示媒体关系和表格矩阵检查。本包内旧版 Word 写入、套版或格式校验脚本均不是执行入口，不得调用。
6. `assets/documents-profile.json` 仅作为由 YAML 编译得到的兼容镜像保留，不是模型输入、执行入口或格式权威。`documents` 交付通过后，本 Skill 只记录最终文件、哈希和内容/证据门禁结果，不再写入 DOCX；任何修改都必须返回 `documents` 工作流。
<!-- delivery-profile-contract:end -->

## 正式产物与路径

- 默认文件名为“`YYYYMMDD_[行业或产品]_产业链图谱.docx`”；日期取研究截至日，过滤 Windows 与 macOS 非法字符。
- 正式文件写入调用方明确提供的受控产物目录，不写死作者机器绝对路径、Skill 源目录或 cwd 相对 `outputs/`，也不自行猜测输出目录。
- 冻结 Markdown、检索记录、来源台账、`content-approval.json` 和验证报告属于受管工作文件；除非用户明确要求，不作为主交付。
- 不覆盖用户原文件；同名冲突时使用描述性版本后缀。
- 只有文件真实存在，`documents` 结构回执、本 Skill 专项检查和最终 SHA-256 一致后，才提供最终 DOCX 链接。

## 生成与格式规则

- 封面前三个非空 Markdown 块依次为标题、副标题和研究截至日，均使用普通段落，不加 `#`；`documents` Skill 按 profile 将其映射为固定封面样式，并在第三块后插入唯一分页。
- 正文从一级 Markdown 标题开始。表题写作紧邻表格的普通段落“表N：……”，不写内部 role、renderer JSON 或排版指令。
- 页面、段落、run、table、row、cell 六层格式统一由 `documents` Skill 按 profile 落地。本 Skill 不探测文档 CLI，也不使用一次性脚本重复实现 Word 属性。
- 任一可见表格最多 6 列，必须在冻结 Markdown 中一次性完整定稿；不得先造空网格再逐单元格补内容。
- 所有脚本只做格式物化、结构回读、来源状态和内容一致性校验，不得选择公司、划分产业链或撰写正文。
- 本 Skill 不建立来源数据库，不依赖宿主专用来源协议、固定安装目录、私有存储、server、Workbench 或 UI。

## 使用目标与边界

本 Skill 面向明确的行业、产品类别、技术路线或终端场景，回答：

- 产业链如何按真实经营逻辑划分为上游、中游、下游及细分环节；
- 每个环节提供什么材料、部件、设备、软件、制造、集成、渠道或应用价值；
- 哪些公司可作为有公开资料支撑的代表参与者；
- 哪些企业跨层布局，哪些相邻市场被排除；
- 研究范围、资料时点和来源缺口是什么。

本 Skill 负责产业链口径、分类判断、公司选择、来源标准和成品结构。确定性工具只可解析资料、校验结构和物化格式；不得把业务分类、公司筛选或研究结论藏进脚本、renderer、server 或 UI。

### Skill 组合边界

使用用户文件、网页或公开资料时，建立普通来源台账，并在冻结 Markdown 和最终 Word 中保留可直接理解的来源名称、日期、链接与必要定位。

- 主交付是独立产业链图谱、环节拆解或公司矩阵时使用本 Skill；产业链只作为完整行业报告中的一章时使用 `market-research-report`。
- 比较多家竞争者的能力、份额、定位和护城河时交给 `competitive-analysis`。
- 深入研究某一家公司时交给 `company-research-report`。
- 用户明确要求图片、PNG 或 PPTX 时，本 Skill 只锁定结构、公司和来源，再把定稿语义交给对应视觉或演示文稿 Skill；不得在视觉阶段重新研究或补造事实。

## Reference 读取规则

正式分析、公司归类或图谱设计前完整读取 `references/industry-map-methodology.md` 与 `references/fact_review_contract.md`；生成或修改 Word 前完整读取 `references/word_delivery_format.md`。

## 强制工作流

1. **锁定范围**：识别行业、产品或技术边界、地域、时间点和交付深度。用户只给行业名时，默认采用“全球产业结构 + 中国重点参与者”，并披露假设。
2. **建立分类逻辑**：先说明价值流、产品流或客户关系，再划分上游、中游和下游；不得先堆公司再倒推分类。
3. **细分各层级**：按行业实际情况覆盖材料、核心部件、设备、软件、制造、模块、系统集成、渠道和终端应用，不强塞不适用项。
4. **检索与核验**：公司产品、客户关系、产能、业务定位和行业地位都可能变化，使用当前可访问的一手或高质量公开来源复核；冲突资料并列保留。
5. **选择代表公司**：每个细分环节通常选择 3 至 8 家。跨层公司可重复出现，但说明主要角色；公司清单不得暗示排名或完整 universe。
6. **处理参考成品**：参考报告、截图或表格只控制范围、字段和验收标准，不自动成为事实来源。删除图片时先确保其独有语义已进入正文或表格。
7. **形成结构与判断**：输出产业链结构、环节说明、代表公司矩阵、跨层关系、价值分配或瓶颈，以及边界和待核事项。默认 table-first，不用装饰图或 logo 墙挤占正文。
8. **建立来源台账与内容审批**：只登记实际使用材料。正文冻结后生成与其绝对路径和 SHA-256 绑定的 schema v2 `content-approval.json`；确认项、候选项、排除项和未核实商业关系必须分别标记。
9. **交给 Documents**：把冻结普通 Markdown、内容批准记录和格式契约交给 `documents` Skill，由它生成横向 DOCX；不得把研究判断或来源映射交给格式处理。
10. **结构与专项校验**：由 `documents` Skill 返回绑定最终文件的结构回执；核对冻结 Markdown—DOCX 表格逐格一致，并检查本地图示的 media part、关系、尺寸、alt、caption 和来源。
11. **最终门禁**：同时验证内容审批、最终文件哈希、产品专项检查以及 `documents` 返回的结构结果。失败后只修复明确问题；任何 DOCX 修改都回到 `documents` 重跑相关下游门禁。
12. **交付**：最终只交付通过门禁的 DOCX；不得把 Markdown 或验证 JSON 冒充正式 Word。

## 结构化数据与 Tushare 路由

当代表公司为已核验证券代码的上市公司，且 `tushare-financial-data` 已安装并可用时，可调用其当前注册数据集补充证券身份、财务报表和指标。这不是前置依赖，也不得把 security master 当作模糊名称搜索。

调用前读取该 Skill 的当前 dataset catalog，只查询已注册数据集并通过其公开原生工具调用；不得在本 Skill 脚本、shell 或交付物中请求、传递或保存 Token。结构化数据不能单独证明产业链归类、客户或供应商关系、私营公司事实、行业总体、市场规模、市场份额、完整公司 universe 或排名。使用结果时在人类可读来源台账中保留数据集、查询时点、报告期、币种、会计准则和适用范围；数据源不可用时继续使用正式披露并披露缺口。

## 默认成品结构

1. 研究范围与关键判断；
2. 上游—中游—下游产业链结构；
3. 分环节代表公司矩阵；
4. 价值分配、瓶颈与跨层关系；
5. 边界、风险与待核事项；
6. 资料来源与检索日期。

## 失败与降级

- 无法访问当前公开信息且用户未提供材料：只交付分类框架、待检索清单和明确假设，不虚构公司名单或供应关系。
- 只有二手摘要、无法核验公司定位：作为候选线索，不进入已确认公司矩阵。
- 内容审批缺失、与冻结正文哈希不一致，或候选、排除、未核实关系进入已确认矩阵：不得生成正式 DOCX。
- 来源登记或 `documents` Skill 不可用：保留带限制的普通 Markdown 工作稿，不伪造引用或正式 Word。
- DOCX 构建、结构回读、格式报告、媒体/表格专项检查或最终门禁失败：不得交付该 Word，也不得用口头确认或其他工具路径代替。
- 没有已确认公司归类时返回 `evidence_gap` 状态，仅说明检索范围、候选和资料缺口，不编造产业链结论。

## 交付前检查

- 范围、地域、时点和非穷尽性是否明确？
- 每家代表公司是否有足以支持其归类的来源？
- `content-approval.json` 是否与冻结 Markdown 哈希一致？
- 所有确认分类和商业事实是否有直接一手来源，弱证据条目是否已降级或剔除？
- 是否区分公司事实、行业判断、推断和待核事项？
- 是否未把公司清单写成排名、市场份额或完整 universe？
- 封面是否只有标题、副标题、研究截至日和一个分页？
- 表格是否不超过 6 列、无空白单元格，并与冻结 Markdown 逐格一致？
- 格式报告是否绑定最终 DOCX 当前哈希、标识 `openai-documents`、偏差为零？
- `documents` 的 artifact-bound 结构回执、本地图示关系检查和最终 SHA-256 是否一致？
