#include "funasr_portable/nano_pipeline.hpp"

#include <stdexcept>

#ifdef _WIN32

#include <Windows.h>

#include <algorithm>
#include <array>
#include <chrono>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

namespace portable {
namespace {

constexpr DWORD kSidecarPipeCapacity = 1024 * 1024;

void close_handle(HANDLE& handle) noexcept {
    if (handle != nullptr && handle != INVALID_HANDLE_VALUE) {
        CloseHandle(handle);
        handle = nullptr;
    }
}

std::runtime_error windows_error(const std::string& message) {
    return std::runtime_error(message + " (Windows error " + std::to_string(GetLastError()) + ")");
}

std::wstring quote_argument(const std::wstring& value) {
    if (value.find_first_of(L" \t\"") == std::wstring::npos) return value;
    std::wstring quoted{L'\"'};
    std::size_t backslashes = 0;
    for (const auto character : value) {
        if (character == L'\\') {
            ++backslashes;
        } else if (character == L'\"') {
            quoted.append(backslashes * 2 + 1, L'\\');
            quoted.push_back(character);
            backslashes = 0;
        } else {
            quoted.append(backslashes, L'\\');
            backslashes = 0;
            quoted.push_back(character);
        }
    }
    quoted.append(backslashes * 2, L'\\');
    quoted.push_back(L'\"');
    return quoted;
}

class WindowsNanoSidecarTransport final : public INanoSidecarTransport {
public:
    WindowsNanoSidecarTransport(
        const std::filesystem::path& executable,
        const std::filesystem::path& model_root
    ) {
        SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
        HANDLE child_input = nullptr;
        HANDLE child_output = nullptr;
        HANDLE child_error = nullptr;
        PROCESS_INFORMATION process_info{};
        PPROC_THREAD_ATTRIBUTE_LIST attributes = nullptr;
        std::vector<std::byte> attribute_storage;
        try {
            if (!CreatePipe(&child_input, &input_, &security, kSidecarPipeCapacity) ||
                !SetHandleInformation(input_, HANDLE_FLAG_INHERIT, 0) ||
                !CreatePipe(&output_, &child_output, &security, kSidecarPipeCapacity) ||
                !SetHandleInformation(output_, HANDLE_FLAG_INHERIT, 0)) {
                throw windows_error("cannot create Nano sidecar pipes");
            }
            child_error = CreateFileW(
                L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                &security, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr
            );
            if (child_error == INVALID_HANDLE_VALUE) {
                throw windows_error("cannot open Nano sidecar error sink");
            }

            SIZE_T attribute_bytes = 0;
            InitializeProcThreadAttributeList(nullptr, 1, 0, &attribute_bytes);
            attribute_storage.resize(attribute_bytes);
            attributes = reinterpret_cast<PPROC_THREAD_ATTRIBUTE_LIST>(
                attribute_storage.data()
            );
            if (!InitializeProcThreadAttributeList(attributes, 1, 0, &attribute_bytes)) {
                throw windows_error("cannot initialize Nano sidecar handle list");
            }
            std::array<HANDLE, 3> inherited{child_input, child_output, child_error};
            if (!UpdateProcThreadAttribute(
                    attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                    inherited.data(), sizeof(inherited), nullptr, nullptr
                )) {
                throw windows_error("cannot restrict Nano sidecar inherited handles");
            }

            STARTUPINFOEXW startup{};
            startup.StartupInfo.cb = sizeof(startup);
            startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            startup.StartupInfo.hStdInput = child_input;
            startup.StartupInfo.hStdOutput = child_output;
            startup.StartupInfo.hStdError = child_error;
            startup.lpAttributeList = attributes;

            auto command = quote_argument(executable.wstring()) + L" --model-root " +
                quote_argument(model_root.wstring());
            std::vector<wchar_t> command_buffer(command.begin(), command.end());
            command_buffer.push_back(L'\0');
            const auto working_directory = executable.parent_path().wstring();
            if (!CreateProcessW(
                    executable.c_str(), command_buffer.data(), nullptr, nullptr, TRUE,
                    CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT, nullptr,
                    working_directory.c_str(), &startup.StartupInfo, &process_info
                )) {
                throw NanoFatalTransportError(
                    "cannot spawn Nano sidecar (Windows error " +
                    std::to_string(GetLastError()) + ")"
                );
            }
            process_ = process_info.hProcess;
            close_handle(process_info.hThread);
            DeleteProcThreadAttributeList(attributes);
            attributes = nullptr;
            close_handle(child_input);
            close_handle(child_output);
            close_handle(child_error);
        } catch (...) {
            if (attributes != nullptr) DeleteProcThreadAttributeList(attributes);
            close_handle(process_info.hThread);
            close_handle(process_info.hProcess);
            close_handle(child_input);
            close_handle(child_output);
            close_handle(child_error);
            close_handle(input_);
            close_handle(output_);
            throw;
        }
    }

    ~WindowsNanoSidecarTransport() override { terminate(); }

    void send_line(const std::string& line) override {
        std::lock_guard lock(input_mutex_);
        if (input_ == nullptr) throw std::runtime_error("Nano sidecar input is closed");
        const auto framed = line + '\n';
        std::size_t written = 0;
        while (written < framed.size()) {
            DWORD count = 0;
            const auto remaining = std::min<std::size_t>(
                framed.size() - written, static_cast<std::size_t>(MAXDWORD)
            );
            if (!WriteFile(
                    input_, framed.data() + written, static_cast<DWORD>(remaining),
                    &count, nullptr
                ) || count == 0) {
                throw windows_error("cannot write Nano sidecar command");
            }
            written += count;
        }
    }

    std::optional<std::string> receive_line(std::chrono::milliseconds timeout) override {
        std::lock_guard output_lock(output_mutex_);
        const auto deadline = std::chrono::steady_clock::now() + timeout;
        while (true) {
            if (const auto newline = buffered_.find('\n'); newline != std::string::npos) {
                auto line = buffered_.substr(0, newline);
                buffered_.erase(0, newline + 1);
                return line;
            }
            DWORD available = 0;
            if (!PeekNamedPipe(output_, nullptr, 0, nullptr, &available, nullptr)) {
                throw windows_error("cannot inspect Nano sidecar output");
            }
            if (available > 0) {
                std::array<char, 4096> chunk{};
                DWORD count = 0;
                if (!ReadFile(
                        output_, chunk.data(), std::min<DWORD>(available, chunk.size()),
                        &count, nullptr
                    )) {
                    throw windows_error("cannot read Nano sidecar output");
                }
                buffered_.append(chunk.data(), count);
                continue;
            }
            if (WaitForSingleObject(process_, 0) == WAIT_OBJECT_0) {
                throw std::runtime_error("Nano sidecar exited");
            }
            if (std::chrono::steady_clock::now() >= deadline) return std::nullopt;
            std::this_thread::sleep_for(std::chrono::milliseconds(5));
        }
    }

    void terminate() noexcept override {
        std::lock_guard termination_lock(termination_mutex_);
        if (process_ != nullptr && WaitForSingleObject(process_, 0) == WAIT_TIMEOUT) {
            TerminateProcess(process_, 1);
        }
        {
            std::lock_guard input_lock(input_mutex_);
            close_handle(input_);
        }
        if (process_ != nullptr) {
            WaitForSingleObject(process_, 5000);
        }
        {
            std::lock_guard output_lock(output_mutex_);
            close_handle(output_);
        }
        close_handle(process_);
    }

private:
    HANDLE process_{nullptr};
    HANDLE input_{nullptr};
    HANDLE output_{nullptr};
    std::string buffered_;
    std::mutex input_mutex_;
    std::mutex output_mutex_;
    std::mutex termination_mutex_;
};

}  // namespace

std::unique_ptr<INanoSidecarTransport> spawn_nano_sidecar_transport(
    const std::filesystem::path& executable,
    const std::filesystem::path& model_root
) {
    if (!std::filesystem::is_regular_file(executable)) {
        throw NanoFatalTransportError(
            "Nano sidecar executable is missing: " + executable.string()
        );
    }
    return std::make_unique<WindowsNanoSidecarTransport>(executable, model_root);
}

}  // namespace portable

#else

#include <cerrno>
#include <csignal>
#include <cstring>
#include <poll.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

#include <array>
#include <mutex>
#include <string>

extern char** environ;

namespace portable {
namespace {

class PosixNanoSidecarTransport final : public INanoSidecarTransport {
public:
    PosixNanoSidecarTransport(
        const std::filesystem::path& executable,
        const std::filesystem::path& model_root
    ) {
        int input_pipe[2];
        int output_pipe[2];
        if (::pipe(input_pipe) != 0 || ::pipe(output_pipe) != 0) {
            throw std::runtime_error("cannot create Nano sidecar pipes");
        }
        posix_spawn_file_actions_t actions;
        posix_spawn_file_actions_init(&actions);
        posix_spawn_file_actions_adddup2(&actions, input_pipe[0], STDIN_FILENO);
        posix_spawn_file_actions_adddup2(&actions, output_pipe[1], STDOUT_FILENO);
        posix_spawn_file_actions_addclose(&actions, input_pipe[1]);
        posix_spawn_file_actions_addclose(&actions, output_pipe[0]);

        const auto executable_string = executable.string();
        const auto model_string = model_root.string();
        std::array<char*, 4> arguments{
            const_cast<char*>(executable_string.c_str()),
            const_cast<char*>("--model-root"),
            const_cast<char*>(model_string.c_str()),
            nullptr,
        };
        const auto result = posix_spawn(
            &pid_, executable_string.c_str(), &actions, nullptr, arguments.data(), environ
        );
        posix_spawn_file_actions_destroy(&actions);
        ::close(input_pipe[0]);
        ::close(output_pipe[1]);
        if (result != 0) {
            ::close(input_pipe[1]);
            ::close(output_pipe[0]);
            throw NanoFatalTransportError(
                "cannot spawn Nano sidecar: " + std::string(std::strerror(result))
            );
        }
        input_ = input_pipe[1];
        output_ = output_pipe[0];
        std::signal(SIGPIPE, SIG_IGN);
    }

    ~PosixNanoSidecarTransport() override { terminate(); }

    void send_line(const std::string& line) override {
        const auto framed = line + '\n';
        std::size_t written = 0;
        while (written < framed.size()) {
            const auto count = ::write(input_, framed.data() + written, framed.size() - written);
            if (count < 0) {
                if (errno == EINTR) continue;
                throw std::runtime_error("cannot write Nano sidecar command");
            }
            written += static_cast<std::size_t>(count);
        }
    }

    std::optional<std::string> receive_line(std::chrono::milliseconds timeout) override {
        if (const auto newline = buffered_.find('\n'); newline != std::string::npos) {
            auto line = buffered_.substr(0, newline);
            buffered_.erase(0, newline + 1);
            return line;
        }
        pollfd descriptor{output_, POLLIN | POLLHUP, 0};
        const auto ready = ::poll(&descriptor, 1, static_cast<int>(timeout.count()));
        if (ready < 0) {
            if (errno == EINTR) return std::nullopt;
            throw std::runtime_error("cannot poll Nano sidecar output");
        }
        if (ready == 0) return std::nullopt;
        std::array<char, 4096> chunk{};
        const auto count = ::read(output_, chunk.data(), chunk.size());
        if (count == 0) throw std::runtime_error("Nano sidecar exited");
        if (count < 0) {
            if (errno == EINTR || errno == EAGAIN) return std::nullopt;
            throw std::runtime_error("cannot read Nano sidecar output");
        }
        buffered_.append(chunk.data(), static_cast<std::size_t>(count));
        if (const auto newline = buffered_.find('\n'); newline != std::string::npos) {
            auto line = buffered_.substr(0, newline);
            buffered_.erase(0, newline + 1);
            return line;
        }
        return std::nullopt;
    }

    void terminate() noexcept override {
        std::lock_guard lock(termination_mutex_);
        if (input_ >= 0) {
            ::close(input_);
            input_ = -1;
        }
        if (output_ >= 0) {
            ::close(output_);
            output_ = -1;
        }
        if (pid_ > 0) {
            ::kill(pid_, SIGTERM);
            while (::waitpid(pid_, nullptr, 0) < 0 && errno == EINTR) {
            }
            pid_ = -1;
        }
    }

private:
    pid_t pid_{-1};
    int input_{-1};
    int output_{-1};
    std::string buffered_;
    std::mutex termination_mutex_;
};

}  // namespace

std::unique_ptr<INanoSidecarTransport> spawn_nano_sidecar_transport(
    const std::filesystem::path& executable,
    const std::filesystem::path& model_root
) {
    if (!std::filesystem::is_regular_file(executable)) {
        throw NanoFatalTransportError(
            "Nano sidecar executable is missing: " + executable.string()
        );
    }
    return std::make_unique<PosixNanoSidecarTransport>(executable, model_root);
}

}  // namespace portable

#endif
