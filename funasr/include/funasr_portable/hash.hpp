#pragma once

#include <filesystem>
#include <string>

namespace portable {

std::string sha256_file(const std::filesystem::path& path);
std::string sha256_string(const std::string& value);

}  // namespace portable
