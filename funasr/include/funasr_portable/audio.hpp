#pragma once

#include <cstdint>
#include <filesystem>
#include <functional>
#include <span>
#include <optional>
#include <vector>

namespace portable {

struct AudioBuffer {
    int sample_rate{16000};
    std::vector<std::int16_t> samples;

    std::int64_t duration_ms() const {
        return static_cast<std::int64_t>(samples.size()) * 1000 / sample_rate;
    }
};

AudioBuffer decode_audio(
    const std::filesystem::path& path,
    std::optional<std::int64_t> limit_ms = std::nullopt
);

// Delivers mono 16 kHz PCM incrementally; returns the exact emitted sample count.
std::uint64_t decode_audio_stream(
    const std::filesystem::path& path,
    const std::function<void(std::span<const std::int16_t>)>& sink,
    std::optional<std::int64_t> limit_ms = std::nullopt
);

struct PreparedAudio {
    std::filesystem::path wav_path;
    std::uint64_t samples{};
    std::uint64_t size_bytes{};
};
// Creates a new output directory. Rejects oversized audio instead of truncating it.
PreparedAudio prepare_cloud_audio(
    const std::filesystem::path& input,
    const std::filesystem::path& output_directory,
    std::int64_t maximum_duration_ms = 43'200'000
);

}  // namespace portable
