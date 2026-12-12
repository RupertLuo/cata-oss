#include "atomic_file.hpp"

#include <stdexcept>
#include <string>

#ifdef _WIN32
#include <Windows.h>
#else
#include <fcntl.h>
#include <unistd.h>
#endif

namespace portable::detail {

void flush_file(
    const std::filesystem::path& path,
    std::string_view open_error,
    std::string_view flush_error
) {
#ifdef _WIN32
    const auto handle = CreateFileW(
        path.c_str(), GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL, nullptr
    );
    if (handle == INVALID_HANDLE_VALUE) throw std::runtime_error(std::string(open_error));
    const auto ok = FlushFileBuffers(handle);
    CloseHandle(handle);
    if (!ok) throw std::runtime_error(std::string(flush_error));
#else
    const auto descriptor = ::open(path.c_str(), O_RDONLY);
    if (descriptor < 0) throw std::runtime_error(std::string(open_error));
    const auto ok = ::fsync(descriptor);
    ::close(descriptor);
    if (ok != 0) throw std::runtime_error(std::string(flush_error));
#endif
}

void flush_directory(
    const std::filesystem::path& path,
    std::string_view open_error,
    std::string_view flush_error
) {
#ifdef _WIN32
    const auto handle = CreateFileW(
        path.c_str(), FILE_LIST_DIRECTORY | FILE_WRITE_DATA,
        FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
        nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr
    );
    if (handle == INVALID_HANDLE_VALUE) {
        throw std::runtime_error(std::string(open_error));
    }
    const auto ok = FlushFileBuffers(handle);
    const auto error = ok ? ERROR_SUCCESS : GetLastError();
    CloseHandle(handle);
    if (!ok && error != ERROR_INVALID_FUNCTION && error != ERROR_INVALID_HANDLE &&
        error != ERROR_NOT_SUPPORTED) {
        throw std::runtime_error(std::string(flush_error));
    }
#else
    const auto descriptor = ::open(path.c_str(), O_RDONLY | O_DIRECTORY);
    if (descriptor < 0) throw std::runtime_error(std::string(open_error));
    const auto ok = ::fsync(descriptor);
    ::close(descriptor);
    if (ok != 0) throw std::runtime_error(std::string(flush_error));
#endif
}

void replace_file(
    const std::filesystem::path& temporary,
    const std::filesystem::path& destination,
    std::string_view error
) {
#ifdef _WIN32
    if (!MoveFileExW(
            temporary.c_str(), destination.c_str(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH
        )) {
        throw std::runtime_error(std::string(error));
    }
#else
    (void)error;
    std::filesystem::rename(temporary, destination);
#endif
}

}  // namespace portable::detail
