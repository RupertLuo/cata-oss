#pragma once

#include <filesystem>

namespace portable {

void finalize_pcm16_wav(
    const std::filesystem::path& pcm_path,
    const std::filesystem::path& wav_path,
    int sample_rate = 16000,
    int channels = 1
);

}  // namespace portable
