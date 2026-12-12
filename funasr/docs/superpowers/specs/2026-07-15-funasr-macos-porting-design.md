# FunASR macOS 移植与独立仓库设计

## 文档状态

- 状态：设计已批准，待实现
- 日期：2026-07-15
- 源仓库：`catalyst-workbench-private`（`codex/funasr-portable-migration` 分支，`apps/funasr-portable/`）
- 目标仓库：`catalyst-funasr-runtime-private`（新建）
- 平台：macOS arm64（Apple Silicon），Windows x64 保留兼容

## 1. 决策摘要

将 FunASR 从 `catalyst-workbench-private` 的 `apps/funasr-portable/` 拆分为独立仓库
`catalyst-funasr-runtime-private`，使之成为与 `catalyst-codex-private` 平行的 runtime 资产。

第一阶段：在 macOS arm64 上实现完整的 FunASR 可移植运行时，包含三种能力：

1. **离线文件转录** — 通过 FFmpeg 解码音频/视频，Paraformer 离线推理，生成 JSON/Markdown/SRT 报告
2. **实时录音转录** — 通过 CoreAudio AudioUnit 采集麦克风，两阶段流式识别
3. **匿名说话人聚类** — CAM++ 说话人特征 + 聚类标签

通过 `serve --stdio` JSONL 协议，以与 Windows 版本完全相同的接口提供给 Workbench 宿主。

## 2. 仓库结构与导入范围

### 2.1 目标仓库布局

```
catalyst-funasr-runtime-private/
├── README.md                          # 仓库说明
├── CMakeLists.txt                     # 顶层 CMake
├── CMakePresets.json                  # 跨平台 CMake presets
├── deps.lock.json                     # 依赖版本锁定（ONNX Runtime, FFmpeg, etc.）
├── vcpkg.json                         # Windows vcpkg（保留）
├── .gitignore                         # 排除 .deps/ models/ out/ artifacts/
├── include/
│   └── funasr_portable/
│       ├── asr.hpp                    # 离线 & 流式 ASR 接口（不变）
│       ├── audio.hpp                  # FFmpeg 解码接口（不变）
│       ├── audio_normalizer.hpp       # 流式音频归一化（不变）
│       ├── benchmark.hpp              # 基准测试（不变）
│       ├── capture.hpp                # IAudioCapture + CoreAudioCapture + WasapiCapture
│       ├── cli.hpp                    # CLI 入口（不变）
│       ├── config.hpp                 # 配置（不变）
│       ├── hash.hpp                   # 哈希（不变）
│       ├── manifest.hpp               # 模型清单（不变）
│       ├── report.hpp                 # 报告生成（不变）
│       ├── serve.hpp                  # IServeBackend + ServeService（不变）
│       ├── serve_protocol.hpp         # JSONL 协议 DTO（不变）
│       ├── speaker.hpp                # 说话人标签（不变）
│       ├── streaming.hpp              # 流式识别接口（不变）
│       └── types.hpp                  # 公共类型（不变）
├── resources/
│   ├── config.json                    # 默认配置
│   └── fbank_config.json             # fbank 特征配置
├── scripts/
│   ├── bootstrap-deps-macos.sh        # macOS 依赖安装（新建）
│   ├── build-package-macos.sh         # macOS 构建打包（新建）
│   ├── bootstrap-deps.ps1             # Windows 依赖安装（保留）
│   ├── build-package.ps1              # Windows 构建打包（保留）
│   ├── prepare-models.ps1             # 模型准备（Windows，后续加 macOS）
│   ├── export-campplus.py             # CAM++ 模型导出（跨平台）
│   ├── verify-package.ps1             # 验证（Windows）
│   └── test-serve-process.ps1         # 集成测试（Windows）
├── src/
│   ├── main_macos.cpp                 # macOS 入口（新建）
│   ├── main_windows.cpp               # Windows 入口（重命名自 main.cpp）
│   ├── cli.cpp                        # CLI 调度（#ifdef 平台适配）
│   ├── config.cpp                     # 配置（不变）
│   ├── hash.cpp                       # 哈希（不变）
│   ├── manifest.cpp                   # 模型清单（不变）
│   ├── transcribe.cpp                 # 转录编排（不变）
│   ├── listen.cpp                     # 录音转录编排（不变）
│   ├── report.cpp                     # 报告生成（不变）
│   ├── benchmark.cpp                  # 基准测试（不变）
│   ├── streaming_session.cpp          # 流式会话（不变）
│   ├── audio/
│   │   ├── ffmpeg_decoder.cpp         # FFmpeg 解码（不变）
│   │   ├── wasapi_capture.cpp         # Windows WASAPI 采集（保留）
│   │   └── coreaudio_capture.cpp      # macOS CoreAudio 采集（新建）
│   ├── runtime/
│   │   ├── funasr_offline.cpp         # 离线推理（不变）
│   │   ├── funasr_streaming.cpp       # 流式推理（不变）
│   │   ├── result_parser.cpp          # 结果解析（不变）
│   │   └── runtime_directory.hpp      # runtime 目录（不变）
│   ├── serve/
│   │   ├── audio_normalizer.cpp       # 音频归一化（不变）
│   │   ├── native_backend.cpp         # 原生推理后端（不变）
│   │   ├── protocol.cpp               # 协议编解码（不变）
│   │   ├── service.cpp                # 服务状态机（不变）
│   │   └── stdio_server.cpp           # stdio 服务器（不变）
│   └── speaker/
│       ├── campplus.cpp               # CAM++ 特征提取（不变）
│       ├── clusterer.cpp              # 聚类（不变）
│       ├── speaker_feature.cpp        # 说话人特征流水线（不变）
│       └── speaker_labeler.cpp        # 说话人标注（不变）
├── tests/
│   ├── test_audio.cpp                 # 音频解码测试（不变）
│   ├── test_audio_normalizer.cpp      # 归一化测试（不变）
│   ├── test_benchmark.cpp             # 基准测试（不变）
│   ├── test_campplus_integration.cpp  # CAM++ 集成测试（不变）
│   ├── test_clusterer.cpp             # 聚类测试（不变）
│   ├── test_config_manifest.cpp       # 配置/清单测试（不变）
│   ├── test_listen.cpp                # 录音测试（不变）
│   ├── test_offline_integration.cpp   # 离线集成测试（不变）
│   ├── test_report.cpp                # 报告测试（不变）
│   ├── test_result_parser.cpp         # 结果解析测试（不变）
│   ├── test_serve_integration.cpp     # 服务集成测试（不变）
│   ├── test_serve_protocol.cpp        # 协议测试（不变）
│   ├── test_serve_service.cpp         # 服务状态机测试（不变）
│   ├── test_speaker_feature.cpp       # 说话人特征测试（不变）
│   ├── test_stdio_server.cpp          # stdio 服务器测试（不变）
│   ├── test_streaming.cpp             # 流式测试（不变）
│   ├── test_streaming_integration.cpp # 流式集成测试（不变）
│   └── test_transcribe.cpp            # 转录测试（不变）
└── licenses/
    └── THIRD_PARTY_NOTICES.md
```

### 2.2 导入策略

从 `catalyst-workbench-private` 的 `codex/funasr-portable-migration` 分支导入
`apps/funasr-portable/` 下的所有源文件（作为 V1 基线）。导入后立即做以下结构重排：

- `main.cpp` → 删除，替换为 `main_windows.cpp` + `main_macos.cpp`
- `wasapi_capture.cpp` → 保留在 `audio/wasapi_capture.cpp`
- 新建 `audio/coreaudio_capture.cpp`
- `capture.hpp` → 新增 `CoreAudioCapture` 类声明
- `cli.cpp` → 添加 `#ifdef _WIN32` / `#else` 平台适配

## 3. 平台适配策略

### 3.1 拆文件 vs #ifdef 决策

| 组件 | 策略 | 原因 |
|---|---|---|
| `main_windows.cpp` / `main_macos.cpp` | **拆文件** | 入口点完全不同（`wmain` vs `main`），各自 < 30 行 |
| `audio/wasapi_capture.cpp` / `coreaudio_capture.cpp` | **拆文件** | 已有 `IAudioCapture` 抽象接口，实现完全不同（COM vs AudioUnit），无共享逻辑 |
| `cli.cpp` | **单文件 `#ifdef`** | 平台特有代码仅 ~60 行（Ctrl+C 处理 + 路径转换），共享逻辑 ~430 行 |
| 其余所有 `.cpp` / `.hpp` | **无需改动** | 纯 C++20 + ONNX Runtime + FFmpeg，跨平台 |

### 3.2 main 入口文件

**`main_macos.cpp`**：
```cpp
#include <vector>
#include <string>
#include "funasr_portable/cli.hpp"

int main(int argc, char** argv) {
    std::vector<std::string> arguments;
    arguments.reserve(static_cast<std::size_t>(argc));
    for (int index = 0; index < argc; ++index) {
        arguments.emplace_back(argv[index]);
    }
    return portable::run_cli(arguments);
}
```

**`main_windows.cpp`**：保持原有 `wmain` + WideChar 转换逻辑不变。

### 3.3 CoreAudio 采集实现

替换 WASAPI 的 `IAudioCapture` 实现，使用 macOS CoreAudio AudioUnit：

**数据流**：
```
麦克风 → AudioUnit (kAudioUnitSubType_HALOutput) 
       → 回调 → 环形缓冲区 (std::deque<int16_t>) 
       → IAudioCapture::read() → 16kHz mono PCM16
```

**关键设计决策**：
- 使用 `AudioComponentFindNext` + `kAudioUnitType_Output` + `kAudioUnitSubType_HALOutput` 打开默认输入设备
- 在 AudioUnit 输入回调中执行采样率转换（从硬件采样率 → 16kHz），使用 `AudioConverterRef` 或简单线性插值
- 声道下混（多声道 → 单声道）：取所有声道平均值
- 环形缓冲区用 `std::mutex` + `std::condition_variable` 保护
- `CaptureReadState` 枚举和行为与 Windows 完全一致（`Data` / `Timeout` / `Finished`）
- `dropped_frames()` 在缓冲区溢出时计数

**CoreAudioCapture 类接口**（与 WasapiCapture 完全一致）：
```cpp
class CoreAudioCapture final : public IAudioCapture {
public:
    explicit CoreAudioCapture(std::string device_id = "default");
    ~CoreAudioCapture() override;
    
    void start() override;
    CaptureReadState read(std::vector<std::int16_t>&, std::chrono::milliseconds) override;
    void stop() noexcept override;
    std::string error() const override;
    std::uint64_t dropped_frames() const noexcept override;
};
```

### 3.4 设备枚举

`enumerate_capture_devices()` 函数在 macOS 上使用 `AudioObjectGetPropertyData` 遍历
`kAudioHardwarePropertyDevices`，为每个输入设备返回 `CaptureDevice{id, name, is_default}`。

### 3.5 CLI 平台适配点（cli.cpp 内的 #ifdef）

```cpp
// 信号处理
#ifdef _WIN32
// 使用 SetConsoleCtrlHandler + ConsoleControlGuard
#else
// 使用 sigaction(SIGINT) + std::atomic_bool
#endif

// 路径解析
#ifdef _WIN32
// 使用 GetModuleFileNameW + WideChar 转换
#else
// 使用 /proc/self/exe (macOS) 或 argv[0] + realpath
#endif
```

## 4. 构建系统

### 4.1 macOS 依赖

| 依赖 | macOS 来源 | 说明 |
|---|---|---|
| CMake ≥ 3.28 | 系统或 Homebrew | 构建系统 |
| ONNX Runtime 1.16.1 | 预编译 dylib（从 GitHub Release 下载） | `onnxruntime-osx-arm64-1.16.1.tgz` |
| FFmpeg | Homebrew（`brew install ffmpeg`）或预编译 | libavcodec, libavformat, libavutil, libswresample |
| FunASR C++ Runtime | 源码编译（FunASR 官方 repo） | 需要交叉编译为 macOS dylib |
| CAM++ / 3D-Speaker | 源码编译 | speakerlab runtime |
| CLI11 | CMake FetchContent 或 Homebrew | CLI 参数解析 |
| doctest | CMake FetchContent 或 Homebrew | 测试框架 |
| nlohmann_json | CMake FetchContent 或 Homebrew | JSON |
| CoreAudio / AudioUnit | macOS 系统框架 | 无需额外安装 |
| Accelerate.framework | macOS 系统框架 | BLAS/LAPACK（CAM++ 可能需要） |

### 4.2 CMakePresets.json 扩展

```json
{
  "configurePresets": [
    {
      "name": "macos-debug",
      "generator": "Ninja",
      "binaryDir": "${sourceDir}/out/build/macos-debug",
      "cacheVariables": {
        "CMAKE_BUILD_TYPE": "Debug",
        "CMAKE_OSX_ARCHITECTURES": "arm64"
      }
    },
    {
      "name": "macos-release",
      "generator": "Ninja",
      "binaryDir": "${sourceDir}/out/build/macos-release",
      "cacheVariables": {
        "CMAKE_BUILD_TYPE": "Release",
        "CMAKE_OSX_ARCHITECTURES": "arm64"
      }
    }
  ]
}
```

### 4.3 平台特定的编译标志

```cmake
# Windows (MSVC)
add_compile_definitions(NOMINMAX WIN32_LEAN_AND_MEAN UNICODE _UNICODE)
add_compile_options("$<$<CXX_COMPILER_ID:MSVC>:/utf-8>")

# macOS (Apple Clang)
target_link_options(funasr PRIVATE -framework CoreAudio -framework AudioUnit -framework AudioToolbox -framework Accelerate)
```

### 4.4 重要约束

- **FunASR 官方 C++ Runtime（`funasr.dll` / `libfunasr.dylib`）** 是最大未知数。
  官方只提供 Windows x64 预编译库，macOS 需要从 FunASR 源码自行编译 `libfunasr.dylib`。
  这是整个移植工作的**最大风险点**。
- 如果 FunASR 官方 macOS 编译不可行，备选方案是使用纯 ONNX Runtime 推理（绕过 funasr.dll），
  但需要自己实现 Paraformer 的 pre/post-processing 逻辑。
- ONNX Runtime 官方提供 macOS arm64 预编译包，可直接使用。
- 模型文件（Paraformer, VAD, 标点, CAM++）的 ONNX 格式跨平台通用，无需重新导出。

## 5. serve --stdio 协议

**不做任何修改**。现有 JSONL 协议（`protocolVersion: 1`）既是 Windows 也是 macOS 的稳定
嵌入边界。Workbench 未来通过托管子进程 + stdin/stdout 对接，无需感知平台差异。

协议要点（不变）：
- `{"type":"ready","capabilities":["realtime","file","speaker"],"sampleRate":16000}` 启动确认
- `file.start` / `cancel` / `file.completed` — 文件转录
- `realtime.start` / `audio` / `realtime.stop` — 实时录音
- `partial` / `final` / `metrics` / `error` / `done` — 事件流
- `shutdown` 或关闭 stdin 触发 flush 并退出

## 6. 风险与缓解

| 风险 | 严重度 | 缓解措施 |
|---|---|---|
| FunASR 官方 C++ Runtime 无法在 macOS 编译 | 高 | 先用纯 ONNX 推理替代；自行实现 Paraformer pre/post-processing |
| CoreAudio 采集延迟过高 | 中 | 使用低延迟 AudioUnit 配置；如不可接受可用 FFmpeg avfoundation 采集 |
| CAM++ ONNX 模型在 macOS 推理结果不一致 | 低 | 用 INT8 基准对比；不一致时回退 FP32 |
| 模型包体积过大（>1GB）无法用于按需下载 | 中 | 后续拆分模型包：base（离线） + streaming（流式标点） + speaker（CAM++） |
| 中文/Unicode 路径在 macOS 上处理不当 | 低 | macOS 原生 UTF-8 路径；std::filesystem::path 自然支持 |

## 7. 后续阶段（不在本 spec 范围内）

1. **ASR Release 基础设施**：版本号、签名（codesign + notarization）、GitHub Release 打包、lock 文件
2. **Workbench ASR Runtime Manager**：下载、缓存、校验、启动 sidecar
3. **会议纪要前端集成**：启用「上传音频」和「录音」入口
4. **Windows x64 回归**：确保 Windows 构建在新仓库中仍然可用

## 8. 自审清单

- [x] 无 TBD/TODO 占位符
- [x] 仓库结构、文件拆分策略、构建系统三部分自洽
- [x] 范围限定在 macOS 移植，不包含 Workbench 集成
- [x] 无歧义：每个平台的入口文件、采集实现、编译依赖均已明确
- [x] risk 已识别并给出缓解方案
