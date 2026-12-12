# 脚本导航

本目录保存仓库自动化实现。开发者优先使用根 `package.json` 的 `scripts` 作为稳定入口；脚本文件名本身不等于公共接口。

## Owner 导航

| 路径 | Owner 与边界 |
| --- | --- |
| `diagnostics/` | 诊断 Analyzer CLI、registry 治理和受控验证工具；不拥有 Electron Main 的诊断生产实现。 |
| `development/` | 本地开发准备、依赖验证、启动 helper 和 mock account 工具；不得承担正式发布。 |
| `governance/` | handbook、源码策略和错误面治理；生成内容只能通过其稳定 package 入口维护。 |
| `packaging/` | Electron vendor、内置 Runtime、锁定资产和平台签名机制；不拥有版本发布与远程上传。 |
| `project-tests/` | 项目测试目录、选择计划、执行和证据账本；`catalog.json` 是机器可读测试目录。 |
| `protocol/` | Agent Runtime 协议快照的同步、校验和确定性哈希；不得直接编辑生成协议。 |
| `release/` | 稳定发布入口及 Runtime component、operator 工具；`desktop/`、`github/`、`faynosync/` 分别拥有构建编排、GitHub 资产和通道发布。 |
| `shared/` | 跨 development、packaging 和 release owner 的最小无状态 helper；不得承载业务编排。 |
| `tests/` | 仅保留 diagnostics registry baseline 冻结的兼容测试路径；不得新增普通测试。 |
| `testing/` | 跨业务恢复契约等仓库内 acceptance 编排；不代表真实安装、升级或发布资格。 |
| `../package.json` | 面向开发者的根命令 owner；测试命令的精确展开见 `docs/300-operations/320-test-commands.md`。 |

本 README 只提供责任导航，不枚举全部脚本。新增或变更公共入口时，应在根 `package.json` 和对应权威开发/测试文档中维护契约。

## 参数展开

pnpm 的参数转发取决于根 script 的实际定义，不能统一假设需要独立的 `--`。调用前必须展开根
`package.json` 中的命令，并继续确认子入口的最终 argv、cwd、测试集合、平台和共享输出目录；具名测试
不得被误当成 package、workspace 或全量测试。

例如，`pnpm test:project-source --profile affected --changed <path>` 直接展开到
`scripts/project-tests/cli.mjs --profile ...`，不能增加独立分隔符。`pnpm test:development-tools` 收集 root、
`.github/tests/` 和各 scripts owner 的普通 Node 测试，但不收集 loopback 与 `.win32.test.mjs` 专项；后者由
T2 资格 suite 独立拥有。完整展开规则见 `docs/300-operations/320-test-commands.md`。

## 人工与 Operator 工具

- `scripts/mock-product-account-control.mjs`：开发应用运行后切换 mock Product Account 状态；按开发文档提供绝对 data root 和状态。
- `scripts/testing/acceptance/model-usage/test-model-usage.ps1`：在 Windows 上组合 Workbench、Runtime 和 Admin 的 model-usage 人工验收；需要三个获批 checkout 和对应外部环境。
- `scripts/release/operator/apple-credentials/set-macos-signing-secrets.sh`：由 maintainer 为 GitHub Environment 设置 macOS 签名 secrets；会访问真实 GitHub，执行前单独授权。
- `scripts/release/operator/windows-runner/configure-windows-signing-runner.ps1`：在 Windows signing host 配置交互式 runner task；需要管理员与真实 runner 资格。
- `scripts/release/operator/windows-install-verifier/configure-windows-install-verifier.ps1`：安装受保护的 elevated verifier；request client 使用同目录 `request-windows-install-verification.ps1` 提交受签名请求。
- `scripts/release/release-desktop.ps1`：唯一正常桌面生产发布入口；精确流程与恢复边界只以桌面发布 runbook 为准。

## 生成内容边界

- `scripts/project-tests/` 的执行证据写入 `target/test-results/`，不是源码；不得手工伪造或覆盖。
- `pnpm handbook:generate` 只更新 `docs/generated/file-responsibility-map.md` 和 `document-reference-map.md`；`handbook:check` 还校验当前维护文档的本地链接与锚点，普通文档修改不得直接重写生成结果。改变 handbook 分类、ownership 或最终正文集合时，必须同步生成器、project-test catalog 和直接契约测试。
- `scripts/protocol/sync-protocol.ps1` 拥有 `runtime/protocol-lock.json` 与 `runtime/protocol/` 快照；协议生成内容不得手改。
- 开发准备、打包和发布脚本写入的 vendor、缓存、构建产物、安装包及 provenance 只能由对应入口生成，不得作为普通源码维护。
