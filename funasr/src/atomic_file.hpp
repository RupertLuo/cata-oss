#pragma once

#include <filesystem>
#include <string_view>

namespace portable::detail {

void flush_file(
    const std::filesystem::path& path,
    std::string_view open_error,
    std::string_view flush_error
);
void flush_directory(
    const std::filesystem::path& path,
    std::string_view open_error,
    std::string_view flush_error
);
void replace_file(
    const std::filesystem::path& temporary,
    const std::filesystem::path& destination,
    std::string_view error
);

}  // namespace portable::detail
