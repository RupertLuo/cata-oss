# 生产组件评审入口

启动 Desktop Vite 后打开 `/prototypes/finance-components/index.html`，查看实际 ConversationItem / InteractionCard；`?topic=writing` 验证通用写作问答。`controls.html` 展示实际数据源与交付模板组件，支持切换任务和亮暗主题。

此入口只替换模型回复、文件选择和 Backend 保存为虚构 fixture；组件及 CSS 来自生产源码。它不调用模型、实际账户或数据供应商。数据源与模板的执行约束还需要 Backend / Runtime 联测，不能由这个页面单独证明。

完整验收入口与范围见 [本轮记录](../../../../docs/proposals/2026-09-14-finance-workbench-verification.md)。

`evidence.html` 展示实际来源卡的表行/PDF 锚点、人工核对、新版本与保存失败重试。来源与宿主响应均为明确标注的模拟数据；刷新会丢弃该页面的模拟核对状态，持久性由真实 Backend 测试验收。

`calculation.html?width=520` 使用生产引用解析、真实 Worker/有理数计算和只读预览；文件与 Host 为明确的合成 fixture。可用 `dark=1` 或 `mismatch=1` 查看暗色和声明结果不一致，用 `policy` 指向自有合成 PDF 测试指定页原句。原始范围、求和、比率和阈值可分别核对；它不证明实际任务授权或 Runtime 捕获成功。

模板控件的缩略图来自仓库内置 PPT 的真实 PNG 资产，显示的版本摘要由对应 PPTX 字节即时计算。目录、解析中状态、保存和文件选择均为模拟；仅验证生产缩略图组件与布局，不证明账户目录或在线生成。
