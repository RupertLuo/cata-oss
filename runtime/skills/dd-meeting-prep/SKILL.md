---
name: dd-meeting-prep
description: >-
  Prepare a prioritized diligence interview brief for management, experts,
  customers, or advisers using company materials, public evidence, industry
  context, and known risks. Include rationale, follow-ups, evidence gaps, and
  red-flag probes. Use before a diligence meeting; use meeting-minute after it.
  中文触发词：尽调问题。
---

<!-- Boundary: Standalone management-interview-prep Skill; owns workflow and delivery semantics, not the documents Skill, search, storage, or UI implementations. -->

# 尽调会议准备

<!-- delivery-profile-contract:start -->
## Word 交付职责（唯一流程）

**文档职责边界：业务 Skill 冻结内容和格式契约；`documents` Skill 独占 DOCX 的创建、修改和结构校验。**

1. 本 Skill 完成研究、专业判断、正文结构、来源表达和业务门禁，冻结为普通 Markdown；不得在本 Skill 内创建或修改 DOCX。
2. 在 Codex Private 中，如需读取本包附件，调用 `private_skills.materialize`，`package` 使用 `skills.list` 返回的本包精确标识；返回的 `root` 就是本包 `SKILL_ROOT`，无需选择脚本或推导父目录。文件系统安装则从当前 `SKILL.md` 所在目录解析。
3. Word 交付时完整加载 `documents` Skill；若它也是私有包，则单独物化该包并把返回的 `root` 直接作为 `DOCUMENTS_SKILL_ROOT`。
4. 将冻结 Markdown、`references/word_delivery_format.md` 和 `assets/docx-profile.yaml` 一并交给 `documents` 工作流。后二者是本业务场景的显式格式契约，优先于 `documents` 的通用设计预设；如两者不一致，先修正契约，不得自行择一。
5. 只能在 `documents` 工作流内创建或修改 DOCX；其结构回执必须绑定最终绝对路径和 SHA-256。随后运行本 Skill 的问题卡、来源、表格和格式专项检查。本包内旧版 Word 写入、套版或格式校验脚本均不是执行入口，不得调用。
6. `assets/documents-profile.json` 仅作为由 YAML 编译得到的兼容镜像保留，不是模型输入、执行入口或格式权威。`documents` 交付通过后，本 Skill 只记录最终文件、哈希和内容/证据门禁结果，不再写入 DOCX；任何修改都必须返回 `documents` 工作流。
<!-- delivery-profile-contract:end -->



## 语言规则

交付语言按以下优先级确定：用户明确指定 > 既有交付物或用户材料的主语言 > 用户 prompt 的主语言 > 中文。用户未指定且无法判定时默认中文。标题、正文、表格、图表、状态和说明保持同一主语言；法定名称、品牌名、证券代码、英文专业术语、缩写、Skill ID、文件名、API 和代码标识可保留原文。对应 delivery profile 对语言有更具体要求时，以 profile 为准。

## 目标与边界

把目标公司的实际业务情况、可追溯项目事实、行业共性议题、待核实假设和会议目标压缩为一份可执行的会前准备核心稿。已有材料不是启动前提；没有项目材料时，可基于用户提供的业务背景及经真实公开检索取得的公司和行业信息准备问题。行业共性只能用于形成待验证议题和追问框架；具体公司事实、行业数字和 benchmark 仍须可追溯。交付只包含会议目标、议程、原子问题卡、有限 benchmark、待核实事项和紧邻会后的补充动作；不得扩写为全量请求清单、正式尽调报告、会议纪要、法律意见、估值或投资建议。

专业判断留在本 Skill。只通过当前环境已提供的稳定证据、搜索和文件交付能力工作；本 Skill 不实现宿主 UI、存储、搜索或文件渲染基础设施，也不承诺任何外部能力一定成功。

## 输入合同

先冻结以下高影响字段：

- 项目、会议类型、日期/时间/时区、总时长；
- 对方参会人及角色、我方核心验证目标（最多 3 个）；
- 目标公司的已知业务情况、可用材料（如有）、需要补充检索的公开信息、已知资料缺口、保密或不可归因限制；
- 交付语言，以及是否明确要求使用受支持的非默认格式。

不得猜测会改变提问对象、会议目标或合规边界的缺失项。时间允许时只追问最关键缺口；若用户要求立即出稿，则把未知项标为 `UNKNOWN`，按现有事实生成可审稿或明确降级结果。

用户未指定交付语言时，采用请求的主语言；状态标签、角色缩写和必要财务术语可保留英文，但正文不无故中英混用。

## 必读资源

| 资源 | 读取时机 |
| --- | --- |
| [来源、状态与失败处理](references/source-status-and-failure.md) | **每次运行必读。** 在使用项目事实、benchmark，或声称读取、搜索、写入或验证之前读取。 |
| [问题卡与会议设计](references/question-card-design.md) | **每次运行必读。** 在确定问题数量、时间分配、回答者和追问闭环之前读取。 |
| [Word 交付规范](references/word_delivery_format.md) | **默认正式交付必读。** 在组装普通 Markdown、生成和结构校验 Word 前完整读取。 |
| [职业护栏与相邻 Skill 边界](references/professional-safeguards-and-scope.md) | 出现口径冲突、匿名/受限来源、诱导要求、预设 finding、欺诈/法律定性或范围外交付时必读。 |

四份 reference 都由本文件直接导航；不要继续猜测未声明的下层资源。

## 工作流

1. **冻结会议 brief。** 确认会议类型、身份、时长、角色、目标和已知限制。把目标写成 3 个以内可被回答或证伪的命题。
2. **建立来源与行业背景台账。** 先登记用户提供的业务背景与材料；材料不足或未提供时，围绕目标公司的实际业务和所在行业，通过真实公开检索补充可核验背景。按来源 reference 逐项记录材料状态和成功/失败事件。题设正文、真实读取和公开检索是不同证据等级；没有成功事件就不升级状态。
3. **建立议题图。** 区分已证事实、数据缺口、未解冲突、待验证假设、访谈观察和经有权人确认的 finding。对口径冲突先并列再提问，不替人作严重性或法律定性。
4. **分配节奏与问题。** 按会议类型和时长选择主问题/必问数量，依照“暖场与定义 → 核心验证 → 风险深挖 → 收尾”排序。每个主问题使用完整原子 question card。
5. **筛选 benchmark。** 只保留已提供或经真实搜索、原页读取并可追溯的数字；逐项说明期间、样本、定义与可比限制。不可比时留空，不用常识补数。
6. **组装核心稿。** 会议 brief 中的项目、会议类型、日期、时区、时长和参会人只用于内部规划，不生成标题下方的可见元信息块；标题后直接进入第一个实质标题。正文输出 3 个以内目标、时间分配、问题卡、有限 benchmark/事实卡、待核实事项、会后补充动作和“还有什么我们没问到但应该问？”。对未读取、未检索、口径冲突或不可比的材料逐项说明。
7. **真实交付。** 默认生成并校验 `YYYYMMDD_<项目或公司>_管理层访谈提纲.docx`；用户明确要求 Markdown 时按交付配置覆盖默认格式。只有文件实际写入、最终 Word 的 MJS 报告为零确定性偏差、`documents` 结构回执与最终路径及 SHA-256 匹配后才提供真实链接；否则保留可安全展示的正文并准确说明文件未生成，不伪造文件名、链接或 Draft/Evidence 标识。

当 benchmark 涉及 A 股、港股或美股上市公司且 `tushare-financial-data` 已安装并可用时，可调用该 Skill 获取已注册范围内的证券身份、历史财务、指标和受支持的行情、估值或预测数据。所得数据只用于形成可追问的背景，不得写成私营标的事实；先核验证券代码并保留期间、币种、会计准则、数据时点和来源，公告或研报正文仍须实际取得并登记，未注册数据、新闻和评论走官方或公开来源。

## 完成门禁

提交前逐项复核：

- 会议身份、角色、时长、目标和问题数量一致；必问项有足够时间；
- 每张问题卡只有一个主要命题，且来源、目的、回答者、预期证据、追问触发器闭环；
- 所有项目事实和 benchmark 都绑定真实状态，口径限制可见；
- 冲突保持并列，中立问法不暗含答案，不泄露受限归因；
- 数据缺口和待验证假设未被升级为 confirmed red flag、欺诈或法律结论；
- 材料、benchmark、问题判断和文件状态与实际读取、检索和生成事件一致；
- 输出仍是会前准备，没有越界替代 `dd-checklist`、`due-diligence-report` 或 `meeting-minute`。
- 默认是否生成真实 DOCX，并在用户明确指定时才改为受支持的 Markdown？
- Word 是否未生成可见会议元信息块，中文全部使用楷体、英文和数字使用 Times New Roman，全部表格对象及单元格文字居中，且没有独立目录页？
- 最终 Word 的 MJS 格式报告是否为零确定性偏差，绝对路径和 SHA-256 是否与最后修改后的文件一致？
- `documents` 的 artifact-bound 结构回执、最终绝对路径和 SHA-256 是否一致？
