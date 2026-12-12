#pragma once

#include <cstdint>
#include <memory>
#include <span>
#include <vector>

namespace portable {

class NativeCaptureNormalizer {
public:
    NativeCaptureNormalizer(int native_sample_rate, int channels);
    ~NativeCaptureNormalizer();

    NativeCaptureNormalizer(NativeCaptureNormalizer&&) noexcept;
    NativeCaptureNormalizer& operator=(NativeCaptureNormalizer&&) noexcept;
    NativeCaptureNormalizer(const NativeCaptureNormalizer&) = delete;
    NativeCaptureNormalizer& operator=(const NativeCaptureNormalizer&) = delete;

    std::vector<std::int16_t> push(std::span<const std::int16_t> native_pcm);
    std::vector<std::int16_t> flush();
    int output_sample_rate() const noexcept { return 16000; }

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace portable
