#ifdef __APPLE__

#include "funasr_portable/apple_capture_format.hpp"

#include <cmath>
#include <stdexcept>
#include <string>

namespace portable {

AppleCaptureFormat validate_screen_capture_format(
    const AudioStreamBasicDescription& description
) {
    const bool is_float = (description.mFormatFlags & kAudioFormatFlagIsFloat) != 0;
    const bool is_packed = (description.mFormatFlags & kAudioFormatFlagIsPacked) != 0;
    const bool is_planar =
        (description.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
    if (description.mFormatID != kAudioFormatLinearPCM || !is_float || !is_packed ||
        description.mBitsPerChannel != 32) {
        throw std::runtime_error("ScreenCaptureKit requires packed float32 linear PCM");
    }
    if (!std::isfinite(description.mSampleRate) || description.mSampleRate < 8000.0 ||
        description.mSampleRate > 192000.0 ||
        std::floor(description.mSampleRate) != description.mSampleRate) {
        throw std::runtime_error(
            "unsupported ScreenCaptureKit sample rate: " +
            std::to_string(description.mSampleRate)
        );
    }
    if (description.mChannelsPerFrame < 1 || description.mChannelsPerFrame > 8) {
        throw std::runtime_error(
            "unsupported ScreenCaptureKit channel count: " +
            std::to_string(description.mChannelsPerFrame)
        );
    }
    return {
        static_cast<int>(description.mSampleRate),
        static_cast<int>(description.mChannelsPerFrame),
        is_planar,
    };
}

}  // namespace portable

#endif
