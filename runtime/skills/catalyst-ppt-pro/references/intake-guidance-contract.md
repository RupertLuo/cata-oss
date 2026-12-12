<!-- Boundary: Standalone Skill interaction contract. It owns the UI-independent intake, novice guidance, preliminary material audit, and recommendation handoff; it does not implement Catalyst UI, storage, Runtime, model routing, or deep research. -->

# Intake 与零知识用户引导契约

本层是新建、重生成或重设计 PPTX 的第一步。用户不需要知道文件角色、Context 标准、页面配方、Strategist 或任何内部字段。即使用户只上传附件并说“帮我做一份 PPT”，本 Skill 也必须主动盘点材料、解释当前理解、形成九组推荐值，并把用户需要回答的内容压缩为一次确认或至多三个真正阻断的问题。

## 1. 固定顺序

1. 读取用户原始请求、附件引用和宿主已提供的结构化偏好；不要要求用户先填写 JSON、命名配方或手工建立项目目录。
2. 先确定最小充分的目标页数和路线。`direct-create` 不展示九组确认并继续执行；`full-create` 在任何命令、项目创建、附件正文读取、模板深析或外部研究前，仅根据可见请求和附件清单形成九组建议。
3. `full-create` 按“已识别—Context 状态—系统建议—需要确认”一次性呈现；材料不足和需要公开研究写成后台补足说明，不形成第二个问题。呈现后必须调用宿主 `request_user_input` 弹出单题 QA，不能只在正文末尾要求用户回复。选择“按建议继续”才形成确认；选择“调整建议”或填写其他内容时，只修改用户点名的项目，重新呈现后再次弹出同一 QA。
4. `direct-create` 立即继续；`full-create` 获得确认后才运行环境检查并建立项目。仅审查用户提供的材料，生成 `<project>/intake_assessment.json`；此时仍不浏览网络、不调用研究 Skill，也不补造事实。
5. 运行 `intake_guidance_gate.py`。结构错误只修复内部产物；只有九组建议的实质内容发生变化时，旧确认才失效并需要重新确认。
6. 写入 `presentation_spec.json`，其中 `intake.assessment_sha256` 必须绑定当前 `intake_assessment.json`，再运行偏好确认门禁。
7. 进入 `context-orchestration.md` 执行正式 Context 审计、必要的外部研究和证据归一。初步审查不能冒充正式上下文包。

如果 Catalyst 前端已经完成九组确认，使用 `catalyst-front-door`：消费前端提交的用户目标、附件引用与确认值，不再重复聊天确认；仍要建立材料盘点，并在后续正式 Context 审计中校验其充分性。前端不能替代深度 Context 门禁。

## 2. `intake_assessment.json`

至少包含：

- `schema_version`: `1`；
- `interaction_mode`: `chat-fallback` 或 `catalyst-front-door`；
- `prepared_at`: 带时区的 ISO 8601 时间；
- `user_request`: 用户原始请求的忠实摘要，不替用户扩张任务；
- `pre_confirmation_research_performed`: 必须为 `false`；
- `material_inventory`: 当前附件及角色识别；
- `preliminary_context`: 当前理解、材料丰富度和初步缺口；
- `recommendations`: 九组确认字段的完整推荐值；
- `recommendation_rationales`: 九组推荐各自的一句依据；
- `blocking_questions`: 只有用户才能回答、且会实质改变任务的最少问题；
- `guidance`: 用户可见交互约束；
- `status`: `ready-to-confirm` 或 `blocked`。

材料清单的每项包含：

- `material_id`, `display_name`, `reference`, `format`；
- `role`: `content-source`, `template`, `brand-asset`, `historical-reference`, `unclassified`；
- `readability`: `readable`, `unsupported`, `missing`；
- `role_basis`: 角色判断依据；
- `supports_topics`: 当前可支持的主题，可以为空。

不要仅根据扩展名把所有 PPTX 都判成模板。用户表述优先，其次看母版、版式重复性、文本密度和文件内容；仍有歧义时保留 `unclassified` 并提出一个具体问题。模板、质量参考和内容来源必须分开：模板只提供品牌与原生继承；质量参考以 `historical-reference` 登记，并在 `role_basis` 中明确写明只提供品牌中立的丰富度/完成度 benchmark；`content-source` 才支撑当前任务事实。同一文件确有多个用途时分别登记材料项并说明允许复用范围，不得因为它是模板就自动把其业务页当作当前内容或丰富度基准。

`preliminary_context` 至少包含：

- `inferred_scenario`, `inferred_core_request`；
- `audience`, `decision_or_action`，无法判断时为 `null`；
- `material_richness`: `sufficient`, `partial`, `insufficient`；
- `recognized_topics`；
- `gaps`: 每项含 `gap`, `criticality`, `resolution_owner`, `reason`。`criticality` 只能是 `critical` 或 `supporting`，不得使用 `high`、`medium`、`low` 等近义值；`resolution_owner` 只能是 `background` 或 `user`。

本层只判断“现有材料能否支持任务和推荐”，不生成正式事实库，也不因为故事线需要而选择未经核验的数字。

### 2.1 确定性允许值

以下 JSON 与 `intake_guidance_gate.py` 的允许值保持一致。生成 Intake 时直接使用这些值，不得自行改写、翻译或发明近义枚举：

```json
{
  "interaction_mode": ["chat-fallback", "catalyst-front-door"],
  "material_inventory.role": ["content-source", "template", "brand-asset", "historical-reference", "unclassified"],
  "material_inventory.readability": ["readable", "unsupported", "missing"],
  "preliminary_context.material_richness": ["sufficient", "partial", "insufficient"],
  "preliminary_context.gaps[].criticality": ["critical", "supporting"],
  "preliminary_context.gaps[].resolution_owner": ["background", "user"],
  "recommendations.material_policy.transformation_scope": ["faithful", "restructure", "expand"],
  "recommendations.material_policy.external_research": ["prohibited", "allowed", "required"],
  "recommendations.length.mode": ["fixed", "range", "adaptive"],
  "recommendations.consumption_mode": ["readable", "spoken", "balanced"],
  "recommendations.information_density": ["finance-dense", "standard", "roadshow-lean", "custom"],
  "recommendations.template_adherence": ["strict", "brand-recompose", "style-only", "not-applicable"],
  "recommendations.image_policy": ["none", "user-only", "licensed-library", "ai-allowed", "mixed"],
  "status": ["ready-to-confirm", "blocked"]
}
```

上表四值是验证器对历史项目和显式恢复结果的兼容读取集合，不是正常 Create 的模型选项。正常 Create compiler 只生成 `brand-recompose|not-applicable`。

`analysis/create_contract.json.field_contract` 与每次 Intake workflow action 必须直接携带完整
语义输入结构：模型拥有的枚举、八个 `recommendation_rationale_keys`、`material_inventory_item`、
`preliminary_gap_item` 以及按路线区分的 `confirmation` 形状。`template_adherence` 及其 rationale
由编译器根据 task-local `ppt-pro-inputs/manifest.json` 生成，不出现在模型输入里；其余八个
rationale 键为空值脚手架，内容仍由模型逐项填写。结构不完整时 action 必须一次返回全部 `semantic_input_issues`，模型只修
这些缺项后重新调用 `workflow drive`，不得猜 parser、逐个试枚举或反复运行 compiler。

编译器只归一化大小写、空格和下划线等无歧义词法变体；`high`、
`diagram-and-data-first` 一类不在返回允许值中的描述不得被猜测映射，必须按 `field_contract`
改写。`preliminary_context.gaps[]` 必须是带 `gap`、`reason`、`criticality` 和
`resolution_owner` 的对象，不能使用字符串数组。

`recommendations.length` 必须采用与 `mode` 对应的精确字段名：

```json
{"mode": "fixed", "slides": 3}
```

```json
{"mode": "range", "min_slides": 8, "max_slides": 12}
```

```json
{"mode": "adaptive", "target_slides": 10}
```

`adaptive.target_slides` 也可以为 `null`。不得把这些字段写成 `pages`、`min_pages` 或 `max_pages`。封面是否计入总页数可在用户请求、推荐依据或额外说明字段中表达，但不能替代上述确定性页数字段。

### 2.2 最小合法片段

以下片段展示最容易写错的 `preliminary_context` 与九组 `recommendations` 的合法形状；真实 Intake 仍须包含本节前文列出的全部顶层字段：

```json
{
  "preliminary_context": {
    "inferred_scenario": "投委会汇报",
    "inferred_core_request": "形成三页行业机会判断材料",
    "audience": "投委会委员",
    "decision_or_action": "决定是否进入下一步验证",
    "material_richness": "partial",
    "recognized_topics": ["行业趋势", "竞争格局"],
    "gaps": [
      {
        "gap": "缺少可核验行业数据",
        "criticality": "supporting",
        "resolution_owner": "background",
        "reason": "用户禁止外部研究，后续只能明确标注为待验证假设"
      }
    ]
  },
  "recommendations": {
    "scenario": "投委会汇报",
    "core_request": "形成三页行业机会判断材料",
    "material_policy": {
      "transformation_scope": "restructure",
      "external_research": "prohibited"
    },
    "length": {
      "mode": "fixed",
      "slides": 3
    },
    "consumption_mode": "balanced",
    "information_density": "finance-dense",
    "template_adherence": "not-applicable",
    "visual_style": "深色专业金融风格",
    "image_policy": "none"
  }
}
```

## 3. 推荐与提问规则

`recommendations` 必须完整包含 `preference-confirmation-contract.md` 的九组字段，并满足其允许值。推荐遵循以下优先级：

1. 用户明确表达；
2. 用户上传的模板、品牌资产、质量参考和历史材料；
3. 场景与阅读方式的金融专业惯例；
4. `assets/templates/finance-defaults.json`。

每项推荐都要在 `recommendation_rationales` 中说明依据。没有模板时主动推荐适合场景的金融视觉方向，不要求用户提供模板；模板角色不确定时不得推荐 `strict`。模板只影响品牌与结构策略，不得因为源模板页面简洁而推荐更低内容密度、较少研究范围或更少证据。用户另给优质参考稿时，将其作为 `historical-reference` 单独登记，并在 `role_basis` 中明确标注质量 benchmark，与目标模板分别记录。

`blocking_questions` 最多三个，并且必须同时满足：

- 无法从用户表述或附件合理推断；
- 后台研究无法替代用户决定或私有资料；
- 不回答会改变使用场景、核心结论、材料边界或合规权限。

每个问题包含 `question_id`, `question`, `reason`, `impact`。存在无法分类的材料时必须提出一个具体的分类问题，不能静默忽略。

页数、密度、阅读方式、视觉风格等均应先给推荐值，不得因为用户没有主动指定就逐项追问。内部术语不得出现在用户提示中：把 Context Orchestrator、Strategist、Spec Lock、route、recipe 和 gate 转译成普通业务语言。

## 4. 无前端时的单轮呈现

按以下四段呈现，内容简洁但不省略必要信息：

1. **已识别**：任务理解、内容材料、模板/品牌资产、质量参考、历史参考和无法分类的文件，并说明模板负责品牌、质量参考负责丰富度、内容材料负责事实；
2. **Context 状态**：材料丰富度、能够支持的主题、后台可补足项和必须由用户补充项；
3. **系统建议**：九组推荐值及关键理由；
4. **需要确认**：展示完上述内容后调用以下宿主 QA；不得用普通文本提问代替弹窗。

```json
{
  "questions": [
    {
      "id": "intake_preferences",
      "header": "偏好确认",
      "question": "是否按以上九组建议继续？",
      "options": [
        {
          "label": "按建议继续 (Recommended)",
          "description": "确认全部建议并开始建立项目。"
        },
        {
          "label": "调整建议",
          "description": "说明需要修改的项目，更新后重新确认。"
        }
      ]
    }
  ]
}
```

必须以 `request_user_input` 调用上述 `questions`。只有首个选项构成确认；第二个选项或宿主自动提供的自由输入只构成修改意见。宿主未暴露该工具时，`full-create` 停止并说明缺少确认能力，不得把普通消息或用户沉默冒充弹窗选择。

首次建议前只能基于可见请求和附件清单识别真正阻断；公开资料不足、需要外部研究、页面细节尚未规划均不是阻断。`status=blocked` 只用于必须由用户提供的私有资料、授权或合规决定。项目建立后的门禁报告若仅有结构错误，修复内部产物即可，不得追加一次用户确认。

`guidance` 必须包含：

```json
{
  "accept_phrase": "按建议继续",
  "allow_partial_override": true,
  "max_blocking_questions": 3,
  "internal_terms_hidden": true
}
```

## 5. 新鲜度与失败规则

- 新增、删除或替换附件，或用户改变任务目标后，旧 Intake 报告立即失效；必须重新盘点和推荐。
- 用户确认时，`presentation_spec.json.intake.assessment_sha256` 必须等于当前 Intake 门禁报告中的输入哈希。
- `chat-fallback` 缺少通过的 Intake 报告、九组推荐、推荐依据或用户真实确认时，偏好门禁必须失败。
- 不得自动写入 `confirmed_by=user`，不得把模型建议、用户沉默或“继续执行”工具结果冒充用户确认。
- Intake 只拥有入口引导。正式研究、事实核验、故事线、版式和生成仍分别属于 Context Orchestrator、Strategist 与 Executor。
