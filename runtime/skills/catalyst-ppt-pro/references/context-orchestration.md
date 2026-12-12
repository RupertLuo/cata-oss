<!-- Boundary: Standalone Skill workflow reference. It owns context sufficiency, professional Skill routing and normalized handoff contracts; it does not implement Catalyst UI, Runtime skill loading, providers, storage, or member Skill workflows. -->

# Context Orchestrator：前置上下文补足

本层位于一次性用户偏好确认之后、金融 Strategist 之前。确认前的材料盘点、初步 Context 丰富度和九组推荐由 `intake-guidance-contract.md` 负责；本层重新读取当前材料，完成可追溯的正式审计，并按用户已经确认的外部研究权限补足上下文。前端只收集九组偏好、附件和用户明确指定的材料边界；是否需要补充上下文、调用哪个专业 Skill、如何合并证据，全部由本 Skill 在后台完成。

## 1. 目标与质量底线

1. 材料足够时走 `direct-transform`，不为了“显得研究过”重复研究。
2. `direct-create` 只有普通公开信息缺口时走 `bounded-research`：主 Agent 只补足当前 1–4 页页面任务所需事实，不先完成整份公司或行业研究报告。普通市场规模、趋势、驱动和风险问题都属于限页研究范围，不得仅因 `market_size` 单独升级专业研究 Skill。
3. 专业、高风险或 5 页及以上任务的开放缺口走 `research-build`，按缺口选择最小必要的叶子 Skill 集合；不得一次加载研究 Skill 全集，也不得同时选择聚合 Skill 与其叶子成员。
4. 其他 Skill 负责各自领域的事实获取和专业判断；Context Orchestrator 只负责拆题、路由、收口和门禁，不复制成员工作流。
   PPT Pro 激活时不得加载通用设计或 PPT Skill，包括 `huashu-design`；它们既不是研究成员，也不能向本主链注入三方向、HTML 或额外确认流程。
5. 研究结果不能直接变成 PPT 文案。必须先归一到 `research_manuscript.md`、`facts.json`、`evidence_map.json` 和 `coverage_report.json`，再交给后续规划。
6. 用户禁止外部研究时，不得通过浏览器、搜索、数据库或其他 Skill 绕开；需要私有资料、登录、付费权限或用户决定时明确阻断。
7. 无法核验的事实不补造；高影响缺口未解决时不得进入后续规划。

## 2. 固定顺序

### A. 读取已确认规格并审计材料

偏好门禁通过后，读取 `presentation_spec.json`、当前 `intake_assessment.json`、附件清单和材料抽取结果，生成新的 `context_assessment.json`。不得直接复制初步审查结论；新增、删除、替换附件或用户修改任务后必须重新审计：

- `material_inventory`：文件、时间范围、可读状态、来源类型和可支持主题；
- `required_topics`：由场景、核心请求、必须覆盖项和期望动作推导的主题；
- `gaps`：每项包含 `gap_id`, `topic_id`, `gap_type`, `criticality`, `status`, `source_scope`, `objective`；
- `source_scope` 只允许 `provided-materials`, `public-research`, `private-required`；
- `status` 只允许 `open`, `resolved`, `accepted-limitation`。

`criticality=critical` 表示该缺口会改变核心结论、交易判断或数字可信度。关键主题不得以“版面有限”为由降级。

`direct-create` 必须先按用户目标和 1–4 页页数形成临时页面任务，再据此确定 `required_topics`。不得从完整公司报告、行业报告或尽调报告的目录反推主题，也不得把“页数少”理解为把整份报告压缩进少量页面。每个主题都必须能映射到至少一页的明确用途；与当前页面任务无关的背景信息不进入开放缺口。

`business_model` 只用于任务已经明确点名一个目标公司的商业模式缺口；没有单一目标公司、讨论整个行业如何盈利或产业参与者共同商业模式时，必须使用 `market_research`，由行业研究路线处理。不得把行业名称伪装成公司目标来加载 `company-research-report`。

### B. 形成最小研究问题

只要存在 `open` 缺口，就生成 `research_plan.json`。每个开放缺口必须且只能对应一个研究问题，至少包含：

- `question_id`, `gap_id`, `question`；
- `completion_criteria`；
- `requested_outputs`，只能从 `facts`, `evidence`, `analysis`, `calculation`, `limitations` 中选择；
- 可选的主体、地域、期间和截止日期。

若材料已经覆盖全部必需主题，省略 `research_plan.json` 并走 `direct-transform`。

`direct-create` 只建立当前 Agent 执行的单一研究 work item，页数不决定研究量。每个 canonical critical 问题已有可追溯事实、其 `completion_criteria` 已被实质回答且没有未解决 critical 冲突时立即停止；supporting 问题允许明示 limitation。来源、事实、外部操作和时间均只是防失控的安全上限，不是研究需要凑满的目标；任一上限先达到即以已有证据、冲突和缺口完成输入产物，不得为了“更完整”继续扩展，也不得把 supporting 缺口升级成整单失败。只有一个仍无证据的 critical 问题允许延长一次，最多 2 分钟。

预算按当前 `research_plan.json` 的 canonical 问题数分档，并始终围绕当前页面任务，不升级为完整报告。预算不是质量门槛的替代品，关键事实仍须通过证据门禁。

宿主公开研究调用必须受统一限流约束：每次 `catalyst_web.run` 最多包含 3 个 `search`、`open` 或 `find` operation 的合计；超过时拆成后续调用，不重发被拒的原 payload。公开网页研究禁止通过 Python `requests`、`urllib`、`curl` 或其他 shell 网络命令绕过宿主搜索/读取路径；宿主服务失败一次后记录来源缺口并切换已允许的权威来源，不进入网络探测或环境遍历。

### C. 确定性选择路由

运行：

```bash
python3 "<skill-dir>/scripts/plan/select_context_route.py" <project> \
  --catalog assets/templates/context-route-catalog.json
```

选择器只把已声明的 `gap_type` 映射到专业 Skill，并将同一 Skill 的多个问题合并为一个任务；它不判断材料、不写研究结论，也不调用模型或 Skill。输出为 `analysis/context-orchestration/context_route_plan.json`。

选择器固定输出三种路线：

- `direct-transform`：没有开放缺口；
- `bounded-research`：`workflow_route=direct-create`，且所有开放缺口都是目录明确允许限页处理的普通 `public-research` 类型；`selected_tasks` 必须为空；
- `research-build`：其余存在开放缺口的任务，按目录选择专业 Skill。

`market_size` 表示可由公开权威资料直接回答的普通市场规模问题，属于 `direct-create` 的 bounded 类型。只有问题从一开始就涉及估值、财务、治理、监管案例或交易等已注册专业判断，或一次 bounded 研究及唯一 critical 延长后仍证明必须使用多来源测算、口径重构或专业研究方法，才允许把对应缺口改为 `market_research_methodology` 并重新运行选择器。Context 不自动加载企业工商查询、投资协议审阅或完整尽调报告 Skill；只有用户私有材料、授权或专业法律/尽调判断才能解决的缺口必须阻断并补问，不得以其他 Skill 冒充。不得为了“更完整”、增加来源数量或绕过预算上限而升级；升级必须保留已取得的事实和来源，只处理仍未回答的 critical 问题。

以下情况必须失败而不是猜测：

- 开放缺口没有注册路由；
- `source_scope` 与候选 Skill 不匹配；
- 用户禁止外部研究但缺口需要公开检索；
- 缺口需要私有资料、凭据或用户决定；
- `research_plan.json` 未完整覆盖开放缺口。

### D. 调用专业 Skill

仅在 `route=research-build` 且路由计划为 `passed` 时执行：

1. 模型通过 action 的 `completion_schema` / `completion_command` 提交最小 Context plan 语义，不直接写 `context_contract.json`。controller 绑定机器字段并自动执行 `compile-context-plan`，冻结唯一 `research_plan.json`，按实际互斥专业任务数生成 1–3 个领域 work item（一个 `work_mode=main`，至多两个 `work_mode=delegated`）、固定 `member-work/CTX-XX/` 输出根和 task/gap/question 归属；主 Agent 不自行重分组、不重写问题，也不为凑并发机械拆分 work item。
2. controller 把研究拆成互斥 `work_items`，每项只声明精确主题、预算、输入、输出、领域完成命令与强制的 `main` / `delegated` 工作模式。主 Agent 对每个 `work_mode=delegated` item 必须先调用宿主原生 `spawn_agent`；只有原生调用明确返回 unsupported 或 permission denied 后才可接管同一 item。容量占满必须遵循宿主原生等待/容量机制，不能静默串行降级。完整宿主生命周期不进入 Skill action、state 或 receipt。
3. delegated item 提交原生 spawn 后，`work_mode=main` 的 item 必须立即由主 Agent完成三件输出并执行 completion command，不先等待子任务且不得写 delegated 输出。main 完成后主 Agent 用宿主原生 `wait_agent` 等待已启动 worker；每收到一个 completed，先核对该 work item 的声明输出与 completion 结果，再立即使用宿主提供的 close/release 生命周期操作释放该已完成 worker（宿主没有该操作时以 completed 自动释放语义为准），不得让已完成的 Context worker 占用后续 Authoring 槽位。全部 work item 完成后才再次 `drive`，不得 shell/file polling、提前重复 `drive` 或重复 spawn 同一 dispatch。Skill 不把这段 join 生命周期写入 action state 或 receipt。预算按 canonical 问题数分档；所有 critical 问题已有可追溯事实、completion criteria 已被实质回答且没有未解决 critical 冲突时立即收口，来源、事实、操作和时间均只是安全上限。任一上限先达到即携已有证据收口；只有一个仍无证据的 critical 问题可延长一次、最多 2 分钟。所有执行者都按 work item 内 `tasks` 顺序逐项处理，不得扩大到 item 外研究域。
4. 完整读取成员 `SKILL.md` 及其要求的必要 reference；不得只根据名称模拟其能力。
5. 每个研究 work item 只声明任务范围、研究问题、用户材料、允许的来源范围、截止日、期望产物和项目输出目录；不把整份 PPT 制作任务放进单个 item。执行者只返回来源台账、事实候选、冲突/缺口和简洁研究结论，不生成完整报告、Storyboard 或最终 Context 文件。
6. 遵循成员自己的来源、证据、权限、工具和质量门禁。成员要求的依赖不可用时，记录 `blocked`，不得以通用搜索冒充。每个成员的宿主公开研究调用同样遵守每次最多 3 个 operation；若并发请求被拒绝，只在当前研究包内拆分为后续调用，不取消或重跑其他研究包。
7. 每个 work item 只按领域完成命令提交；controller 校验 dispatch/route hash、三件固定产物、question/source 引用和文件 SHA-256。supporting 问题因预算耗尽未形成事实时，`research.md` 必须点名问题和限制，领域 receipt 将其记录为 unresolved 而不判整包失败；critical 问题在唯一延长后仍无事实才阻断。下一次 `drive` 自动执行 `compile-context-receipts`，确定性生成去重的 `member_normalized.json`。缺少三件完整输出时返回同一 work item 的精确缺失路径，不从任何宿主完成事件推断成功，也不记录或操纵执行者身份。
8. 主 Agent消费全部有效研究输出后才进入统一 Context 判断。宿主如何等待、取消和释放完全属于 Runtime/App Server；Skill 只要求 delegated item 先尝试原生 `spawn_agent`，并观察当前项目内的领域产物与完成命令，不保存对应生命周期状态，也不以文件或模型自述伪造宿主事实。

代码先按来源定位符与事实 claim/value/unit/period 确定性归一成员结果；主 Agent 是唯一 Context 语义权威，只负责来源分级、冲突处理、专业结论和覆盖判断，不重复做机械去重，也不得并行写入 `facts.json`、`evidence_map.json`、`coverage_report.json` 或 `research_manuscript.md`。`research_manuscript.md` 只保留页面规划所需的简洁论证，不扩写成完整行业报告。

成员 Skill 的 HTML、DOCX、XLSX 或其他正式交付规范仍属于成员自身，但 PPT 主链只消费经过下一步归一后的上下文包。路由收据是 Skill 层执行证据，不等同于 Catalyst Runtime 的不可伪造事件证明；正式发布仍需单独验证 Runtime 能加载被选成员及其依赖。

### D1. 执行限页研究

仅在 `route=bounded-research` 且路由计划为 `passed` 时执行：

1. 主 Agent 使用宿主原生公开搜索与读取能力，优先查询公司官网、监管披露和年报，逐个回答 `research_plan.json` 中的问题；每次宿主调用最多 3 个 operation，禁止用 shell/Python 网络请求替代。
2. 研究范围服从当前 1–4 页临时页面任务和上述事实预算；先满足页面核心观点、关键数字、必要来源与限制，再停止。
3. 不读取或执行完整公司研究、行业研究、竞争分析、产业链等报告 Skill，也不生成它们的 claims、内容批准、HTML/DOCX、成员输出或成员收据。
4. 仍须区分事实、分析和限制，并把每个开放缺口闭环到可用事实与证据；若发现财务、治理、估值、交易或监管案例等已注册高风险问题，停止限页研究并修正 Context 缺口类型，重新运行选择器。若缺口需要企业工商登录查询、投资协议逐条审阅或完整尽调判断，则按权限与私有材料规则阻断并补问，不自动加载对应独立 Skill。普通市场规模问题继续留在 bounded 路线；只有唯一 critical 延长后仍无法用公开事实回答、且确实需要多来源测算、口径重构或专业研究方法时，才把该问题改为 `market_research_methodology` 并重新运行选择器，且不得重做已经通过的问题。
5. Tushare 或其他结构化数据 Skill 仅在用户明确要求结构化序列、或上述公开权威来源无法满足页面核心数字时调用；同一服务失败一次后立即回退到公开权威来源，不得重试等待或遍历替代 Python 环境。

两条新建路线都不生成三套视觉方向、不要求代表样页确认；Context 只补内容与证据，不做视觉方案探索。

### E. 归一化上下文包

把用户材料抽取、限页研究结果和成员结果合并为以下唯一交接包：

- `research_manuscript.md`：完整论证、关键事实、分析判断、限制和相互关系；
- `facts.json`：逐条事实、期间、单位、来源、置信状态与派生公式；
- `evidence_map.json`：来源注册和 fact-to-source 映射；
- `coverage_report.json`：逐主题说明已覆盖、接受限制或仍阻断；
- 必要时 `financial_model_map.json`。

事实、分析、假设和建议必须分开。成员结果冲突时保留冲突，不得静默选择更适合故事线的数字。

#### 确定性字段与最小合法结构

`context_assessment.json.required_topics[]` 每项必须包含 `topic_id`, `topic`, `criticality`；`criticality` 只能是 `critical` 或 `supporting`。`coverage_report.json.required_topics[]` 必须用同一个 `topic_id` 回指主题，不能只重复主题名称。

`coverage_report.json` 的确定性允许值如下，不得发明 `covered-with-limitation`、`partial` 等近义状态：

```json
{
  "route": ["direct-transform", "bounded-research", "research-build"],
  "required_topics[].status": ["covered", "accepted-limitation"],
  "gate_status": ["pass"]
}
```

主题仍由可用事实支撑、但整体任务带有限制时，主题状态写 `covered`，限制写入 `gap`, `resolution` 或顶层 `accepted_limitations`；不要把二者合并成新的状态。`accepted-limitation` 只用于该主题本身没有被覆盖、且合同允许接受缺口的情况；`critical` 主题不能使用该状态。

最小合法结构示例：

```json
{
  "schema_version": 1,
  "route": "direct-transform",
  "required_topics": [
    {
      "topic_id": "T01",
      "topic": "投资结论与关键判断",
      "status": "covered",
      "supporting_fact_ids": ["F001"],
      "resolved_gap_ids": [],
      "gap": "缺少真实市场数据",
      "resolution": "只形成明确标注为待验证假设的内部样例"
    }
  ],
  "contradictions": [],
  "stale_items": [],
  "accepted_limitations": ["不做外部研究，行业判断仅为待验证假设"],
  "blocking_gaps": [],
  "gate_status": "pass"
}
```

注意：上面的 `coverage_report.json` 是编译器生成的机器产物，使用确定性 `supporting_fact_ids`。模型提交给
`complete-context-package` 的最小语义 payload 必须使用事实的 `fact_key` 填写
`supporting_fact_keys`；不要手写正式 `analysis/context_package_contract.json`、编译后的 `F001`/`F002` ID，也不要手写
`supporting_fact_ids`。

其中：

- `topic_id` 必须存在于当前 `context_assessment.json.required_topics`，每个必需主题恰好覆盖一次；
- `status=covered` 时，`supporting_fact_ids` 必须是非空数组；每个 fact 必须存在于 `facts.json`，状态为 `verified` 或 `qualified`，并在 `evidence_map.json.mappings` 中映射到现有 `source_id`；
- `resolved_gap_ids` 必须是数组。`bounded-research` 和 `research-build` 路线的开放缺口必须由对应主题关闭；`direct-transform` 路线不得保留 `open` 缺口；
- `blocking_gaps` 必须为空，`gate_status` 必须为 `pass`；这两个字段只表达归一化包的声明，最终仍以 `context_package_gate.py` 的重新计算结果为准。

#### 研究、事实与证据文件的完整根结构

`research_plan.json` 的根必须是对象，`questions` 必须是数组；每个问题绑定一个开放缺口：

```json
{
  "schema_version": 1,
  "questions": [
    {
      "question_id": "Q01",
      "gap_id": "G01",
      "question": "目标公司的核心产品、客户与收入来源是什么？",
      "completion_criteria": ["至少一项公司正式披露能够回答该问题"],
      "requested_outputs": ["facts", "evidence"]
    }
  ]
}
```

`facts.json` 的根必须是对象，`facts` 必须是数组；事实 ID 稳定，状态和事实类型使用合同枚举：

```json
{
  "facts": [
    {
      "id": "F001",
      "status": "verified",
      "fact_type": "reported",
      "claim": "公司正式披露的可核验事实",
      "period": "2025",
      "unit": null
    }
  ]
}
```

`evidence_map.json` 的根必须是对象，`sources` 与 `mappings` 都必须是数组；mapping 只能引用已登记的 fact 与 source：

```json
{
  "sources": [
    {
      "source_id": "S001",
      "title": "公司年度报告",
      "url": "https://example.com/annual-report"
    }
  ],
  "mappings": [
    {
      "fact_id": "F001",
      "source_id": "S001"
    }
  ]
}
```

不得把上述数组直接写成 JSON 根，也不得把 `questions`、`facts`、`sources` 或 `mappings` 写成对象。字段不确定时使用 `null` 或省略可选字段，不使用 `[fill]`、空字符串伪装完成或另造近义字段。

### F. 上下文包门禁

运行：

```bash
python3 "<skill-dir>/scripts/validate/context_package_gate.py" <project>
```

`analysis/context_package_report.json` 为 `passed` 前不得启动后续规划。门禁至少验证偏好报告新鲜度、路由计划新鲜度、关键主题覆盖、事实状态和证据映射；`research-build` 还验证成员任务与收据闭环，`bounded-research` 则必须没有成员任务或成员收据。

## 3. 来源优先级

1. 监管披露、交易所公告、政府/国际组织数据、公司正式披露和用户提供的原始底稿；
2. 已接入且带 provenance 的结构化数据；
3. 可信研究和数据库用于补充或交叉验证；
4. 普通网络搜索主要用于发现线索，不能单独支撑高风险结论。

时间敏感数据必须同时记录数据期间、发布日期/截至日和检索日期。付费、登录或受限来源仅在用户已有合法访问权且成员 Skill/宿主允许时使用。

## 4. 前端与 Skill 的边界

前端需要提交九组已确认偏好、附件引用和用户主动选择的额外 Skill；它不展示研究 Skill 清单，也不要求用户判断“该补公司研究还是行业研究”。Context Orchestrator 可以消费用户主动添加的 Skill，但不得把它当作跳过材料审计或上下文门禁的理由。
