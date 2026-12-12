# Cata-office 去 AI 与对外改名设计

## 目标

把当前独立 GenOffice 外壳收敛为可嵌入 Catalyst 的纯办公模块：保留文档、表格、演示和 PDF 的本地打开、编辑、保存、渲染能力，移除产品内置的 Genspark AI、账号和品牌体验，并把所有用户可见名称统一为 `Cata-office`。

本次采用“运行时彻底解耦、内部标识保持兼容”的路线。成品中不显示、调用或打包 Genspark AI；仓库内未被产品引用的独立 AI package 暂时保留，避免把产品解耦扩大成无关的 monorepo 重构。

## 已确认边界

- 删除整个首页账号区，不保留语言、更新通道、版本或设置入口；这些能力由 Catalyst 承担。
- 删除 GenOffice/Genspark 图形 Logo。调试首页只显示纯文本 `Cata-office`，不新设计替代 Logo。
- 用户可见的产品名、窗口标题、安装包名、菜单标题和文件关联名称改为 `Cata-office`。
- 内部 npm scope `@genoffice/*`、`GENOFFICE_*` 环境变量、`com.genoffice.app` appId 和既有用户数据路径暂时不迁移。
- 保留编辑、修订、批注、选择区、文档命令、解析、渲染和保存等 provider-neutral 能力，供 Catalyst 后续接入。

## 方案选择

### 采用：运行时彻底解耦

同时移除 UI、状态、IPC、主进程处理器、Genspark CLI 打包资源及应用侧 AI 依赖。独立 AI package 可以继续存在于源码树中，但不再进入 Cata-office 的模块图和安装包。

### 不采用：只隐藏 UI

这种方式仍会携带登录、AI IPC、网络代码和 `gsk` CLI，既没有真正减小成品，也会给 Catalyst 留下两套 AI 生命周期。

### 不采用：立即物理删除全部 AI package

这会把本次产品解耦扩大为仓库级包迁移，增加锁文件、根脚本和独立测试的大量改动，但不会进一步改善当前成品。物理删除可在产品稳定后作为独立清理任务执行。

## 产品结构

### 调试首页

首页继续作为脱离 Catalyst 时导入和测试三件套文件的最小启动器：

- 左上只显示纯文本 `Cata-office`。
- 删除左下账号/登录/设置区域。
- 新建卡片由 `AI Docs`、`AI Sheets`、`AI Slides` 改为“文档”“表格”“演示”，删除 AI chip。
- 保留打开本地文件、最近文件、收藏和项目列表，因为它们直接服务于独立回归测试。
- 删除 Genspark onboarding、积分、GenTeam 和登录提示，不用新的 Cata-office onboarding 替代。

### 办公模块

Docs、Sheets、Slides 和 PDF 都移除以下产品内置能力：

- Genspark/AI ribbon 按钮、侧栏、折叠入口和浮动工具。
- AI panel 的 React 状态、快捷入口、消息模型和传输调用。
- Genspark 账号状态、登录、登出、模型设置、搜索、生成和媒体分析 IPC。

删除 AI 不得改变编辑画布可用宽度以外的文档几何。关闭侧栏后编辑区自然占用释放出的空间；分页纸张尺寸、缩放与保存模型不变。

### 主进程与打包

- 删除 shell 首页账号 API 及 preload 暴露。
- 删除各模块只为内置 AI 提供的主进程/preload handlers 和共享 IPC 类型。
- 删除 `@genspark/cli`、其嵌套 `commander` 和 `ws` 的 prepack 检查与 `extraResources`。
- 删除依赖 Genspark 云端的 PDF 转 Word 路径；PDF 本地查看、标注和保存不受影响。
- 从 app package manifests 和 bundler 配置移除已经没有引用的 `@genoffice/agent-core`、`@genoffice/ai-provider`、`@genoffice/ai-search`、`@genoffice/ui` 或 `@genoffice/file-parse` 依赖。仅在静态引用确认归零后删除对应依赖。
- 根 workspace 中独立 AI package 的测试脚本暂时保留，直到后续物理清理这些 package。

## 品牌替换

对外名称统一为精确字符串 `Cata-office`，包括：

- shell `productName`、窗口标题、首页标题和 HTML title。
- Windows/macOS/Linux 构建产物名称、可执行文件显示名、菜单和文件关联描述。
- 三件套独立调试配置中的用户可见 productName、author/description 和默认窗口标题。
- 用户可见多语言字符串、无障碍标签和更新窗口文案。

不批量重命名源码目录、内部包名、CSS 类、测试临时目录或兼容环境变量；它们不属于用户界面，也不是成品品牌泄漏。

## Catalyst 接入边界

Cata-office 不内置新的 AI provider，也不创建 Catalyst 专用聊天界面。Catalyst 未来通过既有编辑器中性命令和宿主通信层驱动文档操作。若旧 AI 代码中存在可复用的非 AI 编辑命令，应把命令保留在中性模块，而不是随 panel 删除；provider、prompt、账号和网络传输必须移除。

## 错误处理

- 移除某个 IPC 后，renderer、preload、main 三端必须同步去除，不能留下返回 `undefined` 的兼容空壳。
- 删除云端 PDF 转 Word 后，对应菜单项也删除，不展示永远不可用的功能。
- 独立调试首页仍需在 Catalyst 不存在时正常启动、创建和导入文件。
- 任何仍由非 AI 功能使用的通用依赖不得仅因名称出现在 AI 目录中而删除；以静态引用和构建结果为准。

## 测试与验收

### 静态门禁

- 成品应用源码和构建配置中不得再出现用户可达的 `Genspark`、`AI Docs`、`AI Sheets`、`AI Slides`、账号登录 handler 或 `@genspark/cli` 打包项。
- shell 和四个模块的生产依赖图不得包含已解除引用的 AI workspace package。
- 用户可见的 `GenOffice` 文案归零；允许内部兼容标识和历史注释存在，但必须经白名单说明。

### UI 门禁

- 首页显示纯文本 `Cata-office`，没有图形 Logo、AI chip、登录/设置区或 onboarding。
- Docs、Sheets、Slides、PDF 打开后没有 AI ribbon 项、侧栏、浮动入口或因侧栏移除留下的空白占位。
- 新建和本地导入三件套文件仍正常；最近文件列表仍可打开目标文件。

### 工程门禁

- shell、Docs、Sheets、Slides、PDF 定向测试通过。
- 完整仓库测试、类型检查、全量构建和 Chromium E2E 通过。
- Windows 安装目录检查确认不再包含 `resources/gsk`；安装包和可执行文件显示 `Cata-office`。
- 使用真实 DOCX、XLSX、PPTX、PDF 各导入一次；DOCX 同时执行分页与表格回归门禁。

## 非目标

- 不在本次新增 Catalyst AI UI 或协议实现。
- 不迁移 appId、用户数据目录、更新环境变量或内部 npm scope。
- 不物理删除仓库中的独立 AI packages。
- 不重新设计品牌图标、启动图或视觉语言。
- 不借去 AI 之机重构办公解析、编辑和渲染核心。

## 回退策略

分页修复与去 AI/改名保持独立提交。去 AI 按“首页、各办公 renderer、IPC/main、打包依赖、品牌替换”拆分，使某个模块出现回归时可以单独回退；不通过隐藏 UI 恢复已删除的 Genspark 运行时。
