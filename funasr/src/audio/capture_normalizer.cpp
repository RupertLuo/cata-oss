#include "funasr_portable/capture_normalizer.hpp"

#include <stdexcept>

#include "funasr_portable/audio_normalizer.hpp"

namespace portable {

struct NativeCaptureNormalizer::Impl {
    explicit Impl(int native_sample_rate, int channels)
        : normalizer(native_sample_rate, channels) {}

    StreamingAudioNormalizer normalizer;
};

NativeCaptureNormalizer::NativeCaptureNormalizer(int native_sample_rate, int channels)
    : impl_(std::make_unique<Impl>(native_sample_rate, channels)) {}

NativeCaptureNormalizer::~NativeCaptureNormalizer() = default;
NativeCaptureNormalizer::NativeCaptureNormalizer(NativeCaptureNormalizer&&) noexcept = default;
NativeCaptureNormalizer& NativeCaptureNormalizer::operator=(
    NativeCaptureNormalizer&&
) noexcept = default;

std::vector<std::int16_t> NativeCaptureNormalizer::push(
    std::span<const std::int16_t> native_pcm
) {
    if (!impl_) {
        throw std::logic_error("capture normalizer has been moved from");
    }
    return impl_->normalizer.push(native_pcm);
}

std::vector<std::int16_t> NativeCaptureNormalizer::flush() {
    if (!impl_) {
        throw std::logic_error("capture normalizer has been moved from");
    }
    return impl_->normalizer.flush();
}

}  // namespace portable
