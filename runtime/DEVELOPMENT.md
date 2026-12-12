# Catalyst Runtime 开发手册

本文负责源码准备、检查、运行和调试。第一次接触项目先读[文档入口](docs/README.md)；
做一次小改动参考[第一次修改](docs/100-foundations/130-first-change.md)。
发布、真实账号操作和宿主安装各有独立指南，不属于每次开发的必经步骤。

## 1. 仓库与依赖边界

```text
<dev-root>/
  codex/                    OpenAI Codex 的 Catalyst fork
  catalyst-codex-private/   本仓库
  catalyst-workbench-private/  可选，仅桌面联调需要
```

Cargo manifest 通过相对路径引用 sibling Codex。依赖解析由 `Cargo.lock` 锁定，Codex 的 Git
revision 必须另行核对。已有开发分支不要为追齐某个文档值擅自 checkout；以任务基线为准。

在本仓库根执行以下只读检查，记录结果但不要把本机私有路径写进公共文档：

```bash
git status --short --branch
git rev-parse HEAD
git -C ../codex rev-parse HEAD
cargo metadata --offline --locked --no-deps --format-version 1
```

最后一个命令要求依赖元数据已缓存；缓存缺失时应按团队环境准备流程补齐，不能用改 lock 掩盖。

### 目标平台与验证资格

产品交付目标仅为 **macOS arm64（Apple Silicon）** 和 **Windows x64**。发布工具中的其他
架构分支或历史示例不构成新增平台承诺；不要据此扩展本次构建、下载或验证范围。

在 macOS arm64 上执行本地离线 Rust/Node 测试，Windows x64 的 PowerShell、安装、权限、
进程退出和签名专项交给 Windows x64 runner。PowerShell 7 能在 Mac 运行部分通用脚本，
但不能取得 Windows 资格，不应为补齐 Windows 测试而安装。缺少目标环境时标注“未执行”，
保留精确命令、前提和预期收集范围，由对应平台补验；不以跳过或零匹配写成通过。

## 2. 固定工具版本

Rust 版本以 [rust-toolchain.toml](rust-toolchain.toml) 为准，Node 以 [.node-version](.node-version)
为准。macOS 开发脚本还校验 pnpm，具体要求见 [scripts/dev.sh](scripts/dev.sh)。
安装与平台条件见 [macOS 手册](docs/macos/DEVELOPMENT.md) / [Windows 手册](docs/windows/DEVELOPMENT.md)。

```bash
rustc --version
cargo --version
node --version
```

每个 checkout/worktree 保留自己的 `target/` 和生成目录，不设置跨 worktree 共享的
`CARGO_TARGET_DIR`。Cargo 下载缓存和可用的 sccache 可以复用，但是否命中要看工具输出。
同一工作区的 Cargo、打包与生成任务串行执行。

## 3. Crate 地图

[代码导航](docs/100-foundations/120-code-navigation.md)提供按业务查找的完整入口，
[组件地图](docs/300-governance/330-component-governance-map.md)说明每类 crate 的责任。

- `catalyst-app-server`：协议宿主、产品用例、基础设施适配和生产装配。
- `catalyst-runtime`：共享 Provider、凭据、Skill、工具和辅助模型服务。
- `catalyst-codex`：消费共享 Runtime 的原生 TUI 宿主。
- `catalyst-desktop-core`：Workspace 产品领域、用例与存储库。
- 其他能力 crate：Provider、工具、Document、Skill、Auth、协议和迁移等。

## 4. 构建与运行

先选最低成本的动作。只检查 App Server 编译时，依赖齐全可用：

```bash
cargo check --offline --locked -p catalyst-app-server --lib
```

首次编译可能耗时较长。一次源码快照已有充分测试证据时，不再重复 check 或换命令跑同一行为。
测试选择见[测试指南](docs/300-governance/320-testing-assurance-baseline.md)，不以全 workspace
测试作为日常默认动作。

### 4.0 macOS 长期开发调试入口

```bash
./scripts/dev.sh check
./scripts/dev.sh app-server
./scripts/dev.sh tui
```

三条命令是不同选项，不是要求依次全部运行。`check` 检查工具链与 sibling 是否存在，并编译检查 App Server 和 TUI 两个入口；
它不运行分层测试，相关验证另见[核心测试组合](docs/300-governance/370-core-test-portfolio.md)。脚本的 Cargo 命令未带 `--offline`，缓存缺失时可能联网。
`app-server` 会预热源码 Skill 并持续运行；`tui` 启动交互终端。脚本默认使用本 checkout 的
`target/dev-user-data/codex-home` 和根 `example.toml`，显式环境值优先。源码预热有额外成本。

### 手动运行与隔离数据

以下示例在仓库根执行；catalog 路径必须为绝对路径。运行前选择专用开发数据目录，避免混入日常会话。

```bash
export CODEX_HOME="$PWD/target/dev-user-data/manual-codex-home"
export CATALYST_PROVIDER_CATALOG_FILE="$PWD/example.toml"
cargo run --locked -p catalyst-app-server -- --listen stdio://
```

Windows PowerShell 对应设置：

```powershell
$env:CODEX_HOME = Join-Path $PWD 'target\dev-user-data\manual-codex-home'
$env:CATALYST_PROVIDER_CATALOG_FILE = (Resolve-Path .\example.toml).Path
cargo run --locked -p catalyst-app-server -- --listen stdio://
```

stdio 启动后等待协议客户端，不是交互 shell。App Server 可以无产品会话启动，但业务能力仍由
账号、凭据和 Skill readiness 决定。TUI 则在进入正常对话前执行产品会话交互。
未设置或设置空 `CODEX_HOME` 的直接二进制入口默认使用 `~/.catalyst`。

其他传输可用 `--listen unix:///tmp/catalyst-dev.sock` 或 `--listen ws://127.0.0.1:4500`。
非 loopback WebSocket 必须按原生 `--help` 配置认证；不要把本地无认证示例改成公网监听。
握手、请求与通知语义见[App Server](docs/200-concepts/220-app-server.md)。

### 4.1 查看模型输入

```bash
cargo run --locked -p catalyst-app-server -- debug prompt-input "解释本次任务"
cargo run --locked -p catalyst-codex -- debug prompt-input "解释本次任务"
```

两者分别按宿主装配生成模型可见输入，不发起模型推理；装配仍需合法 catalog。
输出可包含用户输入、工作区指令等内容，不上传或当作无敏感诊断。`--input-only` 仅输出 input。
它不能证明工具已经注册，工具接线应使用 registry/request 或生产装配测试。

### 4.2 基座指令

当前正文在 [base_instructions.md](crates/catalyst-runtime/src/prompts/base_instructions.md)，
对应契约测试在 [system_prompt.rs](crates/catalyst-runtime/tests/system_prompt.rs)。
修改时核对实际模型能力与工具 schema；不能承诺未提供的工具。工具规则优先放在 description，
私有 Skill 的工作规则留在对应 Skill，避免将所有业务提示堆到全局指令。

## 5. 与 Workbench 桌面端联调

Workbench 是独立消费方。先准备本任务需要的 Runtime 产物，再按 Workbench 的开发启动器选择
本地 override，核对实际加载的二进制与版本；不要把本地编译成功等同于桌面已使用新产物。
当前 override 的具体接收方式以消费仓库的开发手册和启动脚本为准。

### 5.1 从源目录调试 Skill

debug App Server 支持 `--private-skills-source <absolute-directory>` 和独立
`--prewarm-source-cache <absolute-directory>`；release 构建不包含这条开发路径。
它允许使用本地拥有的 Skill 源码，不代表生产授权或 Release 验证已经通过。
源目录维护见 [SOURCE-MAINTENANCE.md](docs/private-skills/SOURCE-MAINTENANCE.md)。
生产 Skill 使用 `--private-skills-release <absolute-directory>` 加载独立 Release。

## 6. Codex pin

开发记录实际 sibling HEAD；发布由 Runtime manifest 记录精确 `codexRevision`，消费端 lock
选择发布产物。不能靠修改文档版本、Cargo.lock 或消费端 lock 单独完成源码升级。
升级步骤与兼容证据见[Fork 接线指南](docs/300-governance/340-codex-fork-difference-inventory.md)。

### 工具与 Provider 修改

实现入口见[代码导航](docs/100-foundations/120-code-navigation.md)和
[Provider catalog](docs/provider-catalog.md)。共享服务装配在 Runtime `bootstrap/product_runtime.rs`，
App Server 装配在 `bootstrap/app_server.rs`，TUI 装配在 `catalyst-codex/src/main.rs`。

先明确工具是否应该对两个宿主可用，再检查真实注册，不因 ProductRuntime 存了字段就认为接线完成。
新增产品接口采用 Catalyst 命名，已经发布的工具名还承担历史回放身份，不能机械改名。
输出大小、落盘和失败降级由具体工具与模型策略共同决定，参见对应服务测试；历史测量不是固定平台上限。
Qwen 特定变换与请求行为见 [Qwen 请求说明](docs/qwen-request-shape.md)。

## 7. 交付与 schema

| 任务 | 唯一操作入口 |
| --- | --- |
| 构建、验证、发布平台 Runtime | [Runtime Release](docs/runtime/RELEASE.md) |
| 打包、授权密钥与发布私有 Skill | [Skill Release](docs/private-skills/RELEASE.md) |
| 认证服务操作 | [服务部署入口](deploy/catalyst-skill-auth/README.md) |
| 脚本范围与执行成本 | [脚本指南](docs/300-governance/360-script-and-test-entry-ledger.md) |

Runtime 与 Skill 分开交付；秘密材料不能作为 Release 资产。签名、安装、真实平台验证与模型服务
调用各有成本和资格要求，不能由源码测试通过推导。

### 7.3 生成客户端 schema

对已经构建的 App Server，以下命令分别生成独立目录：

```bash
./target/debug/catalyst-app-server generate-ts --out ./target/schema-preview-ts
./target/debug/catalyst-app-server generate-json-schema --out ./target/schema-preview-json
```

每个命令会替换指定的输出树，只传专用生成目录。原生与 Catalyst 定义分别存放，manifest 记录
方法、版本和 schema identity。生成物是否应提交由消费/发布流程决定，不手工补写；详见
[协议与 schema](docs/200-concepts/260-protocol-and-schema.md)。

## 8. 文档索引

[docs/README.md](docs/README.md) 是总入口；日常任务按主题查找。历史开发细节与旧架构证据已归档，
不要求新人先通读，也不从历史命令猜测当前生产流程。
