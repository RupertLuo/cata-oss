#include <doctest/doctest.h>

#include <algorithm>
#include <cstdint>
#include <span>
#include <vector>

#include "funasr_portable/capture_normalizer.hpp"

TEST_CASE("48 kHz native microphone frames do not become three-times audio") {
    constexpr int seconds = 12;
    std::vector<std::int16_t> native(48000 * seconds, 1000);
    portable::NativeCaptureNormalizer normalizer(48000, 1);
    std::vector<std::int16_t> output;
    constexpr std::size_t callback_frames = 480;
    for (std::size_t offset = 0; offset < native.size(); offset += callback_frames) {
        auto chunk = normalizer.push(std::span<const std::int16_t>(native).subspan(
            offset, std::min(callback_frames, native.size() - offset)
        ));
        output.insert(output.end(), chunk.begin(), chunk.end());
    }
    auto tail = normalizer.flush();
    output.insert(output.end(), tail.begin(), tail.end());
    CHECK(output.size() == 16000 * seconds);
    CHECK(normalizer.output_sample_rate() == 16000);
}
