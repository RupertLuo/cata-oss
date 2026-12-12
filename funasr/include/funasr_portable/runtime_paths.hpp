#pragma once

#include <filesystem>

namespace portable {

std::filesystem::path nano_sidecar_executable(
    const std::filesystem::path& funasr_executable
);

}  // namespace portable
