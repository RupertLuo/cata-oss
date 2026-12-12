# Runtime 元数据

本目录保存 Workbench 消费的 Agent Runtime、Skill、协议和桌面 Runtime component 发布元数据。它不是二进制源码目录，也不存放文档生成工具或 Cata Office 编辑器。桌面 Node 脚本由 Electron 本体以 Node 模式执行；Docs、Sheets、Slides 编辑器在桌面打包时从 `office/engine` 直接 stage 到应用 payload，不使用 Cata Office MCP、Gateway、C++ Runtime 或外置 component lock。

## Owner 与更新入口

| 文件或目录 | Owner | 更新入口与边界 |
| --- | --- | --- |
| `runtime-release.lock.json` | 开发期 Agent Runtime Release 选择与协议身份 | 由独立 Runtime 发布完成后通过 `pnpm release-locks:update -- <已审核参数>` 更新；不得猜测 URL、版本、哈希或签名。 |
| `skill-release.lock.json` | 私有 Skill Release 选择与兼容区间 | 与 Runtime 独立发布，通过 `pnpm release-locks:update -- <已审核参数>` 更新；不得手改签名资产或兼容范围。 |
| `protocol-lock.json`、`protocol/` | Workbench 与 Agent Runtime 的生成协议快照 | `runtime-release.lock.json` 是身份来源；使用 `scripts/protocol/sync-protocol.ps1` 生成并用 `scripts/protocol/check-protocol.ps1` 校验，禁止直接编辑 lock、manifest 或生成的 JSON/TypeScript。 |
| `funasr-release.lock.json` | FunASR 发布资产 | 通过 `pnpm release-locks:update -- <已审核参数>` 从真实发布资产更新；不得手填版本、source revision、哈希或签名。 |
| `desktop-bundled-source.lock.json` | 桌面内置 Runtime 的审核源码身份 | 由桌面发布流程和 `scripts/release/desktop-bundled-source-lock.mjs` 生成/核验；不得脱离发布证据手改。 |
| `desktop-runtime.lock.json` | 桌面外置 Runtime 组件的已发布选择 | 由桌面 Runtime component 发布流程生成，经 lock-only activation PR 激活；不得在普通开发改动中手改。 |
| `desktop-runtime.provenance.json` | `desktop-runtime.lock.json` 的工作流来源、签名和平台 provenance | 与 canonical desktop lock 成对生成、审核和激活；digest 或 provenance 不得人工拼接。 |
| `local-seedream-protocol-identity.json` | 尚待确认 | 当前没有仓库消费者，不是有效权威来源；在 owner 与用途确认前不得据此生成协议、发布或兼容性结论。 |

所有 lock 与 provenance 都是审核输入，不是“最新版本”提示。更新前应先完成对应上游发布，更新后使用其直接 validator 和测试证明内容、签名及平台身份一致。

开发依赖预检同时验证生成协议的账号方法集合：`loginV2`、`registerStart`、`registerVerify`、`passwordResetStart` 和 `passwordResetComplete`。缺少任一方法时返回 `account_runtime_upgrade_required`，普通 vendor 准备在构建或下载前失败。应发布兼容的签名 Runtime 并同步开发 lock/协议快照；不能通过手改版本号或方法清单绕过检查。macOS 的 `--source` 入口会构建并验证自己的 Runtime 协议，因而只对旧 Release 快照跳过该方法检查；正式包继续由 `desktop-bundled-source.lock.json` 和内置 Runtime 校验约束。
