# 打包输入

`packaging/` 保存 Electron 桌面打包所需的仓库输入，不是 Agent Runtime 源码或通用 Runtime 元数据目录。平台安装包、签名和发布流程仍由 `scripts/release/` 及权威发布文档管理。

## 桌面运行时边界

Cata Office 的 Docs、Sheets、Slides 编辑器由桌面打包流程直接 stage 到应用 payload；它们不是 Document Runtime、Agent Runtime 或外置 desktop Runtime component，也不经过 Cata Office MCP、Gateway、C++ Runtime 或 OfficeCLI。

Workbench 不再单独下载或打包 Node.js。桌面 Agent 需要执行 Node 脚本时，由 Electron Main 将 `CATALYST_NODE_PATH` 指向当前应用可执行文件，并只在 Local Backend 后代进程中设置 `ELECTRON_RUN_AS_NODE=1`。开发工具自身仍使用 `.node-version` 固定的宿主 Node.js。
