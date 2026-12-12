# Catalyst Workbench 开发入口

本文保存固定工具版本、安装、启动、高频命令和最短故障入口。系统模型、测试治理、打包和发布步骤由链接的专题拥有。

## 固定工具版本

| 工具 | 版本或要求 |
| --- | --- |
| Node.js | 24.14.0，见 `.node-version` |
| pnpm | 11.7.0，见 `package.json` |
| Rust | 1.95.0，见 `rust-toolchain.toml` |
| Git | 当前受支持版本；仓库无 submodule |

Windows 需要 WebView2 Runtime、Visual Studio 2022 C++ Build Tools 和 PowerShell 5.1+。当前没有与 macOS 标准入口对等且已验证的 Windows 一键开发流程；Windows runner、测试和发布资格按对应操作手册单独确认。

## Apple Silicon macOS 首次安装

标准开发入口要求 macOS 13.5+、Xcode Command Line Tools、Git、`jq`、Node.js、Corepack 和 rustup。Node、pnpm 与 Rust 必须匹配上表的仓库 pin；安装方式和工具管理器可以因团队环境而异，不在仓库中记录个人安装路径。先用 `jq --version` 确认 `jq` 可用；缺失时通过团队认可的系统包管理器安装，例如使用 Homebrew 的环境可运行 `brew install jq`。仓库不要求必须使用 Homebrew。准备这些宿主工具后执行：

```bash
git clone git@github.com:RupertLuo/catalyst-workbench-private.git
cd catalyst-workbench-private
corepack enable
corepack prepare pnpm@11.7.0 --activate
rustup toolchain install 1.95.0 --profile minimal --component rustfmt,clippy
pnpm install --frozen-lockfile
./scripts/macos-dev.sh --check
```

版本值来自 `.node-version`、根 `package.json` 和 `rust-toolchain.toml` 等仓库 pin，不以操作者机器上的默认版本为准。私有 Release 读取只在锁定资产未缓存时需要对应仓库权限。凭据不得写入仓库、脚本参数或配置，也不得传给 Electron 或构建过程。

## Worktree 开发与缓存

并行任务使用独立 worktree 时，先确认源工作区状态、目标基线、分支和绝对目录，再创建新工作区。不得通过
`stash`、`reset` 或 `clean` 为 worktree 腾挪源工作区改动。示例：

```bash
git status --short --branch
git worktree add -b <branch> <absolute-worktree-path> <base-revision>
git worktree list --porcelain
```

Git 不复制 ignored 文件。本机若维护不进入版本库的 `AGENTS.override.md`，创建者必须按本机 owner 规则在首次代码
操作前将当前版本放到新 worktree 根，并确认它仍被忽略：

```bash
git check-ignore -q AGENTS.override.md
```

依赖准备优先复用全局内容缓存且不访问网络：

```bash
pnpm install --offline --frozen-lockfile
cargo metadata --no-deps --format-version 1 | jq -r '.target_directory'
sccache --show-stats  # 仅在本机已配置 rustc wrapper 时使用
```

缓存与输出的边界：

| 类型 | 策略 |
| --- | --- |
| Cargo registry/source、sccache、pnpm/npm/pip/uv 下载缓存 | 可以按工具默认位置跨 worktree 复用 |
| `target/`、`node_modules/`、`.vite/`、`.venv/`、`out/`、`dist/`、测试结果 | 保持 worktree 本地，不从其他 worktree 复制 |
| vendor、应用输出、安装程序、生成文档 | 同一时刻只有一个明确写入者 |

不要设置跨 worktree 共享的 `CARGO_TARGET_DIR`。不同 worktree 的 Rust 复用交给 sccache；同一 worktree 内会写同一
Cargo target 的命令必须串行。`sccache` 配置存在不等于本轮已命中，只有统计中的 compile requests/hits/misses
能证明实际使用。离线安装因缓存缺失而失败时，先确认下载授权和成本，再使用允许联网的安装方式。

## 本地启动

Apple Silicon macOS 使用标准入口：

```bash
./scripts/macos-dev.sh --check
./scripts/macos-dev.sh
# 等价入口
pnpm desktop:dev:macos
```

`--check` 只检查平台、固定工具版本、Xcode Command Line Tools、前端依赖和仓库 locks；不会安装、下载或打开 Electron。普通启动会对齐冻结依赖、构建 Local Backend、准备或复用 development vendor，并使用 `target/dev-user-data/development/<worktree-hash>` 隔离开发数据。

### Source build、CDP 联调与 Mock

```bash
./scripts/macos-dev.sh --source                              # 本地 debug 构建（CDP 默认开 9333）
CATALYST_PRODUCT_ACCOUNT_AUTHORITY=mock ./scripts/macos-dev.sh   # mock 账号
```

`--source` 模式由 `source-skills-launcher.mjs` 硬编码 `--remote-debugging-port=9333`，CDP 默认开启，无需环境变量；配置了 chrome-devtools MCP 的开发机用 `--browser-url=http://127.0.0.1:9333` 可直连，未配置 MCP 的开发机不受影响。标准 / mock 模式不硬编码端口，需在命令前显式设 `CATALYST_REMOTE_DEBUG_PORT=9333` 才开 CDP（由 `apps/desktop/electron/main.mjs` 读取）。

自定义开发数据根使用绝对路径 `CATALYST_DEV_DATA_ROOT`。退出时在原终端按一次 `Ctrl-C`。模式细节、数据根、mock 状态控制、Runtime/Skill override 和 FunASR 见[本地开发与 override](docs/300-operations/300-development.md)。

Source + MCP 日常启动固定开发数据身份，同一 worktree 与开发根在 Runtime 重编译后继续使用原历史。
明确要求全新初始化时才使用新开发根；首次接续旧目录须明确选择已有身份。具体边界及命令见
[Source 数据连续性](docs/300-operations/300-development.md#source--mcp-数据连续性目标与当前限制)。

## 高频命令

```bash
# Renderer
pnpm --dir apps/desktop typecheck
pnpm --dir apps/desktop exec vitest run <相对-apps/desktop-的-test-file...>

# Electron Node contracts
node --test apps/desktop/electron/<test-file>.test.mjs

# Rust 精确 integration target / lib case
cargo test --locked -p <package> --test <target> <case> -- --exact
cargo test --locked -p <package> --lib <case> -- --exact

# 项目测试系统与文档门禁
pnpm test:project-source --help
pnpm handbook:check
pnpm handbook:generate
```

执行测试前必须确认 package script 展开后的 cwd、最终 argv、目标文件和实际收集范围。`pnpm test -- <路径>` 不会把路径转发给 Vitest，可能静默运行全 Renderer。Cargo 名称过滤返回零也可能退出成功，必须核对 collected/filtered 数量。先跑最窄直接用例，跨 schema、IPC/API 或语言边界时覆盖 producer 与 consumer；同一源码快照已由更强证据证明后不重复执行。测试治理见[测试治理](docs/300-operations/310-testing.md)，精确命令见[测试命令](docs/300-operations/320-test-commands.md)。

`pnpm handbook:generate` 会写入 `docs/generated/`，只能由单一写入者运行；生成表格不得手工编辑。

## 故障入口

| 现象 | 先查 |
| --- | --- |
| 工具版本、vendor、Runtime lock、mock 或本地启动失败 | [本地开发](docs/300-operations/300-development.md) |
| Runtime/Skill lock 或协议 identity | [Runtime 说明](runtime/README.md) |
| Electron、Cata Office 与桌面载荷 | [Packaging 说明](packaging/README.md) |
| 测试选取、零测试、loopback 或环境资格 | [测试命令](docs/300-operations/320-test-commands.md) |
| 客户数据位置、迁移或升级恢复 | [客户数据契约](docs/400-contracts/430-customer-data-and-upgrades.md) |
| 桌面打包、签名或公证 | [桌面打包](docs/300-operations/340-packaging.md) |
| 正式发布或失败恢复 | [桌面发布与恢复](docs/300-operations/350-desktop-release.md) |

诊断优先从设置页“Runtime 与诊断”导出结构化诊断包。不要复制客户数据库、客户正文、自由文本日志、环境变量或凭据。不要通过关闭签名、SHA-256 或协议 identity 校验来恢复启动。
