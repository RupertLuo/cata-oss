#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include "vad_segmenter.hpp"

TEST_CASE("Silero meeting VAD defaults match the approved endpoint policy") {
    const nano_sidecar::VadSettings settings;
    CHECK(settings.sample_rate == 16000);
    CHECK(settings.window_samples == 512);
    CHECK(settings.threshold == doctest::Approx(0.3F));
    CHECK(settings.minimum_silence_seconds == doctest::Approx(0.4F));
    CHECK(settings.minimum_speech_seconds == doctest::Approx(0.25F));
    CHECK(settings.maximum_speech_seconds == doctest::Approx(15.0F));
    CHECK(settings.leading_padding_samples == 4800);
    CHECK(settings.trailing_padding_samples == 6400);
}

TEST_CASE("decoder padding never changes public timestamps") {
    const auto ranges = nano_sidecar::make_decode_ranges({8000, 24000}, 40000);
    REQUIRE(ranges.size() == 1);
    const auto& range = ranges.front();
    CHECK(range.start_sample == 8000);
    CHECK(range.end_sample == 24000);
    CHECK(range.decoder_start_sample == 3200);
    CHECK(range.decoder_end_sample == 30400);
}

TEST_CASE("decoder padding clamps to the durable audio file") {
    const auto ranges = nano_sidecar::make_decode_ranges({1000, 3000}, 5000);
    REQUIRE(ranges.size() == 1);
    const auto& at_start = ranges.front();
    CHECK(at_start.decoder_start_sample == 0);
    CHECK(at_start.decoder_end_sample == 5000);
    CHECK_THROWS_WITH(
        nano_sidecar::make_decode_ranges({20, 10}, 100),
        "VAD speech range must be non-empty"
    );
    CHECK_THROWS_WITH(
        nano_sidecar::make_decode_ranges({20, 120}, 100),
        "VAD speech range exceeds durable audio"
    );
}

TEST_CASE("decoder ranges hard-split speech that exceeds the Nano context budget") {
    const nano_sidecar::VadSettings settings;
    const auto end = static_cast<std::uint64_t>(47.35 * settings.sample_rate);
    const auto ranges = nano_sidecar::make_decode_ranges({0, end}, end, settings);

    REQUIRE(ranges.size() == 4);
    CHECK(ranges.front().start_sample == 0);
    CHECK(ranges.back().end_sample == end);
    for (std::size_t index = 0; index < ranges.size(); ++index) {
        const auto& range = ranges[index];
        CHECK(range.end_sample > range.start_sample);
        CHECK(range.end_sample - range.start_sample <= 15 * settings.sample_rate);
        CHECK(
            range.decoder_end_sample - range.decoder_start_sample <=
            15 * settings.sample_rate + settings.leading_padding_samples +
                settings.trailing_padding_samples
        );
        if (index != 0) CHECK(ranges[index - 1].end_sample == range.start_sample);
    }
}
