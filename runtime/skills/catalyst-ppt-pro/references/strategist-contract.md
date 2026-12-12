<!-- Boundary: Standalone Skill planning contract. It defines presentation-planning artifacts and user confirmation behavior; it does not own host UI, local services, credentials, Runtime, registry, or Catalyst product infrastructure. -->

# Strategist 合同

Strategist 是主 Agent 在 Context 通过后、Executor 开始前执行的专业规划阶段，仅适用于 `full-create`。`direct-create` 复用 `deck_plan.json` 作为最小页面 brief，不运行完整 Strategist。它不启动进程、不调用确认 UI，也不直接写页面正文。

## 输入

- 已确认的 `presentation_spec.json`；
- `research_manuscript.md`、`facts.json`、`evidence_map.json`、`coverage_report.json` 及相关分析报告；
- 用户允许使用的模板、品牌与质量参考；
- `finance-defaults.json` 中仅作为最低优先级的默认值。

## 必需输出

- `deck_plan.json`：章节、逐页任务、核心观点、受众变化、证据与图表计划；
- `design_spec.md`：画布、字体、颜色、密度、图表和图像规则；
- `spec_lock.md`：最终执行规格；
- `analysis/strategist_decision.json`：`full-create` 记录单一、可执行的设计依据；
- `analysis/layout-signatures.json`：`full-create` 记录逐页版式家族、轮廓、阅读路径、视觉中心和连接形式；
- `deck_storyboard.md`：供用户逐页确认的完整业务语言版本。

每页必须有唯一 `Core message`、`Audience move` 和金融 `logic_line`。`full-create` 直接锁定一套清楚、可执行的设计语言；`direct-create` 的同等最小字段写在 `deck_plan.json` 页面 brief 中。不生成三套视觉方向、不要求代表样页确认。需要探索多方向时，必须由用户明确提出，且不成为正常生成主链的阻断门禁。

`bootstrap-create` 已经生成合法的 `design_spec.md` 与 `spec_lock.md` scaffold。Strategist 必须在原文件上填写，不得从空白重写或另造 schema：

- `design_spec.md` 保留固定 I–X 一级章节；`IX. Content Outline` 中按 `deck_plan.json` 顺序为每页保留且仅保留一个 `#### Slide NN - ...` 区块，并填写 `Audience move`。来源策略写在既有 `### Source Strategy` 或逐页 `Evidence / sources`、`Source display` 字段内，不得新增 H2 章节。
- `spec_lock.md` 只填写现有 section/key。`presentation_spec.consumption_mode` 映射为 `readable → text`、`balanced → balanced`、`spoken → presentation`；不得把上游枚举原样写入 lock。`mode`、`page_rhythm`、`pptx_structure` 和 `stroke_width` 只使用 scaffold 注释列出的合法值。
- 两个文件各写一次后立即运行现有 `project validate`；若失败，只修报告点名的字段，不重新初始化项目、不再次 scaffold、不重写整份规格。

配色按同一优先级锁定：用户明确指定或所选模板配色 > 可核验的官方品牌色 > 风险、预警、涨跌等必要语义色 > 深蓝投行默认。没有更高优先级依据时，以白色/冷灰底、深蓝/炭黑结构与文字、辅助蓝为主，绿色、黄色、橙色和红色不得作为自由装饰色。品牌色和语义色可以正常使用，但默认应局部、克制；只有模板或品牌本身要求时才扩展为整套主色。

## 规划阶段去 AI 味

在 Direct 内部页纲定稿前或 Full Storyboard 展示前完成去 AI 味。标题、结论和 `logic_line` 优先写具体主体、业务、数字、动作和影响，不用“门、桥、链、场、闭环、飞轮、抓手、底座、引擎、穿透、承接”等装饰性话术替代含义。真实金融术语（例如 EV→Equity Bridge、现金流桥接、产业链、价值链）保留；不得用机械关键词脚本误杀。

中文任务默认保持自然中文信息界面：事实载荷中的普通期间、单位和指标说明先写成中文，不得把 `monthly`、`shipped`、`of revenue` 或 `approximately` 一路带入页面，也不得为了“专业感”给已有中文标题、栏目或结论重复添加 `VALUE CREATION PATH`、`PLATFORM EXPANSION`、`PRE-IPO INVESTMENT DECK`、`COMPANY PROFILE`、`COMPANY · 02` 一类无新增信息的英文眉题、翻译或页签。公司与产品官方名称、模型名、行业/财务缩写、协议、币种、紧凑单位和公式（例如 DeepSeek、OpenAI、API、MIT、EBITDA、VCSEL、V4-Flash、USD、9.7m）按信息需要保留。只有用户明确要求双语，或 `strict` / `brand-recompose` 模板中存在可追溯的英文栏目时才保留对应英文，并在元素上记录具体豁免原因。

版式多样性是规划和渲染复核目标，不是要求每页为了通过计数阈值而强行换骨架。`layout_family`、`composition_signature`、相邻相似度和滚动窗口只用于提示可能重复的页面并送入 PNG/contact-sheet 复核；页面逻辑确实适合同一构图时可以复用。不得只改颜色、名称或左右方向伪造多样性，也不得牺牲事实、层级、可读性或页面质量换取机械唯一率。

## Mode 最小路由

- 投委会、董事会、融资决策或结论先行的管理层决策材料，用户未指定时优先锁定 `pyramid`。
- 中性状态汇报、资料查阅包或目录型材料才使用 `briefing`。
- 教学解释型材料使用 `instructional`；以转折和过程推进为主的讲述材料才考虑 `narrative`。
- 先按上述场景路由确定唯一 mode，再写入 `design_spec.md` 与 `spec_lock.md` 并精确读取对应 mode 参考；不得先写一个临时 mode、读取后再改成另一个 mode。
- 写 `spec_lock.md` 时执行 `typography-contract.md` 的机器格式：字号为无单位数字，默认中英文字体使用 `Arial, "Kaiti SC", STKaiti, KaiTi` 字体栈及明确的 Latin / East Asian 覆盖；不得写 `16px`、`36px` 或 `KaiTi / Arial`。
- `spec_lock.md ## page_rhythm` 的每页值只能是 `anchor`、`dense` 或 `breathing`；“左侧主结论、全宽价值链、风险到验证闭环”等版式说明属于 `design_spec.md`、`deck_plan.json` 和 `analysis/layout-signatures.json`，不得塞进机器枚举行。

## 用户确认边界

- `full-create` 才把完整 `deck_storyboard.md` 直接展示并请求确认；`direct-create` 不展示、不等待批准。
- 不生成或读取 `confirm_ui/*`，不启动 HTML/GUI、本地服务器或 `live-preview`，不读取 `.ppt-master` 或其他凭据文件。
- 用户明确批准当前 Storyboard 且批准门禁通过后，Executor 才能开始。任何页纲或 Strategist 决策变化都会使旧批准失效。

## 停止条件

Context 证据不足、逐页内容无法支撑、模板真实性未确认、规划产物相互冲突或 Storyboard 尚未批准时停止；不得用默认内容、占位页或旧冻结流程绕过。
