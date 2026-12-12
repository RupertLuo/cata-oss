<!-- Boundary: standalone Skill host-capability contract; it classifies optional host integrations and does not define Catalyst product architecture. -->

# 宿主能力边界

标准 Skill 包只携带完成可编辑 PPTX 所需的 agent 指令、确定性脚本、参考文档和静态资源。以下能力由运行它的 Codex/Catalyst 宿主提供，不在 Skill 内复制后台、GUI 或供应商适配器：

- 图片生成：调用当前环境提供的图片生成工具；生成结果写入项目 `images/` 后，再由本 Skill 的确定性脚本做切片、尺寸、引用和来源清单归一化。
- 图片/网页搜索：调用当前环境提供的搜索工具；Agent 负责保存获准素材、来源页和许可信息，本 Skill 的质量门禁继续核查 `image_sources.json`。
- 交互式 SVG 编辑与预览：使用 Workbench、PowerPoint 或宿主预览能力；标准包不启动本地 Web 服务。宿主浏览器预览不能替代规范 PNG 或最终 PPTX 的 Office 渲染验收；未来只有在桥接回执同时绑定输入哈希、视口、渲染器版本和输出哈希时，才能作为逐页 SVG 审查的末级确定性后端。
- 用户确认：前置偏好与 Storyboard 是两个独立的宿主 `request_user_input` QA。前者在九组建议展示后弹出；后者在完整 `deck_storyboard.md` 作为对话消息渲染后弹出。两次选择不能复用，Skill 不生成或读取旧 `confirm_ui` 产物，也不内置 HTML/GUI。
- 语音合成：属于可选后处理，不影响 PPTX 主交付，也不进入核心依赖。

这些能力被移出包，不代表降低产物标准。`svg_finalize`、SVG→DrawingML、PPTX→SVG、模板导入/填充、原生形状、几何、字体、数字、来源和最终路由门禁继续使用原实现与同一质量阈值。宿主工具不可用时，只阻断对应可选步骤；不得以位图整页、跳过门禁或静默降级替代原生可编辑输出。
