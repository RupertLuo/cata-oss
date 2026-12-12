#pragma once

#include <cstdint>
#include <filesystem>
#include <memory>
#include <span>
#include <vector>

namespace nano_sidecar {

struct VadSettings {
    int sample_rate{16000};
    int window_samples{512};
    float threshold{0.3F};
    float minimum_silence_seconds{0.4F};
    float minimum_speech_seconds{0.25F};
    float maximum_speech_seconds{15.0F};
    int leading_padding_samples{4800};
    int trailing_padding_samples{6400};
};

struct SpeechRange {
    std::uint64_t start_sample{};
    std::uint64_t end_sample{};
};

struct DecodeRange {
    std::uint64_t start_sample{};
    std::uint64_t end_sample{};
    std::uint64_t decoder_start_sample{};
    std::uint64_t decoder_end_sample{};
};

std::vector<DecodeRange> make_decode_ranges(
    SpeechRange speech,
    std::uint64_t durable_end_sample,
    const VadSettings& settings = {}
);

class IVadSegmenter {
public:
    virtual ~IVadSegmenter() = default;
    virtual std::vector<SpeechRange> accept(std::span<const float> samples) = 0;
    virtual std::vector<SpeechRange> flush() = 0;
};

class SileroVadSegmenter final : public IVadSegmenter {
public:
    SileroVadSegmenter(
        const std::filesystem::path& model,
        std::uint64_t base_sample = 0,
        VadSettings settings = {}
    );
    ~SileroVadSegmenter() override;
    SileroVadSegmenter(SileroVadSegmenter&&) noexcept;
    SileroVadSegmenter& operator=(SileroVadSegmenter&&) noexcept;

    std::vector<SpeechRange> accept(std::span<const float> samples) override;
    std::vector<SpeechRange> flush() override;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nano_sidecar
