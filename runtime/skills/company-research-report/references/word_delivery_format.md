<!-- Boundary: Company-research Word result contract; owns presentation and structural QA rules, not report prose, research judgment, or document-builder implementation. -->

# 公司研究报告 Word 交付规范

本文件与 `assets/docx-profile.yaml` 共同构成最终 DOCX 的格式合同，由 `documents` Skill 实现和复核。两者冲突时必须先修正合同，不得由模型选择更容易通过的一份规则。

## 一、职责和内容权威

- 本 Skill 决定公司身份、研究口径、事实状态、核心投资观点、专业判断、章节、表格语义、来源和内容门禁。
- 通过 `content_approved` 的普通 `.evidence.md` 是唯一 Word 内容权威；生成 DOCX 前先冻结其路径与 SHA-256。
- `documents` Skill 只能把冻结 Markdown 物化为 Word，不得新增、删除、强化、弱化或重新解释公司事实和判断。
- 正式 DOCX 只能由 `documents` Skill 创建、修改和确定性结构校验。任何 DOCX 修改都会使旧 QA 和哈希失效。

## 二、默认结构

默认文件名为 `YYYYMMDD_<公司简称>_公司研究报告.docx`。日期取报告研究截止日，不用导出日冒充数据时点。

正式 Markdown 和 Word 至少依次包含：标题与研究截止日、资料边界、核心投资观点、公司身份与范围、业务模式、经营驱动与单位经济性、行业背景与动态竞争、财务质量、历史表现与未来预期、治理与资本结构、估值与可比对象、最强反方与观点反转条件、催化剂与风险、待核验问题、下一步行动、来源台账与限制。适用的上市/非上市分支内容继续以 `SKILL.md` 和研究 references 为准。

默认不生成独立目录页；使用真实 Word Heading 1–3 和导航窗格。用户明确要求目录时，只能插入 `TOC \o "1-3" \h \z \u` 原生字段，设置 dirty begin 和唯一 `updateFields=true`，由 Word 打开时自动更新标题与页码；不得生成静态目录或人工数页码。

## 三、页面和字体

- A4 纵向，四边页边距 2.54 厘米，页脚距底边 1.27 厘米。
- 中文统一楷体，英文、数字和英文标点使用 Times New Roman，并分别写入 East Asia 与 Latin 字体槽。
- 标题、正文、三级标题、表题、来源和页脚的精确字号、颜色、间距以 `docx-profile.yaml` 为准。
- 连续正文两端对齐、首行缩进 2 个中文字符、1.5 倍行距，段前段后各 6 磅。
- 使用真实 Word 标题样式和真实 PAGE 字段；不得用手工加粗段落或手工页码冒充。

### 重点判断强调

- 冻结 Markdown 中正文 `**重点判断**` 必须解析为独立 Word run，并应用 `CompanyResearchKeyJudgment` 字符样式：沿用正文字体和字号，黑色、加粗。
- DOCX 不得出现字面 `**`；强调文字必须与 Markdown 完全一致，不得在转换时丢字、改写、扩展到整段或吞并相邻证据和限定条件。
- 每段最多一处重点判断；结论框继续使用 `CompanyResearchConclusionCallout`，不重复套用重点判断字符样式。
- 重点判断不用彩色、高亮、下划线、全大写或放大字号替代。结构检查必须扫描所有重点判断，确认每处为黑色加粗字符样式、文字范围准确且没有整段套用。

## 四、表格、图示和来源

- 决策关键章节结论框使用独立的 `CompanyResearchConclusionCallout` 段落样式，不使用普通引用缩进或大色块；结论框必须同后续首段保持在同页，并显式保留“增强/削弱/限制核心投资观点”。
- 每张表最多 6 列；宽矩阵拆为多张主题明确的表，不缩小到不可读字号，不把可编辑表格转为截图。
- 表头跨页重复，行可自动增高但不得精确固定高度；表格行不得被粗暴跨页拆开。
- 表头和全部单元格垂直居中。短字段、日期、金额、百分比和状态居中，长描述左对齐，同一列保持一致。
- 表题必须紧邻表格；表内来源或表后来源说明能回查到冻结 Markdown 的 `source_id` 和人类可读材料信息。
- 每张图使用冻结 Markdown 中的本地 PNG/JPEG 原文件嵌入，不得只保留外链、路径文本、缩略图链接或待生成占位符。图片 media part 与冻结资产哈希一致，关系和内容类型完整；宽高比例保持原值，宽度属性默认不超过 158.75mm。
- Markdown 图片引用必须相对于冻结 Markdown 文件所在目录只解析一次：`resolved = frozen_markdown.parent / referenced_path`。引用已经以 `figures/` 开头时，不得再额外拼接 `figures/`，也不得根据输出目录猜测资产位置。创建 builder 和首次运行之前，先枚举全部本地图片引用，逐一确认解析结果存在、是普通文件且后缀为 PNG/JPEG，并冻结路径与 SHA-256；任一项失败时停在内容/资产准备阶段，不得先运行 builder 再修图片路径。
- 图题使用 `CompanyResearchFigureCaption`，紧邻图示；来源/说明使用 `CompanyResearchFigureSource`。图、图题和来源尽量保持同页，正文必须解释该图改变了什么判断。
- 数据图表、时间轴、矩阵和带事实标签的流程图只能使用冻结 Markdown 与已核验数据；默认不调用生成式图片能力。只有用户明确要求说明性视觉时，生成式图片才可作为不含数字、比例、排名、客户标识、证据结论或预测的补充，并必须显式标注“说明性图示，不作为事实证据”。
- 生成式图片不是 Word 交付前置条件，缺少此类图片不得阻断报告。用户明确要求并实际生成时，必须在内容冻结前使用返回的本地路径；不能读取或复核图片内容的模型不得把自身生成结果宣称为已完成图示内容审阅。正文图示资产门禁继续保护图示数量、路径、哈希和嵌入结果，但不产生 DOCX 页面 QA 证据。
- 不得把宿主 citation token、内部工作路径、claim ledger 字段或 QA 标记泄漏到最终 Word。

## 五、生成和验收

1. 将已批准的冻结 Markdown、本文件和 `assets/docx-profile.yaml` 交给已完整加载的 `documents` Skill。
2. 沿 `documents` 的结构安全快速路径创建唯一 builder 并生成 DOCX；不得在首写前探测默认模板、样式、编号或锁文件，也不得创建试验文档。首次运行后必须复用该 builder，只能先读取现有代码再用 `apply_patch` 做最小增量修改；不得全文件重写或创建 `builder_v2.py`、`fix_*.py`、任务专属 `audit_*.py`。
3. 对最终 DOCX 运行 `documents` 的 `scripts/validate_docx.py` 并保存完整 JSON 回执，要求 `status: ok`。warning 和目录页码不阻断交付，也不得触发 DOCX 修改。
4. 对照冻结 Markdown 检查可见内容等价、citation、章节、结论框、段落、列表、表格数量与行列结构、本地图示 media part 数量与冻结哈希、图题/来源和 `**...**` 字符样式；同时拒绝额外正文、未批准的页眉页脚内容，以及隐藏、微小或移出版面的文字。
5. 将最终 DOCX 路径、SHA-256、内容批准 SHA-256 和 `documents_validation` 写入 artifact QA，再运行公司研究 workflow 的 `finalize --format docx`。调用方布尔值、页面栅格证据或手填页数不构成 DOCX 通过证据。

Artifact QA 的 `documents_validation.source_sha256` 必须等于最终 DOCX SHA-256；`outputs.validate` 必须引用 validate JSON 输出，并记录路径、文件 SHA-256 和同一 `source_sha256`。若实际运行了 issues 或 outline，可选的 `outputs.issues`、`outputs.outline` 也必须绑定同一最终文件。所有已提供的 JSON 都必须声明 `schema_version=1`、对应 `kind`、`status=passed` 和最终 DOCX SHA-256；不要求 issues 为空，也不要求 outline 提供 `page_count`。

运行 `finalize --format docx` 时只需用 `--documents-python` 显式传入 workspace dependency loader 返回的 managed Documents Python 绝对路径，不得回退到 PATH 或系统 Python。Workflow 通过随本 Skill 打包的结构 validator 使用禁用 DTD、外部实体和网络访问的 lxml 解析必需 OPC XML，并严格核对冻结 Markdown 与 DOCX 可见文本。validator 输出 schema 固定为 `company-research.artifact-structural-validation.v1`，其 DOCX/master 路径、SHA-256 和 `content_equivalent=true` 必须与当前运行一致。运行时缺失、子进程异常、内容不等价、ZIP/关系/内容类型/XML 不合规或结构回执过期时一律 fail closed。

只有 workflow 返回 `artifact_approved`，批准回执含 `structural_validation`，且最终 DOCX 与最后一次 QA 的哈希一致，才能提供正式文件链接。默认 DOCX finalizer 只消费结构回执，不消费页面栅格证据。HTML/PDF 的浏览器、打印和页面视觉 QA 合同不受本节变更影响。

`documents` 不可用、生成失败、验证未完成或 Word 后续被修改时，只保留已批准 Markdown 和准确阻塞状态，不把中间 DOCX 称为正式交付。只有用户明确要求 Word 页面预览时，才可额外执行一次不阻塞交付的诊断性预览；不得据此启动编辑—预览循环。
