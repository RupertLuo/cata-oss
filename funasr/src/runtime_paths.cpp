#include "funasr_portable/runtime_paths.hpp"

namespace portable {

std::filesystem::path nano_sidecar_executable(
    const std::filesystem::path& funasr_executable
) {
    const auto executable_directory = funasr_executable.parent_path();
#ifdef _WIN32
    return executable_directory / "nano/catalyst-funasr-nano-sidecar.exe";
#else
    return executable_directory / "funasr-nano-sidecar";
#endif
}

}  // namespace portable
