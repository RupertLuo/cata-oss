#pragma once

#include <filesystem>

#include "funasr_portable/types.hpp"

namespace portable {

ModelManifest load_manifest(const std::filesystem::path& path);
VerificationReport verify_models(
    const ModelManifest& manifest,
    const std::filesystem::path& root
);
VerificationReport verify_nano_runtime(
    const ModelManifest& manifest,
    const std::filesystem::path& root
);

}  // namespace portable
