<!-- Boundary: Standalone Skill template contract; defines uploaded-PPTX Master/Layout handling and deterministic evidence, not Workbench UI, Runtime, storage, or release behavior. -->

# 用户 PPTX 原生模板继承合同

当用户说“使用这个 PPT 模板”时，默认含义是保留 PowerPoint 的原生
`Theme → Slide Master → Slide Layout → Slide` 继承关系，不是只借颜色、字体和 Logo。
用户口语中的“母版”包含 Master 与 Layout 两层：每页共同品牌框架通常分布在两层，
不能因为元素不在 `slideMaster*.xml` 就把它误判成普通页面内容。

本合同只定义品牌与结构继承，不授权模板业务页决定新稿的内容深度或丰富度。凡同时存在
模板、质量参考或新主题内容，必须先执行 [brand-richness-decoupling-contract.md](brand-richness-decoupling-contract.md)：
保留原生品牌壳与内容区安全边界，但由质量参考或 Skill 默认标准决定完成度，由当前材料和
获准研究决定事实、页数与叙事。

## 1. 用户策略与导出策略

正常 Create 不把下表作为模型选择矩阵。编译器只根据 task-local input manifest 产生两种结果：有模板为 `brand-recompose`，无模板为 `not-applicable`。`strict/mirror` 只供明确的既有页面填充/修改；`style-only` 只是在原生结构不可用且用户明确批准后的降级能力。历史项目仍按下表兼容读取。

| `presentation_spec.template_adherence` | 内部复用范围 | 导出结构 | 允许行为 |
| --- | --- | --- | --- |
| `strict` | `mirror` | `structured + strict` | 复制原生页面/版式，只替换允许的内容 |
| `brand-recompose` | `layout` | `structured + adaptive` | 保留源 Theme/Master/Layout 品牌壳，在内容区重组新页面 |
| `style-only` | `style` | `flat` | 仅提取视觉语言；用户必须明确确认 |
| `not-applicable` | 无 | `flat` | 没有模板 |

`strict` 或 `brand-recompose` 不得静默写成 `template_mode=style-only`、
`template_reuse_scope=style` 或 `pptx_structure.mode=flat`。模板不适合时只能停下，
选择更合适的源版式、建立有记录的派生 Layout，或在模板能力门禁失败后返回
`await-template-style-fallback-approval`。后者必须展示当前失败证据并等待新的用户回合；
用户同意后只允许调用 `complete-template-style-fallback`，由编译器写入哈希绑定的
`analysis/template_style_fallback_approval.json` 并原子重绑既有 Create 权威产物，然后
继续同一项目。Agent 不得直接改 `presentation_spec.json` 或另建覆盖状态。

## 2. 上传模板预处理与生成时安装

Workbench 新上传个人模板时由上传请求触发一次后台 Frame Pack 编译。编译器只让模型选择
`cover`、`body`、`toc`、`section`、`ending` 的源页码，随后由确定性工具生成不超过五个
清洁 Frame、派生 Layout、安全区、品牌 profile、原生结构、资产和哈希清单。Core 持久化
原始 PPTX 与 Frame Pack，但后续生成任务只物化并暴露 Frame Pack。

正常新建任务只执行一次安装入口：

```bash
python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" template-frame-install \
  "<task>/ppt-pro-inputs/template/frame-pack" "<project>"
```

该入口先验证完整文件清单与哈希，再把角色 Frame 投影为现有 structured authoring 的
prototype 与派生 Layout，安装 task-local brand profile。它不读取原 PPTX，不运行角色分析、
profile completion、`template-import`、`template-materialize` 或 `template-prepare`。普通正文页
重复使用 `body`；可选角色只在 Frame Pack 存在且当前故事需要时使用。

以下原始 PPTX `template-prepare` 路线只兼容历史 source-only task 输入和开发诊断；当前
Workbench 的 ready 模板不得进入该路线。

历史预处理开始前先查找带 `source_pptx_sha256` 和分析版本的
`analysis/template_brand_profile.json`。指纹相同且字段足以覆盖当前页面角色时，复用品牌、
字体、配色、页眉页脚、标题安全区和 Layout 角色分析，不重复理解整份模板的业务正文。
下列命令仍负责为当前项目安装和验证原生结构；它们不是再次把模板业务页当作内容来源。

历史 source-only 输入在 Strategist 之前只调用一次原子模板准备入口：

```bash
python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" template-prepare \
  "<project>" "<source.pptx>"
```

该入口按固定顺序复用既有 `template-import`、`template-authoring-view`、
`template-materialize` 与 `template-layout-definitions`，并确定性写入
`template_source/template_manifest.json`。Agent 不得逐条重放、手抄 manifest、
复制 import 目录或修补相对路径；失败时入口清理本次新建文件，保留进入前项目内容。

历史 source-only 模板的原始取证与安装后的可执行模板必须分区：

- `<project>/template_source/` 保存上传原件、导入工作区和取证清单；
- materializer 在项目根生成 `<project>/templates/`、`<project>/images/` 等可移植资产；
- `template-layout-definitions` 为源图谱中的每个 Layout 生成一个只含 Master/Layout
  固定层与 placeholder 的 `templates/layout_<layout-key>.svg`；即使某个 Layout 在源文件
  中已有业务页使用，也不得拿整张业务页充当 Layout 定义；
- `template-profile prepare` 随后投影紧凑的 task-local 语义输入：Core 以稳定 ID+SHA
  识别的 builtin 直接安装已审阅 profile；其他模板只进入一次模型语义 completion，再由
  `complete-template-profile` 编译写入 `<project>/analysis/template_brand_profile.json` 与
  `<project>/templates/design_spec.md`。Agent 不得直接手写或修补这两个机器绑定产物；
- 不得把 import 输出和 materialized `templates/` 写进同一目录，否则会发生覆盖或
  把解析中间件误当成交付模板。

历史 source-only 路线的 `template_manifest.json` 至少声明：

- `source_pptx` 与 `source_pptx_sha256`；
- `import_workspace`、`native_structure`、`structured_workspace`；
- `template_graph_policy`，表示编译模板包保留的源图谱，上传 PPTX 默认
  `preserve-complete`；它不等于每次导出都要重新读取或携带全部 Layout；
- 可供 Strategist 选择的 prototype 与 `source_slide` 映射。

Frame Pack 路线使用 `template_graph_policy=compiled-frame-pack`：`source_pptx` 只保留为
不可物化的来源标识，原件真实性由项目根的 Core registry receipt、
`source_pptx_sha256` 和 Frame Pack 清单共同证明。该路线不得要求或补造
`template_source/source.pptx`、`template_source/import/source_template.pptx`；Planning、
scale readiness 与继承门禁必须读取 task-local Frame Pack、native structure、profile、
execution manifest 和 receipt。其 prototype 只声明可复用的 Master/Layout 身份；
`source_slide` 仅保留在 Frame Pack 与 execution manifest 中作为编译来源证明，不得把源业务页
重新分类为严格页面复用。

Frame Pack 或历史 `analysis/template_brand_profile.json` 还必须明确区分：可继承品牌资产、可用 Layout/安全区、
禁止复制的源业务内容以及需要派生 Layout 的条件。源文件指纹、分析版本、品牌规范或页面
角色需求变化时旧 profile 失效。同一任务内 profile 新鲜时直接复用，不做无必要的全稿语义
解析；builtin 由 Core ID+SHA 跨任务命中 Skill 发布物。个人模板 profile 由 Core-owned
Frame Pack 持久化；Skill 不得私建全局缓存或跨任务目录。

清单位于 `<project>/template_source/template_manifest.json`。其中相对路径以
`template_source/` 为基准；canonical `structured_workspace` 指向项目根。门禁仍可读取
早期项目把清单放在 `templates/`、把 materialized workspace 放在
`templates/structured/` 的旧结构，但新项目不得继续生成旧结构。

`approved-subset` 只允许在模板存在损坏/不兼容 Layout 时使用，并必须写入
`subset_approval`，说明排除范围、理由和用户授权。不得把“文件太大”作为静默裁剪理由。

## 3. Strategist 与执行锁

Strategist 为每个输出页选择一个 workflow `completion_schema` 列出的
`prototype_choice`。模型只提交 prototype ID；`complete-planning` 根据当前
`template_manifest.json` 确定性绑定页码与 `source_slide`，并把映射写入只读的
`analysis/planning_contract.json`。该选择只形成编译器拥有的
`template_layout_binding`；正文 `layout_prototype` 固定为 `free-design`，不能把
`frame_body` 或源 Layout 的留白拓扑当成内容构图指令。新建 PPT 主链内部随后只运行：

```bash
python3 "<skill-dir>/scripts/render/catalyst_ppt_engine.py" project \
  compile-planning-contract "<project>"
```

该编译入口复用现有 template inheritance plan，并将源页确定性解析为：

- `master_key` / Master picker name；
- `layout_key` / Layout picker name；
- materialized prototype；
- Layout 受保护形状下限、占位符和品牌资产哈希；
- 完整 Master/Layout 图谱及源文件指纹。

Agent 不得另跑 `template-inheritance-plan`、读取其源码或手写下面的机器字段；独立命令只保留
给诊断与历史项目。编译后的 `spec_lock.md` 必须包含 `page_pptx_layouts` 与 `page_layouts`，并登记所有实际被页面
选择的 `pptx_masters`、`pptx_layouts`。`strict/mirror` 的导出应用策略为
`preserve-complete`，即使某个 Layout 没有发布页也要注册在最终 PPTX 中；
`brand-recompose/layout` 的导出应用策略为 `selected-layouts`，只让当前成稿实际选择的
Master/Layout 进入导出关键路径和最终文件。两种策略都消费同一个完整编译模板包，
不得以导出裁剪为由删除包内未使用的 Layout。

## 4. 页面作者边界

结构化页面必须从 materialized prototype 开始，并保留根节点
`data-pptx-master*`、`data-pptx-layout*`、Master/Layout 固定层和 slot 合同。

- Master/Layout 已拥有的 Logo、顶栏、页码、侧边装饰、页脚和品牌图片不得在
  Slide 层再次绘制；
- 从 `templates/` prototype 复制到 `svg_output/` 时，prototype-local `assets/` 必须
  同步复制到输出页可解析的位置，或将 `href` 规范化为仍指向同一资产的项目相对路径；
- 新标题、正文、图表和页面专属图形只进入 slot 或 Slide-local 内容层；
- `brand-recompose` 可以重组内容区，但不能把品牌壳改成逐页 SVG；
- `brand-recompose` 的内容区构图由当前任务逻辑、Skill 布局语法与丰富度 benchmark 决定；
  源模板的留白、卡片数量和业务页面复杂度不是上限；
- Frame prototype 只提供 Master/Layout 固定层、安全区和受保护资产；页面主图、表格、矩阵、
  证据模块和正文字号不能从 Frame 的空白分布推导；
- 需要新增固定框架时建立新的显式派生 Layout，并在执行锁和计划中登记，不能复用
  原 key 隐藏结构变化。
- 禁止页面完成后再用另一个 materialized prototype 或模板根节点替换现有 SVG 根，
  然后只把旧稿的部分 Slide-local `<g>` 追加回来。占位符 bounds、文字基线、内边距
  与页面本地元素属于同一个坐标系统；这种“换骨架、搬局部内容”的修复会静默破坏
  已完成构图。若结构身份确需修复，必须重新打开该页 author lease，从计划指定的
  materialized prototype 重新完成整页，并重新执行 render、几何门禁、review 与
  complete；不得用项目脚本批量改写 `svg_output/`。

## 5. 导出与门禁

`refinement-closeout` 在可编辑 PPTX 导出后、最终生成路由前运行
`template_inheritance_gate.py --phase post-export`。门禁解包 OOXML 并验证：

在继承门禁之前，导出器必须先建立并保留
`exports/template_clean_export_base.pptx`。该基底与最终文件拥有相同的 Theme、Master、
Layout roster 和逐页 Layout relationship，但不含任何 Slide-local 业务图形、图片、分组、
文字、动画或正文讲稿。materialized prototype 可以为了 authoring 对照保留原稿业务内容，
但只能放在显式隐藏子树中；SVG→DrawingML 转换器必须把隐藏父节点视为整棵不可导出子树，
不得逐个展开其可见子元素。原生 preset/custom geometry carrier 的 `visibility=hidden` 是
传输协议例外，只能在带完整 `data-pptx-part=geometry`、对象类型和 frame 元数据时恢复。

随后运行 `export_surface_gate.py`，逐页比较 authored SVG 隐藏根、conversion trace 和最终
Slide-local OOXML shape id，并验证干净基底。报告缺失、过期、隐藏根未产生 subtree skip、
最终 PPTX 出现 trace 之外对象，或隐藏模板长文本重新出现时必须 fail-closed。

结构化模板项目的导出固定携带 `--no-image-optimize`，使 Master/Layout 品牌图片与
上传原件保持可用 SHA-256 逐字节验证；普通无模板项目仍可使用图片优化。关系表中未被
对应 XML 实际 `r:embed` / `r:link` 引用的残留关系不计为 Slide 层重复资产。

1. `preserve-complete` 的 Master/Layout 数量、picker name 与父子关系没有退化；
   `selected-layouts` 的实际使用 Master/Layout 均存在且父子关系正确；
2. 每张 Slide 引用计划指定的 Layout，Layout 再引用计划指定的 Master；
3. 受保护 Layout 的形状数量和品牌资产哈希仍在继承层；
4. 继承品牌资产没有在 Slide relationship 中重复出现；
5. 每个最终 SVG 的 Master/Layout 根身份与计划一致，且未混入 flat page-role；
6. 报告与当前计划、SVG 和最终 PPTX 哈希一致。

任一项失败时，成品只能作为开发诊断文件，不能交付。`generation_route_gate.py`
会重新执行 post-export 验证，防止手工把报告字段改成 `passed`。

## 6. 模板质量分级

- **原生可复用**：Master/Layout 已承载品牌框架，直接走本合同；
- **页面复制型**：多页重复品牌对象只存在于 Slide 层，先建立派生模板工作区并将
  经指纹确认的共同对象提升到 Layout；保留源文件与规范化报告；
- **纯视觉参考**：无法恢复可靠继承结构。只有用户明确同意后才能改为
  `style-only`，且交付说明不再声称保留原生模板。

模板分类、提升或降级都必须发生在正式 authoring 前。不得等页面画完后再用平面元素
回填“母版感”。
