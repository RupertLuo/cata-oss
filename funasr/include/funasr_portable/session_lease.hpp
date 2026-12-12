#pragma once

#include <filesystem>
#include <memory>
#include <optional>

namespace portable {

class SessionLease {
public:
    static std::optional<SessionLease> try_acquire(
        const std::filesystem::path& session_directory
    );

    SessionLease(SessionLease&&) noexcept;
    SessionLease& operator=(SessionLease&&) noexcept;
    SessionLease(const SessionLease&) = delete;
    SessionLease& operator=(const SessionLease&) = delete;
    ~SessionLease();

private:
    struct Impl;
    explicit SessionLease(std::unique_ptr<Impl> impl);
    std::unique_ptr<Impl> impl_;
};

}  // namespace portable
