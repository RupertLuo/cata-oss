# Catalyst Runtime

本仓库在 OpenAI Codex 的执行内核之上实现 Catalyst 的模型接入、账号与能力授权、工具和产品 RPC，
向桌面宿主提供 `catalyst-app-server`，并提供终端入口 `catalyst-codex`。两个入口共享
`catalyst-runtime`；Thread、Turn、Item 的执行与历史仍由 Codex 管理。

## 第一次接触项目

从[文档入口](docs/README.md)开始。推荐按以下顺序阅读，不需要先读历史分析或发布脚本：

1. [系统总览](docs/100-foundations/100-system-overview.md)：项目提供什么，和 Codex、Workbench 如何分工。
2. [分层与依赖](docs/100-foundations/110-runtime-layers.md)：crate、模块以及 Controller / Service / Gateway 的关系。
3. [一次请求](docs/100-foundations/115-runtime-request-flow.md)：从宿主请求到原生 Turn 和模型调用。
4. [代码导航](docs/100-foundations/120-code-navigation.md)：按业务找到实现与装配入口。
5. [第一次修改](docs/100-foundations/130-first-change.md)：建立行为契约、选测试、提交一个可审阅的改动。

Agent 先读 [AGENTS.md](AGENTS.md)，再按其中的任务路由阅读必要文档。

## 代码与交付边界

```text
同级 codex checkout（Catalyst fork，提供原生内核和扩展接口）
    ↓ Cargo path dependencies
本仓库：共享 Runtime + 产品能力
    ├── catalyst-app-server → Workbench / 其他协议宿主
    └── catalyst-codex      → 原生 TUI
```

源码开发需要本仓库与 `codex/` 同级；编译后的 Runtime 不需要携带 Codex 源码，也不启动第二个
app-server。Workbench 是独立仓库中的消费端，不能从 Runtime 的目录名推断其内部产品实现。

| 产物 | 说明 | 操作指南 |
| --- | --- | --- |
| Runtime Release | 平台二进制、受管依赖、schema 与身份 manifest | [Runtime 发布](docs/runtime/RELEASE.md) |
| Skill Release | 独立交付的私有 Skill bundle 与 manifest | [Skill 发布](docs/private-skills/RELEASE.md) |
| 客户端 schema | 原生与 Catalyst 类型分开导出，manifest 记录版本和摘要 | [协议与 schema](docs/200-concepts/260-protocol-and-schema.md) |

运行时提供哪些模型、工具和 Skill，由实际 catalog、装配、配置和授权共同决定；文档中的示例
不构成固定能力清单。模型目录格式见 [Provider catalog](docs/provider-catalog.md)。

## 开发入口

[DEVELOPMENT.md](DEVELOPMENT.md) 负责工具链、源码布局、检查/启动、调试与联调；平台准备分别见
[macOS](docs/macos/DEVELOPMENT.md) 和 [Windows](docs/windows/DEVELOPMENT.md)。

开始运行前先准备隔离的数据目录和绝对路径的 Provider catalog。生产账号、Provider 调用、构建、
安装与发布是不同操作，按当前任务选择所需步骤，不把发布命令当作入门检查。

关键边界：stdio 的 stdout 只承载协议；模型选择使用一个 provider-qualified model ID；
账号凭据和私有 Skill 明文不进入日志；源码版本、发布 manifest 和消费端 lock 必须分别核对。
具体约束见[协议治理](docs/300-governance/310-protocol-contract-baseline.md)与
[Fork 升级指南](docs/300-governance/340-codex-fork-difference-inventory.md)。
