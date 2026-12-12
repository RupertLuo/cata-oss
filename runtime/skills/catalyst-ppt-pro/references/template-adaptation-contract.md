<!-- Boundary: Standalone Skill template-adaptation contract; defines deterministic separation and recomposition of existing editable slide content with a user-supplied target PPTX template. It does not author business content, own Catalyst product state, or modify Workbench/App Server/Runtime. -->

# 既有 PPT 向任意用户模板迁移合同

## 1. 能力目标

当用户已经有一份内容和构图基本完成的 PPT，并另外提供一份目标模板时，系统应把
源稿的可编辑内容层迁入目标模板的原生
`Theme → Slide Master → Slide Layout → Slide` 图谱，而不是重新截图、整页贴图、
复制目标模板某张业务页，或把目标 Logo/页眉逐页画到 Slide 层。

本能力与具体品牌无关。国泰海通、华泰、中金、企业自有模板或其他合法提供的 PPTX
均使用同一流程；品牌资产始终来自当前用户提供的目标模板，不进入通用发行包。

## 2. 适用与不适用

适用：

- 已完成内容稿切换券商、公司或年度模板；
- 多来源项目页归入统一 house style；
- 旧模板升级到新版 Master/Layout；
- 平面或页面复制型稿件恢复为可继续编辑的原生模板结构。

不适用：

- 源稿正文仍需大幅研究、改写或重构；此时走正常生成主链；
- 用户只有截图或 PDF 且要求恢复可编辑元素；此时先走图片/PPTX逆向还原能力；
- 目标模板缺少可辨认的内容区或结构损坏，且用户未批准派生 Layout 或 style-only；
- 用户无权使用目标模板、Logo或其他品牌资产。

## 3. 两类判断必须分离

Agent/Strategist 负责语义判断：

- 每页角色：封面、目录、章节、正文、比较、结尾；
- 源页哪些组是业务内容，哪些组是旧品牌外壳；
- 目标 Layout 选择；
- 是否需要内容重排、派生 Layout 或用户确认。

确定性工具只执行已声明的迁移规格：

- 校验源页、目标 Layout 与资产指纹；
- 删除明确列出的旧品牌组；
- 复制明确列出的 Slide-local 内容组；
- 将标题/副标题等明确绑定到目标 placeholder；
- 重定向项目内合法资产路径；
- 生成待审候选并证明没有整页位图、品牌重复或继承层退化。

工具不得根据文本内容猜业务结论，不得自行选择品牌元素，也不得编写或润色正文。

## 4. 项目产物

项目先由 Agent 写入 `analysis/template_adaptation_spec.json`，schema 为
`catalyst.template-adaptation-spec.v1`。至少包含：

- `source_workspace`：源稿可编辑 SVG 工作区；
- `target_workspace`：已通过原生模板预处理的项目根；
- `pages[]`：输出页、源 SVG、目标 `layout_key`、目标 Layout SVG、页面角色；
- 每页显式 `source_brand_ids` 与 `content_ids`；
- 可选 `placeholder_bindings`、`text_extracts`、`additional_fragments`、`asset_roots`；
- 需要人工处理的 `recompose_required` 与理由。

`template-adaptation-plan` 生成
`analysis/template_adaptation_plan.json`，绑定规格、源 SVG、目标 Layout、模板继承计划
和目标模板清单的当前 SHA-256。

`template-adaptation-candidate` 只允许写入
`analysis/template-adaptation/candidates/P<NN>.svg`。候选通过门禁和人工复核后，主 Agent
仍须在该页 `author-page begin → complete` 租约内直接写入正式 `svg_output/P<NN>.svg`。
候选工具不得直接写 `svg_output/`，从而不绕过页面作者来源边界。

## 5. 迁移不变量

每个候选必须同时满足：

1. 根节点 Master/Layout 身份与目标 Layout 一致；
2. 目标 Master/Layout 固定层和 placeholder 合同保留；
3. `source_brand_ids` 不出现在候选中；
4. 每个 `content_id` 仍为可编辑 SVG 图元或合法原生 payload，不得栅格化为整页图片；
5. 目标模板已有的 Logo、页眉、页脚、页码和装饰不得在 Slide 层重复；
6. 封面、正文、章节、结尾只能使用角色兼容的目标 Layout；
7. 源稿内容结构和页面差异默认保留，只有 `recompose_required=true` 才允许重新构图；
8. 目标模板或源页发生变化后旧计划和候选立即失效。

## 6. 失败与人工确认

以下情况必须停止自动迁移并要求 Agent/用户判断：

- 源品牌层与业务内容无法可靠分离；
- 目标 Layout 内容安全区不足，必须缩字、裁切或大幅改变图表；
- 封面或结尾的 Logo 只存在于源模板业务页，无法确认是否为模板资产；
- 页面角色与目标 Layout 不兼容；
- 候选出现整页位图、模板资产重复、文字丢失、字体替换或几何越界。

迁移成功只证明结构候选可用，不等于整稿质量已经通过。正式页面仍需代表页确认、逐页
渲染复核、golden parity、模板继承、几何、文本和最终生成路由门禁。
