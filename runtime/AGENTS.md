# Catalyst Runtime Agent 指南

本文件提供稳定约束和任务路由。系统知识在 [docs/README.md](docs/README.md)，开发命令在
[DEVELOPMENT.md](DEVELOPMENT.md)；不要把日期审计、所有发布步骤或整个仓库文档当作每次任务的必读上下文。

## 开始任务

1. 读 [README.md](README.md)，确认用户产物、范围和最低充分验证。第一次接手读[系统总览](docs/100-foundations/100-system-overview.md)。
2. 查看工作区状态，保护已有改动；按[代码导航](docs/100-foundations/120-code-navigation.md)定位业务 owner、调用链和测试。
3. 涉及原生接线时核对 sibling `../codex` 实际 HEAD。当前源码基线对应 `rust-v0.153.4`，但 Cargo.lock 不锁 sibling revision；发布身份以实际 manifest 和消费端 lock 为准。
4. 范围内可逆工作自主完成；新增产品语义、跨层契约或发布操作按当前授权处理。历史文档不是额外授权，也不是当前未完成事项。

## 稳定边界

- 原生 Codex 管理 Thread/Turn/Item、执行、取消、历史、HTTP 增量基准和失败恢复。Runtime 提供产品策略、具体 Provider/工具/Skill 和 RPC 实现，不再建 Turn 生命周期。
- `catalyst-runtime` 是共享服务与装配库，不依赖 TUI。`catalyst-codex` 是 TUI 宿主；App Server、工具和底层能力不得通过传递依赖引入 TUI。
- crate 按业务能力划分，模块按 Controller、Service、Port、Repository/Store、Gateway、Bootstrap 划分。复用成熟实现，不为统一后缀复制服务框架；旧公开 facade 保持兼容，新调用使用实际 owner。
- App Server application 依赖领域类型与端口，不直接依赖 RPC DTO、Codex API、SQLite、文件系统或具体认证客户端。三个既有账号值类型兼容例外见[分层说明](docs/100-foundations/110-runtime-layers.md)。
- 保留锁/事务范围、错误优先级、幂等与历史身份。Workspace/迁移请求 session 在解析参数前持锁；QuickStart 保存快照后释放锁并复用共享 TurnController；Turn 输入按祖先 Turn ID 恢复，不能擅自添加当前线程过滤。
- Bootstrap 明确共享数据库、账号操作锁、TurnController、plugin cache、会话与更新 gate。凭据协调与 Skill 授权会话各有 owner，不因都涉及账号就合并状态。
- stdio stdout 只承载协议，诊断写 stderr。业务请求必须通过 native initialize 门禁；handshake、授权、模型凭据和 Skill readiness 是不同契约。
- 模型选择以 provider-qualified model ID 表示；Runtime 决定策略值，Codex 管理请求前后的执行状态。Qwen 请求变换次序、工具双向别名和历史图片稳定性须保留。
- 新增产品专属接口使用 Catalyst 命名，原生接口保留原名；已经发布的工具名称承担 wire/历史身份，不能机械重命名。工具声明、注册与输出契约均须核对。
- 私有 Skill 使用精确 Release 身份与能力授权，不增加生产明文回退或落盘密钥。源码 Skill 装配保持 debug 限制。标题要求终态用量，日程允许缺省用量且先验证结果。
- Usage 保留账号绑定、同 ID 重试与回执覆盖；更新准备复用 AtomicUpdateService；业务历史迁移与 SQLite schema Migrator 不混同。
- 不将会话、凭据、设备私钥、Skill 数据密钥、私有 Skill 正文或客户数据写入日志、测试输出或提交。
- 不复制 Workbench 的 UI/Main/Backend 实现。本仓库源码变更不自动授权修改消费端协议或发布 lock。

## 按任务补充阅读

| 任务 | 先读 |
| --- | --- |
| 修改业务用例、边界与命名 | [代码导航](docs/100-foundations/120-code-navigation.md)、[第一次修改](docs/100-foundations/130-first-change.md) |
| RPC、DTO、schema | [协议契约](docs/300-governance/310-protocol-contract-baseline.md)、[RPC 定位](docs/300-governance/350-catalyst-rpc-method-ledger.md) |
| Fork patch / 官方升级 | [Fork 指南](docs/300-governance/340-codex-fork-difference-inventory.md)、sibling `../codex/docs-cata/README.md` |
| 模型、工具、Skill | [概念与源码导航](docs/README.md)、[Provider catalog](docs/provider-catalog.md)，再按真实 owner 读专题 |
| 测试失败与验证范围 | [测试指南](docs/300-governance/320-testing-assurance-baseline.md)、[核心组合](docs/300-governance/370-core-test-portfolio.md) |
| 错误与诊断 | [错误治理](docs/300-governance/390-error-surface-governance.md) |
| 构建、联调、平台与发布 | [DEVELOPMENT.md](DEVELOPMENT.md)，再进入对应平台/Release 手册 |
| 文档维护、任务交接 | [文档维护](docs/300-governance/305-documentation-maintenance.md)、[交接指南](docs/300-governance/380-governance-handoff.md) |

## 验证与交付

产品只交付 **macOS arm64** 与 **Windows x64**。按目标平台选择构建和测试；不为本仓任务
新增 macOS x64 或 Windows arm64 资格。macOS 上的 PowerShell 结果不能替代 Windows x64
专项；缺少目标环境时记录未执行、原因和补验入口，不为补齐 Windows 证据在 Mac 安装工具。
具体执行边界见 [DEVELOPMENT.md](DEVELOPMENT.md) 的“目标平台与验证资格”。

先完成范围内实现，再做一次集中 Review；修复本批阻断项与必要项，按契约选择最低充分验证。
测试失败先分清生产回归、过时断言、夹具和环境，优先修共同原因，不逐个削弱断言或堆 timeout。

选测先按 [370](docs/300-governance/370-core-test-portfolio.md) 定位业务分区/子模块，再按
[320](docs/300-governance/320-testing-assurance-baseline.md) 的内部职责选 T0–T4：规则、
Controller、Service、Repository/Gateway、Bootstrap 按实际测试承接，缺少直接证明时明确记录。运行该子模块核心与
受影响专项，接口/fixture 共享变化才扩大；不把一次执行的 case 数当模块数，不把每次修改
升级为全部 level，也不凭一个代表 case 宣称整个业务分区通过。

精确 Rust case 使用完整名称和 `-- --exact`，确认实际匹配；共享接线验证生产装配，协议改动
覆盖 producer/consumer/schema。新增方法登记 `methods.rs` 请求/响应目录，新增 DTO 登记 `export.rs`。
修改分层运行应用源码检查与实际依赖图检查。prompt dump 不能代替工具注册或 Provider request 测试。

同一工作区的 Cargo、打包、生成输出只有一个写入者；不共享 worktree 的 target/，不重复已有
充分证据的测试。下载、真实服务、账号、客户数据、安装、签名与发布按当前任务的明确授权执行。

不执行 reset、clean、stash、历史重写、提交或 push，除非用户已授权。只暂存当前任务文件，
排除本机配置、秘密、缓存和生成诊断。更新实际发生变化的权威文档；过程证据留在日期记录，
完成报告说明结果、验证和未覆盖范围。

## Agent skills

### Issue tracker

需求与工单使用 `.scratch/<feature>/` 下的本地 Markdown；创建、读取或更新时遵循 [issue-tracker.md](docs/agents/issue-tracker.md)。

### Triage labels

分诊使用五个默认状态；更新时遵循 [triage-labels.md](docs/agents/triage-labels.md)。

### Domain docs

采用 single-context；探索领域或记录决策时遵循 [domain.md](docs/agents/domain.md)。
