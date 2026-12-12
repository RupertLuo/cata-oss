#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <chrono>
#include <cerrno>
#include <filesystem>
#include <stdexcept>
#include <string>
#include <thread>

#ifdef _WIN32
#include <Windows.h>
#else
#include <csignal>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>
#endif

#include "funasr_portable/session_lease.hpp"

namespace {

std::filesystem::path fresh_session(const std::string& name) {
    const auto directory = std::filesystem::temp_directory_path() / name;
    std::error_code error;
    std::filesystem::remove_all(directory, error);
    std::filesystem::create_directories(directory);
    return directory;
}

bool wait_until_ready(const std::filesystem::path& ready_path) {
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(5);
    while (std::chrono::steady_clock::now() < deadline) {
        if (std::filesystem::is_regular_file(ready_path)) {
            return true;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    return false;
}

#ifdef _WIN32

std::wstring quote_argument(const std::filesystem::path& value) {
    return L"\"" + value.wstring() + L"\"";
}

class LeaseHolderProcess {
public:
    LeaseHolderProcess(
        const std::filesystem::path& directory,
        const std::filesystem::path& ready_path
    ) {
        std::wstring command = quote_argument(FUNASR_SESSION_LEASE_HOLDER) + L" " +
            quote_argument(directory) + L" " + quote_argument(ready_path);
        STARTUPINFOW startup{};
        startup.cb = sizeof(startup);
        if (!CreateProcessW(
                nullptr, command.data(), nullptr, nullptr, FALSE, 0, nullptr, nullptr,
                &startup, &process_
            )) {
            throw std::runtime_error("failed to start session lease holder");
        }
    }

    ~LeaseHolderProcess() {
        if (process_.hProcess != nullptr) {
            TerminateProcess(process_.hProcess, 9);
            WaitForSingleObject(process_.hProcess, 5000);
            CloseHandle(process_.hThread);
            CloseHandle(process_.hProcess);
        }
    }

    void terminate_and_wait() {
        REQUIRE(TerminateProcess(process_.hProcess, 9));
        REQUIRE(WaitForSingleObject(process_.hProcess, 5000) == WAIT_OBJECT_0);
        CloseHandle(process_.hThread);
        CloseHandle(process_.hProcess);
        process_ = {};
    }

private:
    PROCESS_INFORMATION process_{};
};

#else

class LeaseHolderProcess {
public:
    LeaseHolderProcess(
        const std::filesystem::path& directory,
        const std::filesystem::path& ready_path
    ) {
        pid_ = ::fork();
        if (pid_ == 0) {
            ::execl(
                FUNASR_SESSION_LEASE_HOLDER,
                FUNASR_SESSION_LEASE_HOLDER,
                directory.c_str(),
                ready_path.c_str(),
                static_cast<char*>(nullptr)
            );
            _exit(127);
        }
        if (pid_ < 0) {
            throw std::runtime_error("failed to start session lease holder");
        }
    }

    ~LeaseHolderProcess() {
        if (pid_ > 0) {
            ::kill(pid_, SIGKILL);
            while (::waitpid(pid_, nullptr, 0) < 0 && errno == EINTR) {}
        }
    }

    void terminate_and_wait() {
        REQUIRE(::kill(pid_, SIGKILL) == 0);
        int status{};
        while (::waitpid(pid_, &status, 0) < 0 && errno == EINTR) {}
        REQUIRE(WIFSIGNALED(status));
        pid_ = -1;
    }

private:
    pid_t pid_{-1};
};

#endif

}  // namespace

TEST_CASE("session lease permits one live owner") {
    const auto directory = fresh_session("funasr-session-lease-exclusive");
    auto first = portable::SessionLease::try_acquire(directory);
    REQUIRE(first.has_value());
    CHECK_FALSE(portable::SessionLease::try_acquire(directory).has_value());
}

TEST_CASE("session lease is released when its owner is destroyed") {
    const auto directory = fresh_session("funasr-session-lease-release");
    {
        auto first = portable::SessionLease::try_acquire(directory);
        REQUIRE(first.has_value());
    }
    CHECK(portable::SessionLease::try_acquire(directory).has_value());
}

// A held lease pins its whole session directory on Windows, so anything that commits a staging
// directory by renaming it must release the lease first. The file backend learned this the hard
// way: it renamed while the pipeline still owned the lease, the rename failed with ACCESS_DENIED,
// and every finished file transcription was stranded in `<output>.serve-staging`.
TEST_CASE("session directory can only be committed once its lease is released") {
    const auto staging = fresh_session("funasr-session-lease-commit.staging");
    const auto committed = staging.parent_path() / "funasr-session-lease-commit";
    std::error_code ignored;
    std::filesystem::remove_all(committed, ignored);

    auto lease = portable::SessionLease::try_acquire(staging);
    REQUIRE(lease.has_value());

#ifdef _WIN32
    std::error_code held_error;
    std::filesystem::rename(staging, committed, held_error);
    CHECK(held_error);
    CHECK_FALSE(std::filesystem::exists(committed));
#endif

    lease.reset();

    std::error_code rename_error;
    std::filesystem::rename(staging, committed, rename_error);
    CHECK(!rename_error);
    CHECK(std::filesystem::is_directory(committed));

    std::filesystem::remove_all(committed, ignored);
}

TEST_CASE("session lease is released after owner process crashes") {
    const auto directory = fresh_session("funasr-session-lease-crash");
    const auto ready_path = directory / "holder.ready";
    LeaseHolderProcess holder(directory, ready_path);
    REQUIRE(wait_until_ready(ready_path));
    CHECK_FALSE(portable::SessionLease::try_acquire(directory).has_value());

    holder.terminate_and_wait();

    CHECK(portable::SessionLease::try_acquire(directory).has_value());
}
