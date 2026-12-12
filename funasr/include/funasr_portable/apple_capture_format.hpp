#pragma once

#ifdef __APPLE__

#include <AudioToolbox/AudioToolbox.h>

namespace portable {

struct AppleCaptureFormat {
    int sample_rate{};
    int channels{};
    bool planar{};
};

AppleCaptureFormat validate_screen_capture_format(
    const AudioStreamBasicDescription& description
);

}  // namespace portable

#endif
