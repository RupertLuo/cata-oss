<!-- Boundary: Standalone Skill interaction contract. It defines the human-readable content-confirmation handoff between Strategist and Executor; it does not implement Catalyst UI, persistence, Runtime, protocols, or slide authoring. -->

# 逐页内容方案与用户确认契约

本合同只对 `workflow_route=full-create` 构成用户阻断式确认。`direct-create` 仍须形成内部逐页页纲并接受事实、证据、密度和规格检查，但不生成供批准的 Storyboard、不展示或等待 Storyboard 批准。

本合同在 Strategist 和 Executor 之间增加一个强制内容确认闸门。它的目的不是让用户阅读机器结构，而是让用户在任何页面开始绘制前，直观确认整份汇报准备讲什么、每页为什么存在、核心观点是什么、会使用哪些证据。

`deck_plan.json` 继续作为 Executor 使用的结构化页纲；`deck_storyboard.md` 是同一页纲面向用户的完整可读投影。两者必须逐页一致。用户修改任一页面后，先同步更新两份文件，再重新展示受影响页面并取得确认；不得让展示给用户的版本与实际执行版本分叉。

## 1. Strategist 的输出

Strategist 完成 `deck_plan.json` 和 `analysis/strategist_decision.json` 后，必须在项目根目录写入 `deck_storyboard.md`。它使用自然、可扫读的 Markdown，不出现 schema、Fact ID、内部 route、composition signature 或其他机器字段。固定结构如下：

```markdown
# 逐页内容方案

## 汇报概览

- 汇报目标：...
- 核心受众：...
- 预计页数：...
- 整体叙事：...
- 用户确认重点：...

## P01 · 结论式页面标题

**页面任务**：为什么整份汇报需要这一页。

**核心观点**：希望用户确认的唯一主张。

**证据与图表**：计划展示的关键数字、事实、图表或示意；没有时明确写“不适用”及原因。

**本页结论**：读完这一页后应留下的判断。

**请确认**：本页最需要用户判断、修改或补充的事项；没有特殊事项时写“标题、观点和内容范围是否准确”。
```

每页都必须包含“页面任务、核心观点、证据与图表、本页结论、请确认”五项。标题与 `deck_plan.json` 完全一致，页码从 P01 连续排列。每页的“核心观点”必须完整包含当前 `deck_plan.json.slides[].key_message` 原文；可以在其前后补充面向用户的解释，但不得改写成只表达相近含义的另一句话。内容应足够具体，使用户无需打开附件或 JSON 就能判断是否同意；不得用“待补充”“按页纲展开”之类占位语代替内容。

## 2. 直接在对话中展示

写完后先运行：

```bash
python3 "<skill-dir>/scripts/validate/deck_storyboard_gate.py" <project> --draft-only
```

草案门禁通过后，读取 `deck_storyboard.md`，把**完整 Markdown 正文直接作为当前对话消息**展示。随后必须按 workflow action 的 `user_input` 调用宿主 `request_user_input`，弹出“确认并制作 / 调整内容”单题 QA；Skill 不生成 HTML、不启动旧 Confirm UI，也不要求用户点击文件。不得只发送摘要、文件路径、下载链接或普通文本问题。

QA 的首个选项用于批准；需要修改时，用户可选择第二个选项，或使用宿主自动提供的自由输入说明具体变更，例如：

- `全部确认，继续制作`；
- `P03 的结论改为……，其他页确认`；
- `删除 P07`；
- `合并 P08 和 P09`；
- `先调整整体顺序，再给我确认一次`。

Agent 不得从沉默、含糊回复或历史偏好推断批准。尤其是：九项偏好的 QA 选择发生在 Storyboard 展示之前，只能批准前置偏好，**绝不能复用为 Storyboard 批准**。完整 Storyboard 展示后必须调用新的 QA；只有选择“确认并制作 (Recommended)”可以批准当前 Storyboard。选择“调整内容”或填写其他内容时，更新 `deck_plan.json`、`deck_storyboard.md` 和受影响的 Strategist 产物，重新展示后再次调用 QA；涉及页数、章节顺序、前后结论或跨页依赖时，重新展示完整方案。仅局部措辞变化且不影响其他页时，可以只重新展示受影响页面，但最终批准凭证仍必须绑定完整当前文件。

## 3. 确认凭证

用户明确确认后，写入 `analysis/storyboard_approval.json`：

```json
{
  "schema": "catalyst.deck-storyboard-approval.v2",
  "status": "approved",
  "approved_by": "user",
  "approved_at": "2026-07-24T16:30:00+08:00",
  "approval_source": "conversation",
  "user_response": "确认并制作 (Recommended)",
  "user_response_scope": "current-storyboard",
  "user_response_received_at": "2026-07-24T16:29:58+08:00",
  "approved_pages": ["P01", "P02"],
  "storyboard_sha256": "<deck_storyboard.md sha256>",
  "approval_fingerprint": "<storyboard + Planning semantic input + visible page projection sha256>",
  "conversation_presentation": {
    "format": "markdown",
    "storyboard_sha256": "<对话中展示版本的 sha256>",
    "presented_at": "2026-07-24T16:28:00+08:00"
  }
}
```

`user_response_received_at` 必须晚于 `conversation_presentation.presented_at`，`approved_at` 不得早于用户回复时间。三个时间均使用带时区的真实当前时间；不得把 Storyboard 生成前的九偏好回复重新抄入本凭证，也不得为了过门禁倒填时间。

模型不得手写上面的完整对象。Workflow 的 `await-storyboard-approval` action 只接受 `user_response`、`presented_at`、`user_response_received_at` 三个语义字段；提交 `complete-storyboard-approval` 后，确定性代码绑定 schema、页码、Storyboard hash、Planning semantic hash、可见页投影与批准时间并生成正式对象。然后由 controller 运行：

```bash
python3 "<skill-dir>/scripts/validate/deck_storyboard_gate.py" <project>
```

在展示前，Planning compiler 必须先运行本合同的 draft gate 与 `scale_readiness_gate.py --storyboard-draft-only`；事实密度、证据映射、重复事实、source binding 和 Planning semantic fingerprint 必须全部通过，不能批准后静默补规划。`analysis/storyboard_approval_report.json` 为 `passed` 后，controller 才允许运行正式 `scale_readiness_gate.py` 或 Executor。批准凭证绑定对话中展示的完整 `deck_storyboard.md`、Planning semantic input、完整页码列表，以及门禁从当前页纲核对出的可见页码、标题和核心观点；上述语义变化会使批准失效。仅机器编译产物的内部重排且 semantic input 未变化时，不重新索要用户批准，但仍须重新运行新鲜度门禁。不得手改哈希、复用与语义不一致的旧批准或由 Agent 代替用户确认。

## 4. Executor 边界

Executor 只能在已批准内容范围内决定空间构图、信息层级、视觉载体和细节样式。它不得擅自改变页面的核心观点、关键数字、内容范围、页序或结论。若批准内容在当前页无法达到可读性、密度或模板约束，返回 Strategist 重新整理并让用户确认变更；不得通过静默删减、缩小字号或把内容藏进讲稿解决。

Storyboard 只确认“讲什么”和逐页逻辑；正常新建不生成三套视觉方向、不要求代表样页确认。用户明确要求视觉方案探索时另行处理，但不得把它改造成页数触发的正常主链门禁。
