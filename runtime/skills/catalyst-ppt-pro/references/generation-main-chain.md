<!-- Boundary: Standalone Skill workflow authority. It orchestrates presentation artifacts and deterministic tools; it does not own Catalyst product runtime, UI, storage, protocols, or model gateways. -->

# Catalyst 金融 PPT 生成主链

本文是新建、重生成和重设计 PPTX 的强制路由。1–4 页使用 `direct-create`，5 页及以上使用 `full-create`。两条路线共用研究、事实证据、执行锁、可编辑导出和 Hard 质量门禁；差异还包括是否运行完整 Strategist/Storyboard，以及页面候选并行。两条路线都不生成三套视觉方向、不要求代表样页确认。

本主链与通用设计/PPT Skill 排他。PPT Pro 激活后不得读取、调用或叠加 `huashu-design`，不得加载通用设计或 PPT Skill，也不得执行其 HTML 三方向、Playwright/Chromium 安装或额外确认流程；只有用户明确点名另一 Skill 时才改走其独立交付路线。

项目内执行耗时继续写入 `workflow_timing`。2 页发布验收为不超过 30 分钟，10 页为不超过 70 分钟；1–2 页 20 分钟仍是优化基线，不是以降低研究、叙事、构图或视觉质量换取的 Hard 门禁。该文件只统计项目创建后的机器执行阶段；请求提交、用户等待和最终交付时间仍以宿主 App Server 的 Thread/Turn/Interaction 事件为权威，不得补写估算耗时。

执行本文前，先把包含本 Skill `SKILL.md` 的目录解析为绝对路径 `<skill-dir>`。文中的 `<skill-dir>` 必须在执行前替换为真实路径；工作目录始终保留为用户任务项目，不得假设当前目录是 Skill 根目录。

## 1. Workflow 返回的分阶段必读权威

本文件是维护者合同，不是每个任务的入口上下文。项目建立后正常循环只调用 `workflow <project> drive`，其 `resource_policy.read_exactly` 和 `project_inputs` 是当前阶段唯一允许读取的清单；`advance` 仅用于只读诊断。禁止再次完整读取本文件、`SKILL.md`、整棵 `references/presentation-engine/` 或 validator/parser 源码。

### Intake 前

- `references/intake-guidance-contract.md`
- `references/preference-confirmation-contract.md`

### 路线确定后、Context 阶段

- `references/context-orchestration.md`
- `references/evidence-status-contract.md`

### Context 通过后、Strategist 与 Storyboard 阶段

- `full-create`：`references/deck-storyboard-contract.md`、`references/strategist-contract.md`、`references/scale-readiness-contract.md`
- `direct-create`：只读取 `references/scale-readiness-contract.md`，以 `deck_plan.json` 作为最小页纲/页面 brief，不运行完整 Strategist 或 Storyboard。
- `references/financial-density-contract.md`
- `references/financial-layout-grammar.md`
- `references/typography-contract.md`
- `assets/templates/finance-defaults.json`

### Storyboard 明确批准后、Executor 开始前

`full-create` 以 Storyboard 批准为进入条件；`direct-create` 以内部页纲和规格锁定为同一阶段边界，不等待用户批准。

- `references/frozen-runtime-overlay.md`
- `references/presentation-engine/executor-base.md`
- `references/presentation-engine/shared-standards-core.md`
- `references/presentation-engine/semantic-svg.md`
- `references/financial-quality-contract.md`

Storyboard 未批准时不得提前读取上面五个 Executor/最终质量文件。用户修改 Storyboard 时，只更新规划产物和受影响的 Strategist 参考；不要因为尚未开始的绘制规则扩大前置上下文。

用户上传模板、提到模板关键词或要求复用历史模板时，另读 `references/template-library-contract.md`。

在 `spec_lock.md` 锁定 `mode` 和 `visual_style` 后，再精确读取对应的 `references/presentation-engine/modes/<mode>.md` 与 `visual-styles/<visual_style>.md`。有图表时读 `executor-chart.md`；有图片时读 `executor-image.md`、`image-layout-spec.md` 和 `svg-image-embedding.md`；有结构化模板时读 `executor-structured.md`。不得通读整个参考库。

## 2. 主链阶段

### A. Source 与 Project

1. 先根据可见请求确定最小充分的目标页数和路线。用户已明确1–4页时固定为 `direct-create`，5页及以上固定为 `full-create`；用户只给范围或自适应时由 Agent选择目标页数，不单独询问路线。`direct-create` 不读取完整 `intake-guidance-contract.md`，只使用本主链规定的最小规格；`full-create` 在任何命令或项目初始化前，只读取可见请求与附件清单，按 `intake-guidance-contract.md` 直接展示九组建议并调用宿主 `request_user_input` 弹出一次确认 QA。此时禁止运行 `--doctor`、读取附件正文、解析模板、外部研究、创建项目、写门禁产物或加载后续阶段参考。材料不足和需要公开研究应写进建议，不另设阻断。
2. `direct-create` 不等待确认，确定路线后立即调用一次固定原子入口；`full-create` 获得九组确认后调用同一个入口并传 `full-create`。命令中的 `--format ppt169` 只在任务没有模板时生效；已选择 Frame Pack 时，其原生 `slide_size` 覆盖默认格式并贯穿项目脚手架、Planning、作者页面、门禁、渲染与导出。入口内部按顺序完成一次合格 Doctor、项目初始化、`design_spec.md` / `spec_lock.md` 脚手架、`analysis/create_contract.json`、`analysis/context_contract.json`、`analysis/context_package_contract.json`、空的 `analysis/planning_semantic_input.json` 载荷面和 `workflow-timing ... intake start`；任一步失败只清理本次新建的半成品项目。Context 合同只承载主题、事实与来源语义；Planning 必须通过后续类型化 completion 提交，正式 `planning_contract.json` 只由编译器生成。Agent 不得把它拆回多条命令。同一任务只允许一次原子启动；在其前后禁止遍历 Skill 目录、查找旧副本或旧物化脚本、调用 `--help` 猜参数、手工创建临时目录或重复初始化。禁止执行 `echo`、`true`、`printf`、`date` 等无产物探测命令。核心环境已通过后禁止再次检查。
   不得单独执行 `project scaffold-spec` 或 `project scaffold-lock`。
   不得单独或重复执行 `project init`。
   禁止调用 `--help` 猜测参数。

   ```bash
   python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" project bootstrap-create <project-slug> --workflow-route direct-create|full-create --slides <count> --format ppt169 --dir <task-workdir> --speaker-notes disabled|requested
   ```

   原子入口输出的 `project` 绝对路径就是后续 `<project>`，`artifacts` 已列出四个语义合同、脚手架和 timing 收据；不得先创建不带格式和日期的目录。`workflow_route`、`slides` 与 `speaker_notes` 已由入口锁定，Agent 不得改动。
3. 只填写 `<project>/analysis/create_contract.json` 中点名的任务语义、材料语义、八组模型建议理由和 Full 路线确认时间；材料角色、可读性、支持主题和其余推荐理由由模型依据用户请求与材料判断。`template_adherence` 及其理由由 compiler 读取 task-local input manifest：有模板固定为 `brand-recompose`，无模板固定为 `not-applicable`，模型不得填写或覆盖。填完后调用 `workflow <project> drive`，由 controller 自动执行 `compile-create-contract`、两个门禁、哈希收据和 timing 迁移。已完成合同随即变为只读；失败只修返回动作点名的语义字段后再次 `drive`，不得手工调用 compiler、门禁或 timing。
4. `drive` 到达下一个模型边界后，只编辑新的 `action.input_paths`；`boundary=deterministic-command` 的动作必须由 controller 执行。Direct 报告必须明确 confirmation not required，Full 报告必须绑定真实用户确认；两者均不得生成旧 Confirm UI。
   Controller 内部仍使用并记录 `project compile-create-contract <project>` 与 `project compile-planning-contract <project>` 作为确定性命令名，但 Agent 不直接调用。失败后禁止直接修补输出文件，禁止再次调用两个门禁或 timing 命令，只修语义输入再 `drive`。
   确定性失败只有一套迁移合同：语义编译失败一次返回全部可静态诊断的字段 issues；质量 Hard 返回绑定页码和当前产物指纹的最小 repair；其余可重试机械失败写入 `analysis/workflow-control/deterministic_failure.json`，只允许 `drive` 自动执行一次 `recover-deterministic-command`。恢复命令绑定原 action、argv、声明输入路径及 SHA-256；恢复前输入变化、同一指纹再次失败或恢复中断立即进入 typed terminal blocker。Agent 不得直接执行原始失败 argv，不得通过 `advance` 重试，也不得改动无关文件逃逸指纹。
   外部命令不得直接调用 `subprocess`：统一走 `process_control` 的 utility/validator/office/conversion/render/export 分类 deadline。总墙钟到期后执行 terminate→短等待→kill，写 typed timeout receipt，再进入上述同输入最多一次机械恢复；heartbeat 只报告进度，不能重置 deadline。
5. 将用户材料、确认偏好、交易/研究目标和证据要求归一到任务项目；该步骤只读取已知输入路径，不再查找旧目录或重复加载已经读取的合同。
6. 通过 `catalyst_ppt_engine.py project import-sources <project> ...` 导入或补齐来源；标准目录、`design_spec.md` 和 `spec_lock.md` 已由第2步的 `project bootstrap-create` 原子建立，不得再次探测顶层别名或重复脚手架。PPTX 材料通过 `pptx-intake` 提取结构与事实。
7. 模板行为按 `template-inheritance-contract.md` 分流。正常新建只消费 Workbench Core 已按 template ID / source SHA-256 / compiler version 物化到当前任务 `ppt-pro-inputs/template/frame-pack/` 的已验证 Frame Pack；有模板固定走 `brand-recompose`，无模板走 `not-applicable`，Skill 不读取原始 PPTX，也不读取或写入用户级 Registry。`strict/mirror` 仅供明确的既有页填充/修改；原生继承失败时返回绑定当前 Spec 与失败文件哈希的 `user-approval` 动作，只有新的用户回合明确批准后，`complete-template-style-fallback` 才能原子重绑同一项目的 Intake、Spec、门禁与 Create receipt 并转为 `style-only/flat`。Frame Pack 安装后直接形成 structured prototype 与派生 Layout，再由 `svg_output/` 以明确的 Master/Layout/slot 元数据承载完整预览；导出时将继承层编译回原生 Master/Layout，不得把模板品牌框架留在 Slide-local 层。

### B. Context Orchestrator 与内容门禁

1. 路线门禁通过后，模型只向 `complete-context-plan` 的 `completion_command` 提交页面所需主题、缺口判断、研究问题与完成标准；不得直接编辑 `analysis/context_contract.json`，也不得把关键性、来源范围或问题目标交给编译器猜。controller 绑定 schema、规范化无歧义枚举、生成 ID/状态/route plan，并按实际互斥专业任务数生成 1–3 个领域 work item（一个 `work_mode=main`、至多两个 `work_mode=delegated`），不为凑并发拆分同一专业任务；同时迁移 timing。`direct-create` 先按 1–4 页形成临时页面任务，只补这些页面所需事实。
2. `direct-transform` 不研究；`bounded-research` 只执行返回的 `run-bounded-research` 模型动作，优先公司官网、监管披露和年报；Tushare 等结构化来源仅在页面核心数字确有需要时使用，失败一次立即回退。`research-build` 返回独立的 `work_items`，每项只包含 `work_mode`、研究主题、精确输入输出、预算和领域完成命令。主 Agent 必须先对 delegated item 调用宿主原生 `spawn_agent`，再立即执行 main item；容量占满走宿主原生等待/容量机制，只有原生调用明确返回 unsupported 或 permission denied 才可由当前 Agent 接管。Skill 只观察声明产物、哈希和证据合同，不记录宿主 Agent 身份或生命周期。主 Agent不得自行改工作项、扩大主题或以无产物命令等待。
3. controller 只观察每个研究工作项声明的三件产物；三件全部存在后绑定 route/dispatch hash 与文件 SHA-256 并生成 task receipt，缺任一件就保持同一工作项为 `work-ready`，不删除已有部分产物，也不记录宿主调度失败。宿主自行处理委派失败、等待、取消或改由当前 Agent执行。全部有效 receipt 齐全后由 `drive` 自动执行 `compile-context-receipts`；Receipt 被篡改、缺失或不绑定当前输出时必须阻断，不能靠文件存在直接进入 Storyboard。
4. 主 Agent负责研究判断、冲突处理和覆盖判断，只向 `complete-context-package` 的 `completion_command` 提交研究论证、语义来源、事实、事实—来源关系和主题覆盖。代码写入 `research_manuscript.md` 与正式 `analysis/context_package_contract.json`，绑定 schema/ID/索引/去重映射，再确定性生成并验证 `facts.json`、`evidence_map.json`、`coverage_report.json`；失败首次完整返回全部字段问题，只修点名语义，不直接修机器产物。

### C. Strategist 与 Spec Lock

1. `direct-create` 只读取 workflow 的 `action.read_paths`，按 `completion_schema` 一次提交页面目标、顺序/逻辑线、核心观点、证据层级、构图、配色判断、节奏和结论；不得直接编辑 `analysis/planning_semantic_input.json`、正式 `planning_contract.json`、`deck_plan.json`、`design_spec.md` 或 `spec_lock.md`，不得读取 validator 源码猜格式，也不得重建完整公司/行业报告。主证据、辅助证据或正文语义中重复引用同一 Fact 时，编译器按“主证据优先、先出现优先”自动去重并生成 `supporting_fact_ids`，模型不为机器层级重复返工；若某个辅助证据区的 Fact 在去重后全部消失，Planning 前置语义校验必须一次返回页码、区域索引、重复 Fact 及原归属，要求改用尚未分配的可用 Fact，不得让模型根据后置数量门禁猜测原因。只有引用不存在/不可用的 Fact，或内容页没有任何可用核心证据时才阻断。
2. `full-create` 才运行完整 Strategist 判断：先读取规格与 Context，形成沟通目标、受众变化、逐页故事线、数据/图表/图片计划和唯一设计系统，并提交给同一个 `complete-planning` 入口；不单独暂停用户。
3. 两条路线都锁定一套基于用户偏好、品牌/模板与内容逻辑的设计依据；不生成三套视觉方向、不要求代表样页确认。在页纲定稿前去 AI 味：不用“门、桥、链、场、闭环、飞轮、抓手、底座、引擎、穿透、承接”等装饰性比喻替代真实业务含义；真实金融术语如 EV→Equity Bridge、现金流桥接、产业链、价值链保留。
4. 正常调用是 `drive`；Context/Planning 计时由 `workflow <project> drive` 内核根据权威产物迁移自动开启与关闭，Agent 不再手写 timing 命令。每个模型动作按 action 合同提交语义载荷后再次 `drive`；controller 自动执行 `boundary=deterministic-command` 的 compiler/gate。`advance` 只用于只读诊断，不参与正常推进。`direct-create` 不展示或等待 Storyboard 批准；`full-create` 在 Storyboard draft gate 与 scale-readiness draft gate 均通过后才展示完整 `deck_storyboard.md`。用户确认动作只提交回复与展示/回复时间给 `complete-storyboard-approval`，机器字段、hash 和 fingerprint 由代码生成；Planning semantic input 变化会使旧批准失效。用户阅读和确认等待不计入机器执行耗时，而是以显式 pause/resume 单独计入 `human_confirmation_wait_ms`，不混入 active execution。用户中止时只运行返回入口的 `workflow <project> abort --reason <reason>`。
4. 默认值按 `finance-defaults.json` 最低优先级填入；用户、品牌或模板明确值优先。中文默认楷体（macOS `Kaiti SC`、Windows `KaiTi`），英文和数字默认 Arial；SVG 使用 `Arial, "Kaiti SC", STKaiti, KaiTi` 回退栈，PPTX 必须用东亚字体属性或拆分 run 实现，不得把整页简化为 Arial。
5. 当 `image_policy` 允许 AI 图片时，默认只从 `finance-defaults.json image_rendering.default_candidate_ids` 的金融核心风格中推导 `image_rendering`；用户、品牌或参考模板明确要求其他画风时，才可使用冻结内核的完整文字风格目录。预览图只辅助辨识，不是最终图片素材，也不得因候选发布包未携带某个非核心预览图而声称对应文字风格能力不存在。
6. 规划语义完成后再次调用 `drive`。模型必须逐页给出结论型标题、规范 `role`（只允许 `cover|agenda|section-divider|section|content|closing|appendix-divider`，普通正文统一用 `content`）、页面必要性、核心观点、主证据、辅助证据层级、`visual_or_data_plan`、内容表面、节奏与转场；描述性页面含义写入标题、核心观点和必要性，不得塞入 `role`。这些会改变叙事、信息层级、构图或视觉质量的字段不得由编译器补造。编译器确定性生成顺序页码、ID、枚举规范化、密度预算、notes 和机器投影，但不补造证据层级或构图。只有事实不足、不可用或用户语义缺失才返回模型修正；规范角色/层级/构图缺失属于用户语义缺失，不再逐字段修 carrier/region/shape。输出 `deck_plan.json`、`design_spec.md`、`spec_lock.md`；禁止直接修机器产物、另建项目或读取 validator 源码。
   `template_adherence=brand-recompose` 时，必须在提交规划语义前按 workflow 返回动作执行一次 `template-frame-install`。模型只在 Planning completion 中选择逐页 `prototype_choice`；编译器根据当前 Frame Pack 清单生成 page/source/prototype mapping，并复用现有 template inheritance plan，确定性生成 `analysis/template_inheritance_plan.json`、`pptx_masters`、`pptx_layouts`、`page_pptx_layouts` 和 `page_layouts`。禁止 Agent 手写这些结构、读取原 PPTX 或逐条重放内部模板命令。`brand-recompose` 固定映射为 `template_reuse_scope=layout`、`pptx_structure.mode=structured`、导出器 `template_adherence=adaptive`。
   若输入是一份已经完成的可编辑 PPT 且目标是迁入另一份模板，再按 `template-adaptation-contract.md` 写入显式迁移规格，运行 `template-adaptation-plan` 并逐页生成 `analysis/template-adaptation/candidates/` 候选。候选通过 `template-adaptation-gate` 和必要人工复核后，仍由主 Agent 在正式 author lease 内写入 `svg_output/`；候选工具不得越过作者来源边界。
7. 用户给出质量参考或要求保持 PPT Master 等级时，从获准参考生成带来源 SHA-256 的 `analysis/benchmark_profile.json`；不得把品牌模板误当作质量基准。页数本身不触发视觉方向或代表页确认；Storyboard 批准与 scale readiness 通过后直接进入正式 P01。

### D. 资产收集

仅对 `spec_lock.md` 确认的图片、公式、图标和图表模板执行收集。所有待定资产在 Executor 开始前必须进入终态，并重新运行 `analyze-images`。

### E. Executor 串行构图

1. 首页前报告画布、配色、中英文字体和正文字号；这是非阻断式执行摘要，不等待用户再次确认。预览只使用宿主已有图片展示能力或确定性渲染生成的 PNG/contact sheet；缺少交互式预览不阻断 PPTX 生成，也不得启动本地预览服务或声称标准包包含 `live-preview`。
2. P01 由主 Agent 完成；`direct-create` 且总页数不超过 2 页时，主 Agent直接按页序完成 P01/P02，不创建 candidate work item。3 页及以上才由 `workflow <project> drive` 准备 page-context/scaffold、candidate 槽位和固定 `work_mode=delegated` 工作项；每项只写 `analysis/page-candidates/P<NN>/<candidate-id>/P<NN>.svg`。主 Agent先按宿主原生容量提交全部 `spawn_agent`，每次成功后立即执行该项 `start_argv`；全部已启动项确认后马上再次 `drive` 制作 P01，不等待候选完成。P01 之后用 `wait_agent` 接收原 worker 通知，每完成一个 candidate 就再次 `drive`，按正式页序尽早接入，不等待整波。若接入时发现 P01 门禁证据因页面字节变化而过期，workflow 重新打开 P01 并返回正常局部验收动作，不写终局机械失败。已启动 worker 失败或取消时必须先用带具体原因的 `resume_argv` 恢复原项，禁止重复派发 `in-flight` candidate。capacity-full 不授权串行 fallback，只有原生明确 unsupported 或 permission denied 才允许当前 Agent接管。Skill 不接收或持久化宿主调度回执、worker ID 或生命周期。持久化 dispatch 保留候选领域证据，但每次返回工作项时都用当前统一 engine 入口重建命令数组和指令中的完成命令；旧 dispatch 入口不可用且 `in-flight` candidate 未落下输出时，同一个 candidate 回到 `work-ready` 后重新派发。`candidate-ready` 在申请 Validator lease 前先确认 SVG 已落盘；缺失时仍回到同一 Authoring 工作项，不进入 Validator 失败恢复，也不据此推断宿主 worker 已退出。输出已经存在时，Validator 崩溃仍遵循严格的一次 fingerprint-bound 机械恢复。任一 candidate Hard 都以同一个 candidate ID、delegated work item、SVG 和 check report 返回 `repair-required` / `repair-ready`，由原 worker继续最小修复，直到全部 Hard 真实通过；验证次数、修复次数和相同 failure fingerprint 均不得把 candidate 降级为 warning、ready 或 `completed-with-warnings`。短稿某页首版未通过 Hard 门禁时，先做确定性最小修复，再由主 Agent按当前 Hard 修复视图局部修复；完整报告仍留在项目中，模型只读取 Hard 及直接相关 warning。正式页按 page、gate family 与规范化 Hard failure fingerprint 记账，签发修复不算消耗预算；只有 SVG 字节改变并由绑定新字节的报告完成重新验收才计 applied/validated。编辑未落盘时继续原动作；同一已应用且复验的签名再次出现时进入可恢复 `page-blocked`，保留已有 SVG、render 和 receipt 并继续阻止任何 PPTX 导出或交付。后续新回合可用 `resume-page-repair` 尝试不同局部策略。报告时间戳不能改变失败身份。正式 lease 后模型只写当前 live SVG；`drive` 自动 `submit-authored-page`。Candidate 收口统一运行 `quality-check`、`layout-geometry-check`、`financial-text-gate` 并写绑定 candidate ID/path/SHA-256 的 `candidate-check.json`，不由模型复刻这些机械检查。Soft/Advisory 正常记录后通过，不进入 candidate Hard repair；Revision、正式页面与 Closeout 继续遵循各自既有合同，不由 candidate 规则扩大范围。禁止整稿重跑、伪报通过或跑完后不返回真实状态。
   首轮 workflow 必须同时返回候选 dispatches 与 `concurrent_main_action=P01`；全部 `start_argv` 确认后立即 `drive` 执行该 P01 动作。Candidate 的最后一次 SVG 写入与 `candidate-ready` completion 是一个不间断的最终交接，中间不做额外分析或等待。主 Agent 每收到一个完成通知，先核对 completion 结果并立即 close/release 已完成 worker，再次 `drive` 接入当前页序最早可接入的候选；宿主没有显式 close/release 时以 completed 自动释放为准，不得让完成 worker 继续占用槽位。
   Scale readiness 通过、`drive` 准备首次 candidate/main-page action 时自动启动 authoring，candidate 生成等待、repair、handoff/takeover 全部包含在内；`presentation_spec.json` 与 `deck_plan.json` 锁定的最后一页 `complete` 自动结束。Timing 同时给出 wall-clock、active、human confirmation wait 与 agent/candidate wait/repair，并保证 active + human + candidate 与 execution wall-clock 对账；Agent 不再另行调用 `workflow-timing ... authoring`，也不得在 closeout 后补写 authoring。
   结构化模板页也不得在页面完成后通过“载入另一模板根节点，再追加旧稿局部 `<g>`”修复原生身份；占位符与 Slide-local 内容必须从同一个 materialized prototype 坐标系整页创作。确需结构修复时重新打开单页 lease 并重做该页全链路，不能用换骨架绕过页面重排。
3. 每个 SVG 必须独立包含最终可见的文字、数字、图形、图片、图表/表格退化结构和版式；导出器不会替页面补设计。普通内容页根节点采用几何合同版本2；所有卡片、图表面板、坐标面板、时间带和结论带声明文字安全区，所有不得穿字的折线、阶梯线、标记和连接线声明障碍物。几何检查按同一 `<text>` 内各 `<tspan>` 的实际位置分别测量视觉行；一个自然段或同一语义段落仍必须是一个 `<text>`，用 `<tspan>` 表达视觉换行，不得拆成逐行独立文本对象来消除误报。默认 PPTX 导出会把可合并的视觉行保留在同一个可编辑文本框中。中文结论带默认标签为“核心结论”，不得无依据沿用 `SO WHAT`。
   Planning 生成唯一 `content_header`。P01 必须有唯一可识别的 `pptx-title-*` 原生标题文本；普通无模板正文页严格复用同一个主标题栏，固定标题区、锚点、字体、字号、字重与颜色，并以 `pptx-title-rule-*` 原生矩形复用同一装饰线几何和颜色；标题保持一行，不添加副标题、眉题或标题区页码。结构化模板正文页复用原生 title placeholder 与模板自身统一标题框架，同样保持一行且不另造平行标题。标题过长时压缩措辞并保留核心结论，不换行、不改变标题栏，也不靠缩小锁定字号硬塞。Scaffold 同时暴露锁定标题/正文字号和现有导出 Hard 下限；先简化标题与布局，不能把最小字号当作目标。
4. P01 的 `submit-authored-page` 一次运行质量与几何门禁、freeze 和 render，并生成绑定当前 SVG 的 `analysis/page-authoring/P01.precomplete-quality.json`；P02 直接复用该新鲜证据，不得重复运行 first-page quality。页面级门禁在 SVG 阶段检查唯一语义标题、正文标题栏合同、文字溢出、最小字号与几何；依赖真实 SVG→PPTX/Office 转换的字体路由、层级和导出稳定性仍留在最终 Closeout，不把整套 Closeout 提前。门禁前由既有 authoring normalizer 从当前坐标补齐不会改变可见页面的 container safe-box 与同父级 `data-layout-align-x/y` 机械标记，模型不为这些字段连续返工；normalizer 不得修改 native record、`defs`、继承 Master/Layout 或 placeholder 结构。裁切、越界、重叠、不可读文字和密度事实硬底线继续阻断；占用率、横向/纵向利用率只生成 Advisory，必须由真实 PNG 中肉眼可见的大面积无功能空白才能升级为 Hard。几何 Hard 应带稳定元素定位、bbox 和最小位移/对齐建议；同页 precomplete Hard 仅在应用并复验后进入可恢复 blocker，不能把补丁未落盘误判为设计修复失败；当前 revision 已通过 Hard、只剩 Soft/Advisory 时直接交付。
5. 全部页面完成后继续调用 `drive`；controller 在统一 closeout 内自动运行或复用 final quality、geometry、diversity 和适用的 chart calibration，不让模型逐条拼命令。任何新鲜度或 Hard 失败都返回确切报告，不重复已通过的 render/export。
6. `drive` 自动执行 `refinement-closeout --prepare-review` 并在 `review-ready` 停止。它复用新鲜门禁、`analysis/renders/P*.png` 和 contact sheet，预置 `visual_diversity_review.json` 与 `visible_acceptance_report.json` 的待复核表面；主 Agent只查看 contact sheet及被点名页面，并把真实视觉判断提交给 `complete-closeout-review`。确定性代码绑定当前页面 roster、PNG/PPTX 路径、hash、receipt 与时间戳后写报告；模型不得直接编辑 review JSON，脚本也不得替主 Agent判断 `passed`。普通 closeout 会重新验证 PNG 指纹。
   SVG review 通过后的首次普通 closeout 会导出 receipt 绑定 PPTX，并用 OfficeCLI 对实际成品抽查首/中/末页（10 页固定落到 P01/P05/P10），写入 `analysis/export-renders/` 和 pending 的 `analysis/export_visible_acceptance_report.json` 后再次以 `review-ready` 停止。主 Agent 必须检查这些实际导出截图；SVG 正常但 PPTX 中出现方框、错位、穿字连线、文字或图片异常属于 Hard 转换问题。通过则提交结构化 review completion；有 Hard 问题时，controller 从报告的结构化 `unresolved_hard_issues` / gate `failures` 提取确切最早页并返回非空 `repair-closeout-page` 命令，自动进入下述最小 repair，不从 stdout 尾部猜页码。字体报告已有 slide/part、text、expected、actual 时也必须确定性路由到具体 Pxx，不得归为相同输入机械重试；只有无页面目标的工具故障才能消耗一次 `recover-closeout-step`。closeout 计时直到该报告和最终生成路由都通过才结束。
   - 若此时发现最后一张已创作页的 Hard 问题，运行普通 `author-page <project> P<NN> reopen`，只重做该页。
   - 若发现较早页 Hard 问题，运行 `author-page <project> P<NN> reopen --cascade --repair-reason <reason>`。它将最早受影响页至末页的旧执行证据和原 SVG 归档，保留该页为新 revision 的 active lease，并使 journal 进入唯一 `active_repair` 状态。修复并完成该页后，按页序对后续页运行 `author-page <project> P<MM> restore`，再执行 `freeze → render → review → complete` 重新签发 receipt；只有确实受影响的页面才改 SVG，其余页直接恢复历史 SVG 快照。不得另建 `-recovery`、`-final` 项目，不得重跑 Context、Strategist 或 Storyboard，也不得为已完成后缀重新建立页面 candidate work item。
   - `active_repair` 存在期间 authoring provenance 必须失败，Closeout 和最终交付必须停止；只有整个后缀重新签发完成、journal 将 repair 标记为 completed 后才能继续。
   最终 closeout 与 generation route 均成功后，`drive` 返回唯一的 terminal `deliver-completed-pptx` action，列出 receipt 绑定的 PPTX/hash、验收报告、预览与 receipts；terminal 的空 `argv` 合法，调用方直接交付，禁止再次 exec、drive、advance 或重读 Skill。
7. 存在 `analysis/benchmark_profile.json` 或规格声明质量基准为 required 时，运行 `benchmark-parity-gate`；正文页文字表面或文字单元低于锁定阈值时停止，不得以“视觉简洁”降级放行。
8. 存在 `analysis/golden_parity_profile.json` 时，`golden-parity-gate` 必须运行并严格比较品牌中立的完成度、密度、构图多样性、编辑性、无整页位图、代表页绑定和证据新鲜度，不复制 golden 的品牌、坐标或正文。统一 `refinement-closeout` 会始终调用该门禁完成适用性判定；没有 profile 时只能由门禁自身写出 `not-applicable: golden-parity-profile-not-provided`，不执行实际质量平价比较，也不得伪造 profile。

### F. 严格串行导出

以下命令必须一条一条运行，前一条成功后才进入下一条：

1. 仅当 `speaker_notes=requested` 时运行 `notes-split <project>` 并确认逐页 notes 数量与页数一致；默认 `disabled` 时略过并在导出中使用 `--no-notes`。
2. `finalize <project>`，确认 `svg_final/` 包含每一页自包含预览；这不改变 `svg_output/` 的设计权威。
3. 最后一次 SVG 修订完成后，预验收只运行一次 `refinement-closeout --prepare-review`，该入口自动开始 closeout 计时。主 Agent完成 SVG pending review 后运行普通 `refinement-closeout`：它导出一次并停在实际 PPTX Office 抽查；主 Agent完成 `export_visible_acceptance_report.json` 后再次运行同一普通命令，复用内容指纹收据完成剩余门禁。三次调用共享一组步骤收据；导出 receipt 未变化时不得重复导出。最终成功后才自动结束 closeout 计时。Agent 不再另行调用 `workflow-timing ... closeout`。Agent 只调用统一 review/closeout 入口，禁止临时寻找 CairoSVG、rsvg、ImageMagick、Quick Look 或其他替代命令。Hard 门禁失败继续停止；较早页 Hard 问题按上文 cascade repair 最小重签后缀，不允许整稿重建。Soft 问题两分钟内可局部修一次，若只能重跑则披露；Advisory 不阻断。禁止把 warning 当作重复完整导出的理由。
4. `refinement-closeout` 最后强制运行 `generation_route_gate.py`：上下文包门禁必须早于 Strategist 且与当前输入哈希一致；生成前 scale readiness、逐页实时串行执行、SVG 可见验收和逐页 `page-scaffold` 证据必须齐全且新鲜；最终路由必须针对 receipt 绑定的 PPTX 重新计算字体路由、export surface，并验证首/中/末 Office 抽查已由主 Agent通过，结构化模板还必须重新执行原生继承门禁，不能只信任已写入报告。项目存在 `financial_model_map.json` 时，最终路由还必须确认 `analysis/financial_model_report.json` 为通过且绑定当前模型、事实、证据及已声明图表数据清单哈希；无模型任务记录为 `not-applicable`。只有路由证明为 `passed` 才能交付。
5. 上下文压缩或接手恢复后，只使用当前激活的私有 Skill 解析路径、当前 `<project>` 产物、journal 和 timing 继续；禁止遍历文件系统寻找旧 Skill、旧恢复副本或旧物化脚本，也不得用旧副本解释当前 schema。

## 3. 不可降级规则

- 页面先有逻辑线，再选因果、对比、递进、转化、桥接或闭环的空间语法；不得把文字块排齐当作设计。
- 金融高密度是正文门槛，但密度不得通过无差别缩小字号获得。
- 不允许连续页重复同一卡片网格、相同三栏或相同仪表盘骨架。
- 常规内容页 SVG 必须声明 `data-layout-content-box`、至少一组共享 `data-layout-align-x/y` 关系和有效 `data-layout-occupancy-zone`；不得以未声明关系或背景矩形规避空间利用与对齐门禁。只有封面、章节页和签批页可用 `cover|section|signoff` 显式豁免，并必须说明原因。
- 常规内容页必须纵向闭合到页脚安全区：内容框不能提前结束，最后一个证据区不能在页脚上方留下整条无信息横向死区；总占用率达标不构成豁免。
- 每个数字都必须能回溯到口径、期间、单位和来源；示意数据必须明示。
- 不允许生成或读取 `confirm_ui/recommendations.json`、`confirm_ui/result.json`；发现旧确认产物时，偏好门禁和最终路由门禁必须失败。
- 任何缺失上下文包门禁、scale readiness、Strategist 决策、`design_spec.md`、`spec_lock.md`、逐页 page-context/author lease/receipt/串行日志、首页 Hard 门禁、基准质量门禁（适用时）、可见验收或最终门禁的成品，只能标记为开发样页。`deck_storyboard.md` 及其用户批准只对 `full-create` 必需。

## 4. Compaction 恢复

- 每个阶段只读取该阶段在本文件顶部列出的必要参考；已经加载过的合同不得在同一阶段重复读取。
- Context compaction 后，从当前 `<project>` 的 `presentation_spec.json`、Context/Planning 产物、`analysis/execution_journal.json`、`analysis/workflow_timing.json` 和固定 `<skill-dir>` 恢复。禁止重新遍历 Skill 目录、再次运行 `--doctor`、再次初始化项目或再次执行已通过的 scaffold/gate。已有 command manifest 或压缩前已成功调用过的命令直接复用，不得再次调用 `--help`、空参数命令或读取参数解析器/门禁源码猜用法。
- 恢复时先看最近一个未完成 timing 阶段和 journal 的下一合法事件，只继续该阶段；不得把已完成工作重建成新的 Strategist、Storyboard 或项目副本。
