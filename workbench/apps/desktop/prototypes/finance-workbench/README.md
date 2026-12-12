# Cata 金融工作台交互原型

独立静态原型，复用仓库中的 Cata 字体、主题、导航与按钮样式。保留现有主聊天和右侧文件预览布局。所有数据、来源与生成结果为虚构样例，不会连接模型、PPT Pro 或金融数据服务。

在仓库根目录运行：

```sh
node apps/desktop/prototypes/finance-workbench/serve.mjs
```

打开 <http://127.0.0.1:8765/prototypes/finance-workbench/index.html>。
直接评审主对话 PPT 提问流程：<http://127.0.0.1:8765/prototypes/finance-workbench/index.html?demo=ppt>。

## 评审内容

- 主对话请求 PPT → 点选用途或自由输入 → 选择 PPT Pro 模板 → 回答摘要和右侧样例预览。
- 图表与底表共享数据，预测开关、指标开关、来源定位与人工核对状态。
- DCF 参数调整、无效参数提示、全屏共享状态与 CSV 导出。
- 本次任务来源选择、交付模板选择、深浅主题与窄屏预览。

普通输入只显示演示回复。问答由“创建 PPT”入口或快捷建议触发，未实现模型意图识别。PPT 预览是静态 HTML 样例，没有生成 PPTX。页面状态刷新后重置。

已有与待补能力的源码核查、工具启用和调度缺口见 [能力对照](../../../../docs/proposals/2026-09-13-finance-existing-vs-new.md)。原型不代表生产链路接通，也不修改生产 system prompt。

当前聊天消息排版已获用户认可，作为 [U8 排版修缮](../../../../docs/proposals/2026-09-13-chat-message-polish.md) 的视觉参考；规格调整不会自动改变此原型。

## 验证

需要本机 Chrome 和可被 Node 解析的 `playwright` 包；可通过 `NODE_PATH` 指向已有依赖，不必改产品依赖：

```sh
node apps/desktop/prototypes/finance-workbench/validate.cjs
```

截图与验证结果写入已忽略的 `apps/desktop/test-results/finance-prototype/`。图标沿用 Cata 的 Lucide 图标家族，许可证见 `icons-LICENSE`。

## 当前生产组件预览

本目录仍是独立产品方案。当前已接入的真实问答、选源与模板组件请用 [finance-components](../finance-components/README.md) 评审；其保存与模型数据明确为 fixture，完整运行验收范围见 [实施记录](../../../../docs/proposals/2026-09-14-finance-workbench-verification.md)。
