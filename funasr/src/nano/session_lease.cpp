#include "funasr_portable/session_lease.hpp"

#include <cerrno>
#include <stdexcept>
#include <utility>

#ifdef _WIN32
#include <Windows.h>
#else
#include <fcntl.h>
#include <sys/file.h>
#include <unistd.h>
#endif

namespace portable {

struct SessionLease::Impl {
#ifdef _WIN32
    HANDLE handle{INVALID_HANDLE_VALUE};

    ~Impl() {
        if (handle != INVALID_HANDLE_VALUE) {
            CloseHandle(handle);
        }
    }
#else
    int descriptor{-1};

    ~Impl() {
        if (descriptor >= 0) {
            ::close(descriptor);
        }
    }
#endif
};

SessionLease::SessionLease(std::unique_ptr<Impl> impl) : impl_(std::move(impl)) {}
SessionLease::SessionLease(SessionLease&&) noexcept = default;
SessionLease& SessionLease::operator=(SessionLease&&) noexcept = default;
SessionLease::~SessionLease() = default;

std::optional<SessionLease> SessionLease::try_acquire(
    const std::filesystem::path& session_directory
) {
    if (!std::filesystem::is_directory(session_directory)) {
        throw std::runtime_error(
            "session lease directory does not exist: " + session_directory.string()
        );
    }
    const auto lock_path = session_directory / ".session.lock";
    auto impl = std::make_unique<Impl>();

#ifdef _WIN32
    // Share mode 0. Note this also pins the enclosing directory: on Windows a directory holding
    // an open file cannot be renamed, whatever the share mode, so a lease must be released
    // before its session directory can be moved into place. See test_session_lease.cpp.
    impl->handle = CreateFileW(
        lock_path.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_ALWAYS,
        FILE_ATTRIBUTE_NORMAL, nullptr
    );
    if (impl->handle == INVALID_HANDLE_VALUE) {
        const auto error = GetLastError();
        if (error == ERROR_SHARING_VIOLATION || error == ERROR_LOCK_VIOLATION) {
            return std::nullopt;
        }
        throw std::runtime_error(
            "cannot open session lease: " + lock_path.string()
        );
    }
#else
    impl->descriptor = ::open(lock_path.c_str(), O_RDWR | O_CREAT, 0600);
    if (impl->descriptor < 0) {
        throw std::runtime_error(
            "cannot open session lease: " + lock_path.string()
        );
    }
    if (::flock(impl->descriptor, LOCK_EX | LOCK_NB) != 0) {
        const auto error = errno;
        if (error == EWOULDBLOCK || error == EAGAIN) {
            return std::nullopt;
        }
        throw std::runtime_error(
            "cannot acquire session lease: " + lock_path.string()
        );
    }
#endif

    return SessionLease(std::move(impl));
}

}  // namespace portable
