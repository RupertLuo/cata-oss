#pragma once

#include <filesystem>

#include "funasr_portable/types.hpp"

namespace portable {

AppConfig load_config(const std::filesystem::path& path);

}  // namespace portable
