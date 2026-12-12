---
# Boundary: Standalone investment-agreement-review Skill; owns evidence-led issue spotting and delivery semantics, not document engines, storage, UI, model gateways, or hidden legal judgment in tools.
name: investment-agreement-review
description: >-
  Review investment, capital-increase, equity-transfer, shareholder, term-sheet,
  SAFE, convertible-note, supplemental, valuation-adjustment, repurchase, and
  related transaction documents. Produce an evidence-traceable independent
  report plus non-overwriting Word comments and only approved deterministic
  tracked edits. Do not present the output as formal legal advice.
  中文触发词：投资协议。
metadata:
  short-description: 证据化审阅投资协议并交付报告、批注与确定性修订
---

# 投资协议证据审阅

## 结果底线

优先级固定为：事实正确 ＞ 证据可复核 ＞ 原件安全 ＞ 专业覆盖 ＞ 交付体验 ＞ 速度。

- 任何 finding 先回到本轮原件和文件哈希，再进入报告、批注或修订。
- “未检索到”不等于“协议没有约定”。出现“没有、未约定、未提及、不存在、缺失”等结论时，必须检索可见正文、表格、页眉页脚、脚注/尾注、批注及未接受的插入/删除，并完成原词和同义词第二轮检索。
- 发现相关文字时禁止绝对缺失结论；改写为风险不足、冲突或“当前可检索范围内未定位到”，并说明相关命中。
- 原协议永不覆盖。正式派生文件使用新名称并记录原件 SHA-256。
- 工具只能清点、定位、验证和执行已经批准的 finding；不得在脚本中生成法律或商业判断。
- 不伪造审阅人、律师、机构、人工耗时或历史时间戳。Office 批注作者只能使用用户本轮明确提供的真实身份。
- 本 Skill 是 issue spotting 和交易文件核对，不构成正式法律意见。法律效力、监管、税务、会计、登记和重大计算结论必须由对应专业人士复核。

## 渐进读取

每次只先读取：

1. `references/content-trust-gate.md`：来源清点、否定结论和原始标记覆盖；
2. `references/finding-contract.md`：v1.3 唯一 finding schema。

执行实质审阅时再读取 `references/review-checklist.md`；进入协议批注/修订阶段时读取 `references/delivery-actions.md`；进入最终交付阶段时读取 `references/delivery-correspondence.md` 和 `references/word_delivery_format.md`。三个 `assets/*.yaml` 由确定性脚本消费，除非诊断配置本身，否则不要加载进模型上下文。

适用中国法或存在中国主体、境内资产/运营、外资、国资、反垄断、数据、税务、外汇、上市/公众公司连接时，再读取 `references/china-law-checklist.md`。纯境外法事项不得套用中国法结论。

清单只能帮助发现问题，不能充当原文证据或静态法律意见。引用可能变化的法律、监管或交易所规则时，只用本轮核验的官方一手来源，并记录发布机关、标题、URL、效力状态和核验日。

## Word 交付职责（唯一流程）

**文档职责边界：业务 Skill 冻结内容和格式契约；`documents` Skill 独占 DOCX 的创建、修改和结构校验。**

1. 本 Skill 完成研究、专业判断、正文结构、来源表达和业务门禁，冻结为普通 Markdown；不得在本 Skill 内创建或修改 DOCX。
2. 在 Codex Private 中，如需读取本包附件，调用 `private_skills.materialize`，`package` 使用 `skills.list` 返回的本包精确标识；返回的 `root` 就是本包 `SKILL_ROOT`，无需选择脚本或推导父目录。文件系统安装则从当前 `SKILL.md` 所在目录解析。如果已物化 root 因宿主生命周期不再存在，重新物化同一个精确包一次并原地替换 `SKILL_ROOT`，继续现有 RUN；不得搜索临时目录、重建台账或重新研究。
3. Word 交付时完整加载 `documents` Skill；若它也是私有包，则单独物化该包并把返回的 `root` 直接作为 `DOCUMENTS_SKILL_ROOT`。
4. 将冻结 Markdown、`references/word_delivery_format.md` 和 `assets/docx-profile.yaml` 一并交给 `documents` 工作流。后二者是本业务场景的显式格式契约，优先于 `documents` 的通用设计预设；如两者不一致，先修正契约，不得自行择一。
5. 只能在 `documents` 工作流内创建或修改 DOCX；其结构回执必须绑定最终绝对路径和 SHA-256。随后运行本 Skill 的 finding、条款对应、风险等级、来源和内容信任门禁。本包内旧版 Word 写入、套版或格式校验脚本均不是执行入口，不得调用。
6. `assets/documents-profile.json` 仅作为由 YAML 编译得到的兼容镜像保留，不是模型输入、执行入口或格式权威。`documents` 交付通过后，本 Skill 只记录最终文件、哈希和内容/证据门禁结果，不再写入 DOCX；任何修改都必须返回 `documents` 工作流。

## 强制工作流

### 1. 清点并冻结输入

对全部 DOCX 一次运行：

```text
node "<SKILL_ROOT>/scripts/inspect-source.mjs" --input "<FILE_A.docx>" --input "<FILE_B.docx>" --output "<PRIVATE_WORK>/source-inspection.json"
```

逐一阅读 `source-inspection.json`、`source-*.visible-text.txt`、`source-*.located-records.jsonl`，以及有内容的 deleted/comments 文本。finding 的定位和引文必须从 located records 原样取得，不能凭条款号或全文命中猜测段落位置。确认文件版本、签署/生效/控制状态、审阅视图、OCR 缺口、附件和嵌入对象。加密、损坏、扫描不可读或关键范围未覆盖时，只能说明阻塞范围，不得声称完整审阅。

### 2. 路由交易实质和审阅层次

文件标题不是路由依据。按实际内容多选投资、增资、股转、股东、补充、对赌/回购，并记录理由。分别完成：

- 交易结构：主体、标的、资金、控制权、交割、退出是否闭环；
- 文件体系：主协议、补充协议、章程、附件、批注、修订和文件优先级；
- 条款文字：定义、金额、比例、公式、期限、主体、编号和交叉引用。

锁定审阅角色、适用法、公司类型/注册地、交易阶段及外资、国资、基金、数据、反垄断、税务、外汇或行业许可因素。未指定角色时默认投资方视角并在报告首页披露。

### 3. 建立唯一 finding 台账

只建立一份 `finding-ledger.json`，结构遵循 `finding-contract.md`。P0/P1 的每个事实分量分别写短引文、定位和源文件哈希；跨文件冲突在两个文件的 finding 中双向引用；批注、修订、占位符和候选无效交叉引用逐条处置。

对回购、赎回、反稀释、清算优先、估值调整、违约金和赔偿上限，提取“触发条件—公式—例外—上限—付款时点—资金来源”。资料充分时至少复算一个情景；资料不足时列明变量并禁止代填。

运行：

```text
node "<SKILL_ROOT>/scripts/validate-finding-ledger.mjs" --inspection "<PRIVATE_WORK>/source-inspection.json" --ledger "<PRIVATE_WORK>/finding-ledger.json" --output "<PRIVATE_WORK>/finding-ledger-approval.json"
```

未通过不得生成正式交付。

### 4. 形成独立报告源并冻结 RUN

普通 Markdown 报告源至少包含：审阅范围与版本、总体判断、P0/P1、精确八列条款核对表、跨文件冲突、补充材料和人工复核。每个 finding 显示稳定 `finding_id`。任何否定性结论所在行加入 `〔NEG-finding_id〕`。

八列名称固定为：

| 条款类别（名称） | 协议对应位置 | 核心内容 | 风险等级 | 具体风险提示（说明） | 依据的法律法规（如有）或者原因 | 建议的动作 | 是否需要人为复核 |
| --- | --- | --- | --- | --- | --- | --- | --- |

冻结报告源时，同时记录其绝对路径和 SHA-256，并绑定本次 `source-inspection.json` 与 `finding-ledger.json`。报告源、来源清点或 finding 台账任一变化都必须重新冻结并刷新绑定；不得复用旧验证结果。

使用已物化的 `SKILL_ROOT/scripts/delivery-gate.mjs init --workspace "<PRIVATE_WORK>" --inspection "<PRIVATE_WORK>/source-inspection.json" --ledger "<PRIVATE_WORK>/finding-ledger.json" --review "<PRIVATE_WORK>/review.md"` 冻结三份业务输入。该 gate 只管理业务证据、哈希和对应关系，不创建或检查 Word 格式。

### 5. 生成报告与批准动作

使用已加载的标准 Documents 能力和 workspace dependency loader 提供的托管路径生成独立报告；不检查或绑定宿主产品版本号：

将冻结的 `review.md`、`references/word_delivery_format.md` 和 `assets/docx-profile.yaml` 交给 `documents` Skill，由它把独立审阅报告写入正式输出目录，并返回绑定最终路径与 SHA-256 的结构回执。格式通过不等于内容通过；finding、来源和对应关系门禁仍由本 Skill 独立完成。

目录的文档位置固定为封面之后、正文之前，禁止放在文末。首次组装顺序必须是“封面标题 → 封面副标题 → 原生 TOC 字段 → 首个正文标题 → 其余正文”。使用真实 `AgreementReviewHeading1/2/3` outline level、`TOC1/2/3` 样式、dirty begin 字段和唯一且 schema-ordered 的 `updateFields=true`；不得回填静态页码。缓存目录由 Word 打开时自动更新。

协议动作分流：

- `report_only`：重大结构、法律效力或无法可靠锚定的问题；
- `comment`：未知金额、比例、期限、主体、附件或谈判选择；
- `tracked_edit`：仅限证据已确认的文字错误/起草缺陷，精确目标只能命中一次；同时保留对应批注。

执行批准动作：

用户明确要求“仅报告”“只交付一个 Word”或“不交付外部附件”时，该要求覆盖默认双产物展示，但不绕过内部门禁：客户输出目录最终只保留独立审阅报告；协议派生件和 `agreement-delivery-manifest.json` 全部写入 `<PRIVATE_WORK>`，仅供 finding 对应与 delivery gate 使用，不向客户链接。此分支的 `<APPROVED_ACTION_OUTPUT>` 固定为 `<PRIVATE_WORK>/agreement-deliverables`；其他情形为 `<CUSTOMER_OUTPUT>`。收到这类明确要求后不得重新讨论交付范围，也不得因不外发派生件而跳过或弱化确定性校验。

```text
node "<SKILL_ROOT>/scripts/apply-approved-findings.mjs" --inspection "<PRIVATE_WORK>/source-inspection.json" --ledger "<PRIVATE_WORK>/finding-ledger.json" --output-dir "<APPROVED_ACTION_OUTPUT>" --author "用户本轮明确提供的真实身份" --initials "真实缩写" --manifest "<PRIVATE_WORK>/agreement-delivery-manifest.json" --python-bin "<MANAGED_PYTHON>" --python-packages "<MANAGED_PACKAGES>"
```

动作失败必须非零退出；`WORKING-DRAFT-FAILED` 不能作为正式交付。

### 6. 建立对应关系并正式完成

按 `delivery-correspondence.md` 在本次私有 RUN 工作区建立 `delivery-map.json`，每个已批准 finding 恰有一个报告表格落点；comment/tracked finding 还必须指向执行清单中的批注/修订。该文件和协议执行清单包含内部绝对路径，禁止放入客户输出目录或直接交付。

最终一次修改报告 DOCX 后，使用 `documents` 返回的当前文件哈希和结构回执，运行 finding 对应门禁并复核冻结输入与 `delivery-map.json`；这个阶段不得再修改 DOCX。只有内容、对应关系、结构和哈希门禁全部通过，才能称为正式交付。

运行 `SKILL_ROOT/scripts/delivery-gate.mjs finalize --workspace "<PRIVATE_WORK>" --delivery-map "<PRIVATE_WORK>/delivery-map.json" --output "<PRIVATE_WORK>/delivery-correspondence-approval.json"` 完成业务门禁；DOCX 结构验证完全由 `documents` Skill 负责。

失败后只修复明确问题；禁止 `--best-effort`、吞错、旧验证结果、人工改写 OOXML、模糊全文替换或从原件重建全文。DOCX 问题返回 `documents` 工作流，业务内容问题返回本 Skill 的冻结步骤。连续两次相同失败且没有受支持修复时停止该项并准确报告阻塞。

## 正式交付

默认提供：

1. 独立 Word 审阅报告；
2. 每份原协议的不覆盖批注/修订派生版；
3. 用户要求 finding 对照或执行清单时，只生成脱敏客户摘要：

```text
node "<SKILL_ROOT>/scripts/export-customer-summary.mjs" --delivery-map "<PRIVATE_WORK>/runs/investment-agreement-review-RUN/delivery-map.json" --output "<CUSTOMER_OUTPUT>/审阅对应摘要.json"
```

若用户明确要求仅报告/单一 Word，则按前述 report-only 分支交付，正式客户输出只有第 1 项；第 2 项及其 manifest 仅留在 `<PRIVATE_WORK>` 作为内部门禁材料。

内部运行状态、绝对路径、临时文件名和错误堆栈不得作为客户正文。

清洁版不默认生成。正式文件必须在用户指定目录；禁止写死作者机器路径。交付前只读核对目录/Heading 字段、表格矩阵、PAGE 字段、批注/修订结构、关系、对应关系和最终 SHA-256。任何修改都必须按 workflow 重新完成相关结构和业务门禁，不能在 complete 后静默改件。

## 失败边界

- 没有可读取原文：只能交付待补材料和审阅计划，不能冒充协议审阅。
- OCR、附件或版本控制状态不明：限定结论并要求人工复核；关键范围受阻时停止正式交付。
- 法源无法从官方原文核验：写“待核实现行规则”，不得编造条号或确定性效力结论。
- 托管 Documents Python 缺少 `lxml`，或 skill-local 严格 OOXML 执行器无法唯一锚定批注/修订：记录能力缺口并停止协议派生件，不得改用模糊全文替换或宿主私有接口。
- 标准 Documents Skill 无法返回绑定最终路径与 SHA-256 的结构回执：停止正式 Word 交付，不得把未验证文件标为 complete。
- 任一哈希、finding、报告、批注或修订映射不一致：保留工作稿和真实失败状态，不提供正式文件链接。
