---
# Boundary: Private Product Skill / due-diligence-report; owns business workflow and delivery semantics, not renderer runtime, registry, server, or UI.
name: due-diligence-report
description: >-
  Produce or review a formal narrative due-diligence report from project files,
  data-room materials, interviews, business, financial, legal, or public
  evidence. Use for findings, analysis, red flags, open items, and
  recommendations; use dd-checklist for request tracking and
  investment-agreement-review for clause-level agreement review.
  中文触发词：尽调报告。
---

# 尽职调查报告撰写

<!-- delivery-profile-contract:start -->
## Word 交付职责（唯一流程）

**文档职责边界：业务 Skill 冻结内容和格式契约；`documents` Skill 独占 DOCX 的创建、修改和结构校验。**

1. 本 Skill 完成研究、专业判断、正文结构、来源表达和业务门禁，冻结为普通 Markdown；不得在本 Skill 内创建或修改 DOCX。
2. 在 Codex Private 中，如需读取本包附件，调用 `private_skills.materialize`，`package` 使用 `skills.list` 返回的本包精确标识；返回的 `root` 就是本包 `SKILL_ROOT`，无需选择脚本或推导父目录。文件系统安装则从当前 `SKILL.md` 所在目录解析。
3. Word 交付时完整加载 `documents` Skill；若它也是私有包，则单独物化该包并把返回的 `root` 直接作为 `DOCUMENTS_SKILL_ROOT`。
4. 将冻结 Markdown、`references/word_delivery_format.md` 和 `assets/docx-profile.yaml` 一并交给 `documents` 工作流。后二者是本业务场景的显式格式契约，优先于 `documents` 的通用设计预设；如两者不一致，先修正契约，不得自行择一。
5. 只能在 `documents` 工作流内创建或修改 DOCX；其结构回执必须绑定最终绝对路径和 SHA-256。随后运行本 Skill 的内容、来源、数字、表格和待补事项检查。本包内旧版 Word 写入、套版或格式校验脚本均不是执行入口，不得调用。
6. `assets/documents-profile.json` 仅作为由 YAML 编译得到的兼容镜像保留，不是模型输入、执行入口或格式权威。`documents` 交付通过后，本 Skill 只记录最终文件、哈希和内容/证据门禁结果，不再写入 DOCX；任何修改都必须返回 `documents` 工作流。
<!-- delivery-profile-contract:end -->

## 语言规则

交付语言按以下优先级确定：用户明确指定 > 既有交付物或用户材料的主语言 > 用户 prompt 的主语言 > 中文。用户未指定且无法判定时默认中文。标题、正文、表格、图表、状态和说明保持同一主语言；法定名称、品牌名、证券代码、英文专业术语、缩写、Skill ID、文件名、API 和代码标识可保留原文。对应 delivery profile 对语言有更具体要求时，以 profile 为准。

本 skill 用于基于项目底稿和公开补充资料，生成可用于项目组讨论、投委会准备、交易执行、风险复核或客户沟通的中文尽职调查报告。

尽调报告不是通用写作任务。核心目标是把项目资料、模板章节、财务口径、法律事实、业务事实、公开行业信息和待补资料组织成一份事实边界清楚、数字可复核、风险有依据、建议可执行、Word 格式稳定的正式文件。

底线：即使用户只要求“先出一版”，也必须先完成任务口径识别、章节清单、资料映射、缺证清单和财务口径校验，再进入正式写作。不能用空泛模板、无来源结论或营销化表达包装成正式尽调报告。

## 一、运行边界

- 本 skill 只定义尽调报告的业务写作方法、资料使用规则、质量标准和交付格式。
- 不写任何具体软件、平台、运行环境或额外字段约定。
- 不把报告正文、业务判断、章节结论或资料复核隐藏到不可审计的固定步骤中。
- 文档格式处理仅作为交付辅助，不改变报告事实边界和结论边界。
- 原始底稿的 OCR、去重、密码文件处理、批量抽取和资料清洗属于资料准备工作，不写入本 skill 的正式报告撰写逻辑；如资料不可读，应提示用户先补齐或整理资料。
- 当任务同时提供模板工作树、已确认清单映射、材料清单/覆盖状态或前一候选稿时，视为文档生产任务，必须读取并执行 `references/production_workflow.md`；该合同只描述专业输入、轮次和交付物角色，不接管宿主项目状态。

### 文档生产硬门禁

进入文档生产任务后，下列步骤不是建议，必须在进入 Word 前逐项完成：

1. 先读取 `references/production_workflow.md` 和 `references/information-request-data.schema.json`，不得沿用上一候选稿的旧 JSON 结构；结构化交付固定为顶层 `schemaVersion + mode + requests`。
2. 多行出资记录必须先区分“认缴总额”与“分期实缴”。例如同一股东两行都显示认缴 `111.1111`，实缴分别为 `12` 和 `99.1111` 时，正文只能写“认缴总额111.1111万元，实缴分两期12万元和99.1111万元”；严禁写成“认缴111.1111万元×2”或“合计222.2222万元”。
3. 四个必需文本角色写完后，必须运行 `scripts/validate_information_request_data.py deliverables/information-request-data.json --expected-mode <本轮模式>`；非零退出就修复并重跑，未取得 `VALID` 不得声称完成，也不得开始 Word。
4. Word 只能交给 `documents`。若其 artifact-bound 结构校验失败或无法绑定最终路径与 SHA-256，保留四个文本角色并明确 `delivery-docx` 未完成；不得改用其他文档写入器或本 Skill 自建临时脚本绕过门禁。

### Skill 组合边界

使用项目文件、网页、监管材料、市场案例、财务数据或研究事实时，本 Skill 必须登记来源、时点和定位信息，并确保关键结论可回查。

- 本 skill 决定尽调口径、章节树、资料强度、专业判断、风险和整改建议。
- 投资协议、股东协议或 Term Sheet 的逐条文本审阅、跨文件冲突和谈判点由 `investment-agreement-review` 负责；本 Skill 只把已确认问题放入法务或综合尽调报告，不冒充正式法律意见。
- 本 Skill 将正文写入普通 Markdown，把实际使用来源登记到本地事实—来源台账，并以材料名称、日期/版本、链接或文件关系及必要定位连接事实、表格、结论与资料。
- 正式内容只使用真实文件或已打开核验的网页。受支持事实、数字和表格行使用人类可读的脚注、尾注、括注、表内来源或附件来源清单；只有对话摘录而没有可核验资源时，必须标为工作稿。
- 用户要求 Word 时，冻结普通 Markdown 与来源台账后使用 `documents` 创建并验证 DOCX。
- 本 Skill 不依赖宿主来源数据库或私有存储，不把章节结论或风险判断隐藏到脚本、renderer 或 server。来源表达必须足以让读者直接识别并回查材料，不能只写笼统的“据公开资料”。

精确 Word styles、页面、表格 preset 和目录行为只存放在 `assets/docx-profile.yaml`；`references/word_delivery_format.md` 只解释普通 Markdown 结构和确定性交付检查。

## 二、Reference 读取规则

主 `SKILL.md` 只保留入口、边界和调度规则。根据任务读取下列子文件：

| 文件 | 何时读取 | 用途 |
|---|---|---|
| `references/production_workflow.md` | 收到模板工作树、清单映射、覆盖状态、首稿生产任务或补件修订任务时必须读取 | 校验产品中立生产输入，区分初稿/补件轮次，冻结角色化交付物与失败语义 |
| `references/source_material_workflow.md` | 用户提供项目底稿、模板、已有报告，或要求正式报告时必须读取 | 资料阅读、章节-资料映射、缺证反查、资料来源边界 |
| `references/report_structure_and_content.md` | 正式起草、改写、升级、复核正文，或需要对齐高质量样本颗粒度时必须读取 | 报告类型、章节结构、三级内容单元、逐章最低颗粒度、样本校准、文风、财务/业务/法律/行业分析、风险库、禁用表达 |
| `references/quality_gates.md` | 正式交付前、门禁失败后、复核用户指出的问题时必须读取 | 内容、证据、财务、格式和自动返工门禁 |
| `references/word_delivery_format.md` | 用户要求 Word、正式交付、对齐格式、生成 `.docx` 或检查排版时必须读取 | Word 封面、原生目录、释义、标题、表格、附件、文件命名和结构 QA；精确值读取 `assets/docx-profile.yaml` |

读取原则：

- 快速判断：通常只读本文件；涉及资料或章节判断时读 `source_material_workflow.md` 和 `report_structure_and_content.md` 的相关段落。
- 文档生产任务：必须先读 `production_workflow.md`，再按其进入条件读取资料、正文、质量和 Word references；不得把普通自由写作模式冒充生产轮次。
- 正式综合尽调报告：必须读 `source_material_workflow.md`、`report_structure_and_content.md` 和 `quality_gates.md`。
- 商业、财务、法务专项尽调报告：必须读 `source_material_workflow.md`、`report_structure_and_content.md` 和 `quality_gates.md`，按专项范围执行相关章节颗粒度。
- Word 交付：必须额外读 `word_delivery_format.md`。
- 新 golden sample 或修改样本训练：判断新增经验应写入哪个 reference；结构和颗粒度写入 `report_structure_and_content.md`，资料映射写入 `source_material_workflow.md`，格式写入 `word_delivery_format.md`，门禁写入 `quality_gates.md`。

## 三、适用场景

适用：

- 综合尽调报告、商业尽调报告、财务尽调报告、法务合规尽调报告；
- 投委会前尽调摘要、红旗事项报告、待补资料清单；
- 并购、少数股权投资、Pre-IPO 投资、产业投资、投后专项复核；
- 上市公司收购标的、并购重组标的公司、IPO/再融资/重组项目中的业务、财务、法律、行业专项尽调；
- 监管问询前的底稿复核、资料缺口整理和风险事项归纳。

不适用：

- 纯行业研究报告、普通投资备忘录、新闻稿、融资 BP；
- 完整法律意见书、完整审计报告；
- 没有任何事实来源却要求写成确定性正式尽调结论的任务。

## 四、必选报告口径

优先从用户 prompt、已提供材料和对话上下文中识别报告口径；推断不清时采用默认值，并在交付说明中写明默认口径。

| 报告口径 | 可选项 | 默认值 |
|---|---|---|
| 报告类型 | 综合尽调报告 / 商业尽调报告 / 财务尽调报告 / 法务合规尽调报告 | 综合尽调报告 |
| 报告期 | 用户自定义 / 材料可支持期间 | 用户材料中最新且最完整的报告期；无法判断时要求确认或标明假设 |
| 输出深度 | 快速初稿 / 标准尽调报告 / 仅生成缺证清单 | 标准尽调报告 |

可选补充口径包括：交易结构、SPV 与经营主体关系、财务数据优先来源、特别关注风险、禁止引用资料、报告模板、是否允许公开检索、行业章节范围、交付对象和特殊格式。

## 五、总工作流

若任务符合 `production_workflow.md` 的进入条件，先按该文件校验 `initial-draft` 或 `supplement-revision` 模式、输入完整性和输出角色，再执行下列专业工作流。输入缺失时按生产合同降级或停止，不自行补造宿主状态。

正式报告按以下顺序执行：

1. **锁定任务口径**：识别报告类型、报告期、输出深度、目标公司、交易背景、报告使用方、模板、SPV/经营主体口径和特殊事项。
2. **判断资料可用性**：识别高价值资料是否可读，无法支撑正式报告时先列明需补资料或需重新整理的材料。
3. **输入分类**：区分用户指令、模板/格式样本、项目底稿、公开资料、golden sample 和已有初稿。
4. **生成章节树**：有模板则解析模板；无模板则按 `report_structure_and_content.md` 选择默认结构。
5. **建立章节-资料映射**：按章节和三级内容单元形成“应写内容 → 证据命中 → 正文覆盖 → 待补清单”的内部检查。
6. **财务口径和数字校验**：优先使用审计报告，其次使用经用户确认的管理层报表、模拟报表或专项表；数字冲突时必须保留来源、日期/版本、冲突值、可能原因和补证路径。只有口径边界与采用依据已经闭合时才可选用某一数值，否则不得自行挑选“最高优先级”或更有利口径。
7. **生成正式大纲和正文**：正文按“事实 → 分析 → 风险或影响 → 待核/建议动作”展开，不暴露内部资料映射或检索过程。
8. **长文档分批推进**：大型综合尽调报告可按章节分批写作，但每次必须停在完整章节，不得为了赶完降低质量。
9. **交付前门禁**：执行 `quality_gates.md`；门禁失败先自动返工，无法修复时说明阻塞。
10. **Word 交付**：如用户要求 Word，先校验标题结构、来源台账和 citation，再把同一份普通 Markdown 交给 `documents` 创建和验证；Word 只是交付载体，不改变正文事实、判断和资料边界。

当标的、关联方或可比公司为 A 股、港股或美股上市公司，且 `tushare-financial-data` 已安装并可用时，可调用该 Skill 对已注册范围内的公开财务、指标、受支持行情与估值及公告元数据进行补充或交叉核查。项目底稿、审计报告、经确认的管理层报表和法律材料仍是尽调结论的主证据；使用前核验证券代码并保留期间、币种、会计准则、数据时点和来源，公告正文须实际取得并登记，私营公司、未注册数据、新闻和评论走官方或公开来源。

## 六、失败与降级

- **文档生产任务缺少模式、确认后的结构/映射、可读材料引用，或补件模式缺少前一候选稿**：停止该生产轮次，列明缺失输入；可以继续做资料可读性检查，但不得把普通新写稿登记为该轮候选。
- **高价值资料不可读、缺页、加密或 OCR 无法识别**：停止正式报告写作，列明受影响章节和需要补齐的材料；不得把不可读文件视为已核验资料。
- **核心事实冲突或报告口径无法确定**：请求用户确认；未确认前只保留冲突台账和可并行推进的章节，不自行选择有利口径。
- **证据不足**：先按 `source_material_workflow.md` 反向复查；仍不足时降级为资料边界、待核事项和附件待补清单，不得写成确定结论。
- **来源无法识别或回查**：含项目资料、公开来源或研究事实的正式报告不得宣称完成；可以交付标明限制的章节树、缺证清单或工作稿，但不得伪造材料名称、日期、链接、文件关系、页码或其他定位。
- **`documents` 不可用或结构校验失败**：保留已校验的普通 Markdown 和来源台账，并逐项声明 Word 尚未生成或验证未完成；不得用临时脚本或未验证 DOCX 冒充正式交付。
- **质量门禁失败**：在同一规范草稿上按“证据 → 财务数字 → 结构 → 文风 → 格式”顺序返修；无法闭合时说明具体阻塞，不得降低门禁或删除问题章节。

## 七、最低质量检查

交付前至少确认：

- 是否按用户指令适配报告类型、报告期和输出深度；
- 是否优先使用用户资料，并完成章节-资料映射；
- 缺证事项是否经过反查，而不是主观判断“没有资料”；
- 财务数字是否前后一致，是否混用不同口径；
- 综合尽调报告是否达到 `report_structure_and_content.md` 的三级内容单元和逐章最低颗粒度；
- 历史沿革、股权变动、财务对比、客户/供应商、关联交易、风险和待补事项是否适当表格化；
- 财务、关联方、业务和行业章节是否没有被写成概述性短稿；
- 风险是否对应事实、异常或资料缺口；
- 正文是否参考正式金融文件文风，且没有营销化、口语化、AI 过程痕迹；
- 待补资料是否汇总到附件；
- Word 格式是否符合 `word_delivery_format.md`。

## 八、持续更新

当用户提供新的尽调报告、修改前后对比文件、底稿空间、模板或希望用于训练的样本时：

1. 识别样本用途：结构样本、文风样本、资料映射样本、格式样本、风险库样本；
2. 抽取可泛化规则，不复制单一项目事实、主体名称、文件名或简称；
3. 资料阅读、章节映射和缺证经验写入 `source_material_workflow.md`；
4. 章节、文风、风险、可比公司和图示经验写入 `report_structure_and_content.md`；
5. 精确 Word 样式、页面和表格变更写入 `assets/docx-profile.yaml`；普通 Markdown 结构和 DOCX 确定性检查经验写入 `word_delivery_format.md`；
6. 交付失败、门禁和自动修订经验写入 `quality_gates.md`。
