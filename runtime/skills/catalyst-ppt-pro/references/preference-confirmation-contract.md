<!-- Boundary: Standalone Skill interaction contract. It defines the upfront preference-confirmation payload consumed by the Skill; it does not implement Catalyst UI, persistence, runtime, or model routing. -->

# 前置偏好确认契约

新建、重生成或重设计 PPTX 时，先在 `presentation_spec.json` 写入 `workflow_route`：1–4 页固定为 `direct-create`，5 页及以上固定为 `full-create`。同时写入 `speaker_notes=disabled|requested`，默认 `disabled`。

`direct-create` 不展示或等待九组偏好确认；Agent 仍须根据用户请求、附件和必要研究填写同一组内部规格，门禁报告标记 `confirmation_required=false` 和 `confirmation_status=not-required`，不得伪造用户确认。`full-create` 继续先执行 `intake-guidance-contract.md`，由产品前端或当前对话一次性展示九组推荐值，并通过宿主 `request_user_input` 的单题 QA 等待选择。

本确认只回答“任务怎么做”。`full-create` 在 Strategist 完成后还必须按 [deck-storyboard-contract.md](deck-storyboard-contract.md) 展示 `deck_storyboard.md` 并确认“每一页讲什么”；`direct-create` 不增加这次等待。除真实阻断、Full 逐页内容方案确认及规模合同触发的代表页视觉确认外，不新增其他阻断式确认。

## 1. `full-create` 用户必须确认的九组字段

| 字段 ID | 用户看到的含义 | 允许值 |
| --- | --- | --- |
| `scenario` | 使用场景 | 非空文本，如投委会、公司研究、行业研究、投行 Pitch、尽调、路演或董事会 |
| `core_request` | 核心诉求 | 非空文本；可选择“采用系统建议”，但用户必须确认该建议 |
| `material_policy` | 材料处理与外部研究 | `transformation_scope`: `faithful` / `restructure` / `expand`；`external_research`: `prohibited` / `allowed` / `required` |
| `length` | 页数 | `fixed`、`range` 或 `adaptive`，并携带对应页数值 |
| `consumption_mode` | 阅读模式 | `readable` / `spoken` / `balanced` |
| `information_density` | 信息密度 | `finance-dense` / `standard` / `roadshow-lean` / `custom` |
| `template_adherence` | 模板遵循程度 | 新建主链由 task manifest 确定：有模板为 `brand-recompose`，无模板为 `not-applicable`；不是模型选项 |
| `visual_style` | 视觉风格 | 非空的方向 ID 或清楚的自定义描述 |
| `image_policy` | 图片使用策略 | `none` / `user-only` / `licensed-library` / `ai-allowed` / `mixed` |

`full-create` 的九组字段在 `presentation_spec.json.confirmation.confirmed_fields` 中必须各出现一次。`direct-create` 不需要 `confirmation`，但九组业务字段本身仍须完整合法。

`strict/mirror` 只保留给明确的既有页填充/修改流程；`style-only` 只允许在原生模板门禁提供文件与哈希绑定的失败证据、并在新的用户回合明确批准降级后进入兼容路线。`complete-template-style-fallback` 必须原子更新 `intake_assessment.json`、`presentation_spec.json`、两个门禁报告和 `create_contract_receipt.json`，同时写出 `analysis/template_style_fallback_approval.json`；禁止建立第二个有效策略覆盖文件。验证器继续读取历史四值项目，但正常 Create 编译器只产生 `brand-recompose|not-applicable`。

## 2. 后台自行完成的内容

路线门禁通过后，金融 Strategist 从材料和九组规格中推导受众、汇报目的、期望行动、叙事方式、章节结构、数据截止日、品牌细节、配色、字体层级、图标、页面留白、版式家族、图表表达、公式处理、画布、生成模式和交付组合。推导项写入 `presentation_spec.json.strategist_derivations`、`design_spec.md` 和 `spec_lock.md`，并把依据写入 `assumptions`。`speaker_notes=disabled` 时不得把必要披露只放进讲稿。Full 的逐页内容进入 Storyboard 并经用户确认；Direct 在内部页纲锁定后直接交给 Executor。

只有新发现的问题会实质改变结论、违反用户明确边界、缺少必要私有资料或涉及授权/合规风险时，才允许再次询问；这属于任务阻断，不属于第二个设计确认页。

## 3. 确认凭证

以下确认凭证只对 `full-create` 必须：

```json
{
  "schema_version": 1,
  "intake": {
    "assessment_sha256": "<current intake_assessment.json sha256>"
  },
  "confirmation": {
    "status": "confirmed",
    "source": "catalyst-front-door",
    "confirmed_by": "user",
    "confirmed_at": "2026-07-20T17:30:00+08:00",
    "confirmed_fields": [
      "scenario",
      "core_request",
      "material_policy",
      "length",
      "consumption_mode",
      "information_density",
      "template_adherence",
      "visual_style",
      "image_policy"
    ]
  }
}
```

`source` 只能是 `catalyst-front-door` 或 `chat-fallback`。前者表示产品前端已完成一次确认；后者表示没有前端时，当前对话通过 `request_user_input` 完成了同一组一次性确认。普通文本、用户沉默或工具执行成功都不构成确认。

当 `source=chat-fallback` 时，`intake.assessment_sha256` 必须存在，并与已通过的 `analysis/intake_guidance_report.json` 及当前 `intake_assessment.json` 一致；没有 Intake、推荐不完整或 Intake 仍有阻断问题时，不得接受确认。`catalyst-front-door` 可由前端提交完整九组确认，但不得因此跳过确认后的正式 Context 审计。

写入后运行：

```bash
python3 "<skill-dir>/scripts/validate/preference_contract_gate.py" <project>
```

门禁会把带输入哈希的结果写入 `<project>/analysis/preference_confirmation_report.json`。报告为 `passed` 且哈希仍与当前 `presentation_spec.json` 一致，才允许进入 Strategist。

## 4. 与冻结内核的关系

- 保留冻结内核的 Strategist 语义、设计规格、Spec Lock、逐页上下文和全部 Hard 质量门禁；两条路线都直接锁定一套设计依据，不执行三方向比较。
- 外层金融 Strategist 将一次确认结果扩展为冻结内核需要的完整规划字段；不删除规划步骤，只取消重复的人机暂停。
- 不启动 `catalyst_ppt_engine.py confirm`，不生成 `confirm_ui/recommendations.json` 或 `confirm_ui/result.json`。
- `full-create` 的逐页内容方案按 `deck-storyboard-contract.md` 展示并确认；`direct-create` 不展示。
- Executor 在首页前输出的画布、字体、配色和预览地址是非阻断式执行摘要，不是新的确认，不得等待用户回复。
- 修改已确认字段会使确认报告哈希失效，必须重新执行一次合并确认；后台推导项的修正不构成新的用户偏好确认。
