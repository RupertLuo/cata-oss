# Catalyst Workbench

Catalyst Workbench 是一个基于 React、Electron 和 Rust 的私有桌面工作台。用户可以在同一应用中进行对话、研究、会议整理、演示文稿制作、自动化和本地文件操作。

代码阅读从三个部分开始：**Renderer 展示和交互，Electron Main 管理桌面能力，Local Backend 管理本地业务与 Runtime 编排**。Agent Runtime 是独立执行边界，通过 Local Backend 内的适配器接入。

## 第一次接触项目

从[文档入口](docs/README.md)开始：先看系统总览和一条请求的完整路径，再按自己的任务阅读组件概念、操作指南与契约。入口也提供首次修改代码的步骤和按任务查阅的索引，无需一次读完全部文档。

准备开发环境时，打开 [DEVELOPMENT.md](DEVELOPMENT.md)。固定工具版本、首次安装、Windows 前提和常用命令都在那里维护，本文不另存一份版本清单。

<a id="开始开发"></a>

## 已完成环境安装

Apple Silicon macOS 的标准入口：

```bash
./scripts/macos-dev.sh --check
./scripts/macos-dev.sh
```

`--check` 检查开发前提；普通启动会构建本地服务、准备依赖并打开 Electron。两者的成本、数据隔离和退出方式见[本地启动说明](DEVELOPMENT.md#本地启动)。测试、打包和发布各有独立的验证范围，从[文档任务索引](docs/README.md#按任务选阅读范围)进入。
