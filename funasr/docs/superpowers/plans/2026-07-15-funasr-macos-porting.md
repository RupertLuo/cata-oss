# FunASR macOS Porting Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Port the Windows FunASR portable runtime to macOS arm64 with full offline transcription, real-time CoreAudio capture, and CAM++ speaker clustering, while preserving Windows x64 compatibility.

**Architecture:** Split Windows-specific files (main entry, WASAPI capture) into platform-clean counterparts; add `#ifdef` guards for ~60 lines of CLI platform code; adapt CMake to use Homebrew/ONNX Runtime dylibs instead of vcpkg/Win32 APIs; keep all inference, serve protocol, and reporting code untouched.

**Tech Stack:** C++20, CMake ≥ 3.28, Ninja, Apple Clang, ONNX Runtime 1.16.1, FFmpeg (Homebrew), FunASR C++ Runtime (source-compiled for macOS), CoreAudio/AudioUnit frameworks, nlohmann_json, CLI11, doctest

## Global Constraints

- macOS arm64 (Apple Silicon) target; macOS 14+ minimum deployment
- All inference is local; no network access at runtime
- `serve --stdio` JSONL protocol stays byte-identical to Windows (`protocolVersion: 1`)
- Windows x64 build must remain functional after all changes
- Generated artifacts (`.deps/`, `models/`, `out/`) remain `.gitignore`'d
- No Python, PyTorch, or ModelScope in the runtime package
- CAM++ FP32 only; Paraformer/VAD/punctuation INT8 where quantized ONNX graphs exist
- Speaker labels anonymous: `SPK0`, `SPK1`, ...
- Copyright notices and licenses accompany the package
- Design spec: `docs/superpowers/specs/2026-07-15-funasr-macos-porting-design.md`

---

### Task 1: Import baseline from workbench and restructure

**Files:**
- Create: `include/funasr_portable/*.hpp` (all 20 headers)
- Create: `resources/config.json`, `resources/fbank_config.json`
- Create: `licenses/THIRD_PARTY_NOTICES.md`
- Create: `src/**` (all existing .cpp files except `main.cpp`, `wasapi_capture.cpp`)
- Create: `tests/**` (all test files)
- Create: `scripts/bootstrap-deps.ps1`, `scripts/build-package.ps1`, `scripts/prepare-models.ps1`, `scripts/verify-package.ps1`, `scripts/test-serve-process.ps1`, `scripts/export-campplus.py`
- Create: `CMakeLists.txt` (as-is from baseline)
- Create: `CMakePresets.json` (as-is)
- Create: `vcpkg.json` (as-is)
- Create: `deps.lock.json` (as-is)
- Modify: `src/main.cpp` → rename to `src/main_windows.cpp`
- Keep: `src/audio/wasapi_capture.cpp` (will not be built on macOS)
- Create: `.gitignore`

**Interfaces:**
- Consumes: `catalyst-workbench-private` branch `codex/funasr-portable-migration`, commit `af98190`, path `apps/funasr-portable/**`
- Produces: exact file tree in `catalyst-funasr-runtime-private` ready for macOS adaptation

- [ ] **Step 1: Export baseline files from workbench repo**

```bash
cd /Users/luoruipu/source/catalyst-workbench-private
git archive origin/codex/funasr-portable-migration -- apps/funasr-portable/ | tar -x -C /Users/luoruipu/source/catalyst-funasr-runtime-private --strip-components=1
```

- [ ] **Step 2: Move main.cpp to main_windows.cpp**

```bash
cd /Users/luoruipu/source/catalyst-funasr-runtime-private
mv src/main.cpp src/main_windows.cpp
```

- [ ] **Step 3: Add .gitignore**

```bash
cat > /Users/luoruipu/source/catalyst-funasr-runtime-private/.gitignore << 'EOF'
/.deps/
/venv-models/
/models/
/models-reference/
/out/
/artifacts/
EOF
```

- [ ] **Step 4: Verify import completeness**

```bash
cd /Users/luoruipu/source/catalyst-funasr-runtime-private
ls include/funasr_portable/*.hpp | wc -l  # Expected: 20
ls src/**/*.cpp | wc -l                    # Expected: 22+ (with main_windows)
ls tests/*.cpp | wc -l                     # Expected: 17
```

Expected: 20 headers, 22+ source files, 17 test files present.

- [ ] **Step 5: Commit baseline**

```bash
cd /Users/luoruipu/source/catalyst-funasr-runtime-private
export PATH="$HOME/.local/bin:$PATH"
git add -A
git commit -m "feat: import FunASR portable baseline from workbench (Windows-only)"
```

---

### Task 2: macOS main entry point

**Files:**
- Create: `src/main_macos.cpp`

**Interfaces:**
- Consumes: `portable::run_cli(const std::vector<std::string>&)` declared in `include/funasr_portable/cli.hpp`
- Produces: executable entry point `main(argc, argv)` → `run_cli(arguments)` → exit code

- [ ] **Step 1: Write main_macos.cpp**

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

- [ ] **Step 2: Commit**

```bash
cd /Users/luoruipu/source/catalyst-funasr-runtime-private
export PATH="$HOME/.local/bin:$PATH"
git add src/main_macos.cpp
git commit -m "feat: add macOS main entry point"
```

---

### Task 3: CLI platform adaptation (ifdef guards in cli.cpp)

**Files:**
- Modify: `src/cli.cpp`

**Interfaces:**
- Consumes: `<Windows.h>` → `#ifdef`; `SetConsoleCtrlHandler` → `signal(SIGINT)`; `GetModuleFileNameW` → `_NSGetExecutablePath`; `_setmode(_O_BINARY)` → `#ifdef`-guarded; `path_from_utf8()` → pass-through on POSIX
- Produces: `run_cli()` that works on both platforms with identical subcommand behavior

- [ ] **Step 1: Wrap Windows headers and add macOS headers**

Replace existing top-of-file includes (`#include <Windows.h>`, `#include <fcntl.h>`, `#include <io.h>`) with:

```cpp
#ifdef _WIN32
#include <Windows.h>
#include <fcntl.h>
#include <io.h>
#else
#include <unistd.h>
#include <signal.h>
#include <climits>
#endif

#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif
```

- [ ] **Step 2: Replace ConsoleControlGuard with platform abstraction**

Replace the entire anonymous-namespace `console_control_handler` / `ConsoleControlGuard` block with:

```cpp
namespace {

#ifdef _WIN32

std::atomic<std::atomic_bool*> console_stop_flag{nullptr};

BOOL WINAPI console_control_handler(DWORD control_type) {
    if (control_type != CTRL_C_EVENT && control_type != CTRL_BREAK_EVENT) {
        return FALSE;
    }
    if (auto* flag = console_stop_flag.load(std::memory_order_acquire); flag != nullptr) {
        flag->store(true, std::memory_order_relaxed);
        return TRUE;
    }
    return FALSE;
}

class ConsoleControlGuard {
public:
    explicit ConsoleControlGuard(std::atomic_bool& stop) {
        console_stop_flag.store(&stop, std::memory_order_release);
        if (!SetConsoleCtrlHandler(console_control_handler, TRUE)) {
            console_stop_flag.store(nullptr, std::memory_order_release);
            throw std::runtime_error("failed to install console control handler");
        }
    }

    ~ConsoleControlGuard() {
        SetConsoleCtrlHandler(console_control_handler, FALSE);
        console_stop_flag.store(nullptr, std::memory_order_release);
    }
};

#else // POSIX signal handling

std::atomic_bool* posix_stop_flag{nullptr};

void posix_signal_handler(int) {
    if (auto* flag = posix_stop_flag) {
        flag->store(true, std::memory_order_relaxed);
    }
}

class ConsoleControlGuard {
public:
    explicit ConsoleControlGuard(std::atomic_bool& stop) {
        posix_stop_flag = &stop;
        struct sigaction sa{};
        sa.sa_handler = posix_signal_handler;
        sa.sa_flags = 0;
        sigemptyset(&sa.sa_mask);
        if (sigaction(SIGINT, &sa, &previous_sigint_) != 0) {
            throw std::runtime_error("failed to install SIGINT handler");
        }
    }

    ~ConsoleControlGuard() {
        sigaction(SIGINT, &previous_sigint_, nullptr);
        posix_stop_flag = nullptr;
    }

private:
    struct sigaction previous_sigint_{};
};

#endif

}  // namespace
```

- [ ] **Step 3: Replace path_from_utf8 with platform abstraction**

Replace the existing function with:

```cpp
std::filesystem::path path_from_utf8(const std::string& value) {
    if (value.empty()) return {};
#ifdef _WIN32
    const auto length = MultiByteToWideChar(
        CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
        static_cast<int>(value.size()), nullptr, 0
    );
    if (length <= 0) throw std::runtime_error("invalid UTF-8 path");
    std::wstring wide(static_cast<std::size_t>(length), L'\0');
    if (MultiByteToWideChar(
            CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
            static_cast<int>(value.size()), wide.data(), length
        ) != length) {
        throw std::runtime_error("failed to convert UTF-8 path");
    }
    return std::filesystem::path(wide);
#else
    return std::filesystem::path(value);
#endif
}
```

- [ ] **Step 4: Replace resolve_default_config with platform abstraction**

Replace the existing function with:

```cpp
std::filesystem::path resolve_default_config(const std::string& program) {
    const auto working_directory_config = std::filesystem::path{"config.json"};
    if (std::filesystem::is_regular_file(working_directory_config)) {
        return working_directory_config;
    }

    std::filesystem::path executable;
#ifdef _WIN32
    std::wstring module_buffer(32'768, L'\0');
    const auto module_length = GetModuleFileNameW(
        nullptr, module_buffer.data(), static_cast<DWORD>(module_buffer.size())
    );
    executable = module_length > 0 && module_length < module_buffer.size()
        ? std::filesystem::path(module_buffer.data(), module_buffer.data() + module_length)
        : std::filesystem::absolute(path_from_utf8(program));
#elif defined(__APPLE__)
    char path_buffer[PATH_MAX];
    std::uint32_t size = sizeof(path_buffer);
    if (_NSGetExecutablePath(path_buffer, &size) == 0) {
        executable = std::filesystem::path(path_buffer);
    } else {
        executable = std::filesystem::absolute(path_from_utf8(program));
    }
#else
    executable = std::filesystem::absolute(path_from_utf8(program));
#endif

    const auto packaged_config = executable.parent_path() / "config.json";
    if (std::filesystem::is_regular_file(packaged_config)) {
        return packaged_config;
    }

    auto development_root = executable.parent_path();
    for (int level = 0; level < 4; ++level) {
        development_root = development_root.parent_path();
    }
    const auto development_config = development_root / "resources/config.json";
    if (std::filesystem::is_regular_file(development_config)) {
        return development_config;
    }

    return working_directory_config;
}
```

- [ ] **Step 5: Guard _setmode in serve callback**

In the `serve->callback([&] { ... })` block, replace:
```cpp
if (!serve_stdio || _setmode(_fileno(stdin), _O_BINARY) == -1 ||
    _setmode(_fileno(stdout), _O_BINARY) == -1) {
    throw std::runtime_error("failed to configure stdio transport");
}
```

With:
```cpp
#ifdef _WIN32
if (!serve_stdio || _setmode(_fileno(stdin), _O_BINARY) == -1 ||
    _setmode(_fileno(stdout), _O_BINARY) == -1) {
    throw std::runtime_error("failed to configure stdio transport");
}
#else
(void)serve_stdio;
#endif
```

- [ ] **Step 6: Update help strings**

Change:
- `"List active Windows capture devices"` → `"List active capture devices"`
- `"Transcribe a Windows microphone in real time"` → `"Transcribe a microphone in real time"`

- [ ] **Step 7: Guard SetConsoleOutputCP**

In the `listen->callback` block, wrap:
```cpp
#ifdef _WIN32
        SetConsoleOutputCP(CP_UTF8);
#endif
```

- [ ] **Step 8: Commit**

```bash
git add src/cli.cpp
git commit -m "feat: add platform ifdef guards to CLI for macOS compatibility"
```

---

### Task 4: Add CoreAudioCapture class declaration to capture.hpp

**Files:**
- Modify: `include/funasr_portable/capture.hpp`

**Interfaces:**
- Consumes: existing `IAudioCapture` abstract interface (unchanged)
- Produces: `CoreAudioCapture` class declaration alongside `WasapiCapture`

- [ ] **Step 1: Add CoreAudioCapture class after WasapiCapture**

Append after the `WasapiCapture` class (before `ListenResult` struct):

```cpp
#ifdef __APPLE__
class CoreAudioCapture final : public IAudioCapture {
public:
    explicit CoreAudioCapture(std::string device_id = "default");
    ~CoreAudioCapture() override;

    CoreAudioCapture(const CoreAudioCapture&) = delete;
    CoreAudioCapture& operator=(const CoreAudioCapture&) = delete;

    void start() override;
    CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds timeout
    ) override;
    void stop() noexcept override;
    std::string error() const override;
    std::uint64_t dropped_frames() const noexcept override;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};
#endif
```

- [ ] **Step 2: Commit**

```bash
git add include/funasr_portable/capture.hpp
git commit -m "feat: add CoreAudioCapture class declaration"
```

---

### Task 5: CoreAudio capture implementation

**Files:**
- Create: `src/audio/coreaudio_capture.cpp`

**Interfaces:**
- Consumes: `IAudioCapture` from `capture.hpp`
- Produces: `CoreAudioCapture` — full implementation using AudioUnit HAL input, ring buffer with mutex/CV, linear resampling to 16kHz mono PCM16

- [ ] **Step 1: Write coreaudio_capture.cpp (~300 lines)**

Create `src/audio/coreaudio_capture.cpp` with these components:
1. `#ifdef __APPLE__` guard
2. Includes: `<AudioToolbox/AudioToolbox.h>`, `<CoreAudio/CoreAudio.h>`, `<AudioUnit/AudioUnit.h>`, plus standard C++ headers
3. `check_osstatus(OSStatus, const char*)` helper — throws on error
4. `default_input_device()` — uses `kAudioHardwarePropertyDefaultInputDevice`
5. `device_name(AudioDeviceID)` — uses `kAudioObjectPropertyName`
6. `find_device_by_id(const std::string&)` — resolves "default" or numeric ID or name
7. `resample_to_mono(input, frames, channels, rate, output)` — linear interpolation, multi-channel average downmix, clamp to int16
8. `CoreAudioCapture::Impl` struct: AudioUnit, AudioDeviceID, ring_buffer (deque<int16_t>), mutex, CV, dropped counter, error str, finished flag
9. `CoreAudioCapture::start()`:
   - `AudioComponentFindNext` for `kAudioUnitType_Output` + `kAudioUnitSubType_HALOutput`
   - Enable IO: input scope on, output scope off
   - Set current device
   - Set stream format (Float32, non-interleaved), read back native rate
   - Install render callback: renders Float32 → calls `resample_to_mono` → pushes to ring buffer
   - `AudioUnitInitialize` + `AudioOutputUnitStart`
10. `CoreAudioCapture::read(samples, timeout)`:
    - Lock mutex, if buffer empty wait_for(timeout)
    - If finished+empty return Finished; if empty return Timeout
    - Pop up to 1600 samples (100ms) from deque → samples
11. `CoreAudioCapture::stop()`: set finished, notify_all, AudioOutputUnitStop, AudioUnitUninitialize, AudioComponentInstanceDispose
12. `enumerate_capture_devices()`: iterate `kAudioHardwarePropertyDevices`, filter by input stream count, return id/name/is_default

Full source is inlined in this step below.

- [ ] **Step 2: Commit**

```bash
git add src/audio/coreaudio_capture.cpp
git commit -m "feat: implement CoreAudio capture with ring buffer and resampling"
```

---

### Task 6: CMake build system for macOS

**Files:**
- Modify: `CMakeLists.txt`
- Modify: `CMakePresets.json`

**Interfaces:**
- Consumes: macOS system frameworks (CoreAudio, AudioUnit, AudioToolbox), Homebrew FFmpeg, ONNX Runtime dylib
- Produces: `funasr` executable and `funasr_portable_tests` for macOS arm64

- [ ] **Step 1: Top section — add platform guards**

Replace the top section (before `find_package` calls) with:

```cmake
cmake_minimum_required(VERSION 3.28)
project(funasr_portable VERSION 0.1.0 LANGUAGES CXX)

if(POLICY CMP0174)
    cmake_policy(SET CMP0174 NEW)
endif()

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

if(WIN32)
    set(VCPKG_APPLOCAL_DEPS ON)
    add_compile_definitions(NOMINMAX WIN32_LEAN_AND_MEAN UNICODE _UNICODE)
    add_compile_options("$<$<CXX_COMPILER_ID:MSVC>:/utf-8>")
else()
    set(CMAKE_OSX_DEPLOYMENT_TARGET "14.0" CACHE STRING "Minimum macOS deployment target")
endif()
```

- [ ] **Step 2: speakerlab_feature — guard _USE_MATH_DEFINES**

```cmake
if(WIN32)
    target_compile_definitions(speakerlab_feature PRIVATE _USE_MATH_DEFINES)
endif()
```

- [ ] **Step 3: ONNX Runtime and FunASR runtime — platform switch**

Replace `funasr_runtime` and `onnxruntime_sdk` blocks with platform-guarded versions:

```cmake
if(WIN32)
    add_library(funasr_runtime SHARED IMPORTED GLOBAL)
    set_target_properties(funasr_runtime PROPERTIES
        IMPORTED_IMPLIB "${CMAKE_SOURCE_DIR}/.deps/install/lib/funasr.lib"
        IMPORTED_LOCATION "${CMAKE_SOURCE_DIR}/.deps/install/bin/funasr.dll"
        INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_SOURCE_DIR}/.deps/install/include"
    )
    add_library(onnxruntime_sdk SHARED IMPORTED GLOBAL)
    set_target_properties(onnxruntime_sdk PROPERTIES
        IMPORTED_IMPLIB "${CMAKE_SOURCE_DIR}/.deps/onnxruntime-win-x64-1.16.1/lib/onnxruntime.lib"
        IMPORTED_LOCATION "${CMAKE_SOURCE_DIR}/.deps/onnxruntime-win-x64-1.16.1/lib/onnxruntime.dll"
        INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_SOURCE_DIR}/.deps/onnxruntime-win-x64-1.16.1/include"
    )
else()
    add_library(funasr_runtime SHARED IMPORTED GLOBAL)
    set_target_properties(funasr_runtime PROPERTIES
        IMPORTED_LOCATION "${CMAKE_SOURCE_DIR}/.deps/install/lib/libfunasr.dylib"
        INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_SOURCE_DIR}/.deps/install/include"
    )
    add_library(onnxruntime_sdk SHARED IMPORTED GLOBAL)
    set_target_properties(onnxruntime_sdk PROPERTIES
        IMPORTED_LOCATION "${CMAKE_SOURCE_DIR}/.deps/onnxruntime-osx-arm64-1.16.1/lib/libonnxruntime.1.16.1.dylib"
        INTERFACE_INCLUDE_DIRECTORIES "${CMAKE_SOURCE_DIR}/.deps/onnxruntime-osx-arm64-1.16.1/include"
    )
endif()
```

- [ ] **Step 4: Source list — platform-specific files**

Replace the `add_library(funasr_portable_core ...)` block with a variable-based approach:

```cmake
set(FUNASR_PORTABLE_CORE_SOURCES
    src/config.cpp src/hash.cpp src/manifest.cpp src/cli.cpp
    src/audio/ffmpeg_decoder.cpp
    src/runtime/result_parser.cpp src/runtime/funasr_offline.cpp src/runtime/funasr_streaming.cpp
    src/transcribe.cpp src/report.cpp
    src/speaker/speaker_feature.cpp src/speaker/clusterer.cpp src/speaker/campplus.cpp src/speaker/speaker_labeler.cpp
    src/streaming_session.cpp src/listen.cpp src/benchmark.cpp
    src/serve/protocol.cpp src/serve/audio_normalizer.cpp src/serve/service.cpp src/serve/native_backend.cpp src/serve/stdio_server.cpp
)
if(WIN32)
    list(APPEND FUNASR_PORTABLE_CORE_SOURCES src/audio/wasapi_capture.cpp)
else()
    list(APPEND FUNASR_PORTABLE_CORE_SOURCES src/audio/coreaudio_capture.cpp)
endif()
add_library(funasr_portable_core ${FUNASR_PORTABLE_CORE_SOURCES})
```

- [ ] **Step 5: Link libraries — platform switch**

```cmake
if(WIN32)
    target_link_libraries(funasr_portable_core PUBLIC bcrypt ole32 propsys psapi)
else()
    target_link_libraries(funasr_portable_core PUBLIC
        "-framework CoreAudio" "-framework AudioUnit" "-framework AudioToolbox" "-framework CoreFoundation"
    )
endif()
```

- [ ] **Step 6: Executable source — platform switch**

Replace `add_executable(funasr src/main.cpp)` with:

```cmake
if(WIN32)
    add_executable(funasr src/main_windows.cpp)
else()
    add_executable(funasr src/main_macos.cpp)
endif()
target_link_libraries(funasr PRIVATE funasr_portable_core funasr_runtime)
set_target_properties(funasr PROPERTIES OUTPUT_NAME funasr)
```

- [ ] **Step 7: deploy_dependencies — platform guard**

Wrap the `deploy_funasr_dependencies` function and all its calls with `if(WIN32)` ... `endif()`.

- [ ] **Step 8: Add macOS presets to CMakePresets.json**

Add `macos-debug` and `macos-release` configure, build, and test presets (Ninja generator, arm64 architecture).

- [ ] **Step 9: Commit**

```bash
git add CMakeLists.txt CMakePresets.json
git commit -m "build: add macOS arm64 CMake configuration with platform-conditional sources"
```

---

### Task 7: macOS bootstrap dependency script

**Files:**
- Create: `scripts/bootstrap-deps-macos.sh`

**Interfaces:**
- Consumes: `deps.lock.json` for pinned commits (funasr, speakerlab), ONNX Runtime version
- Produces: `brew install`'d dependencies + `.deps/onnxruntime-osx-arm64-*` + `.deps/funasr/**` compiled + `.deps/3d-speaker/**` cloned

- [ ] **Step 1: Write bootstrap-deps-macos.sh**

Create the script that:
1. `brew install cmake ninja ffmpeg nlohmann-json cli11 doctest` (skip if present)
2. Download and extract ONNX Runtime 1.16.1 macOS arm64 from GitHub Releases
3. Clone FunASR at pinned commit, build `runtime/cpp` with CMake, install to `.deps/install`
4. Clone 3D-Speaker at pinned commit for speakerlab feature sources
5. Print success summary

```bash
chmod +x scripts/bootstrap-deps-macos.sh
```

- [ ] **Step 2: Commit**

```bash
git add scripts/bootstrap-deps-macos.sh
git commit -m "build: add macOS bootstrap dependencies script"
```

---

### Task 8: Build verification on macOS

**Files:**
- Test: all source files compile for macOS arm64

- [ ] **Step 1: Configure**

```bash
cmake --preset macos-debug 2>&1
```

Expected: configure succeeds.

- [ ] **Step 2: Build**

```bash
cmake --build --preset macos-debug 2>&1
```

Expected: all translation units compile without errors.

- [ ] **Step 3: Verify binary**

```bash
file out/build/macos-debug/funasr
```

Expected: `Mach-O 64-bit executable arm64`

- [ ] **Step 4: Commit fixes if any**

```bash
git add -A && git commit -m "fix: macOS build compilation fixes"
```

---

### Task 9: Verify serve protocol unit tests on macOS

**Files:**
- Test: protocol, service, stdio_server, result_parser, config_manifest, audio_normalizer tests

- [ ] **Step 1: Run protocol-level tests (no models needed)**

```bash
export FUNASR_MODELS=/tmp/nonexistent-models
mkdir -p "$FUNASR_MODELS"
echo '{"digest":"fake","files":{}}' > "$FUNASR_MODELS/manifest.json"
ctest --preset macos-debug --output-on-failure \
  -R "test_serve_protocol|test_serve_service|test_stdio_server|test_result_parser|test_config_manifest|test_audio_normalizer"
```

Expected: all tests pass.

- [ ] **Step 2: Commit**

```bash
git add -A && git commit -m "test: verify serve protocol unit tests pass on macOS"
```

---

### Task 10: README and build documentation

**Files:**
- Create: `README.md`

- [ ] **Step 1: Write README.md**

Write a concise README with:
- Project description
- Platform status table (Windows ✅, macOS 🔧)
- macOS quick start: bootstrap → build → verify-models → transcribe → listen → serve
- Invariants (local-only, no network, anonymous speaker labels)

- [ ] **Step 2: Commit**

```bash
git add README.md
git commit -m "docs: add README with macOS quick start instructions"
```

---

### Task 11: Push final state

- [ ] **Step 1: Verify clean tree**

```bash
git status
```

- [ ] **Step 2: Push**

```bash
git push origin main
```
> The self-contained coreaudio_capture.cpp source for Task 5 is committed separately as
> `src/audio/coreaudio_capture.cpp` and is maintained there.
