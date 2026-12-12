#include <doctest/doctest.h>

#include <cmath>
#include <cstdint>
#include <vector>

#include "funasr_portable/speaker.hpp"

namespace {

std::vector<std::int16_t> sine_pcm(int sample_rate, int duration_ms) {
    constexpr double pi = 3.14159265358979323846;
    const auto samples = static_cast<std::size_t>(sample_rate * duration_ms / 1000);
    std::vector<std::int16_t> result(samples);
    for (std::size_t index = 0; index < result.size(); ++index) {
        result[index] = static_cast<std::int16_t>(
            std::sin(2.0 * pi * 220.0 * index / sample_rate) * 12000.0
        );
    }
    return result;
}

double column_mean(const portable::SpeakerFeature& feature, std::size_t bin) {
    double total{};
    for (const auto& frame : feature) {
        total += frame[bin];
    }
    return total / static_cast<double>(feature.size());
}

}  // namespace

TEST_CASE("speaker fbank shape is frames by 80 and mean normalized") {
    const auto pcm = sine_pcm(16000, 1000);
    const auto features = portable::speaker_fbank(pcm, 16000);

    REQUIRE_FALSE(features.empty());
    CHECK(features.front().size() == 80);
    for (std::size_t bin = 0; bin < 80; ++bin) {
        CHECK(column_mean(features, bin) == doctest::Approx(0.0).epsilon(1e-4));
    }
}

TEST_CASE("speaker fbank enforces 16 kHz and a complete frame") {
    const auto pcm = sine_pcm(16000, 1000);
    CHECK_THROWS_AS(portable::speaker_fbank(pcm, 8000), std::invalid_argument);
    CHECK_THROWS_AS(
        portable::speaker_fbank(std::span<const std::int16_t>{pcm}.first(399), 16000),
        std::invalid_argument
    );
}
