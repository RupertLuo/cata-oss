#include <doctest/doctest.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <optional>
#include <vector>

#include "funasr_portable/conference_timeline.hpp"

namespace {

portable::CapturePacket packet(
    std::size_t sample_count,
    std::int16_t value,
    std::optional<std::int64_t> first_sample_time_ns = std::nullopt
) {
    return portable::CapturePacket{
        .samples = std::vector<std::int16_t>(sample_count, value),
        .first_sample_time_ns = first_sample_time_ns,
        .sample_rate = 16000,
        .native_timestamp = first_sample_time_ns.has_value(),
    };
}

}  // namespace

TEST_CASE("conference timeline aligns sources with different startup timestamps") {
    portable::ConferenceTimelineSynchronizer synchronizer;

    for (std::int64_t block = 0; block < 6; ++block) {
        synchronizer.push_microphone(packet(160, 11, block * 10'000'000));
    }
    CHECK_FALSE(synchronizer.pop().has_value());

    synchronizer.push_system(packet(160, 22, 50'000'000));
    synchronizer.finish_microphone();
    synchronizer.finish_system();

    for (int block = 0; block < 5; ++block) {
        const auto frame = synchronizer.pop();
        REQUIRE(frame.has_value());
        CHECK(frame->microphone == std::vector<std::int16_t>(160, 11));
        CHECK(frame->system == std::vector<std::int16_t>(160, 0));
    }

    const auto aligned = synchronizer.pop();
    REQUIRE(aligned.has_value());
    CHECK(aligned->microphone == std::vector<std::int16_t>(160, 11));
    CHECK(aligned->system == std::vector<std::int16_t>(160, 22));
    CHECK_FALSE(synchronizer.pop().has_value());
    const auto stats = synchronizer.stats();
    CHECK(stats.microphone.initial_offset_samples == 0);
    CHECK(stats.system.initial_offset_samples == 800);
}

TEST_CASE("conference timeline emits equal frames across arbitrary packet boundaries") {
    portable::ConferenceTimelineSynchronizer synchronizer;

    for (int index = 0; index < 5; ++index) {
        synchronizer.push_microphone(packet(73, 31));
    }
    for (int index = 0; index < 4; ++index) {
        synchronizer.push_system(packet(91, 47));
    }
    synchronizer.finish_microphone();
    synchronizer.finish_system();

    std::size_t emitted = 0;
    while (const auto frame = synchronizer.pop()) {
        CHECK(frame->microphone.size() == frame->system.size());
        CHECK(frame->microphone.size() <= 160);
        CHECK_FALSE(frame->microphone.empty());
        emitted += frame->microphone.size();
    }

    CHECK(emitted == 365);
}

TEST_CASE("conference timeline initial offsets follow timestamps not arrival order") {
    portable::ConferenceTimelineSynchronizer synchronizer;
    synchronizer.push_microphone(packet(160, 11, 50'000'000));
    synchronizer.push_system(packet(160, 22, 0));
    synchronizer.finish_microphone();
    synchronizer.finish_system();

    const auto stats = synchronizer.stats();
    CHECK(stats.microphone.initial_offset_samples == 800);
    CHECK(stats.system.initial_offset_samples == 0);
}

TEST_CASE("conference timeline waits for a full block while sources are active") {
    portable::ConferenceTimelineSynchronizer synchronizer;
    synchronizer.push_microphone(packet(73, 10));
    synchronizer.push_system(packet(91, 20));

    CHECK_FALSE(synchronizer.pop().has_value());

    synchronizer.push_microphone(packet(87, 11));
    synchronizer.push_system(packet(69, 21));
    const auto frame = synchronizer.pop();
    REQUIRE(frame.has_value());
    CHECK(frame->microphone.size() == 160);
    CHECK(frame->system.size() == 160);
}

TEST_CASE("conference timeline represents a timestamp gap as silence") {
    portable::ConferenceTimelineSynchronizer synchronizer;
    synchronizer.push_microphone(packet(160, 1, 0));
    synchronizer.push_system(packet(1600, 2, 0));
    synchronizer.push_microphone(packet(800, 3, 50'000'000));
    synchronizer.finish_microphone();
    synchronizer.finish_system();

    std::vector<std::int16_t> microphone;
    while (const auto frame = synchronizer.pop()) {
        microphone.insert(
            microphone.end(), frame->microphone.begin(), frame->microphone.end()
        );
    }

    REQUIRE(microphone.size() == 1600);
    CHECK(std::all_of(microphone.begin(), microphone.begin() + 160,
                      [](std::int16_t value) { return value == 1; }));
    CHECK(std::all_of(microphone.begin() + 160, microphone.begin() + 800,
                      [](std::int16_t value) { return value == 0; }));
    CHECK(std::all_of(microphone.begin() + 800, microphone.end(),
                      [](std::int16_t value) { return value == 3; }));
    CHECK(synchronizer.stats().microphone.gap_samples == 640);
}

TEST_CASE("conference timeline trims timestamp overlap without rewriting output") {
    portable::ConferenceTimelineSynchronizer synchronizer;
    synchronizer.push_microphone(packet(960, 4, 0));
    synchronizer.push_system(packet(1120, 5, 0));

    for (int block = 0; block < 6; ++block) {
        const auto frame = synchronizer.pop();
        REQUIRE(frame.has_value());
        CHECK(frame->microphone == std::vector<std::int16_t>(160, 4));
    }

    synchronizer.push_microphone(packet(800, 6, 20'000'000));
    synchronizer.finish_microphone();
    synchronizer.finish_system();

    const auto remaining = synchronizer.pop();
    REQUIRE(remaining.has_value());
    CHECK(remaining->microphone == std::vector<std::int16_t>(160, 6));
    CHECK_FALSE(synchronizer.pop().has_value());
    CHECK(synchronizer.stats().microphone.overlap_samples == 640);
}

TEST_CASE("conference timeline gradually corrects two hours of device drift") {
    constexpr std::int64_t seconds = 2 * 60 * 60;

    for (const double drift_ppm : {200.0, -200.0}) {
        CAPTURE(drift_ppm);
        portable::ConferenceTimelineSynchronizer synchronizer;

        for (std::int64_t second = 0; second < seconds; ++second) {
            const auto system_time_ns = second * 1'000'000'000LL;
            const auto microphone_time_ns = static_cast<std::int64_t>(std::llround(
                static_cast<long double>(system_time_ns) *
                (1.0L + static_cast<long double>(drift_ppm) / 1'000'000.0L)
            ));
            synchronizer.push_microphone(packet(16000, 7, microphone_time_ns));
            synchronizer.push_system(packet(16000, 8, system_time_ns));

            while (synchronizer.pop()) {
            }
        }

        synchronizer.finish_microphone();
        synchronizer.finish_system();
        while (synchronizer.pop()) {
        }

        const auto stats = synchronizer.stats();
        CHECK(std::abs(stats.microphone.correction_samples) >= 1400);
        CHECK(stats.microphone.gap_samples == 0);
        CHECK(stats.microphone.overlap_samples == 0);
        CHECK(std::abs(stats.microphone.estimated_drift_ppm - drift_ppm) <= 5.0);
        CHECK(std::abs(stats.microphone.timeline_error_samples) < 160);
    }
}

TEST_CASE("conference timeline bounds either drift sign per packet") {
    for (const std::int64_t timing_error : {319, -319}) {
        CAPTURE(timing_error);
        portable::ConferenceTimelineSynchronizer synchronizer;
        synchronizer.push_microphone(packet(1000, 9, 0));
        synchronizer.push_system(packet(2000, 10, 0));
        synchronizer.push_microphone(packet(
            160, 11, (1000 + timing_error) * 62'500
        ));

        const auto stats = synchronizer.stats();
        CHECK(stats.microphone.correction_samples ==
              (timing_error > 0 ? 1 : -1));
        CHECK(stats.microphone.gap_samples == 0);
        CHECK(stats.microphone.overlap_samples == 0);
    }
}

TEST_CASE("conference timeline can drop one-sample packets for negative drift") {
    portable::ConferenceTimelineSynchronizer synchronizer;
    synchronizer.push_microphone(packet(1, 12, 0));
    synchronizer.push_system(packet(1, 13, 0));

    for (std::int64_t index = 1; index <= 320; ++index) {
        synchronizer.push_microphone(packet(1, 12, index));
    }
    synchronizer.finish_microphone();
    synchronizer.finish_system();

    const auto frame = synchronizer.pop();
    REQUIRE(frame.has_value());
    CHECK(frame->microphone == std::vector<std::int16_t>{12});
    CHECK(frame->system == std::vector<std::int16_t>{13});
    CHECK_FALSE(synchronizer.pop().has_value());

    const auto stats = synchronizer.stats();
    CHECK(stats.microphone.correction_samples == -320);
    CHECK(stats.microphone.overlap_samples == 0);
}

TEST_CASE("conference timeline stores a very large gap as a sparse segment") {
    constexpr std::int64_t next_packet_sample = 1'000'000'000;
    portable::ConferenceTimelineSynchronizer synchronizer;
    synchronizer.push_microphone(packet(160, 14, 0));
    synchronizer.push_system(packet(480, 15, 0));
    synchronizer.push_microphone(packet(
        1, 16, next_packet_sample * 62'500
    ));

    const auto stats = synchronizer.stats();
    CHECK(stats.microphone.gap_samples == next_packet_sample - 160);
    CHECK(stats.microphone.buffered_segments <= 3);

    const auto first = synchronizer.pop();
    REQUIRE(first.has_value());
    CHECK(first->microphone == std::vector<std::int16_t>(160, 14));
    for (int block = 0; block < 2; ++block) {
        const auto silence = synchronizer.pop();
        REQUIRE(silence.has_value());
        CHECK(silence->microphone == std::vector<std::int16_t>(160, 0));
    }
    CHECK_FALSE(synchronizer.pop().has_value());
}
