# Cata Open-Source Edition (`v0.2.23-oss`)

[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](./LICENSE)

Cata 开源本地版桌面 AI 工作台完整源码仓库。本仓库将 **Codex Agent Core**、**Cata Agent Runtime**、**Cata Desktop Workbench** 与 **FunASR 本地语音识别引擎** 整合为单一可直接编译运行的 Monorepo，支持**免登录纯本地运行**、**DeepSeek BYOK（自带密钥）及自定义兼容 Base URL 热切换**、**明文内置 25 个核心专业技能与 10 个公开技能**、**本地离线会议语音转写（FunASR-Nano + Silero VAD + CAM++ 说话人聚类）**，以及内置 **Cata Office** 文档/表格/演示预览与编辑能力。

> **直接下载安装包**：前往 [GitHub Releases (`v0.2.23-oss`)](https://github.com/RupertLuo/cata-oss/releases/tag/v0.2.23-oss) 可直接获取已签名并通过 Apple 公证的 macOS Apple Silicon 安装包（`Cata-0.2.23-oss-arm64.dmg`）及离线 ASR 模型权重包（`cata-oss-0.2.23-asr-models.tar.gz`）。

---

## 核心特性

- **纯本地免登录架构**：完全移除云端账号登录、云端遥测、用量上报、自动更新与私有云端数据源，数据全部存储于本机。
- **DeepSeek BYOK 与自定义 Base URL（热生效）**：
  - 默认直连 DeepSeek 官方接口（`https://api.deepseek.com`），支持 `DeepSeek-V4.1-Flash`（默认）与 `DeepSeek-V4-Pro`。
  - 支持在「设置 → 模型与密钥」中随时切换**自定义 Base URL（兼容模式）**，适配企业内网代理、API 网关或私有化部署服务，**保存即生效，无需重启应用**。
  - API Key 通过操作系统安全存储（macOS Keychain / Windows Credential Manager）加密保存。
- **内置明文技能体系（无需解密/鉴权）**：
  - `runtime/skills/` 下内置 25 个明文核心技能（含 PPT Pro、Documents、Financial Model、Research、Comps Analysis、Due Diligence、XLSX 等），修改后重启即可生效。
  - `runtime/public-skills/` 下附带 10 个公开技能包（启动时自动解包到 `$CODEX_HOME/skills`）。
- **纯本地离线会议转写与说话人分离（FunASR）**：
  - 完整包含 `funasr/` C++ 语音引擎源码（`funasr` 主程序 + `funasr-nano-sidecar` 边车），支持 macOS CoreAudio / ScreenCaptureKit 与 Windows WASAPI 会议双轨采集、WebRTC AEC3 回声消除、本地离线识别与 CAM++ 匿名说话人聚类，推理过程零联网。
- **核心工作台能力完整保留**：
  - 多轮对话、项目工作台与文件面板、PPT Pro、待办事项、纯本地会议记录、技能库管理、内置浏览器与 Cata Office 文档/表格/演示编辑器。

---

## 整体架构与目录结构

```text
cata-oss-0.2.23/
├── README.md                 # 本文档
├── Makefile                  # 一键安装、开发启动、编译、测试、FunASR 构建入口
├── LICENSE                   # 授权与第三方开源组件声明
├── codex/                    # [底层引擎] Codex Agent Core (Rust, rev ac9772e8)
│   ├── CODEX_REVISION        #   脱离 Git 时的版本锚点文件
│   └── codex-rs/             #   被 runtime/Cargo.toml 以相对路径 ../codex/codex-rs 直接引用
├── runtime/                  # [Agent 运行时] Cata Agent Runtime (Rust)
│   ├── Cargo.toml            #   Workspace 配置（产出 catalyst-app-server）
│   ├── example.toml          #   DeepSeek 模型目录配置（provider-catalog.toml 模板）
│   ├── crates/
│   │   ├── catalyst-app-server/          # Agent 主服务进程（JSON-RPC over stdio/IPC）
│   │   ├── catalyst-app-server-protocol/ # 协议定义与 Schema 导出
│   │   ├── catalyst-runtime/             # 运行时装配与明文技能加载
│   │   ├── catalyst-credentials/         # 本地密钥库与自定义 Base URL 校验/解析
│   │   ├── catalyst-providers/           # DeepSeek / Responses API 适配与模型校验
│   │   ├── catalyst-tool-search/         # DeepSeek 原生搜索与网页抓取工具
│   │   ├── catalyst-private-skills/      # 明文内置技能读取与资源检索
│   │   └── ...
│   ├── skills/               # 25 个明文内置核心技能（含 catalog.toml）
│   ├── public-skills/        # 10 个公开技能包
│   ├── packaging/            # 托管 Python / Document 运行时锁配置
│   └── scripts/              # Runtime 发布打包与完整性校验脚本
├── workbench/                # [桌面应用] Cata Desktop Workbench (Electron + React + Rust)
│   ├── Cargo.toml            #   本地后端 Workspace（产出 catalyst-core-service 等）
│   ├── package.json          #   pnpm Workspace 根配置
│   ├── apps/desktop/         #   Electron 主进程 + React 19 / TypeScript / Vite 前端
│   ├── crates/
│   │   ├── core-service/     #   Rust 本地后台守护进程（会话/项目/会议/本地档案管理）
│   │   ├── local-api/        #   本地 HTTP/WebSocket API（Axum）
│   │   ├── codex-runtime-client/ # 与 catalyst-app-server 的进程管理与 RPC 通信
│   │   ├── protocol/         #   前后端共享协议类型
│   │   ├── ppt-pro/          #   PPT Pro 本地编排与能力检测
│   │   └── meeting/          #   本地会议录制与转写模块
│   ├── office/               #   Cata Office 编辑器与 Rust xlsx-engine 边车服务
│   ├── runtime/              #   组件与 ASR 模型锁文件（desktop-runtime.lock.json 等）
│   └── scripts/              #   源码联调启动（dev-with-source-skills.mjs）与打包脚本
└── funasr/                   # [本地语音引擎] FunASR Portable Runtime (C++ / CMake)
    ├── CMakeLists.txt        #   主工程构建配置（macOS arm64 + Windows x64）
    ├── CMakePresets.json     #   编译预设
    ├── config.json           #   默认音频流、AEC3 与说话人聚类参数
    ├── deps.lock.json        #   Paraformer / VAD / Punc / CAM++ / WebRTC 上游锁版本
    ├── deps/sherpa-nano.lock.json # Sherpa-ONNX FunASR-Nano + Silero VAD 锁版本与下载直链
    ├── src/ & include/       #   音频采集、AEC3、离线/流式识别、CAM++ 聚类、serve --stdio 协议
    ├── sidecar/nano/         #   FunASR-Nano ONNX 独立推理边车（funasr-nano-sidecar）
    ├── scripts/              #   依赖安装、模型下载/导出、平台打包与校验脚本
    └── licenses/             #   第三方开源组件许可声明
```

### 运行时通信链路

```text
React Frontend (Electron Renderer)
        │  HTTP / WebSocket (127.0.0.1)
        ▼
catalyst-core-service (workbench/crates/core-service, Rust)
   ├── JSON-RPC over stdio ──► catalyst-app-server (runtime + codex) ──► DeepSeek / 自定义 {base_url}
   └── JSONL over stdio    ──► funasr + funasr-nano-sidecar (纯本地离线会议转写 & 说话人分离)
```

---

## 模型清单与获取方式

本系统涉及的模型分为两类：**云端/私有化推理大模型（LLM）** 与 **本机离线语音识别模型（ASR）**。桌面端不包含任何其他隐藏本地权重。

### 1. 推理大模型（LLM，API / 私有化部署调用）

由 `runtime/example.toml` 声明，支持官方 DeepSeek API 或任意兼容协议的私有化模型网关：

| 模型 ID | 显示名称 | 默认 | 说明 |
| --- | --- | --- | --- |
| `deepseek/deepseek-flash` | `DeepSeek-V4.1-Flash` | ✅ | 默认模型（对话、PPT Pro、摘要、标题与日程解析均默认使用） |
| `deepseek/deepseek-v4-pro` | `DeepSeek-V4-Pro` | — | 复杂代码与深度 Agent 推理 |

如需扩展或替换模型 ID、调整上下文窗口，可直接编辑 `runtime/example.toml`。

### 2. 本地离线会议 ASR 模型（纯本地推理，零联网）

桌面端本地会议功能使用 **FunASR-Nano（Sherpa-ONNX INT8）+ Silero VAD + CAM++ 声纹聚类** 组合，总计约 **1.0 GB（解压后）/ 835 MB（压缩包）**：

| 组件目录 | 模型文件 | 大小 | 开源上游来源 |
| --- | --- | --- | --- |
| `nano/sherpa-onnx-funasr-nano-int8-2025-12-30/` | `encoder_adaptor.int8.onnx`、`embedding.int8.onnx`、`llm.int8.onnx`、`Qwen3-0.6B/*` | ~1.0 GB | [k2-fsa/sherpa-onnx Releases](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-funasr-nano-int8-2025-12-30.tar.bz2)（见 `funasr/deps/sherpa-nano.lock.json`） |
| `nano/` | `silero_vad.onnx` | ~629 KB | [k2-fsa/sherpa-onnx Releases](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx) |
| `campplus/` | `model.onnx` | ~27 MB | ModelScope [`iic/speech_campplus_sv_zh-cn_16k-common`](https://www.modelscope.cn/iic/speech_campplus_sv_zh-cn_16k-common.git)，由 `funasr/scripts/export-campplus.py` 导出 |

#### 模型获取与离线部署方式（三选一）

1. **使用配套离线模型包（内网/断网交付推荐）**：
   - 若同时交付了 `cata-oss-0.2.23-asr-models.tar.gz`（约 835 MB），解压后直接包含完整的 `campplus/`、`nano/` 与 `manifest.json` 校验清单；
   - macOS 桌面端放置于：
     `~/Library/Application Support/Catalyst/runtime-components/darwin-arm64/components/funasr/21a6405a30c7be61f6b838e52bb5150e87801308a7dcea46f682eac48b7a4af3/`
   - Windows 桌面端放置于：
     `%APPDATA%\Catalyst\runtime-components\windows-x64\components\funasr\ed40290302a6eeb5fec550d3d1252279e8f0dd268f46818636d0af2ee5cfd0aa\`
   - 或上传至客户自己的内网 OSS/HTTP 文件服务器，并替换 `workbench/runtime/desktop-runtime.lock.json` 中的 `url` 字段，客户端首次进入会议时会自动下载并校验 SHA-256。
2. **联网自动拉取（桌面端默认行为）**：
   - 桌面端首次进入「本地会议」时，会依据 `workbench/runtime/desktop-runtime.lock.json` 自动拉取并校验上述模型包。
3. **从开源上游自行拉取/导出**：
   - 拉取 FunASR-Nano + Silero VAD：运行 `cd funasr && ./scripts/bootstrap-sherpa-nano-macos.sh`（Windows 运行 `bootstrap-sherpa-nano-windows.ps1`）；
   - 导出 CAM++ 声纹模型：运行 `cd funasr && python3 ./scripts/export-campplus.py`；
   - 可选：如需经典 **Paraformer-Large 离线/流式 + FSMN-VAD + CT-Transformer 标点** 全套 6 个 ModelScope 模型（见 `funasr/deps.lock.json`），可运行 `make funasr-models`（即 `funasr/scripts/prepare-models-macos.sh` / `prepare-models.ps1`）。

---

## 环境要求

| 组件 | 推荐版本 | 说明 |
| --- | --- | --- |
| 操作系统 | macOS 13.5+ (Apple Silicon `arm64`) / Windows 10+ (`x64`) | 桌面打包与开发环境 |
| Rust 工具链 | `1.95.0`（见 `rust-toolchain.toml`） | `rustup` 会自动匹配，需含 `clippy`、`rustfmt` |
| Node.js | `>= 24.0.0`（推荐 `24.x`） | 见 `workbench/.node-version` |
| 包管理器 | `pnpm 11.7.0` | 可通过 `corepack enable` 自动启用 |
| Python | Python 3.10+ | 部分文档/PPT 技能脚本与托管运行时阶段使用 |
| C/C++ 编译工具 | macOS Xcode CLT + CMake + Homebrew / Windows MSVC + vcpkg | 编译 Rust 原生依赖及 `funasr/` C++ 语音引擎 |

---

## 快速开始

### 1. 安装前端依赖

```bash
make setup
```

等价于 `corepack enable && cd workbench && pnpm install --frozen-lockfile`。

### 2. 一键源码联调启动桌面端

```bash
make dev
```

等价于 `cd workbench && CATALYST_CODEX_DIR=../runtime pnpm --dir apps/desktop run electron:skills`。

首次启动会自动完成以下步骤：
1. 编译 `office` 的 `xlsx-sidecar` 与 Cata Office 编辑器资源；
2. 编译 `runtime` 的 `catalyst-app-server`（自动解析 `../codex/codex-rs` 依赖）；
3. 校验协议版本并编译 `workbench` 的 `catalyst-core-service`；
4. 准备本地开发环境依赖（托管 Python 运行时等；若未编译 `funasr/` 会自动降级跳过，不影响主体功能）；
5. 启动 Vite 开发服务器与 Electron 桌面窗口，并直接挂载 `runtime/skills/` 下的 25 个明文技能。

### 3. （可选）从源码编译 FunASR 本地语音引擎

如需启用或二次开发本地离线会议语音转写（macOS arm64）：

```bash
make funasr-deps    # 安装 Homebrew/WebRTC/Sherpa-ONNX 依赖并拉取 Nano 模型
make funasr-build   # 编译 out/build/macos-release/funasr 与 funasr-nano-sidecar
```

如需打包后直接供 `workbench` 开发启动加载，可参考 `funasr/scripts/build-package-macos.sh`（Windows 参考 `funasr/scripts/build-package.ps1`），并将输出目录放到 `funasr/dist/`（或通过环境变量 `CATALYST_DEV_FUNASR_DIST=/path/to/dist` 指定）。

---

## 配置 DeepSeek API Key 与自定义 Base URL

### 方式一：在桌面端界面配置（推荐，支持热生效）

1. 启动应用后，若尚未配置密钥，主界面会直接引导进入 **设置 → 模型与密钥**；
2. 填入你的 DeepSeek API Key（`sk-...`）；
3. **接口地址模式**：
   - **官方接口（默认）**：`https://api.deepseek.com`
   - **自定义 Base URL（兼容模式）**：切换为自定义模式并填入你的网关/代理根地址（例如 `https://proxy.example.com` 或 `https://proxy.example.com/v1`）；
4. 点击保存后，应用会先用新的 Key + Base URL 发起连通性校验（校验失败不会覆盖原有可用配置），通过后立即生效，**无需重启**。

### 方式二：通过环境变量配置

```bash
export CATALYST_DEEPSEEK_API_KEY="sk-your-deepseek-key"
export CATALYST_DEEPSEEK_BASE_URL="https://api.deepseek.com"          # 可选：覆盖默认 Base URL
export CATALYST_PROVIDER_CATALOG_FILE="/path/to/custom-catalog.toml"  # 可选：自定义模型目录
```

### 自定义 Base URL 接口协议规范

当配置自定义 Base URL（记为 `{base_url}`，系统会自动去除末尾 `/`）时，后端发起的实际请求路径如下：

| 用途 | HTTP 方法与路径 | 协议说明 |
| --- | --- | --- |
| 模型推理（对话 / Agent） | `POST {base_url}/responses` | OpenAI Responses API 兼容协议 |
| Key 与模型列表校验 | `GET {base_url}/models` | OpenAI Models List 兼容接口 |
| 联网搜索工具 | `POST {base_url}/v1/tools/search` | DeepSeek Tools API（若 `{base_url}` 已以 `/v1` 结尾，自动去重避免 `/v1/v1`） |
| 网页抓取工具 | `POST {base_url}/v1/tools/fetch` | DeepSeek Tools API（同上自动去重 `/v1`） |

---

## 内置技能体系

### 1. 25 个内置明文技能（`runtime/skills/`）

技能清单由 `runtime/skills/catalog.toml` 统一声明，均为纯明文目录，可直接查看、修改或扩展：

| 分类 | 技能目录名 |
| --- | --- |
| 演示与文档 | `catalyst-ppt-pro`、`documents`、`html-transfer-pptx`、`xlsx`、`complex-structure-diagram`、`interactive-visualization` |
| 行业与公司研究 | `research`、`deep-report`、`company-research-report`、`market-research-report`、`competitive-analysis`、`map-industry-chain` |
| 财务与估值分析 | `financial-model`、`comps-analysis`、`find-a-share-comps`、`find-ma-comparable-transactions`、`finding-market-comparable-cases` |
| 尽调与专业写作 | `due-diligence-report`、`dd-checklist`、`dd-meeting-prep`、`investment-agreement-review`、`professional-memo-writing`、`meeting-minute` |
| 自动化与效率 | `browser-automation`、`planning-with-files` |

### 2. 10 个公开技能包（`runtime/public-skills/`）

包含 `fireworks-tech-graph`、`frontend-slides`、`imagegen`、`news-digest`、`pdf`、`plugin-creator`、`skill-creator`、`skill-installer`、`theme-factory`、`webapp-testing`。

### 3. 自定义/扩展技能

1. 在 `runtime/skills/` 下创建新技能目录，包含 `catalyst-skill.toml` 与 `SKILL.md`；
2. 在 `runtime/skills/catalog.toml` 中注册该技能；
3. 重启 `make dev` 即可实时生效（或通过环境变量 `CATALYST_BUILTIN_SKILLS_DIR=/your/skills/dir` 指向外部技能目录）。

---

## 常用开发、校验与测试命令

根目录已提供统一 `Makefile`：

```bash
make setup            # 安装 workbench 前端依赖（pnpm install --frozen-lockfile）
make dev              # 一键源码编译并启动 Electron 桌面端（挂载明文 skills）
make check            # 快速静态校验：Rust runtime/workbench cargo check + 前端 tsc 类型检查
make test             # 运行核心单元测试（Runtime 凭据/搜索/技能 + Workbench API + 前端核心测试）
make build-runtime    # 编译 Release 版 catalyst-app-server
make build-workbench  # 编译 Release 版 catalyst-core-service
make build-frontend   # 编译桌面端前端生产产物（apps/desktop/dist）
make funasr-deps      # 安装 FunASR C++ 依赖与 Sherpa-ONNX Nano SDK（macOS）
make funasr-build     # 编译 FunASR C++ 运行时与 Nano 边车（macOS）
make funasr-models    # 拉取并导出 Paraformer / VAD / Punc / CAM++ 模型（macOS）
make clean            # 清理编译产物 target/、dist/、funasr/out/
```

---

## 生产打包与构建说明

### 1. 构建 Runtime Release 目录（macOS arm64）

```bash
cd runtime
./scripts/runtime/build-runtime-release.sh \
  --platform darwin-arm64 \
  --version 0.1.0 \
  --output ./target/runtime-release/darwin-arm64 \
  --desktop-bundled
```

该脚本会编译 Release 版 `catalyst-app-server`，打包 `provider-catalog.toml`、`skills/`（25 个明文内置技能）、`public-skills/`、`protocol/` 以及托管 Python/Pandoc 运行时，并生成 `bundled-runtime-manifest.json` 完整性清单。

### 2. 桌面端 DMG 打包（macOS）

桌面端完整签名与公证脚本位于 `workbench/scripts/release/local/build-macos-release.mjs`：

```bash
cd workbench
APPLE_SIGNING_IDENTITY="Developer ID Application: Your Company (TEAMID)" \
APPLE_TEAM_ID="TEAMID" \
APPLE_KEYCHAIN_PROFILE="your-notary-profile" \
node scripts/release/local/build-macos-release.mjs \
  --beta-version 0.2.23-oss \
  --codex ../runtime
```

> **注意**：正式发布脚本需要本机已配置 Apple Developer ID 证书与 `notarytool` 凭据。客户内部离线构建时，可替换自有签名证书、将自编 `funasr/` 产物放入本地目录（`CATALYST_DEV_FUNASR_DIST`），并将 `workbench/runtime/desktop-runtime.lock.json` 中的模型包 URL 指向自有内网地址。

---

## 本地数据目录说明

- **macOS**：`~/Library/Application Support/catalyst_agent/`
- **Windows**：`%APPDATA%\catalyst_agent\`
- **自定义数据目录**：可通过环境变量 `CATALYST_DATA_ROOT=/path/to/data` 隔离运行数据。
- **老数据兼容**：免登录架构默认自动兼容既有本地历史数据，并支持在「设置 → 本地档案」中查看和切换历史档案。
- **密钥存储**：DeepSeek API Key 存入系统钥匙串（macOS Keychain / Windows Credential Manager），明文 `credentials.json` 仅保留非敏感元信息（如自定义 `base_url`）。

---

## 常见问题（FAQ）

1. **源码启动提示 FunASR 不可用？**
   - 正常现象。FunASR 是本地离线会议语音转写组件，源码模式下若尚未编译 `funasr/` 且无私有下载 Token，启动脚本会自动降级跳过，不影响对话、PPT Pro、文档编辑、内置技能等核心功能。如需启用本地会议语音转写，运行 `make funasr-deps && make funasr-build` 编译并放入 `funasr/dist/`（或通过 `CATALYST_DEV_FUNASR_DIST` 指定目录）。
2. **PPT Pro 提示模型不可用？**
   - 请确认已在「设置 → 模型与密钥」中配置有效的 DeepSeek API Key（默认模型为 `deepseek/deepseek-flash`，配置保存后 PPT Pro 能力会自动刷新）。
3. **自定义 Base URL 联网搜索返回 404？**
   - 联网搜索调用 `{base_url}/v1/tools/search` 与 `/v1/tools/fetch`（DeepSeek Tools API）。若第三方中转仅实现了 OpenAI `/responses` 而未代理 DeepSeek Tools API，对话推理仍可正常使用，仅联网搜索工具会提示上游不支持。
4. **首次编译 Rust 较慢或内存占用高？**
   - `runtime` 与 `codex` 共同包含完整 Agent 运行时，首次冷编译建议使用 16 GB 以上内存；如遇内存紧张可通过 `CARGO_BUILD_JOBS=4` 限制并发编译任务数。

---

## 开源协议

本项目采用 [Apache License 2.0](./LICENSE) 开源协议，第三方开源组件声明详见 [NOTICE](./NOTICE)。
