#pragma once

#include <cstdint>
#include <filesystem>
#include <memory>
#include <optional>
#include <span>
#include <string>

#include "funasr_portable/nano_session.hpp"

namespace portable {

struct LiveM4aCheckpoint {
    int schema_version{1};
    std::string session_id;
    NanoSessionSource source{NanoSessionSource::offline};
    std::uint64_t duration_samples{};
    std::optional<std::string> mono_pcm_sha256;
    std::optional<std::string> microphone_pcm_sha256;
    std::optional<std::string> system_pcm_sha256;
    std::string m4a_sha256;
    std::uint64_t m4a_byte_size{};
};

std::optional<LiveM4aCheckpoint> load_live_m4a_checkpoint(
    const std::filesystem::path& directory
);

class LiveM4aWriter {
public:
    static std::unique_ptr<LiveM4aWriter> create(
        const std::filesystem::path& directory,
        std::string session_id,
        NanoSessionSource source
    );
    ~LiveM4aWriter();
    LiveM4aWriter(const LiveM4aWriter&) = delete;
    LiveM4aWriter& operator=(const LiveM4aWriter&) = delete;

    void append_mono(std::span<const std::int16_t> samples);
    void append_conference(
        std::span<const std::int16_t> microphone,
        std::span<const std::int16_t> system
    );
    LiveM4aCheckpoint finish(std::uint64_t duration_samples);
    void abandon() noexcept;

private:
    struct Impl;
    explicit LiveM4aWriter(std::unique_ptr<Impl> impl);
    std::unique_ptr<Impl> impl_;
};

}  // namespace portable
