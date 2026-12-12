---
name: catalyst-ppt-pro
description: >-
  Use only when the user explicitly invokes `$catalyst-ppt-pro`. Never select
  this skill based on task content, keywords, or inferred intent. When invoked,
  use this Skill exclusively for the PPTX workflow; do not also load huashu-design
  or another generic slide or design Skill unless the user
  explicitly names it.
---

<!-- Boundary: Standalone Catalyst PPT product Skill; owns the finance-presentation workflow, deliverables, reference routing, and quality stop rules. It must not own Workbench UI, App Server, Runtime, protocol, Core storage, registry, or release infrastructure. -->

# Catalyst PPT Pro

把用户请求与材料转化为可编辑、可核验、适合金融专业人士继续修改的原生 PPTX。对用户提供一个完整能力，不要求用户理解内部工作流或安装另一个 PPT Skill。

私有 Skill 执行时，首次需要运行资源就调用宿主 `private_skills.materialize`，`package` 使用 `skills.list` 返回的精确标识，并在本任务余下阶段逐字复用返回的绝对 `root` 作为 `<skill-dir>`。入口固定解析为 `<skill-dir>/scripts/render/catalyst_ppt_engine.py`，无需向物化接口选择脚本或推导父目录。不得根据 Skill 名称猜测 `codex-home/skills/...`，也不得遍历临时目录寻找旧物化副本。已有根目录失效时只能重新物化同一包。返回目录是只读的完整生产运行载荷；不得用 `touch`、复制、改写或补建文件来“修复”。载荷缺失时停止并原样报告错误。

## 输出底线

- 交付原生可编辑 PPTX；文字、图表和页面元素不得退化为整页位图。
- 关键事实、数字、单位、期间与来源可追溯；示意、推导和限制必须明确标识。
- 用户模板要求 `strict` 或 `brand-recompose` 时，保留原生 Theme/Master/Layout 继承，不得静默降级为平面仿制。
- 页面必须达到专业金融叙事、可见内容密度、版式多样性、字体、几何和导出稳定性门槛。版式家族、构图签名和几何相似度只生成多样性提示与视觉复核候选，不因计数阈值单独阻断；最终 PNG/contact sheet 中可见的重复组件骨架或整稿节奏问题仍可作为 Hard 视觉问题阻断。
- Hard 问题和陈旧证据继续阻断；实际导出转换差异只有在肉眼可见并破坏语义、可读性、边界或原生可编辑性时才是 Hard。轻微可见格式问题按 Soft 局部处理；用户不可见或渲染等价的 SVG/DrawingML 冗余按 Advisory 记录，不得触发页面 reopen、后缀级联或整稿重跑。

## PPT 专业 Skill 排他

- 本 Skill 被选择后，独占可编辑 PPTX 的研究收口、规划、设计、生成、检查与导出；不得读取、调用或叠加 `huashu-design`，也不得自动加载其他通用设计、HTML 幻灯片或 PPT 生成 Skill。
- 用户明确点名另一个 Skill 或明确要求 HTML 视觉方向探索时，才使用那个 Skill，并把它视为另一种交付路线；不得把其三方向、HTML、浏览器安装或确认门叠加到本 Skill 主链。
- 新建路线都不生成三套视觉方向、不要求代表样页确认。`full-create` 的 Storyboard 只确认逐页内容和逻辑，不再追加视觉方向确认。

## 启动方式

### 上传模板资产编译入口

当可见请求明确声明“用户 PPTX 模板资产编译”、输入为
`ppt-template-compile/source.pptx`、输出为 `ppt-template-compile/frame-pack` 时，这是 Core
发起的一次性上传编译，不是 `mode=create` 演示文稿任务。此入口优先于下方新建/修改路线：
不得建立 PPT 项目、不得进入九组偏好、Context、Storyboard、Executor 或 Closeout，也不得向用户提问。

1. 按本文件开头规则取得唯一 `<skill-dir>` 后，只运行一个原子确定性命令：

   ```bash
   python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" template-frame-compile auto ppt-template-compile/source.pptx --inventory ppt-template-compile/inventory -o ppt-template-compile/frame-pack
   ```

2. `auto` 只从 PPTX XML 建立轻量页索引：封面固定第 1 页、封底直接检查最后一页、目录只检查
   前 12 页，章节页和正文页分别取第一个满足确定性特征的页面；不逐页截图、不渲染，也不让模型
   读取 inventory 或选择页码。随后仅转换最终选中的最多五页并写出 Frame Pack。
3. 只有命令返回 `status=compiled` 且 `frame-pack/frame-pack.json` 存在才简短报告成功并结束。
   任何失败都原样报告并结束；不得生成替代模板、不得降级为 `style-only`、不得把原始 PPTX
   当作生成任务附件继续处理。Frame Pack 的结构、清洁边界和后续消费遵循
   [template-frame-compilation-contract.md](references/template-frame-compilation-contract.md)。

1. 先从宿主物化接口返回的 engine 绝对路径解析运行载荷根目录为 `<skill-dir>`；源码环境中它也可以是包含本 `SKILL.md` 的目录。该标记只是文档占位符，执行命令前必须替换为真实绝对路径；不得假设当前工作目录就是 Skill 目录，也不得改变用户项目的工作目录来迎合 Skill。私有运行载荷不承诺包含 `SKILL.md` 或 package manifest，不能把这两个宿主侧文件当作启动前提。
2. 先读取 Core 已确认的工作模式，不得再次要求用户选择路线：
   - `mode=create`，或可见请求未声明 `reviseExisting`：使用本文件的启动合同建立项目；不得在入口完整读取 [generation-main-chain.md](references/generation-main-chain.md)。项目建立后以 `workflow <project> drive` 返回的 `resource_policy.read_exactly` 作为当前阶段唯一参考清单，阶段变化后用新清单替换旧清单。
   - `mode=reviseExisting`，且可见请求给出线程内 `ppt-pro-inputs/source/*.pptx`：完整读取并执行 [revise-existing-deck-contract.md](references/revise-existing-deck-contract.md)。随后立即使用 `revision-workflow bootstrap` 的原子入口和 `revision-workflow drive` 返回的唯一动作；不得先跑独立 Doctor、help、全稿分析或完整新建主链。Manifest completion 只提交 `source_edits`、`insertions`、`visual_references` 三类语义，target/immutable、页码映射和 change ID 由代码派生。候选 SVG/PPTX 与最终合并 PPTX 必须沿用其克隆来源页的 Theme/有效字体合同；Receipt 重新检查最终受影响页并绑定最终渲染，不能以候选 preview 代替。第二轮反馈只用 `revision-workflow reopen`，且只能以已完成、Receipt 仍有效的 active output 为 base；integrity failed output 不得续作基线。
3. `mode=create` 时先按最终目标页数确定路线。用户给出范围或自适应时，由 Agent 基于请求选择最小充分的目标页数，不单独询问路线：1–4 页为 `direct-create`，5 页及以上为 `full-create`。`full-create` 的首次可操作回复必须展示九组建议并调用宿主 `request_user_input` 弹出确认 QA；在该回复前只读可见请求和附件清单，不运行命令、不创建项目、不解析附件正文或模板、不研究，也不加载 Executor/质量参考。
4. 所有确定性命令使用 `<skill-dir>` 下的脚本。`direct-create` 可立即运行；`full-create` 只在用户确认九组建议后运行。两条路线的第一个且唯一启动命令都是同一个原子入口：

   ```bash
   python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" project bootstrap-create <project-slug> --workflow-route direct-create|full-create --slides <count> --format ppt169 --dir <task-workdir> --speaker-notes disabled|requested
   ```

   该入口内部完成一次合格 Doctor；不得先调用独立 `--doctor`，不得调用 `project --help`、空参数 `project` 或其他命令猜测下一步。Doctor 必须运行与逐页审查相同的 OfficeCLI 真实截图冒烟，而不只检查 Python 包；Windows 截图按 `auto → native → html` 逐级尝试，非 Windows 使用 `auto → html`；每次尝试和原始错误进入确定性回执。只有全部配置模式失败时才把渲染能力判为不可用；在此之前不得报告浏览器不可用。只有入口返回 `core_ready=true` 且 `core_qualified=true` 才继续。可选依赖缺失只限制对应能力，不得降低核心 PPTX 输出标准。
5. 在用户可见任务目录建立项目和产物；不得直接写 Catalyst Core 数据库、内部 EvidenceFS 或产品仓库。

### 新建原子入口（两条路线共用）

`direct-create` 和 `full-create` 必须共用上面的 `bootstrap-create`；`--format ppt169` 只是无模板时的回退画布。当前任务已经声明 Frame Pack 时，入口和后续规划必须以该 Frame Pack 的原生 `slide_size` 为唯一画布权威，不得要求模板缩放到 1280×720，也不得因模板并非 16:9 而降级。差异只有 Full 在执行前等待九组建议确认，Direct 立即执行。入口内部完成单次合格 Doctor、项目初始化、`design_spec.md` / `spec_lock.md` 脚手架、`analysis/create_contract.json`、Context 语义合同、空的 `analysis/planning_semantic_input.json` 载荷面和 Intake 计时启动；任一步失败会清理本次新建的半成品项目。同一任务目录已经存在路线、页数和讲稿策略一致的项目时，入口直接返回该项目且不重跑 Doctor；不得换 slug 建 `v2`、`v3` 或 `recovery` 项目。正常循环从此只调用 `workflow <project> drive`：它自动执行白名单内、没有语义输入或视觉判断的编译、门禁、提交、渲染和 closeout 命令，只在下一个模型输入、用户审批或终态边界停止。Agent 只读取 `action.read_paths`；普通模型动作只编辑 `action.input_paths`，Planning 模型动作则把一个满足 `completion_schema` 的最小语义对象提交给 `completion_command`。完成后遵循命令返回动作或再次调用 `drive`，不得直接编辑 `analysis/planning_semantic_input.json` / `planning_contract.json`，也不得手工运行本可由 drive 执行的 `action.argv`。`action.boundary=model-input` 表示必须完成声明的 PPT 语义产物；`action.boundary=user-approval` 表示必须获得新的用户回合；`action.boundary=deterministic-command` 由 `drive` 执行。确定性命令失败时，controller 必须按唯一失败迁移处理：语义合同或质量 Hard 返回绑定 `failure_fingerprint` 的精确 `model-input` issues/最小页面修复；可重试机械失败只产生一次绑定原始输入指纹的 `recover-deterministic-command`，由 `drive` 自动执行；同一恢复再次失败、恢复前输入变化或恢复中断均转为 typed terminal blocker。Agent 不得手工重跑原始 argv、不得用 `advance` 触发重试，也不得用改写无关文件制造新输入。`work_items` 只声明研究/创作目标、精确路径和领域完成命令；宿主执行生命周期完全外置，不回填到 Skill action、state 或 receipt。已编译合同随即变为只读机器产物，模型不得再写。`advance` 只用于只读诊断，不作为正常循环。不得用 `get_goal`、`write_stdin`、文件轮询、sleep loop 或空命令假装等待。只读取 `resource_policy.read_exactly`、`project_inputs` 与当前 `action.read_paths`；不得自行扩读主链、Skill 或 validator。不得手写机器文件，不得拆回 `project init`、`scaffold-spec`、`scaffold-lock`、compile 或 timing 命令，也不得重新遍历 Skill、查找旧副本或物化脚本、调用任何 `--help` 或空参数命令猜参数，或执行 `echo`、`true`、`printf`、`date` 等不产生项目产物的探测命令。内部 validator 报错只按返回的最小字段修复；Direct 不读取完整 `intake-guidance-contract.md`，也不运行完整 Strategist 或 Storyboard。

所有 OfficeCLI、转换、渲染、导出、validator 和辅助外部进程统一由确定性 `process_control` 执行，分别使用 180/240/300/600/120/30 秒的类别 deadline；流式 heartbeat 也受同一总墙钟限制。超时时先 terminate，短等待后仍未退出才 kill，并在项目 `analysis/process-timeouts/`（或当前独立工具输出旁的 `.process-timeouts/`）写 `catalyst.ppt-process-timeout.v1` receipt。timeout 进入既有一次 fingerprint-bound mechanical recovery，不得无限延长或重启整单；较长 deadline 只保护大文件与真实导出，不得用过短统一 timeout 换取表面速度。

### 本地材料转换支持

- PPTX 的创建、编辑和导出依赖 `--doctor` 报告中的核心依赖。
- PDF、Word/HTML/EPUB/Notebook、Excel 和既有 PPT/PPTX 的材料读取按**输入后缀逐项预检**；只有对应模块或系统工具存在时才调用转换后端。
- Workbench 注入 `ppt-pro-inputs/references/` 的 HTML/HTM 和 ZIP 都是任务上下文：HTML/HTM 沿用现有材料转换；ZIP 保留为上下文容器，只在任务需要时查看文件清单并读取相关成员，不得自动执行归档内容、递归展开嵌套压缩包或把未读取内容当作项目事实。
- 缺少可选依赖时，必须准确报告受影响的格式并停止该输入；不得自动安装包，也不得把其他格式成功误报成该格式可用。
- HTML 中的远程图片默认不下载。只有用户明确授权，并显式传入 `--allow-remote-images` 时才允许尝试；即使获准，仍必须拒绝私网/本机地址、凭据 URL、重定向、非图片响应和超限响应。

## 场景路由

| 用户目标 | 必须采用的路线 |
| --- | --- |
| 从请求、附件或研究材料新建 1–4 页 PPTX | `workflow_route=direct-create`：Intake → Context → 内部页纲/规格 → Executor → Closeout，不等待九偏好或 Storyboard |
| 从请求、附件或研究材料新建 5 页及以上 PPTX | `workflow_route=full-create`：保留 Intake → Context → Strategist → Storyboard 确认 → Executor → Closeout |
| 重做、重组或扩写既有 PPTX | 按最终页数选择 `direct-create` 或 `full-create`；原稿仍须提取结构与事实 |
| 智能设计 | 不安装任何固定模板；`白底`/`深底` 是明确的设计表面约束，`自动选择底色` 由 Agent 根据受众、场景和内容决定，并写入设计规格；不得恢复或暗用已移除的官方模板 |
| 新建时使用上传或 Workbench 已选模板 | Create 编译器根据 task manifest 固定为 `brand-recompose`；只安装 Core 已编译并验证的 Frame Pack，保留其派生 Master/Layout，在内容区重组，不让模型选择 `strict` |
| 使用 Workbench 已选模板 | 只消费 Core 物化到任务目录的 template ID / source-hash / compiler-version 绑定 Frame Pack；Skill 不读取原 PPTX、不冷编译、不读写用户级 Registry |
| 把已完成的可编辑 PPT 迁入另一模板 | 执行模板适配路线，显式区分旧品牌层、内容层和目标 Layout |
| 原生模板无法可靠继承 | 返回 `user-approval` 边界并披露绑定的失败原因；只有新的用户回合明确同意后，才由 `complete-template-style-fallback` 原子重绑 Intake、Spec、门禁与 Create receipt，继续同一项目的 `style-only` 平面路线；不得自动切换或手改规格 |
| Core 已确认为 `reviseExisting`，只修改或新增少量页面 | 执行局部修改合同；`revision-workflow` 只缓存目标、相邻、依赖与克隆源页，持久化受影响页候选并确定性写回；只 QA 受影响页，语义完整性检查未修改页和全包，再自动签发 deck-level Receipt |
| 只做质量检查 | 检查最终可见效果、结构、字体、几何、数字、来源和编辑性；未经完整生成链证明，不把结果标为本 Skill 的完整生成产物 |

## 固定主链（仅 `mode=create`）

### 1. Intake、路线与前置偏好

- 读取原始请求和附件，盘点内容材料、模板、品牌资产与历史参考。
- 在 `presentation_spec.json` 显式写入 `workflow_route`：1–4 页为 `direct-create`，5 页及以上为 `full-create`；写入 `speaker_notes=disabled|requested`，默认 `disabled`。
- `direct-create` 由 Agent 根据用户请求和材料内部填写九组规格，并把 `deck_plan.json` 作为最小页面 brief；不展示、不等待确认，也不运行完整 Strategist；`full-create` 按 [intake-guidance-contract.md](references/intake-guidance-contract.md) 形成建议并一次性确认九组偏好。
- `direct-create` 的内部九组规格只服务当前 1–4 页，不得扩展成完整报告、完整 Strategist 或用户确认；其输入使用 `preference-confirmation-contract.md` 的确定性字段，不加载完整 Intake 建议文档。
- `full-create` 的建议确认发生在任何命令、项目初始化、附件正文解析、模板深析或外部研究之前；确认后再建立 Intake 产物并运行 `intake_guidance_gate.py` 与 `preference_contract_gate.py`。门禁结构修复不得变成第二次用户确认。

### 2. Context 与证据

- 按 [context-orchestration.md](references/context-orchestration.md) 审计材料能否支撑目标，并在直接转换、1–4 页限页公开研究、专业研究三条 Context 路线中确定性选择。
- `direct-create` 的限页研究只围绕当前页面任务补足必要事实，不先完成整份公司、行业、竞争或产业链报告；只建立当前 Agent 执行的单一研究 work item，页数不决定研究量。普通市场规模、趋势、驱动和风险都留在 bounded 路线，不得仅因 `market_size` 单独调用专业研究 Skill。每个 canonical critical 问题已有可追溯事实、completion criteria 已被实质回答且没有未解决 critical 冲突时立即收口；来源、事实、操作和时间均只是安全上限，不是需要凑满的目标。Supporting 问题允许明示 limitation；只有一个仍无证据的 critical 问题可延长一次、最多 2 分钟。财务、治理、估值、交易和监管案例等已注册专业问题仍走对应研究 Skill；Context 不自动加载企业工商查询、投资协议审阅或完整尽调报告 Skill。缺口若只有用户私有材料、授权或专业法律/尽调判断才能解决，按既有规则阻断并补问，不以其他 Skill 冒充。若唯一 critical 延长后仍证明必须使用多来源测算、口径重构或专业研究方法，才可把该未回答问题改为 `market_research_methodology` 后重新路由，并保留已通过的问题与证据。
- 普通公司概况优先使用公司官网、监管披露和年报。Tushare 或其他结构化数据 Skill 仅在用户明确要求结构化序列、或官方披露无法满足页面核心数字时调用；服务失败一次即回退到公开权威来源，不重试等待。
- “资料不足、需要公开研究”属于确认后的后台补足项，不形成新的阻断式确认；只有缺少用户私有资料、授权或合规决定且无法合理推断时才补问。
- `research-build` 按实际互斥专业任务数生成 1–3 个研究 work item：一个 `work_mode=main`，其余至多两个为 `work_mode=delegated`；不得为凑并发拆分同一专业任务。预算按 canonical research question 数量分档，不按页数分档；所有 critical 问题已有可追溯事实、completion criteria 已被实质回答且没有未解决 critical 冲突时立即收口，来源、事实、操作和时间均只是安全上限。主 Agent 必须先对每个 delegated item 调用宿主原生 `spawn_agent`，再立即完成 main work item 的三件输出，不能先等待；main 不得写 delegated 输出。main 完成后必须对已启动 worker 调用宿主原生 `wait_agent`，收到 completed 后才再次 `drive`；不得 shell/file polling、提前重复 `drive` 或重复 spawn 同一 dispatch。容量占满时遵循宿主原生等待/容量机制，不能静默改由当前 Agent 串行完成。只有 `spawn_agent` 明确返回 unsupported 或 permission denied 后，当前 Agent 才可接管原 item。所有研究执行者只交付来源台账、事实候选、冲突/缺口和简短的分派问题结论；不得各自撰写完整报告、Storyboard、最终 `facts.json`、evidence map 或证据等级。每个 CTX 任务必须在 dispatch 指定根目录写且只以三件必需产物闭合：`research.md`、`facts.json`、`sources.json`；预算耗尽不是失败，supporting 问题允许在 `research.md` 明示缺口后带已有证据完成，critical 问题在唯一延长后仍无证据才阻断。`compile-context-receipts` 缺 critical 证据时只返回同一 dispatch 中精确的 question ID，禁止扩展研究范围或重启整波；通过后确定性去重成员来源与事实并生成 `member_normalized.json`，模型只处理冲突、专业结论和 Context 语义。work item 缺产物时 controller 只返回精确缺失路径，仍按原 `work_mode` 重新进入同一 item，不重启整单，也不记录宿主调度状态。
- `context_package_gate.py` 未通过时不得进入 Strategist。Context 通过只证明事实闭环，不证明目标页数和逐页内容已经充分。

### 3. Strategist 与逐页内容确认

- Strategist 形成沟通目标、受众变化、章节节奏、逐页故事线、证据/图表计划和设计方向，写入规定的规划产物；在页纲定稿前去 AI 味，删除装饰性抽象表述，改成公司、业务、数字、动作和结论。
- 两条路线都保留 `deck_plan.json`、`design_spec.md`、`spec_lock.md` 和必要 Strategist 决策，但不生成三套视觉方向、不要求代表样页确认。`direct-create` 不展示或等待 Storyboard 批准。
- `full-create` 继续执行以下 Storyboard 展示与批准步骤。
- 按 [deck-storyboard-contract.md](references/deck-storyboard-contract.md) 生成面向用户的 `deck_storyboard.md`。每页必须写明页面任务、核心观点、证据与图表、本页结论和请确认事项。
- 展示前由同一次 Planning compiler 先运行 Storyboard 草案门禁和 `scale_readiness_gate.py --storyboard-draft-only`；事实数量/密度、证据映射、重复事实、source binding 或 Planning fingerprint 任一失败时，第一次就返回完整诊断，禁止把未通过门禁的 Storyboard 展示给用户。两项均通过后把**完整 Markdown 正文直接作为当前对话消息展示**；不得只给摘要、路径或下载链接。
- 用户提出修改时同步更新 Storyboard、页纲和受影响的 Strategist 语义输入。Storyboard 展示后必须等待一个新的用户回合；展示前的九偏好确认不得复用。只有这个新回复明确批准当前版本，且 Agent 仅把回复正文与展示/回复时间提交给 action 的 `completion_command=complete-storyboard-approval` 后，代码才生成 schema、页码、hash、approval fingerprint 和批准报告并进入 Executor；不得手写批准 JSON。
- 用户批准绑定的是对话中展示的完整 Storyboard 及其可见页码、标题和核心观点；这些可见语义发生变化时旧批准立即失效并必须重新展示确认。仅证据 key、来源绑定、内部 Fact ID、研究收口状态或其他不改变 Storyboard 可见语义的机器字段变化，不得要求用户重复批准；应重新运行对应事实、证据、Strategist 新鲜度和 Storyboard 报告门禁，使机器证据追上当前状态后继续。

### 4. 模板、设计与生成前门禁

- 模板、品牌和质量参考各自只拥有合同规定的层级；不得用低信息模板压低当前内容丰富度。配色优先级统一为“用户指定或所选模板 > 可核验官方品牌 > 必要语义 > 深蓝投行默认”；没有上位依据时以白/冷灰、深蓝/炭黑和辅助蓝为主，不把绿、黄、橙、红当作自由装饰色，品牌与风险/预警/涨跌等真实语义例外仍可克制使用。
- 每页先确定唯一逻辑线和核心结论，再选择因果、比较、递进、转化、桥接或闭环等版式家族；不得把文字框排列整齐当作完成设计。
- 执行 `scale_readiness_gate.py`，验证逐页内容表面、证据密度、页数预算、Strategist 决策、Storyboard 批准和模板真实性。
- 页数不会触发额外视觉确认；用户确认 Storyboard 后直接进入 P01，再按页面 candidate 合同扩展。
- 所有图片、图标、公式和图表数据在 Executor 前进入可用或明确不适用状态。

### 5. Executor 严格逐页创作

- P01 由主 Agent 创作。`direct-create` 且总页数不超过 2 页时，主 Agent 直接依次完成 P01/P02，共享同一事实包和设计规范，不创建页面 candidate 链；只有某页首版未通过 Hard 门禁、且主 Agent 的一次局部修复仍不能关闭时，才产生该页的精确修复工作项。3 页及以上由 `workflow <project> drive` 准备 `work_mode=delegated` candidate work items；主 Agent 对每项调用宿主原生 `spawn_agent`，每次成功后执行该项 `start_argv`。全部已启动项标记为 `in-flight` 后立即再次 `drive` 并制作 P01，不等待候选完成；P01 后用 `wait_agent` 接收完成通知，每完成一个 candidate 就再次 `drive`，让可接入页尽早进入正式串行签收而不等待整波。已启动 worker 失败或取消时，必须先执行原项 `resume_argv --reason <具体原因>` 才能重派，禁止重复 spawn 同一 `in-flight` candidate。容量占满只能使用宿主原生等待/容量机制；只有 `spawn_agent` 明确返回 unsupported 或 permission denied 后，当前 Agent 才可执行 `start_argv` 并接管原 item。不得 shell/file polling。Skill 不指定模型、provider、reasoning effort 或执行者身份，只要求每项写入 `analysis/page-candidates/P<NN>/<candidate-id>/P<NN>.svg` 并执行领域完成命令。持久化 dispatch 是候选领域证据；`drive` 每次返回工作项时，必须把 `start_argv`、`resume_argv`、完成命令及嵌入指令重绑定到当前物化的统一 engine 入口。若持久化 dispatch 指向的旧入口已不可用且已接单 candidate 尚未落下输出，Authoring 恢复同一个 candidate 为 `work-ready` 并重新派发；`candidate-ready` 也必须在申请 Validator lease 前确认 SVG 已真实落盘，缺失时仍回到同一 Authoring 工作项，不制造 Validator 失败。Skill 不据此宣称掌握宿主 worker 生命周期；已存在 SVG 的真实 Validator 崩溃仍按严格的一次机械恢复合同处理。候选首次失败后仍以同一个 candidate ID 返回 `repair-ready` delegated work item，不得静默转为 current-agent fallback。宿主的 agent ID、等待、取消和完成生命周期不写入 PPT 项目状态，也不能绕过 candidate 的哈希、质量和新鲜度验证。
- 新建路线的计时随权威状态迁移自动闭环：`workflow <project> drive` 根据 Context/Planning 权威产物的阶段迁移关闭前一阶段并开启下一阶段；Planning 首次进入用户确认时显式 pause，类型化批准 completion 后 resume；scale readiness 通过并准备首次 candidate/main-page action 时立即开始 authoring，candidate 生成、等待、repair、handoff/takeover 均计入 authoring，锁定总页数的最后一页 `complete` 自动结束；`refinement-closeout --prepare-review` 自动开始 closeout，普通 `refinement-closeout` 成功后自动结束。最终 timing 同时报告 execution wall-clock、active execution、human confirmation wait、agent/candidate wait/repair，三种互斥耗时必须对账墙钟。用户中止时立即运行返回入口的 `workflow <project> abort --reason <reason>`，把当前阶段和项目标记为 `aborted`；不得伪报 completed。不得再手工补写正常阶段，计时控制会拒绝倒序启动。
- 首次写入项目计时时同时冻结 `analysis/execution_identity.json`。该回执对当前运行载荷中实际可见的统一 engine 入口与身份回执写入器做 SHA-256；只有源码环境或宿主确实物化了 manifest / `SKILL.md` 时才记录相应哈希，运行载荷未提供时必须写“无法证明”，不能把缺失当成错误或自行补文件。manifest 只有文件清单时不得把其哈希冒充实际加载的完整 Skill Release digest。Runtime build、loaded release digest、requested/resolved model、reasoning effort、宿主 tool manifest、context version 与 compaction 只有宿主权威字段才能证明。Skill 无权威接口时必须明确写“无法证明”并保持空值，不得从模型自述、默认设置或旧任务配置猜测，也不得把 partial 回执解释为已经完成原生/API 同构证明。
- `candidate-ready` 确定性运行 `quality-check`、`layout-geometry-check` 和 `financial-text-gate`，写入绑定 candidate ID/path/SHA-256 的 `candidate-check.json`；任一 Hard 都保留同一 candidate ID、delegated work item、SVG、check report 和精确失败列表，由宿主继续交给原 worker 做同页最小修复，并持续返回 `repair-required` / `repair-ready`，直到全部 Hard 真实通过。不得因验证次数、修复次数或相同 failure fingerprint 降级为 warning、ready 或 `completed-with-warnings`；Skill 不持久化 worker ID，宿主身份不改变 candidate 的领域状态。正式接管以 `--candidate-source` 绑定来源。`author-page-content` / `repair-authored-page` 时模型唯一可写文件是当前 live SVG；`submit-authored-page` 时 `input_paths=[]`，由 `drive` 自动执行内部 `author-page submit`、门禁、freeze、真实 render 和 journal。候选源只在 live SVG 不存在时复制一次；提交失败后的修复 SVG 绝不能被原候选覆盖。失败后只向模型暴露绑定当前 SVG SHA-256 的 Hard 修复视图和与其直接相关的 warning，完整报告继续留在项目中审计；模型查看 PNG 后只执行 `author-page decide`。正式页的 precomplete repair 按 page、gate family 与规范化 Hard failure fingerprint 记账：签发动作不消耗有效修复预算，只有 live SVG 字节真实改变且新报告绑定并重新验收这些字节时才计为一次 applied/validated repair；编辑未落盘继续返回原修复动作。同一已应用并复验的签名再次出现时进入可恢复的 `page-blocked`：保留全部已完成 SVG、render 和 receipt，继续阻止任何 PPTX 导出或交付。后续新回合可用 `resume-page-repair` 授权一种不同的局部策略，不能靠改报告时间戳重置，也不得静默降级 Hard。Soft/Advisory 记录后按 pass 完成，不进入 candidate Hard repair。任何中断再次调用 `drive`。
- 正式页的 `submit/freeze` 在冻结前以一次编排运行既有 `financial-text-gate`、`quality-check`、`layout-geometry-check`，并在首张普通内容页同时运行既有内容密度门禁；各 validator 保持独立实现和独立、绑定当前 SVG 哈希的报告。任一 Hard 失败时仍完成其余门禁并把全部失败报告合并为一个同页 repair action，模型一次读取、一次局部修改后再统一复验；不得因前一个门禁失败而延后发现后一个门禁问题。只有安全的机械元数据允许自动补齐，任何可见内容、事实或构图修改仍由模型完成。依赖正式 PPTX/Office 转换结果的导出后检查继续留在 Closeout，不得伪装成 SVG 预检查。
- Planning 必须在 `spec_lock.md` 冻结唯一的普通正文页 `content_header`，并由每页 scaffold 原样投影：默认标题栏只包含一个主标题和一条原生可编辑矩形装饰线，固定标题区、锚点、字体、字号、字重、颜色以及装饰线 ID、几何与颜色，且标题必须保持一行；标题过长时压缩措辞并保留核心结论，禁止换行、副标题、眉题和标题区页码，也不得靠缩小锁定字号硬塞。P01 封面保持独立语义标题合同；结构化模板正文页使用原生 title placeholder 与模板自身统一标题框架，但同样保持一行且不叠加第二套标题。现有几何门禁在 candidate/正式页阶段读取同一 scaffold 合同，字体/Office 转换后的最终检查仍属于 Closeout。
- 每页最多一次确定性 Hard 修复和一次模型可见局部修复；该预算按页面与 gate family 累计，修改 SVG、重跑报告或产生新 failure fingerprint 均不得重置。当前 revision 已通过 Hard 门禁并进入第二次视觉复核后，若只剩 Soft/Advisory，代码直接收口交付；若仍有可见 Hard，则显式 `completed-with-warnings` 交付当前可编辑产物与手调建议，不允许继续循环或伪报通过。
- `author-page submit/freeze` 在运行几何门禁前，必须由既有 authoring normalizer 从当前可见坐标派生不改变页面外观的机械元数据：占用区 container、container safe-box 以及同父级、同坐标元素的 `data-layout-align-x/y` 关系。模型仍决定构图和可见位置，不得为补这些机器标记反复手改 SVG。几何 Hard 报告必须提供稳定元素定位、bbox 和受约束的最小位移/对齐建议；建议只服务局部修复，不得自动改写专业内容或绕过视觉判断。
- 中文任务在 Context 阶段先检查可用事实的期间、单位和值，candidate 和最终 SVG 阶段再检查可见文本：普通英文度量说明（如 `monthly`、`shipped`、`of revenue`、`approximately`）必须改为自然中文，删除没有新增信息的英文翻译、全大写装饰眉题和 `COMPANY · 02` 式页签；保留真实公司/产品/模型名称、行业与财务缩写、协议、币种、紧凑单位和公式。规格未显式写语言时从中文请求保守推断；用户明确要求双语或严格模板继承英文栏目时才使用带具体原因的元素级豁免，不得用宽泛豁免关闭整页检查。
- `submit` 只把页面推进到 `analysis/renders/P<NN>.png` 已存在的 review-ready 状态。主 Agent必须查看该 PNG，并只执行 workflow 返回的 `decide --decision pass` 或 `decide --decision repair --repair-reason <具体可见问题>`；pass 自动生成正式 review、receipt 和 complete，repair 归档同一页 revision 并回到原 SVG 局部修复。禁止手工调用另一套 render/event/review/complete 组合，禁止写入 `rendered/`、`.preview/` 或临时寻找渲染命令。
- 项目级 Python、JavaScript、Shell 或其他脚本不得批量生成页面；确定性脚本只负责单页准备、授权、渲染、校验、转换和导出。
- 严格按 P01、P02……串行执行：

  ```text
  页面上下文 → 单页创作准备（page-scaffold）
  → 开启创作授权（author lease begin）→ `author-page-content` 创作一页
  → `workflow drive` 自动 `submit-authored-page`（门禁、freeze、render、journal）
  → 主 Agent 查看 PNG → `author-page decide`（pass 或同页局部 repair）
  → pass 自动签发 review、receipt 与 complete
  ```

- `submit` 内部的 freeze 只冻结本轮 SVG 和预完成检查，不签发最终 receipt；租约在渲染与可见复核期间保持可恢复。当前页审阅失败使用 `decide repair` 归档本轮证据并回到同页。若 Closeout 暴露较早页 Hard 问题，使用 `author-page <project> P<NN> reopen --cascade --repair-reason <reason>`，只把最早受影响页到末页的 receipt 链回退；修复首张后，对后续页依次运行 `restore → submit → decide`，未实际受影响的 SVG 从历史快照恢复，不重新研究、不重建 Storyboard、不新建 recovery 项目。不得手工移动 receipt、lease 或 execution journal；repair 未完成时禁止 Closeout。最终 receipt、渲染、可见复核和完成事件齐全后，才能进入下一页。
- P01 首次 `submit` 时一次生成 `analysis/page-authoring/P01.precomplete-quality.json` 和对应 geometry 报告；该新鲜报告就是 P02 正式接管使用的首页 Hard 门禁，不得重复运行另一条 first-page quality 命令。第一张普通内容页还必须通过内容密度门禁。`content_surface.numeric_anchors` 引用的事实必须在对应可见 SVG 区域保留数值以及事实明确声明的币种、单位和期间；只有 fact annotation、没有可见数字上下文不算通过。
- 最终 SVG 必须自包含可见文字、数字、图形、图表/表格和图片引用；语义段落保持为一个可编辑文本框，用 `<tspan>` 表达视觉换行。
- 无模板普通内容页默认让 `data-layout-content-box` 覆盖至少88%的画布宽度，左右单侧空带不超过8%；结构化模板 body 页则必须把编译器给出的完整 `data-catalyst-content-safe-area` 原样作为 `data-layout-content-box`，宽度与底部利用率以该安全区为参考，不得在安全区内再次缩小正文画布。占用区的卡片或面板背景必须排除，不能用外框掩盖内部拥挤。确有语义的负空间必须在最终 SVG 根节点记录 `data-layout-whitespace-reason`。

### 6. Closeout 与交付

- 全部页面完成后继续调用 `workflow <project> drive`；它只在既有 `refinement-closeout` 命令与两次主 Agent 可见复核之间返回唯一下一动作，不另建 closeout 状态或复制任何导出/门禁逻辑。
- 下列命令是 `drive` 内部的固定 closeout manifest，保留在文档中供审计；Agent 不手工运行。真实视觉边界只向返回的 `complete-closeout-review` 动作提交判断字段，由代码绑定当前页面清单、render/PPTX 路径、SHA-256、receipt 与时间戳并写报告；模型不得直接编辑 review JSON：

   ```bash
   python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" refinement-closeout <project> --prepare-review
   # 主 Agent 完成 SVG render review 后：
   python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" refinement-closeout <project>
   # 首次普通 closeout 导出并准备实际 PPTX 的 Office 抽查；主 Agent 完成
   # analysis/export_visible_acceptance_report.json 后，复用收据继续：
   python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" refinement-closeout <project>
   ```

- `speaker_notes=requested` 时才生成/拆分讲稿并检查逐页完整性；默认 `disabled` 时不生成 notes，`refinement-closeout` 复用导出器原生 `--no-notes`，零讲稿不得阻断交付。
- `refinement-closeout --prepare-review` 复用已通过步骤，准备统一 PNG/contact sheet、视觉多样性和逐页可见验收两份 pending review 后停止。逐页 authoring 的新鲜 render/receipt 已经构成页面级检查证据，因此 Closeout 的整稿视觉判断默认只打开 contact sheet；只有 contact sheet 或确定性报告明确点名某页时，才额外打开该页，不得无提示地逐张重开 P01…Pn。主 Agent完成 SVG 视觉判断并通过结构化 completion 后，首次普通 `refinement-closeout` 继续 SVG finalize、原生 PPTX 导出；导出后先从**实际 receipt 绑定 PPTX**确定性提取逐页文本框、坐标与字号到 `analysis/pptx-layouts/`，并同时绑定 PPTX 与 export receipt SHA-256，再执行字体与导出表面检查。证据缺失或失效只重建这一机械步骤，不能重开页面或把它误报成字体不一致。随后用 OfficeCLI 抽查首/中/末页（10 页为 P01/P05/P10），生成 `analysis/export_visible_acceptance_report.json` 后以 `post-export review-ready` 停止，closeout 计时保持进行中。导出后默认只检查这些抽样 PNG；只有确定性导出报告或抽样页明确暴露跨页风险时才扩到被点名页面，不得再次逐页全量复核。检查时同时确认中文页没有可翻译英文度量说明、无意义英文眉题/翻译或堆叠抽象话术，并确认结构化模板正文区与无模板页面保持同等构图雄心，而不是把 Frame 当成正文排版原型；整稿也不得出现肉眼可见的重复组件骨架。若存在可见 Hard 转换或页面质量问题，代码从结构化报告提取最早受影响页并返回非空 `repair-closeout-page` 动作，自动按最小页/后缀 reopen；若通过则提交结构化 completion 并继续同一普通 closeout。新鲜步骤收据会跳过已通过阶段，不重复导出；最终生成路由通过后才结束 closeout 计时。若一次指纹绑定的机械恢复后仍终止，但当前 export receipt 与 PPTX SHA-256 仍有效，终止动作必须把该 PPTX 作为“未通过完整 Closeout 的非最终可编辑版本”交付，不能冒充正式成品，也不能只给 PNG 让用户无所适从。不得挑选旧报告、从 stdout 尾部猜页码、执行空修复命令或手工跳过 Hard 失败阶段。上下文压缩或接手恢复后只读取当前项目、journal、timing 和已物化入口；已经有 command manifest 或已成功调用过的命令不得再次运行 `--help`、空参数调用或检查解析器源码。
- Closeout 页面 Hard 只允许一次绑定 page/fingerprint 的最小 reopen；但 Office 转换后的曲线、箭头 marker 或复杂连接线异常属于 `export-geometry-compatibility-v1`，不得 reopen 或重画整页：首次由转换器基于 page-scoped receipt 在内存中执行一次确定性兼容降级，原 SVG 字节保持不变；同页同族再次失败时，有 receipt 绑定的非空可编辑 PPTX 才以 `completed-with-warnings` 交付并列出问题页和手调建议，没有可用 PPTX 则形成 typed quality blocker。字体、布局、文字等报告中已有 `slide` 或 PPTX slide-part 的失败必须由代码解析为 Pxx，并把对象/文字、expected、actual 与失败步骤带入 page-targeted repair，不能消耗 same-input mechanical retry。真正没有页面目标的工具故障才使用 `repair-closeout-step`，按原 command/input fingerprint recovery 一次；辅助 render/review surface 白名单失败可签 `warning-passed` 后继续，其余导出、结构、事实、可读性和最终路由失败保持 typed blocker。没有可用 PPTX 时不得用 warning 冒充交付。
- Closeout 与最终生成路由成功后，`workflow drive` 必须返回 `boundary=terminal, kind=deliver-completed-pptx`，同时携带 receipt 绑定的 PPTX、SHA-256、验收报告、预览和必要 receipts。该完成态允许空 `argv`，不得再进入 exec、drive、advance、Skill 重读或轮询。
- 模板继承计划声明保留源 Theme 时，源模板、`spec_lock.md` 与成品 PPTX 的 major/minor 字体必须三方一致；规格和成品同时漂移也属于失败。
- `generation_route_gate.py` 为最终交付硬门禁；只有 `passed` 才交付完整生成结果。

## 按场景读取参考

不要一次性加载完整参考库。除主链要求的必读文件外，只在命中场景时读取：

| 场景 | 读取文件 |
| --- | --- |
| 产物路径、字段和新鲜度 | [artifact-contracts.md](references/artifact-contracts.md) |
| 用户上传模板并要求原生继承 | [template-inheritance-contract.md](references/template-inheritance-contract.md) |
| Core 模板权威与历史只读归档 | [template-library-contract.md](references/template-library-contract.md) |
| 已完成 PPT 跨模板迁移 | [template-adaptation-contract.md](references/template-adaptation-contract.md) |
| 模板、质量参考与内容丰富度解耦 | [brand-richness-decoupling-contract.md](references/brand-richness-decoupling-contract.md) |
| 页面密度、版式与最终质量 | [financial-density-contract.md](references/financial-density-contract.md)、[financial-layout-grammar.md](references/financial-layout-grammar.md)、[financial-quality-contract.md](references/financial-quality-contract.md) |
| 来源状态与事实使用边界 | [evidence-status-contract.md](references/evidence-status-contract.md) |
| 估值、交易桥或派生数字 | [financial-model-contract.md](references/financial-model-contract.md) |
| 可比公司、DCF 或 MOIC/IRR | [comparable-chart-binding-contract.md](references/comparable-chart-binding-contract.md)、[dcf-sensitivity-contract.md](references/dcf-sensitivity-contract.md)、[moic-irr-contract.md](references/moic-irr-contract.md) |
| 字体与中英数字混排 | [typography-contract.md](references/typography-contract.md) |
| 宿主图片、搜索、预览或确认能力 | [host-capability-boundary.md](references/host-capability-boundary.md) |

## 宿主能力边界

- 图片生成与图片/网页搜索由当前 Codex/Catalyst 宿主工具提供；结果进入项目后，再由本 Skill 做来源、尺寸和格式归一化。
- Storyboard 确认先在当前对话中完整展示 Markdown，再调用 workflow action 指定的宿主 `request_user_input` 弹出 QA；不得启动旧 Confirm UI、本地确认服务或通用设计 Skill 的三方向流程。
- 交互式预览/编辑和语音合成属于可选宿主能力。缺失时只阻断对应可选步骤，不得用整页位图、跳过门禁或静默降级补偿。

## 交付物

- 最终可编辑 `.pptx`；
- 页面预览或 contact sheet；
- 用户明确要求时的逐页讲稿；
- 证据/来源摘要；
- 仍存在的限制、合规边界或恢复模式披露。

## 必须停止的情况

- `mode=create` 且 `workflow_route=full-create` 时，用户尚未确认前置偏好或当前 Storyboard；`direct-create` 不因缺少这两项停止；`mode=reviseExisting` 按局部修改合同执行；
- 关键私有材料、研究授权、模板使用权或输出权限缺失；
- 事实冲突、模型勾稽失败、模板原生继承失败或页面无法在可读字号下容纳已批准内容；
- 任一必需产物、receipt、哈希、新鲜度证据或最终门禁缺失；
- workflow 返回 `repair-closeout-failure` 时，只能逐字执行该动作给出的 `action.argv` / `decision.argv`。若参数为空、命令失败、历史目录冲突或 receipt 链无法按正式 repair 协议恢复，立即停止并报告原始阻断；不得直接改包、复制、重命名或交付另一份未被当前 receipt 绑定的 PPTX，也不得用手工 DrawingML 补丁绕过 repair 与最终生成路由。
- 只能通过绕过主链、伪造事件、隐藏业务逻辑、整页位图或降低质量阈值才能继续。

遇到上述情况时，明确说明阻断原因和需要用户补充或确认的最小事项；不得把开发样页冒充正式结果。
