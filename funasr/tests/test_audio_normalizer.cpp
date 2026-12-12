#include <doctest/doctest.h>

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <span>
#include <stdexcept>
#include <vector>

#include "funasr_portable/audio_normalizer.hpp"

namespace {

std::vector<std::int16_t> finish(portable::StreamingAudioNormalizer& normalizer) {
    auto output = normalizer.flush();
    const auto repeated = normalizer.flush();
    CHECK(repeated.empty());
    return output;
}

}  // namespace

TEST_CASE("streaming normalizer downmixes 48 kHz stereo to 16 kHz mono") {
    std::vector<std::int16_t> stereo;
    stereo.reserve(4800 * 2);
    for (int frame = 0; frame < 4800; ++frame) {
        stereo.push_back(1000);
        stereo.push_back(3000);
    }

    portable::StreamingAudioNormalizer normalizer(48000, 2);
    auto output = normalizer.push(stereo);
    auto tail = finish(normalizer);
    output.insert(output.end(), tail.begin(), tail.end());

    CHECK(output.size() == 1600);
    CHECK(std::all_of(output.begin() + 32, output.end(), [](std::int16_t sample) {
        return std::abs(static_cast<int>(sample) - 2000) <= 1;
    }));
}

TEST_CASE("streaming normalizer is independent of input chunk boundaries") {
    std::vector<std::int16_t> input;
    input.reserve(4801 * 2);
    for (int frame = 0; frame < 4801; ++frame) {
        const auto sample = static_cast<std::int16_t>((frame % 2000) - 1000);
        input.push_back(sample);
        input.push_back(static_cast<std::int16_t>(sample / 2));
    }

    portable::StreamingAudioNormalizer one_shot(48000, 2);
    auto expected = one_shot.push(input);
    auto expected_tail = finish(one_shot);
    expected.insert(expected.end(), expected_tail.begin(), expected_tail.end());

    portable::StreamingAudioNormalizer chunked(48000, 2);
    std::vector<std::int16_t> actual;
    constexpr std::size_t chunk_frames = 37;
    for (std::size_t offset = 0; offset < input.size(); offset += chunk_frames * 2) {
        const auto count = std::min(chunk_frames * 2, input.size() - offset);
        const auto converted = chunked.push(
            std::span<const std::int16_t>(input).subspan(offset, count)
        );
        actual.insert(actual.end(), converted.begin(), converted.end());
    }
    auto actual_tail = finish(chunked);
    actual.insert(actual.end(), actual_tail.begin(), actual_tail.end());

    REQUIRE(actual.size() == expected.size());
    for (std::size_t index = 0; index < actual.size(); ++index) {
        CHECK(std::abs(static_cast<int>(actual[index]) - expected[index]) <= 1);
    }
}

TEST_CASE("streaming normalizer validates geometry and lifecycle") {
    CHECK_THROWS_AS(portable::StreamingAudioNormalizer(7999, 1), std::invalid_argument);
    CHECK_THROWS_AS(portable::StreamingAudioNormalizer(192001, 1), std::invalid_argument);
    CHECK_THROWS_AS(portable::StreamingAudioNormalizer(16000, 0), std::invalid_argument);
    CHECK_THROWS_AS(portable::StreamingAudioNormalizer(16000, 9), std::invalid_argument);

    portable::StreamingAudioNormalizer normalizer(16000, 2);
    CHECK(normalizer.push({}).empty());
    const std::vector<std::int16_t> incomplete_frame{1};
    CHECK_THROWS_AS(normalizer.push(incomplete_frame), std::invalid_argument);
    CHECK(normalizer.flush().empty());
    CHECK(normalizer.flush().empty());
    CHECK_THROWS_AS(normalizer.push(std::vector<std::int16_t>{1, 1}), std::logic_error);
}

TEST_CASE("streaming normalizer accepts supported sample-rate boundaries") {
    portable::StreamingAudioNormalizer low(8000, 1);
    CHECK_NOTHROW(low.push(std::vector<std::int16_t>(80, 100)));
    CHECK_NOTHROW(low.flush());

    portable::StreamingAudioNormalizer high(192000, 8);
    CHECK_NOTHROW(high.push(std::vector<std::int16_t>(1920 * 8, 100)));
    CHECK_NOTHROW(high.flush());
}

TEST_CASE("float capture formats preserve ten-second duration") {
    for (const int rate : {44100, 48000, 96000}) {
        std::vector<float> stereo(static_cast<std::size_t>(rate) * 10 * 2, 0.25F);
        portable::StreamingAudioNormalizer normalizer(
            rate, 2, portable::PcmSampleFormat::Float32, false
        );
        auto output = normalizer.push_interleaved_f32(stereo);
        auto tail = normalizer.flush();
        output.insert(output.end(), tail.begin(), tail.end());
        CHECK(output.size() == 160000);
    }
}

TEST_CASE("planar float capture is downmixed before resampling") {
    std::vector<float> left(4800, 0.25F);
    std::vector<float> right(4800, 0.75F);
    const std::array<std::span<const float>, 2> planes{left, right};
    portable::StreamingAudioNormalizer normalizer(
        48000, 2, portable::PcmSampleFormat::Float32, true
    );
    auto output = normalizer.push_planar_f32(planes);
    auto tail = normalizer.flush();
    output.insert(output.end(), tail.begin(), tail.end());
    REQUIRE(output.size() == 1600);
    CHECK(std::all_of(output.begin() + 32, output.end(), [](std::int16_t sample) {
        return std::abs(static_cast<int>(sample) - 16384) <= 2;
    }));
}

TEST_CASE("normalizer rejects API and declared format mismatches") {
    portable::StreamingAudioNormalizer floats(
        48000, 2, portable::PcmSampleFormat::Float32, false
    );
    CHECK_THROWS_AS(
        floats.push_interleaved_s16(std::vector<std::int16_t>(960, 1)),
        std::logic_error
    );
    portable::StreamingAudioNormalizer planar(
        48000, 2, portable::PcmSampleFormat::Float32, true
    );
    CHECK_THROWS_AS(
        planar.push_interleaved_f32(std::vector<float>(960, 0.1F)),
        std::logic_error
    );
}

TEST_CASE("float resampling does not drift across ScreenCaptureKit block sizes") {
    std::vector<float> input(48000 * 2 * 2, 0.125F);
    portable::StreamingAudioNormalizer normalizer(
        48000, 2, portable::PcmSampleFormat::Float32, false
    );
    std::vector<std::int16_t> output;
    const std::size_t block_samples[]{960, 2048, 512, 1536};
    std::size_t offset{};
    std::size_t block{};
    while (offset < input.size()) {
        auto count = std::min(block_samples[block++ % 4], input.size() - offset);
        count -= count % 2;
        REQUIRE(count > 0);
        auto chunk = normalizer.push_interleaved_f32(
            std::span<const float>(input).subspan(offset, count)
        );
        output.insert(output.end(), chunk.begin(), chunk.end());
        offset += count;
    }
    auto tail = normalizer.flush();
    output.insert(output.end(), tail.begin(), tail.end());
    CHECK(output.size() == 32000);
}
