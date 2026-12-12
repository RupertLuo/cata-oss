#pragma once

#include <cstdint>
#include <memory>
#include <span>
#include <vector>

namespace portable {

enum class PcmSampleFormat { Signed16, Float32 };

class StreamingAudioNormalizer {
public:
    StreamingAudioNormalizer(int input_sample_rate, int input_channels);
    StreamingAudioNormalizer(
        int input_sample_rate,
        int input_channels,
        PcmSampleFormat format,
        bool planar
    );
    ~StreamingAudioNormalizer();

    StreamingAudioNormalizer(StreamingAudioNormalizer&&) noexcept;
    StreamingAudioNormalizer& operator=(StreamingAudioNormalizer&&) noexcept;

    StreamingAudioNormalizer(const StreamingAudioNormalizer&) = delete;
    StreamingAudioNormalizer& operator=(const StreamingAudioNormalizer&) = delete;

    std::vector<std::int16_t> push(
        std::span<const std::int16_t> interleaved_pcm
    );
    std::vector<std::int16_t> push_interleaved_s16(
        std::span<const std::int16_t> pcm
    );
    std::vector<std::int16_t> push_interleaved_f32(std::span<const float> pcm);
    std::vector<std::int16_t> push_planar_f32(
        std::span<const std::span<const float>> planes
    );
    std::vector<std::int16_t> flush();

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace portable
