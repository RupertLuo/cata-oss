---
name: meeting-minute
description: >-
  Turn a complete meeting transcript into faithful, structured minutes while
  preserving substantive facts, reasoning, conditions, disagreements,
  decisions, risks, and follow-up actions. Use when the primary input is a
  transcript or recording-derived text; do not use for pre-meeting preparation
  or new analysis.
  中文触发词：会议纪要、会议记录。
---

# 会议纪要

## 目标与边界

从完整逐字稿出发，按本次运行所需版本生成会议纪要：

```text
原始逐字稿 → 可信逐字稿 → 详细版 → 精简版 → 脱敏版 → Word
新建且仅选精简版：原始逐字稿 → 可信逐字稿 → 精简版 → Word
```

详细版追求“完整但好读”，不是摘要。删除的是确认无关的语言噪声，不是问题、理由、条件、范围、假设、候选方案、例子、类比、分歧、相互回应、观点变化、未决事项或有内容的旁支讨论。已经知道最终结论，不能成为删除此前探索过程的理由。

必须遵守以下边界：

- 全文规整不得提前删除实质内容。
- 网络搜索只用于确认逐字稿中不清楚文字的正确写法，不验证会议事实，也不增加外部背景。
- 从可信逐字稿到详细版在生成冻结正文时按议题形成连贯叙述并保全全部独立意思，不进行第二次摘要。
- 默认保持会议原始讨论顺序；章节整理只移动已经冻结的完整自然段。
- 特殊格式和文末表格只帮助阅读，不能替代正文。
- 最终纪要默认不显示说话人和时间戳；无法确认主体时保留观点差异，不猜测身份。
- 能够确认实际会议日期时才把日期置于会议主题之前；不能确认时不补造。
- 中间产物只进入本次 `RUN`；最终目录只存放用户选择交付的 Word。
- 最终不交付逐字稿、核查记录、Markdown 草稿或其他内部产物。

本 Skill 不执行音视频转写。主要输入必须是可读取的逐字稿文本、字幕文本，或能够由当前环境文档能力完整提取文字的 Word/PDF。背景材料只能帮助理解语境和确认文字写法，不能成为会议内容。

## 输出版本

默认只交付详细版。“简要版”是用户表达，“精简版”是输出名称。用户可以选择详细版、精简版、脱敏版中的任意组合。

新运行的内部生成关系由所选版本决定：

```text
可信逐字稿 → 详细版 → 精简版 → 脱敏版
仅选精简版：可信逐字稿 → 精简版
```

- 新建运行仅选择精简版时，`required_internal_outputs` 为 `["brief"]`，直接从通过验证的可信逐字稿生成精简版，不生产或复核详细版。
- 选择详细版和精简版组合时，内部先生成并验证详细版，再生成精简版。
- 选择脱敏版时，内部先生成并验证详细版和精简版。
- 脱敏版只从通过验证的精简版生成。
- 内部前置版本不等于用户选择的交付物。
- 最终只交付用户选择且验证通过的 Word。

Runner 先理解用户要求，再把它转换为 `detailed`、`brief`、`redacted` 的 canonical 组合传给 `--outputs`。未说明版本时省略 `--outputs`，默认 `detailed`；`--outputs` 只接收 canonical 值。

## 运行职责与独立复核

在一个用户 thread 内完成生成、修复和交付。主 Agent / Runner 读取 `next_action`，生产当前稿件并调用确定性内核推进流程；需要时可以委派内容处理，不强制每阶段创建生产者。

`workflow.mjs` 是运行状态的单写者，管理必要路径、阶段顺序、当前检查进度、待解决问题与安全清理。主 Agent 是稿件和状态的唯一写者；临时独立复核子 Agent 只读材料并直接返回结果，不修改任何文件或状态。流程不依赖某个子 Agent 长期存活。

启动或继续任何独立复核前，主 Agent 必须完整读取 `references/review-workflow.md`，并按其中的共同契约、阶段席位、材料范围、Reviewer 生命周期、结果汇总和修复后复核要求执行。

受检稿的必要指纹由内核内部维护，用于拒绝稿件变化后沿用旧通过结论；Agent 无需抄写运行标识、尝试编号、规则哈希或文件 SHA，也不承担其包装校验。

## 资源

在 Codex Private 中，调用 `private_skills.materialize`，使用 `skills.list` 返回的本包精确标识；返回的 `root` 就是 `SKILL_ROOT`。普通文件系统安装从本 `SKILL.md` 所在目录解析 `SKILL_ROOT`。不从源码 checkout 猜测技能路径。

私有部署中，`SKILL.md` 正文由宿主提供给 Agent，可以不在 `SKILL_ROOT` 落盘；脚本从该目录读取运行附件。

在使用对应规则前完整阅读相关 reference：

- `scripts/workflow.mjs`：确定性内核和命令入口；具体参数以 `--help` 为准。
- `references/review-workflow.md`：统一的独立复核共同契约、阶段席位、材料范围、修复复核和返回要求。
- `references/transcript-and-content.md`：可信逐字稿、详细版、派生版本的内容契约。
- `references/research.md`：逐字稿文字的网络核查契约。
- `references/output-format.md`：用户可观察到的最终内容和 Word 结果契约。
- 当前 `documents` Skill：Word 生成与复核能力。

交付阶段完整读取并调用当前 `documents` Skill，把它作为文档能力边界；本 Skill 只提供内容稿和 `references/output-format.md` 的结果契约，不规定、复制或调用其内部实现。`references/output-format.md` 优先于通用设计预设。

所有命令和文件参数使用绝对路径。脚本只依赖 Node.js 标准库，不安装运行依赖。

Runner 只通过 `init`、`begin`、`prepare-source`、`stage-attempt`、`complete-review`、`block`、`resume`、`status`、`cleanup` 和 `abandon` 操作运行状态；具体参数先查 `workflow.mjs --help`。

稿件与上游内容路径来自当前 `next_action` 的 `artifact_paths` 和 `reference_paths`；原始输入使用返回的 `input_path`，规则附件按资源章节从 `SKILL_ROOT` 读取，不自行拼接业务稿件路径或提交路径清单。

## 初始化与自动推进

初始化本次运行：

```text
node /absolute/SKILL_ROOT/scripts/workflow.mjs init \
  --input /absolute/input/transcript \
  [--workspace-root /absolute/intermediate-root] \
  [--detailed-output-dir /absolute/detailed-directory] \
  [--brief-output-dir /absolute/brief-directory] \
  [--redacted-output-dir /absolute/redacted-directory] \
  [--outputs detailed,brief,redacted]
```

命令返回的 `workspace` 就是本次 `RUN`，同时返回 `input_path`、`selected_outputs`、`required_internal_outputs` 和 `next_action`。所选版本未指定输出目录时，使用原始逐字稿所在目录；明确指定的目录不存在时创建；未选择版本的目录参数忽略。初始化检查必需规则附件存在，不要求宿主注入的 `SKILL.md` 落盘。

新运行使用 manifest schema v6，保存逐份派生进度和当前有效复核。v2–v5 运行不得继续或自动迁移，旧结果缺少当前复核的隔离信息；只能通过显式 `abandon --workspace RUN` 在归属和路径校验通过后安全删除，再重新 `init`。

既有 v6 运行保留已存的 `required_internal_outputs`；即使只选择精简版，已要求详细版的旧运行也继续原有详细版链路，不重写 manifest 或自动迁移。始终以当前 `next_action` 和 `reference_paths` 判断所需生产与复核，不仅凭 `selected_outputs` 跳过已有步骤。

每次命令返回后直接按其中的 `next_action` 继续；只有中断后或下一步未知时调用 `status`。生产和修复使用 `artifact_paths` 中的固定绝对路径；独立复核同时读取 `reference_paths` 中的上游依据及适用规则。返回不要求携带哈希、尝试历史或回执路径。

自动推进直到 `done`、`wait` 或外部阻断。运行中不设置人工阶段放行，用户改变需求时停止自动推进并重新判断范围。

## 生成、检查与修复

每个有产物的阶段遵循同一顺序：

1. `begin`：内核开始合法的下一阶段。
2. `produce` / `repair`：主 Agent 生成当前稿件，或根据当前具体问题修复，写入 `artifact_paths` 的同一组固定路径。
3. `stage-attempt --workspace RUN`：内核收集当前稿件并执行机械检查。失败时按返回的问题修复；通过后保持受检稿不变。
4. 完整读取 `references/review-workflow.md`，按当前阶段同时启动全部适用席位；各席按其中的必读、按需和返回要求工作，不生成或修复任何回执。
5. 等待所有席位，合并全部有依据的阻断问题。主 Agent 保存本次返回的 `next_action.complete_review_command` 参数数组，在该数组末尾追加实际的 `--result passed|failed` 及未通过时的 `--findings TEXT`，交给 `executeCommand`；CLI 则把同一数组传给 `workflow.mjs`。内核核对这是当前有效复核、稿件未变且顺序合法；未通过回到修复，通过后按返回动作继续。`derived` 中精简版通过后可能继续本阶段的脱敏生产，所需派生版本全部通过才完成阶段。命令由脚本生成，主 Agent 不提取、重建或抄写其中的内部参数，不创建结果文件；旧任务的结论只对应它原来的命令，禁止换成新命令提交。

每次修复后重新执行机械检查并按统一复核工作流取得所有适用席位的新结论。稿件使用稳定路径，不保留每次失败稿或复核历史。不得手工编辑 manifest。

### 中断与改稿恢复

中断后调用 `resume --workspace RUN`：内核保留现有稿件和有效前置进度，将未完成复核作废；主 Agent 完整读取返回的当前稿件、依据和问题后继续。原文读取或生成中断时不假定已读完整、不以文件存在当作完成；重读所需原文并补齐当前稿，再机械检查和独立复核。已记录的失败问题继续修复。

恢复未完成复核时不等待旧任务返回或恢复其记忆，按统一复核工作流启动新席位任务；修复后复核同样按 `references/review-workflow.md` 执行。始终使用新返回的结果提交命令；迟到的旧结论不推进流程，也不覆盖新结论。主 Agent 串行调用状态命令；只有当前有效复核结束或被作废后才改稿，复核子 Agent 始终只读。

计划修改已通过稿件时，先执行 `resume --workspace RUN --phase PHASE` 撤销该阶段及全部下游进度，再修改。若稿件已经变化，`status`/推进会阻止沿用旧结论，`resume` 自动回到最早失效阶段；显式指定较晚阶段也不能跳过更早失效处。派生阶段的已通过稿修改后重新取得精简版席位结论，再检查脱敏版；单纯中断脱敏复核且精简版未变时保留精简通过进度。Word 修改后重新提交全部所选 Word，并按统一复核工作流确定两席的实际复查范围。

回退只撤销有效状态，不删除或自动重写原文、草稿、既有 Word 或其他文件。下游现有文件仅供重新生成或修复参考，重新对照当前已通过上游并完整检查后才恢复交付资格。文字基准或连续单元损坏时回到 `prepare_source`，按原始输入重新准备并重建覆盖；恢复写来源文件时拒绝符号链接和硬链接。原始输入变化或不可读时停止推进，恢复原始输入后再 `resume`；确实换用新原文应另行 `init`，不能混入旧运行。

`blocked` 只表示输入不可读、独立复核或文档能力不可用、输出无法安全写入等外部条件；使用 `block` 记录事实原因，条件恢复后用 `resume` 回到同一阶段。可修复的内容或格式问题继续修复，不属于 `blocked`；不设置统一重试上限。

`cleanup` 只允许在 `delivery` 完成且输入与受检稿仍有效时删除确认归属本次运行的中间目录。未完成运行只能通过显式 `abandon` 删除；两者都必须通过内核的目录归属和 marker 检查，不得删除原始资料、最终 Word、输出目录、调用者目录或归属不明文件。v6 工作目录含未识别文件或目录时拒绝清理，先确认其归属并移出用户材料；提取文字使用返回的 `source_text` 路径，额外工具中间产物放在 RUN 外的临时目录。恢复和正常推进也核对 RUN、manifest 和 ownership marker。

## 四阶段契约

### 1. `transcript`

Runner 先按 `prepare_source` 调用确定性内核生成 `source-text.txt`、原文连续单元和空覆盖映射，再填写覆盖映射并生成 `trusted-transcript.md` 与轻量 `research-notes.md`。文本或字幕直接使用完整原文，内核自动检查输入与文字基准一致；Word/PDF 使用当前环境文档能力完整提取全部文字，并记录提取关系供独立复核者检查。

按 `S0001` 到末尾连续处理原文，完成全文规整、专名扫描和必要的文字核查。可信逐字稿是证据清理层：保持原始顺序、问答、可靠发言线索和不确定性，只处理机械噪声、标点分段及有依据的明显错误，不提前写成纪要。可信逐字稿按完整意思自然分段，从 `T0001` 连续编号；每个原文单元和可信段落双向有来源。完整内容规则见 `references/transcript-and-content.md`，网络核查规则见 `references/research.md`。

按 `references/review-workflow.md` 启动可信逐字稿的证据清理席。轻量核查记录保留实际纠正依据，不作为工作流回执。

### 2. `detailed`

`required_internal_outputs` 不含 `detailed` 时，本阶段由内核执行 no-op：不生产详细版或冻结、章节、删除记录，不启动详细版三席复核，直接按返回的 `next_action` 继续。以下规则只适用于要求详细版的运行。

主 Agent 只使用通过验证的可信逐字稿，按 `references/transcript-and-content.md` 在本阶段唯一一次把会议内容写成议题叙述，并直接生成带来源标记且不含章节标题的 `frozen-body.md`，其中来源编号保持原始顺序；再只通过增加标题或有限移动完整冻结段落生成 `sectioned-body.md`；最后移除内部编号和来源标记，生成 `detailed.md`，并保留章节稿的全部正文及其顺序。确认无关的整段噪声记录在 `removed-noise.md`。首次送审前同时完成适用的强调块和总结表。

内核检查可信编号去向、删除理由、冻结来源顺序、章节稿与冻结段落一致性、详细稿正文投影和内部标记泄漏。按 `references/review-workflow.md` 同时启动详细版完整性、准确性、强调块与总结表三席；各席按规定读取材料和完成互补检查，全部通过后才推进。

### 3. `derived`

主 Agent 只生产当前 `artifact_paths` 开放的派生稿，按顺序分别执行生成、机械检查、独立复核和结果提交：

- 生成 `brief.md` 时，若 `reference_paths` 提供 `detailed_draft`，只从该已验证详细版派生；否则从其中已验证的完整 `trusted_transcript` 直接精简。精简版单独提交检查，未通过时修复并重新送审，不生成脱敏稿。
- 精简版通过后，若需要脱敏版，内核才返回 `redacted.md` 的生产路径，并在 `reference_paths` 中提供已通过的 `brief.md`。主 Agent 从该精简版脱敏，不再次摘要；随后单独提交脱敏稿检查和独立复核。
- 每份派生稿首次送审前必须满足 `references/transcript-and-content.md` 中该版本的全部内容门槛。
- 每版总结表均以本版正文为依据。修复恢复原文支持的已知内容、关系和状态，不得把已知信息改成“未明确”来满足形式要求。

按 `references/review-workflow.md` 启动精简版派生保真席，或同时启动脱敏版语义与关系、识别风险两席。每个实际生成的版本都必须检查。只选择详细版时，本阶段由内核执行 no-op：不启动派生生产或复核，不创建派生稿，直接完成。

内核控制合法阶段及返回的生产动作，不能拦截任意进程写文件；主 Agent 必须遵守上述顺序。已通过精简稿发生变化时，旧结论和其下游脱敏稿失效，按中断与改稿恢复规则回退并重新送审。

### 4. `delivery`

全部必要内容稿通过后，主 Agent 完整读取当前 `documents` Skill 和 `references/output-format.md`，调用该文档能力一次生成用户选择的全部正式 Word。专用结果要求优先于通用文档工具偏好，本次用户的工具限制传入生产和复核任务。每个文件直接写入 `artifact_paths` 指定的最终路径；同名目标文件已存在时更新该文件，不创建带编号副本。脱敏版固定写入 `【会议纪要·脱敏版】会议纪要.docx`，Word 主标题固定为“会议纪要”。

主 Agent 只执行现有原生结构校验，并为每份 Word 查看一个代表页面以确认可以正常渲染；不重复完整内容转换、机械属性或全页渲染验收。不得创建临时内容等价、表格几何或分页检查脚本；出现具体校验错误时才做定点诊断，且额外工具的临时诊断文件放在 `RUN` 外。内核检查版本、文件范围、命名、路径和受检文件一致性；按 `references/review-workflow.md` 同时启动 Word 内容与属性、渲染与分页两席。Markdown 阶段不要求尚未制作的 Word 视觉元素。任何 Word 修改后必须重新 `stage-attempt`，再按修复后复核规则取得两席新结论。

实际页面查看不可用时，明确记录“视觉未验收”，按独立复核工作流使用 `block`，保留已生成 Word 及当前进度。结构、页数、尺寸或文本检查通过不能替代视觉验收，也不能在提交 `passed` 后用免责声明补充未验收范围；能力恢复后复用原稿重新送审。

生成脚本、渲染图片及其他临时辅助文件从创建时就放在 `RUN` 外的独立临时目录；`RUN` 内只写内核开放的稿件与状态产物，正式 Word 写入 `artifact_paths`。不要等交付后才因清理拒绝而搬移或删除未知文件。

## 失败与完成

可修复问题在当前阶段继续修复，不跳过阶段、不伪造稿件、不降低要求。局部文字无法可靠确认时保留原始表达并标记 `[存疑]`，继续处理其余内容。

以下情况使用 `block` 停止且不交付：

- 没有可读取的逐字稿，或输入损坏且无法完整提取；
- 原始材料大面积不可理解，无法形成可信逐字稿；
- 当前宿主无法调用临时独立复核子 Agent；
- 当前文档能力无法生成、复核或安全写入真实 Word；
- 当前图像查看能力无法实际查看本次复核所需的渲染页面，视觉验收未完成；
- 最终文件损坏。

不得用 Markdown、PDF 或改后缀文件替代 Word。

只有 `delivery` 完成后才交付用户选择的 Word 和简短说明，再由 `next_action` 触发安全清理。最终目录中的其他文件不属于本次交付范围。
