<!-- Boundary: Standalone Skill workflow for revising an existing deck. It owns professional routing, context scope, edit planning, and quality gates; it does not own Workbench UI, Core storage, App Server, Runtime, protocols, or deterministic tool implementation. -->

# 修改现有 PPT：局部修改合同

本路线只在 Core 已确认 `mode=reviseExisting`、可见请求包含线程内原稿路径和明确修改要求时运行。把原稿视为设计与结构合同，把用户修改要求视为已确认的工作范围；不得再询问场景、页数、模板、画风、样式或密度，也不得把 20–30 页原稿重新走一遍完整新建链路。

## 1. 结果底线

- 始终从线程内 `ppt-pro-inputs/source/*.pptx` 的副本生成新 PPTX，不修改用户原文件。
- 默认继承原稿的 Theme、Master、Layout、字体、颜色、版式语法、信息密度、对象关系和可编辑性；不得继承明显错误、溢出、损坏或低质量。
- 未受影响页不得重写、重新设计或无理由改变 slide XML、关系、媒体、图表、动画、备注与顺序。
- 受影响页仍须满足事实、数字、来源、可读字号、几何、溢出、编辑性和导出稳定性门槛；“局部修改”不是降级质量的理由。
- 不向用户暴露或要求选择 `template-fill`。它是 Skill 内部的原生 OOXML 分析、克隆和填充能力。

## 2. 固定快速链

### A. 原稿与范围盘点

1. 原稿和补充资料必须已经由 Workbench/Core 以 **copy** 语义归档到线程任务目录；不得移动、覆盖或回写用户本地原文件，也不得由 Skill 写 Core 数据库。
2. 目标页和路线可从已确认请求确定后，第一个且唯一启动命令是原子入口；不得先运行独立 Doctor、`--help`、空参数命令、`template-fill analyze` 或遍历 Skill：

   ```bash
   python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" revision-workflow bootstrap \
     "<project>" "<project>/ppt-pro-inputs/source/<source>.pptx" \
     --route template-fill|clone-and-fill|affected-page-regeneration --json
   ```

   入口一次性建立 `revision_workflow_state.json`、机械 manifest、原稿轻量结构摘要和自动 timing；任一步失败会清理这次启动产生的半成品。相同 source/hash 和路线重复调用时只恢复当前动作，不重新检查原稿。启动时的 `--target-slide` 只为旧任务兼容，不是范围权威；当前合同由 completion 的类型化语义输入重新派生范围。
3. 正常循环只调用 `revision-workflow drive <project> --json`，并且每轮只执行返回的唯一 `action`。只读取 `action.read_exactly`，只编辑 `action.input_paths`；`input_paths=[]` 的 compiler、apply、integrity、receipt 动作由 controller 自动执行，不把 `output_paths` 误当成模型可写文件。不得重读 `SKILL.md`、主链、validator、完整 presentation-engine 文档或调用 help 猜命令。`advance` 只用于只读诊断。
4. `complete-revision-manifest` 只接收三类模型语义：`source_edits` 表达真实原页改动及 `mutation_kind`，`insertions` 表达新增页内容与 `append_end|after_source_slide` 位置策略，`visual_references` 只表达只读视觉参照。`no_change`、`preserve`、`visual_reference` 不得成为 mutation；模型不提交 target/immutable roster、最终输出页码或 change ID。只有 `template-fill` 的真实 source edit 再从只读 surface library 选择精确 text/table/classic-chart selector 和新值。代码从 `source_edits` 派生 target/immutable，从 insertion strategy 派生 source→output mapping、插页位置和 change ID，并生成邻页、clone source、allowed surfaces、验收聚合、路径、hash 和机器 plan。不得让模型手写 manifest、apply plan、页码映射或 receipt。
5. 目标页无法唯一定位、要求彼此冲突或会改变核心结论但缺少依据时，只补问这一项；不得退回九组偏好确认。

### B. 按需 Context

1. 全稿只消费轻量结构盘点。`revision-context` 只渲染并缓存 manifest 声明的目标页、相邻页、依赖页、插页克隆源和显式参考页；source SHA-256、页码 roster 和逐张 PNG hash 不变时必须复用。不得因“可能有用”通读、重渲或重写所有页面。
2. 只做文字校正、版式微调、已给数字替换或已有材料重排时，走 `direct-revision`，不启动外部研究。
3. 只有以下任一条件成立时才建立最小研究问题：
   - 新增事实、数字、图表或结论，而用户材料不能支撑；
   - 现有证据陈旧、冲突或无法核验；
   - 新增 1–2 页需要补足目标章节的必要 Context。
4. 研究只覆盖开放缺口，遵守 [context-orchestration.md](context-orchestration.md) 的来源优先级、权限和事实归一规则；不得运行完整 Deck 的 topic coverage，也不得调用无关成员 Skill。
5. 将补充结果写入局部 `facts/evidence/limitations` 载荷，并绑定具体受影响页。若新增页需要较丰富 Context，允许扩展研究深度，不允许扩展到无关章节。

### C. 精简修改合同

`analysis/revision_manifest.json` 是唯一修改合同，但它是 controller 编译产物，不是模型输入。模型分别提交 `source_edits`、`insertions`、`visual_references`；新增页只判断位置策略、页面目的、参考视觉页及理由，代码计算 target/immutable、最终输出页码、source→output mapping、clone source 与 change ID。`append_end` 必须统一落在原稿末尾并连续编号；8 页原稿新增 3 页只能得到 P09–P11。不得为已经明确的 1–2 页局部修改生成九偏好、完整 Intake、完整 Context、完整 Storyboard 或审批文件。

用户已经把页面与要求说明清楚时，manifest 是内部执行合同，不展示整套 Storyboard、不等待完整 Storyboard 批准。只有目标页、结论、结构顺序或新增页位置仍有实质歧义时，展示对应 change 片段并请求一次最小确认。

### D. 执行路线

按以下顺序选择最小安全能力，不得并行建立第二套 PPT 后端：

1. **质量等价可证明时原生填充**：`bootstrap` 确定性提取只读 native surface library，并在同一 Revision Context 中记录源 Theme major/minor 的 Latin、East Asian、complex-script、script override 及克隆来源页有效字体；模型只选择用户要求对应的精确文字/标签、表格或经典图表 surface 及新值。controller 生成覆盖全部原稿页且保持原顺序的 confirmed fill plan，自动执行 capacity/capability check、单事务 apply、read-back、受影响页最终 PPTX PNG 与 hash。任何 selector 不唯一、文字容量 warning、表格越界、ChartEx/组合图/不安全图表 warning、read-back warning/error、字体合同漂移或 notes/integrity 变化都 fail closed；不得自动缩字、重排或降级为整页图。
2. **新增页优先克隆**：从原稿选择逻辑与容量最匹配的 Layout/页面，克隆后填充；不要凭空引入另一套画风。找不到安全承载内容的原稿版式时，才评估“仅生成受影响页”。
3. **受影响页模型重构是质量路线，不是失败降级**：只要修改可能改变信息层级、图文关系、构图平衡或可见修复策略，就从一开始选择 `affected-page-regeneration`，由模型只写该页 `candidate.svg`；代码构建可编辑 candidate、渲染真实 PNG、应用 Hard QA、原子转移并验证不可变页。不得先用 template-fill 试错再偷偷切路线，也不得重生成未受影响页。
   - 单页失败只回到该页或其必要依赖页，不得触发整稿重跑。
   - 第一轮由当前 Agent 直接完成受影响页；修改页数量小，不建立额外页面 candidate work item。
4. **不能安全合并就停止**：如果现有能力无法保留原生结构、不能把新增/重生成页安全合并，或需要修改 template-fill/Runtime/App Server 才能继续，记录阻断并向用户说明；不得用整页位图、手工 ZIP 补丁或降低门禁伪装成功。

受影响页 authoring 必须持久化到 `analysis/revision-pages/revision-<NNN>/P<NN>/`，至少保留 authoring record、候选 PPTX、preview 和局部 QA；统一 `revision-plans/revision-<NNN>.json` 只声明输出和候选页转移。`revision-apply preflight` 在写入前验证全部候选、页码、OfficeCLI 能力和 manifest 可写表面；`apply` 只允许覆盖 manifest 的目标输出页或插页，其他页 fail-closed。它先用现有 native clone 能力重建完整原稿页序，再以 OfficeCLI dump/batch 进行声明页对象转移，不建立第二套 PPT 后端。

template-fill 的底层能力与限制仍以 [template-fill-pptx.md](presentation-engine/workflows/template-fill-pptx.md) 为准；本 controller 不要求模型运行 analyze/scaffold/check/apply/validate，也不允许模型写其 plan。原稿所有页面默认保留；Core 已确认且无歧义的局部修改不要求用户再次审核完整页面序列。底层安全检查、容量检查、原生编辑性、notes 保留和 read-back 验证全部继续执行。

统一入口按当前 manifest/hash 路由：官方 `template-fill` 有 `analysis/fill_plan.json`、surface library、check/read-back report 和受影响页 preview；`affected-page-regeneration` 有逐页 candidate/preview/QA 和 apply plan。二者最终都执行 revision-integrity、全包检查和 deck-level Receipt，但都不伪造新建路线的 SVG execution journal、全稿 visible acceptance 或 scale readiness。不得手写空 manifest 或用另一条路线的产物冒充。

统一入口的关键参数固定如下，避免在正式链路中试错：

```bash
python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" revision-workflow drive \
  "<project>" --json

python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" revision-integrity \
  "<project>" "exports/<timestamped-name>.pptx"
```

`revision-integrity` 同时接受绝对路径、项目内 `exports/...` 路径，以及从当前工作目录可解析且仍位于项目内的路径；不得把同一项目目录重复拼接。

任何确定性 apply、integrity 或 receipt 命令异常时，controller 写入绑定失败 argv、phase、message 和 SHA-256 的 typed blocker，并只返回 `repair-revision-mechanical`。失败 argv 只存在于 `failure_receipt` 中作不可执行审计数据；action 不暴露 `retry_argv` 或第二套 recovery 字段，只暴露 `completion_command = revision-workflow recover-mechanical <project>`。该正式入口对已证明安全幂等的机械动作至多恢复一次。`revision-integrity` 已成功执行但报告 failed 属于证据确认的范围/完整性失败，立即在同一失败账本 terminalize，要求从 manifest 绑定的可信原稿重建；不得再次返回同一个 `run-revision-integrity`，不得把 failed active output 洗成新基线。直接重跑原失败命令即使成功也不能解锁；不得删除 state/receipt、改 phase、手工跑替代命令或伪造成功。

## 3. 局部 QA 与全包完整性

1. 对受影响页执行完整渲染、可见复核、文字容量/溢出、字体、几何、数字、来源、图表/表格 read-back 与可编辑性检查。每页 preview 和 QA 保存在本 revision 的固定页目录；deck-level `revision_qa.json` 必须逐页绑定 preview hash、active output hash 和 revision。`build-candidate` 首次生成后页面进入 review-ready：在 `review-candidate` 正式登记 Hard 前，代码拒绝再次 build，模型不得在只允许写 QA 的 action 中直接改 SVG 或刷新 candidate。Hard 问题登记后只签发一次定向 repair；修复 build 会写入页级 repair attempt，第二次复核仍有 Hard 时停止自动修复，以 `passed-with-warnings` 保留问题和当前可编辑输出供用户手调，SVG、preview 或 failure fingerprint 变化都不能重置预算。页级 warning 由 apply plan 自动带入 deck-level `revision_qa.json`，不依赖模型再次转述。只有输出不可打开/不可编辑、页数或核心事实不完整时阻断。Soft 与 Advisory 记录但不阻断交付，不得把轻微格式差异升级成整稿重跑。新增页还检查与相邻页的叙事和视觉连续性。
2. 对相邻/依赖页只做连续性与引用检查；`revision-integrity` 对不可变页确定性比较页序映射、语义 slide XML、可见文本节点、对象 ID/名称、规范化 relationships及其直接媒体/图表载荷、transition、timing 和 speaker notes。XML 空白、relationships 子节点顺序等渲染等价的序列化差异只记 Advisory；manifest 可在精确 shape id/name 上声明合法 text surface。真实语义或载荷变化仍是 Hard，不把完整逐页视觉门禁重复施加到不可变页。
3. 对全包检查页数、顺序、Theme/Master/Layout roster、媒体/图表/备注/动画关系、ZIP 完整性和 PowerPoint read-back。候选 SVG 与单页候选 PPTX 必须先符合克隆来源页字体合同；最终合并 PPTX 再按 `presentation.xml` 的真实页序检查所有修改页/新增页的有效 run font，逻辑 P09 不得假定对应 `slide9.xml`。局部候选渲染不能替代最终 PPTX 的字体与全包完整性检查。
   - 未修改页的 speaker notes 必须保持不变；修改页原有讲稿只做与改动内容一致的最小同步；原稿无讲稿时不得新增，除非用户明确要求。
4. `revision-integrity` 输出 `analysis/revision_integrity_report.json`，并检查页数、顺序、Theme/Master/Layout/Notes Master roster、源媒体保留、ZIP 完整性和最终 PPTX SHA-256。报告未通过不得签发 Receipt。
5. 正常链由 `revision-workflow drive` 自动执行 apply、integrity、finalize 和 Receipt，不手工签发。Receipt 在签发时重新计算最终 PPTX 的受影响页字体证据，并绑定 manifest/report、active export、apply plan、integrity、最终 PPTX、受影响页最终渲染 hash、字体证据、派生范围/页序、完成后的 workflow/timing snapshot、delta 及 QA artifacts；候选 preview 不能替代最终渲染。任何已签发版本仍需修改时，只运行 `revision-workflow reopen <project> --feedback "<用户原话>" [--target-slide N] --json`；它只接受 completed 且 Receipt 仍通过的 active output，归档旧链路后复制为新 base。integrity failed、无 Receipt 或 hash 失配的 active output 永远不能成为 reopen/repair 基线。
6. 只交付新的可编辑 PPTX、受影响页预览/对比、修改摘要、证据与仍存在的限制；明确原稿未被改写。

## 4. 时间与升级记录

`revision-workflow` 从 bootstrap 起自动记录 `source-inspection`、按需 `context`、`manifest`、`authoring`、`export`、`qa`、`receipt` 和 `closeout` 的真实开始、结束、失败原因和毫秒耗时，产物为 `analysis/revision_timing.json`；不得手工事后补时。无外部研究、修改 1–3 页时，首次从任务接受到可下载 PPTX 的目标为 **10–15 分钟且不得超过 15 分钟**；同一 deck 第二轮反馈以前一版为 base，目标为 **10 分钟内**。这是关键路径预算，不是跳过 Hard 门禁的许可；阶段超预算时必须从 timing/rollout 定位重复读取、重复渲染、工具试错或非目标页重做。

## 5. 必须停止

- 找不到唯一原稿、原稿不是有效 PPTX 或修改要求为空；
- 目标页无法定位且用户没有提供最小澄清；
- 新事实或结论缺少必要来源，且用户不允许或无法完成最小研究；
- template-fill 对目标对象不支持，现有受影响页回写能力又不能安全保留原生结构；
- 未受影响页发生无依据变化、原稿被写回、全包完整性失败或局部质量门禁未通过。
