#pragma once

#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>

namespace portable {

struct M4aExportRequest {
    std::filesystem::path microphone_pcm;
    std::optional<std::filesystem::path> system_pcm;
    std::filesystem::path output;
    std::uint64_t duration_samples{};
};

struct M4aExportResult {
    std::string codec{"aac-lc"};
    int sample_rate{16000};
    int channels{1};
    std::uint64_t duration_samples{};
    std::uint64_t byte_size{};
    bool operator==(const M4aExportResult&) const = default;
};

M4aExportResult export_mixed_m4a(const M4aExportRequest& request);
M4aExportResult verify_m4a_export(
    const std::filesystem::path& path,
    std::uint64_t expected_duration_samples
);

}  // namespace portable
