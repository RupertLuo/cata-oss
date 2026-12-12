#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <vector>

#include "funasr_portable/echo_canceller.hpp"

namespace {

constexpr int sample_rate = 16000;

std::vector<std::int16_t> band_limited_noise(
    int seconds,
    std::uint32_t seed,
    double amplitude = 9000.0
) {
    std::vector<std::int16_t> result(seconds * sample_rate);
    double state = 0.0;
    for (auto& sample : result) {
        seed = seed * 1664525u + 1013904223u;
        const auto white = static_cast<double>(static_cast<std::int32_t>(seed)) /
            static_cast<double>(INT32_MAX);
        state = 0.82 * state + 0.18 * white;
        sample = static_cast<std::int16_t>(std::clamp(
            std::lround(state * amplitude), -32768L, 32767L
        ));
    }
    return result;
}

double rms(const std::vector<std::int16_t>& samples, std::size_t begin, std::size_t end) {
    double sum = 0.0;
    for (auto index = begin; index < end; ++index) {
        const auto value = static_cast<double>(samples[index]);
        sum += value * value;
    }
    return std::sqrt(sum / static_cast<double>(end - begin));
}

std::vector<std::int16_t> process(
    portable::IEchoCanceller& aec,
    const std::vector<std::int16_t>& render,
    const std::vector<std::int16_t>& capture
) {
    std::vector<std::int16_t> output(capture.size());
    for (std::size_t offset = 0; offset < capture.size(); offset += 160) {
        portable::AecBlock render_block{};
        portable::AecBlock capture_block{};
        std::copy_n(render.begin() + static_cast<std::ptrdiff_t>(offset), 160,
                    render_block.begin());
        std::copy_n(capture.begin() + static_cast<std::ptrdiff_t>(offset), 160,
                    capture_block.begin());
        const auto clean = aec.process(render_block, capture_block);
        std::copy(clean.begin(), clean.end(),
                  output.begin() + static_cast<std::ptrdiff_t>(offset));
    }
    return output;
}

}  // namespace

TEST_CASE("AEC3 attenuates delayed echo and retains double talk") {
    const auto render = band_limited_noise(12, 0x12345678u);
    const auto near_end = band_limited_noise(12, 0x87654321u, 15000.0);
    std::vector<std::int16_t> echo(render.size());
    std::vector<std::int16_t> capture(render.size());
    constexpr std::size_t delay = 50 * sample_rate / 1000;
    for (std::size_t index = delay + 61; index < render.size(); ++index) {
        const auto value = 0.55 * render[index - delay] +
            0.22 * render[index - delay - 23] -
            0.08 * render[index - delay - 61];
        echo[index] = static_cast<std::int16_t>(std::lround(value));
        const auto second = index / sample_rate;
        const auto near_sample = second >= 7 && second < 10 ? near_end[index] : 0;
        capture[index] = static_cast<std::int16_t>(std::clamp(
            static_cast<long>(echo[index]) + near_sample, -32768L, 32767L
        ));
    }

    auto aec = portable::make_webrtc_echo_canceller(50);
    const auto output = process(*aec, render, capture);
    const auto echo_begin = 4 * sample_rate;
    const auto echo_end = 7 * sample_rate;
    const auto attenuation_db = 20.0 * std::log10(
        rms(echo, echo_begin, echo_end) / rms(output, echo_begin, echo_end)
    );
    const auto near_begin = 7 * sample_rate;
    const auto near_end_index = 10 * sample_rate;
    const auto near_retention = rms(output, near_begin, near_end_index) /
        rms(near_end, near_begin, near_end_index);

    INFO("echo attenuation dB: ", attenuation_db);
    INFO("near-end RMS retention: ", near_retention);
    CHECK(attenuation_db >= 12.0);
    CHECK(near_retention >= 0.70);
}

TEST_CASE("AEC3 preserves microphone level when render is silent") {
    const std::vector<std::int16_t> render(5 * sample_rate, 0);
    const auto capture = band_limited_noise(5, 0x13579bdfu);
    auto aec = portable::make_webrtc_echo_canceller(50);
    const auto output = process(*aec, render, capture);
    const auto begin = sample_rate;
    const auto input_rms = rms(capture, begin, capture.size());
    const auto output_rms = rms(output, begin, output.size());
    const auto level_change_db = 20.0 * std::log10(output_rms / input_rms);

    INFO("render-silence level change dB: ", level_change_db);
    CHECK(std::abs(level_change_db) <= 1.0);
}
