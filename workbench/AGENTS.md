# Catalyst Workbench Agent 指南

本文只保存 Agent 执行任务所需的稳定边界和权威路由。固定工具版本、高频命令与本地启动见 `DEVELOPMENT.md`；已有明确任务时直接进入相关 owner 文档和代码，不必顺序通读新人路线。

## 稳定边界

- Renderer 只拥有界面、交互和状态投影；它提供的身份、owner、scope、partition、busy state 或其他输入都不具备授权效力。
- preload 是 Electron Main 暴露给 Renderer 的显式宿主能力白名单，不是业务 API 或独立进程。
- Electron Main 拥有窗口、本机能力、更新、迁移和 Local Backend 生命周期。
- Local Backend 拥有稳定 Local API、本地业务状态与 Runtime 编排；兼容二进制名是 `catalyst-core-service`。
- Runtime adapter 位于 Local Backend 内；Agent Runtime 是独立执行边界，当前实现为 Codex `app-server`，兼容二进制名是 `catalyst-app-server`。
- Product Account Session 与 Desktop Local Capability 是相互独立的信任层，后者不能证明产品账号身份。

稳定调用方向：

```text
Renderer -> preload whitelist -> Electron IPC
         -> Electron Main broker -> Local Backend / Local API
         -> Runtime adapter -> Agent Runtime -> events back to Renderer state
```

## 任务路由

| 任务 | 权威入口 |
| --- | --- |
| 固定工具版本、首次安装、本地启动和高频命令 | `DEVELOPMENT.md` |
| macOS 本地启动命令 | `DEVELOPMENT.md` §4 |
| Catalyst Runtime override 与桌面联调 | `docs/300-operations/300-development.md` |
| 系统心智模型与请求路径 | `docs/100-foundations/100-system-overview.md`、`docs/100-foundations/110-request-flow.md` |
| 身份、scope、状态、恢复与存储词汇 | `docs/200-concepts/` |
| 开发环境、mock、Runtime override、FunASR | `docs/300-operations/300-development.md` |
| Electron 三种启动模式（模式 1/2/3）与数据存储 | `docs/300-operations/300-development.md` §Electron 启动三种模式 |
| 测试治理、T1-T4、L0-L6 与精确命令 | `docs/300-operations/310-testing.md`、`docs/300-operations/320-test-commands.md` |
| 脱敏源码性能 fixture、场景与进程指标 | `docs/300-operations/325-source-performance-validation.md` |
| macOS development / packaged CDP 验证 | `docs/300-operations/330-macos-validation.md` |
| 产品域 owner、API、Cata Office 安全契约与非 GUI 入口 | `docs/400-contracts/400-system-boundaries.md` |
| Product Account、scope、epoch、QCC authority | `docs/400-contracts/410-account-and-data-scope.md` |
| Thread/Turn/Item、fold、seed-only 与事件终态 | `docs/400-contracts/440-chat-events.md` |
| durable mutation、receipt、replay、reconcile、ack | `docs/400-contracts/420-durable-mutations.md` |
| 客户数据、迁移、升级与恢复 | `docs/400-contracts/430-customer-data-and-upgrades.md` |
| 诊断 identity、证据完整性、支持包与隐私 | `docs/400-contracts/450-observability.md` |
| 模型用量、outbox、幂等上传与跨仓 rollout | `docs/400-contracts/460-model-usage.md` |
| 桌面更新状态、安装事务与 handoff 恢复 | `docs/400-contracts/470-desktop-update.md` |
| API、schema、namespace 与兼容窗口 | `docs/400-contracts/480-versioning-and-compatibility.md` |
| 打包、Cata Office payload、桌面发布和 Runtime component | `docs/300-operations/340-packaging.md`、`docs/300-operations/350-desktop-release.md`、`docs/300-operations/360-runtime-components.md` |

精确代码位置以 owner 文档给出的少量 composition root 为起点，再使用 `rg` 搜索生产方、消费方、schema 和直接测试。历史计划、归档设计、TODO 和日期化结果只能作为证据，不是当前指令。

## 安全与交付约束

- 开发数据按 canonical worktree 固定隔离，Runtime content ID 只标识运行资产，不再决定数据目录。Electron 通过 `development-storage.mjs` 复用持久绑定（兼容已有固定身份 marker）；获取业务数据锁前的源码预热使用独立准备目录；恢复旧 generation 前先停止 writer、备份并验证兼容性，不得按时间或最新 Runtime 自动挑选、覆盖或合并历史库。详见开发文档“数据布局与开发隔离”。
- 迁移和重定位必须保留源数据，拒绝符号链接与路径逃逸，并处理 SQLite WAL/SHM 和活跃写入者。
- 未经明确产品决策和已证实的恢复边界，不得永久删除遗留数据或客户数据。
- 下载、完整构建、GUI、vendor、打包、安装、签名、公证、发布、真实账号、客户数据和远程系统需确认当前授权与成本。
- 共享生成目录、Cargo target、vendor、应用输出和安装程序同一时间只能有一个写入者。
- 本地测试、构建或打包成功不代表已经发布，也不代表签名、公证、升级或跨机器验证通过。
- 新功能开发需评估是否接入 product telemetry：有用户可感知动作（打开/创建/完成/失败）的业务模块应通过 `ProductTelemetryEvent::typed` 上报，module/action 必须用 `TelemetryModule`/`TelemetryAction` enum（禁止字符串字面量构造，参见 `crates/core-service/src/telemetry.rs` 模块注释）；telemetry 是 best-effort，不得阻塞或改变业务结果。

## 工作区

- 第一次仓库操作前完整读取本文件；若存在 `AGENTS.override.md`，再完整读取并将其视为不进入 Git 的本机补充规则。
- 保留用户和其他 Agent 的并发改动；未经明确授权，不执行 `reset`、`clean`、`stash`、提交或历史重写。
- 不提交密钥、凭据、缓存、构建产物、本机绝对路径或 `AGENTS.override.md`。

## Agent skills

### Issue tracker

工程技能读写本地 Markdown 工单，先读 [issue-tracker.md](docs/agents/issue-tracker.md)。

### Triage labels

分诊采用五个默认标签，具体映射见 [triage-labels.md](docs/agents/triage-labels.md)。

### Domain docs

领域文档采用 single-context；工程技能探索代码前，按 [domain.md](docs/agents/domain.md) 读取相关资料。
