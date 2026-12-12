#include <doctest/doctest.h>

#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
#include <mutex>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "funasr_portable/apple_capture_clock.hpp"
#include "funasr_portable/audio_normalizer.hpp"
#include "funasr_portable/capture_normalizer.hpp"
#include "funasr_portable/conference_timeline.hpp"

#ifdef __APPLE__
#include <AudioToolbox/AudioToolbox.h>

#include <stdexcept>

#include "funasr_portable/apple_capture_format.hpp"
#endif

namespace {

struct SimulatedAppleResampledCapture {
    explicit SimulatedAppleResampledCapture(std::int64_t step_ns)
        : normalizer(
              48'000, 1, portable::PcmSampleFormat::Float32, false
          ),
          step_ns(step_ns) {
        REQUIRE(tracker.begin_segment(48'000));
    }

    std::optional<portable::CapturePacket> push(std::int64_t callback_index) {
        const auto preparation = tracker.prepare_callback(
            start_ns + callback_index * step_ns,
            start_ns + (callback_index + 1) * step_ns,
            48'000
        );
        REQUIRE(preparation.accepted);
        auto normalized = normalizer.push_interleaved_f32(input);
        emitted_samples += normalized.size();
        push_sizes.push_back(normalized.size());
        const auto update = tracker.commit_callback(
            preparation,
            normalized.size()
        );
        REQUIRE(update.accepted);
        if (!update.first_sample_time_ns) return std::nullopt;
        packet_times.push_back(*update.first_sample_time_ns);
        return portable::CapturePacket{
            .samples = std::move(normalized),
            .first_sample_time_ns = update.first_sample_time_ns,
            .sample_rate = 16'000,
            .native_timestamp = true,
        };
    }

    std::optional<portable::CapturePacket> flush() {
        auto normalized = normalizer.flush();
        emitted_samples += normalized.size();
        flush_size = normalized.size();
        const auto update = tracker.record_flush(normalized.size());
        REQUIRE(update.accepted);
        if (!update.first_sample_time_ns) return std::nullopt;
        flush_time = update.first_sample_time_ns;
        return portable::CapturePacket{
            .samples = std::move(normalized),
            .first_sample_time_ns = update.first_sample_time_ns,
            .sample_rate = 16'000,
            .native_timestamp = true,
        };
    }

    portable::StreamingAudioNormalizer normalizer;
    portable::AppleResampledTimestampTracker tracker;
    std::vector<float> input = std::vector<float>(48'000, 0.25F);
    std::vector<std::size_t> push_sizes;
    std::vector<std::int64_t> packet_times;
    std::optional<std::int64_t> flush_time;
    std::size_t emitted_samples{};
    std::size_t flush_size{};
    std::int64_t step_ns{};
    static constexpr std::int64_t start_ns = 5'000'000'000;
};

void drain_apple_timeline(
    portable::ConferenceTimelineSynchronizer& synchronizer,
    std::size_t& emitted_samples
) {
    while (const auto frame = synchronizer.pop()) {
        REQUIRE(frame->microphone.size() == frame->system.size());
        REQUIRE_FALSE(frame->microphone.empty());
        emitted_samples += frame->microphone.size();
    }
}

}  // namespace

TEST_CASE("Apple capture clock maps stream PTS into host nanoseconds") {
    portable::AppleCaptureClock clock;
    REQUIRE(clock.anchor_stream_time({0, 44100}, 5'000'000'000));

    CHECK(clock.map_stream_time({441, 44100}) == 5'010'000'000);
    CHECK(clock.map_stream_time({-441, 44100}) == 4'990'000'000);
    CHECK(clock.map_stream_time({1, 44100}) == 5'000'022'676);

    clock.reset();
    REQUIRE(clock.anchor_stream_time({0, 48000}, 7'000'000'000));
    CHECK(clock.map_stream_time({480, 48000}) == 7'010'000'000);
    CHECK(clock.map_stream_time({-480, 48000}) == 6'990'000'000);
    CHECK(clock.map_stream_time({1, 48000}) == 7'000'020'833);
}

TEST_CASE("Apple capture clock timestamps normalized output continuously") {
    portable::AppleCaptureClock clock;
    REQUIRE(clock.anchor_host_time(1'000'000'000));

    CHECK(clock.timestamp_next_output(73) == 1'000'000'000);
    CHECK(clock.timestamp_next_output(87) == 1'004'562'500);
    CHECK(clock.timestamp_next_output(160) == 1'010'000'000);

    clock.reset();
    CHECK_FALSE(clock.timestamp_next_output(160).has_value());
    CHECK_FALSE(clock.anchor_stream_time({0, 0}, 1'000'000'000));
    CHECK_FALSE(clock.anchor_host_time(-1));
}

TEST_CASE("Apple capture clock rejects stream times from another epoch") {
    portable::AppleCaptureClock clock;
    REQUIRE(clock.anchor_stream_time(
        {.value = 0, .timescale = 48000, .epoch = 7}, 2'000'000'000
    ));

    CHECK(clock.map_stream_time(
        {.value = 480, .timescale = 48000, .epoch = 7}
    ) == 2'010'000'000);
    CHECK_FALSE(clock.map_stream_time(
        {.value = 480, .timescale = 48000, .epoch = 8}
    ).has_value());
}

TEST_CASE("Apple capture session generations reject stale completions") {
    portable::AppleCaptureSessionGeneration generation;
    const auto first = generation.begin();
    CHECK(generation.is_current(first));

    generation.invalidate();
    CHECK_FALSE(generation.is_current(first));
    bool stale_completion_ran = false;
    CHECK_FALSE(generation.run_if_current(first, [&] {
        stale_completion_ran = true;
    }));
    CHECK_FALSE(stale_completion_ran);

    const auto second = generation.begin();
    CHECK(second != first);
    CHECK(generation.is_current(second));
    bool current_completion_ran = false;
    CHECK(generation.run_if_current(second, [&] {
        current_completion_ran = true;
    }));
    CHECK(current_completion_ran);
}

TEST_CASE("Apple capture lifecycle rejects starts without consuming generations") {
    portable::AppleCaptureLifecycleState lifecycle;
    std::uint64_t next_generation = 10;
    int generation_calls = 0;
    const auto begin_generation = [&] {
        ++generation_calls;
        return ++next_generation;
    };

    const auto first = lifecycle.begin_start(begin_generation);
    REQUIRE(first == 11);
    CHECK(generation_calls == 1);

    CHECK_FALSE(lifecycle.begin_start(begin_generation).has_value());
    CHECK(generation_calls == 1);

    const auto stop_owner = lifecycle.claim_stop();
    REQUIRE(stop_owner == first);
    CHECK_FALSE(lifecycle.begin_start(begin_generation).has_value());
    CHECK(generation_calls == 1);
}

TEST_CASE("Apple capture lifecycle grants teardown only to the stop owner") {
    portable::AppleCaptureLifecycleState lifecycle;

    CHECK(lifecycle.idle());
    CHECK_FALSE(lifecycle.claim_stop().has_value());

    const auto generation = lifecycle.begin_start([] {
        return std::uint64_t{41};
    });
    REQUIRE(generation == 41);

    const auto owner = lifecycle.claim_stop();
    REQUIRE(owner == generation);
    CHECK_FALSE(lifecycle.idle());
    CHECK_FALSE(lifecycle.claim_stop().has_value());

    bool stale_cleanup_ran = false;
    CHECK_FALSE(lifecycle.complete_stop_if_owner(42, [&] {
        stale_cleanup_ran = true;
    }));
    CHECK_FALSE(stale_cleanup_ran);
    CHECK_FALSE(lifecycle.idle());

    bool owner_cleanup_ran = false;
    CHECK(lifecycle.complete_stop_if_owner(*owner, [&] {
        owner_cleanup_ran = true;
    }));
    CHECK(owner_cleanup_ran);
    CHECK(lifecycle.idle());

    CHECK(lifecycle.begin_start([] {
        return std::uint64_t{43};
    }) == 43);
}

TEST_CASE("Apple capture terminal state preserves queued error through stop") {
    portable::AppleCaptureTerminalState terminal;
    constexpr std::uint64_t first_generation = 41;
    constexpr std::uint64_t second_generation = 42;
    terminal.begin(first_generation);

    CHECK(terminal.preserve_if_current(
        first_generation, "ScreenCaptureKit stream failed"
    ));
    terminal.preserve({});  // Clean stop must not replace the queued error.
    terminal.invalidate(first_generation);
    CHECK(terminal.error() == "ScreenCaptureKit stream failed");

    terminal.begin(second_generation);
    CHECK_FALSE(terminal.preserve_if_current(
        first_generation, "stale prior-session failure"
    ));
    CHECK(terminal.error().empty());
    CHECK(terminal.preserve_if_current(
        second_generation, "current-session failure"
    ));
    CHECK(terminal.error() == "current-session failure");
}

TEST_CASE("Apple producer drain runs without the lifecycle lock") {
    std::mutex lifecycle_mutex;
    std::unique_lock lifecycle_lock(lifecycle_mutex);
    bool acquired_during_drain = false;

    portable::drain_apple_capture_producer_without_lifecycle_lock(
        lifecycle_lock,
        [&] {
            acquired_during_drain = lifecycle_mutex.try_lock();
            if (acquired_during_drain) lifecycle_mutex.unlock();
        }
    );

    CHECK(acquired_during_drain);
    CHECK(lifecycle_lock.owns_lock());
}

TEST_CASE("Apple capture queue identity is scoped to one session") {
    int first_session{};
    int second_session{};
    CHECK(portable::apple_capture_queue_matches_session(
        &first_session, &first_session
    ));
    CHECK_FALSE(portable::apple_capture_queue_matches_session(
        &first_session, &second_session
    ));
    CHECK_FALSE(portable::apple_capture_queue_matches_session(
        nullptr, &first_session
    ));
}

TEST_CASE("Apple capture format reanchor preserves mapped PTS") {
    portable::AppleCaptureClock clock;
    REQUIRE(clock.anchor_stream_time(
        {.value = 0, .timescale = 48000, .epoch = 3}, 5'000'000'000
    ));

    CHECK(clock.reanchor_stream_time(
        {.value = 480, .timescale = 48000, .epoch = 3}, 9'000'000'000
    ) == 5'010'000'000);
    CHECK(clock.timestamp_next_output(160) == 5'010'000'000);
    CHECK(clock.map_stream_time(
        {.value = 960, .timescale = 48000, .epoch = 3}
    ) == 5'020'000'000);

    clock.reset();
    REQUIRE(clock.anchor_stream_time(
        {.value = 0, .timescale = 48000, .epoch = 3}, 5'000'000'000
    ));
    CHECK(clock.reanchor_stream_time(
        {.value = 1440, .timescale = 48000, .epoch = 3}, 9'000'000'000
    ) == 5'030'000'000);
    CHECK(clock.reanchor_stream_time(
        {.value = 0, .timescale = 48000, .epoch = 4}, 9'000'000'000
    ) == 9'000'000'000);
}

TEST_CASE("Apple capture validation rejects invalid host and arithmetic bounds") {
    CHECK_FALSE(portable::checked_apple_host_time_ns(0).has_value());
    CHECK_FALSE(portable::checked_apple_host_time_ns(
        std::numeric_limits<std::uint64_t>::max()
    ).has_value());
    CHECK(portable::checked_apple_host_time_ns(123) == 123);

    portable::AppleCaptureClock clock;
    REQUIRE(clock.anchor_stream_time(
        {.value = 0, .timescale = 48000},
        std::numeric_limits<std::int64_t>::max() - 10
    ));
    CHECK_FALSE(clock.map_stream_time({.value = 1, .timescale = 48000}).has_value());
    CHECK_FALSE(clock.reanchor_stream_time(
        {.value = 1, .timescale = 0}, 1'000'000'000
    ).has_value());
}

TEST_CASE("Apple ScreenCaptureKit PTS mapping ignores callback delivery latency") {
    const portable::AppleStreamTime presentation_time{
        .value = 144'000,
        .timescale = 48'000,
        .epoch = 7,
    };
    const portable::AppleStreamTime converted_host_time{
        .value = 15'000'000'000,
        .timescale = 1'000'000'000,
    };

    const auto deliver_at = [&](std::int64_t simulated_callback_time_ns) {
        CHECK(simulated_callback_time_ns > converted_host_time.value);
        return portable::map_sckit_presentation_time_to_host_ns(
            presentation_time,
            portable::AppleSckitClockSource::synchronization_clock,
            converted_host_time
        );
    };

    const auto prompt_delivery = deliver_at(15'005'000'000);
    const auto delayed_delivery = deliver_at(15'750'000'000);
    REQUIRE(prompt_delivery.has_value());
    REQUIRE(delayed_delivery.has_value());
    CHECK(*prompt_delivery == 15'000'000'000);
    CHECK(*delayed_delivery == *prompt_delivery);
}

TEST_CASE("Apple ScreenCaptureKit host mapping fails closed and limits legacy fallback") {
    const portable::AppleStreamTime presentation_time{
        .value = 144'000,
        .timescale = 48'000,
    };
    const portable::AppleStreamTime converted_host_time{
        .value = 15'000'000'000,
        .timescale = 1'000'000'000,
    };

    CHECK(portable::map_sckit_presentation_time_to_host_ns(
        presentation_time,
        portable::AppleSckitClockSource::legacy_direct_host_clock
    ) == 3'000'000'000);
    CHECK_FALSE(portable::map_sckit_presentation_time_to_host_ns(
        presentation_time,
        portable::AppleSckitClockSource::synchronization_clock
    ).has_value());
    CHECK_FALSE(portable::map_sckit_presentation_time_to_host_ns(
        presentation_time,
        portable::AppleSckitClockSource::unavailable,
        converted_host_time
    ).has_value());
    CHECK_FALSE(portable::map_sckit_presentation_time_to_host_ns(
        {.value = 144'000, .timescale = 0},
        portable::AppleSckitClockSource::synchronization_clock,
        converted_host_time
    ).has_value());
    CHECK_FALSE(portable::map_sckit_presentation_time_to_host_ns(
        presentation_time,
        portable::AppleSckitClockSource::synchronization_clock,
        portable::AppleStreamTime{
            .value = 15'000'000'000,
            .timescale = 0,
        }
    ).has_value());
    CHECK_FALSE(portable::map_sckit_presentation_time_to_host_ns(
        presentation_time,
        portable::AppleSckitClockSource::synchronization_clock,
        portable::AppleStreamTime{
            .value = 0,
            .timescale = 1'000'000'000,
        }
    ).has_value());
    CHECK_FALSE(portable::map_sckit_presentation_time_to_host_ns(
        presentation_time,
        portable::AppleSckitClockSource::synchronization_clock,
        portable::AppleStreamTime{
            .value = -1,
            .timescale = 1'000'000'000,
        }
    ).has_value());
    CHECK_FALSE(portable::map_sckit_presentation_time_to_host_ns(
        {.value = 1, .timescale = 1, .epoch = 1},
        portable::AppleSckitClockSource::legacy_direct_host_clock
    ).has_value());
    CHECK_FALSE(portable::map_sckit_presentation_time_to_host_ns(
        presentation_time,
        portable::AppleSckitClockSource::synchronization_clock,
        portable::AppleStreamTime{
            .value = std::numeric_limits<std::int64_t>::max(),
            .timescale = 1,
        }
    ).has_value());
    CHECK_FALSE(portable::map_sckit_presentation_time_to_host_ns(
        presentation_time,
        portable::AppleSckitClockSource::synchronization_clock,
        portable::AppleStreamTime{
            .value = 15'000'000'000,
            .timescale = 1'000'000'000,
            .epoch = 1,
        }
    ).has_value());
}

TEST_CASE("Apple ScreenCaptureKit clock mapping stays scoped to its capture generation") {
    portable::AppleCaptureSessionGeneration generation;
    std::optional<std::int64_t> published_host_time;
    const auto first = generation.begin();
    REQUIRE(generation.run_if_current(first, [&] {
        published_host_time = portable::map_sckit_presentation_time_to_host_ns(
            {.value = 48'000, .timescale = 48'000},
            portable::AppleSckitClockSource::synchronization_clock,
            portable::AppleStreamTime{
                .value = 10'000'000'000,
                .timescale = 1'000'000'000,
            }
        );
    }));
    CHECK(published_host_time == 10'000'000'000);

    generation.invalidate();
    const auto second = generation.begin();
    REQUIRE(generation.run_if_current(second, [&] {
        published_host_time = portable::map_sckit_presentation_time_to_host_ns(
            {.value = 96'000, .timescale = 48'000},
            portable::AppleSckitClockSource::synchronization_clock,
            portable::AppleStreamTime{
                .value = 20'000'000'000,
                .timescale = 1'000'000'000,
            }
        );
    }));
    CHECK_FALSE(generation.run_if_current(first, [&] {
        published_host_time = portable::map_sckit_presentation_time_to_host_ns(
            {.value = 48'000, .timescale = 48'000},
            portable::AppleSckitClockSource::synchronization_clock,
            portable::AppleStreamTime{
                .value = 10'000'000'000,
                .timescale = 1'000'000'000,
            }
        );
    }));
    CHECK(published_host_time == 20'000'000'000);
}

TEST_CASE("Apple resampled timestamp tracker preserves rational normalizer delay") {
    portable::AppleResampledTimestampTracker tracker;
    constexpr std::int64_t start_ns = 7'000'000'000;
    REQUIRE(tracker.begin_segment(44'100));

    const auto first = tracker.record_callback(
        start_ns,
        start_ns + 3'106'576,
        137,
        34
    );
    REQUIRE(first.accepted);
    CHECK(first.first_sample_time_ns == start_ns);

    const auto second = tracker.record_callback(
        start_ns + 3'106'576,
        start_ns + 7'891'156,
        211,
        76
    );
    REQUIRE(second.accepted);
    CHECK(second.first_sample_time_ns == start_ns + 2'125'000);

    const auto third = tracker.record_callback(
        start_ns + 7'891'156,
        start_ns + 9'909'297,
        89,
        32
    );
    REQUIRE(third.accepted);
    CHECK(third.first_sample_time_ns == start_ns + 6'875'000);

    const auto tail = tracker.record_flush(17);
    REQUIRE(tail.accepted);
    CHECK(tail.first_sample_time_ns == start_ns + 8'875'000);
    const auto repeated_flush = tracker.record_flush(0);
    CHECK(repeated_flush.accepted);
    CHECK_FALSE(repeated_flush.first_sample_time_ns.has_value());
    CHECK_FALSE(tracker.record_callback(
        start_ns + 10'000'000,
        start_ns + 11'000'000,
        44,
        16
    ).accepted);
}

TEST_CASE("Apple resampled timestamp tracker validates arithmetic transactionally") {
    portable::AppleResampledTimestampTracker tracker;
    constexpr std::int64_t start_ns = 9'000'000'000;

    CHECK_FALSE(tracker.begin_segment(0));
    CHECK_FALSE(tracker.record_callback(start_ns, start_ns + 1, 1, 1).accepted);
    REQUIRE(tracker.begin_segment(16'000));
    CHECK_FALSE(tracker.record_callback(-1, start_ns, 1, 1).accepted);
    CHECK_FALSE(tracker.record_callback(start_ns, start_ns, 1, 1).accepted);

    const auto negative_pending = tracker.record_callback(
        start_ns, start_ns + 62'500, 1, 2
    );
    CHECK_FALSE(negative_pending.accepted);
    const auto valid_after_rejection = tracker.record_callback(
        start_ns, start_ns + 62'500, 1, 1
    );
    REQUIRE(valid_after_rejection.accepted);
    CHECK(valid_after_rejection.first_sample_time_ns == start_ns);

    const auto backward = tracker.record_callback(
        start_ns - 1, start_ns + 62'500, 1, 1
    );
    CHECK_FALSE(backward.accepted);
    const auto forward_after_rejection = tracker.record_callback(
        start_ns + 62'500, start_ns + 125'000, 1, 1
    );
    REQUIRE(forward_after_rejection.accepted);
    CHECK(forward_after_rejection.first_sample_time_ns == start_ns + 62'500);

    REQUIRE(tracker.begin_segment(16'000));
    const auto explicit_boundary = tracker.record_callback(
        1'000'000, 1'062'500, 1, 1
    );
    REQUIRE(explicit_boundary.accepted);
    CHECK(explicit_boundary.first_sample_time_ns == 1'000'000);

    REQUIRE(tracker.begin_segment(16'000));
    const auto maximum = std::numeric_limits<std::uint64_t>::max();
    REQUIRE(tracker.record_callback(
        start_ns, start_ns + 1, maximum, maximum
    ).accepted);
    CHECK_FALSE(tracker.record_callback(
        start_ns + 2, start_ns + 3, 1, 1
    ).accepted);

    portable::AppleResampledTimestampTracker duration_overflow;
    REQUIRE(duration_overflow.begin_segment(1));
    CHECK_FALSE(duration_overflow.record_callback(
        start_ns, start_ns + 1, maximum, 0
    ).accepted);
    CHECK(duration_overflow.record_callback(
        start_ns, start_ns + 1'000'000'000, 1, 16'000
    ).accepted);

    portable::AppleResampledTimestampTracker half_nanosecond;
    REQUIRE(half_nanosecond.begin_segment(128'000));
    REQUIRE(half_nanosecond.record_callback(
        start_ns, start_ns + 7'813, 1, 0
    ).accepted);
    const auto rounded_tail = half_nanosecond.record_flush(1);
    REQUIRE(rounded_tail.accepted);
    CHECK(rounded_tail.first_sample_time_ns == start_ns);
}

TEST_CASE("Apple resampled timestamp tracker rejects underflow and excess flush") {
    portable::AppleResampledTimestampTracker tracker;
    REQUIRE(tracker.begin_segment(48'000));

    const auto buffered = tracker.record_callback(
        1'000'000, 2'000'000, 48, 0
    );
    REQUIRE(buffered.accepted);
    CHECK_FALSE(buffered.first_sample_time_ns.has_value());

    CHECK_FALSE(tracker.record_callback(
        500'000, 1'500'000, 48, 16
    ).accepted);
    CHECK_FALSE(tracker.record_flush(17).accepted);
    const auto tail = tracker.record_flush(16);
    REQUIRE(tail.accepted);
    CHECK(tail.first_sample_time_ns == 1'000'000);

    portable::AppleResampledTimestampTracker missing_boundary;
    REQUIRE(missing_boundary.begin_segment(48'000));
    CHECK_FALSE(missing_boundary.record_flush(1).accepted);
    CHECK(missing_boundary.record_flush(0).accepted);
}

TEST_CASE("Apple resampled timestamp reset preserves old tail then anchors boundary") {
    portable::AppleResampledTimestampTracker tracker;
    REQUIRE(tracker.begin_segment(48'000));
    const auto old_packet = tracker.record_callback(
        10'000'000'000,
        11'000'000'000,
        48'000,
        15'984
    );
    REQUIRE(old_packet.accepted);
    CHECK(old_packet.first_sample_time_ns == 10'000'000'000);
    const auto old_tail = tracker.record_flush(16);
    REQUIRE(old_tail.accepted);
    CHECK(old_tail.first_sample_time_ns == 10'999'000'000);

    REQUIRE(tracker.begin_segment(48'000));
    const auto discontinuous_packet = tracker.record_callback(
        8'000'000'000,
        9'000'000'000,
        48'000,
        15'984
    );
    REQUIRE(discontinuous_packet.accepted);
    CHECK(discontinuous_packet.first_sample_time_ns == 8'000'000'000);
}

TEST_CASE("Apple resampled timestamp preparation catches short mapped reversal") {
    portable::AppleResampledTimestampTracker tracker;
    REQUIRE(tracker.begin_segment(48'000));
    const auto first = tracker.record_callback(
        10'000'000,
        10'500'000,
        24,
        8
    );
    REQUIRE(first.accepted);
    CHECK(first.first_sample_time_ns == 10'000'000);

    const auto backward = tracker.prepare_callback(
        9'600'000,
        10'100'000,
        24
    );
    CHECK_FALSE(backward.accepted);
    CHECK(backward.discontinuity);
    CHECK(tracker.expected_next_input_time_ns() == 10'500'000);

    REQUIRE(tracker.begin_segment(48'000));
    const auto prepared = tracker.prepare_callback(
        9'600'000,
        10'100'000,
        24
    );
    REQUIRE(prepared.accepted);
    CHECK_FALSE(prepared.discontinuity);
    CHECK(prepared.first_sample_time_ns == 9'600'000);
    const auto committed = tracker.commit_callback(prepared, 8);
    REQUIRE(committed.accepted);
    CHECK(committed.first_sample_time_ns == 9'600'000);

    const auto stale = tracker.prepare_callback(
        10'100'000,
        10'600'000,
        24
    );
    REQUIRE(stale.accepted);
    REQUIRE(tracker.begin_segment(48'000));
    CHECK_FALSE(tracker.commit_callback(stale, 8).accepted);

    REQUIRE(tracker.begin_segment(16'000));
    const auto impossible_output = tracker.prepare_callback(
        20'000'000,
        20'062'500,
        1
    );
    REQUIRE(impossible_output.accepted);
    CHECK_FALSE(tracker.commit_callback(impossible_output, 2).accepted);
    tracker.reset();
    CHECK_FALSE(tracker.record_flush(1).accepted);
}

TEST_CASE("Apple ScreenCaptureKit tracker carries empty output into the flush tail") {
    portable::StreamingAudioNormalizer microphone_normalizer(
        48'000, 1, portable::PcmSampleFormat::Float32, false
    );
    portable::StreamingAudioNormalizer system_normalizer(
        48'000, 1, portable::PcmSampleFormat::Float32, false
    );
    portable::AppleResampledTimestampTracker microphone_tracker;
    portable::AppleResampledTimestampTracker system_tracker;
    REQUIRE(microphone_tracker.begin_segment(48'000));
    REQUIRE(system_tracker.begin_segment(48'000));
    constexpr std::int64_t start_ns = 11'000'000'000;

    const std::vector<float> input(96, 0.25F);
    const auto microphone_preparation = microphone_tracker.prepare_callback(
        start_ns, start_ns + 2'000'000, input.size()
    );
    const auto system_preparation = system_tracker.prepare_callback(
        start_ns, start_ns + 2'000'000, input.size()
    );
    REQUIRE(microphone_preparation.accepted);
    REQUIRE(system_preparation.accepted);
    auto microphone_output = microphone_normalizer.push_interleaved_f32(input);
    auto system_output = system_normalizer.push_interleaved_f32(input);
    REQUIRE(microphone_output.empty());
    REQUIRE(system_output.empty());
    const auto microphone_push = microphone_tracker.commit_callback(
        microphone_preparation, microphone_output.size()
    );
    const auto system_push = system_tracker.commit_callback(
        system_preparation, system_output.size()
    );
    REQUIRE(microphone_push.accepted);
    REQUIRE(system_push.accepted);
    CHECK_FALSE(microphone_push.first_sample_time_ns.has_value());
    CHECK_FALSE(system_push.first_sample_time_ns.has_value());

    microphone_output = microphone_normalizer.flush();
    system_output = system_normalizer.flush();
    REQUIRE(microphone_output.size() == 32);
    REQUIRE(system_output.size() == 32);
    const auto microphone_flush =
        microphone_tracker.record_flush(microphone_output.size());
    const auto system_flush = system_tracker.record_flush(system_output.size());
    REQUIRE(microphone_flush.accepted);
    REQUIRE(system_flush.accepted);
    CHECK(microphone_flush.first_sample_time_ns == start_ns);
    CHECK(system_flush.first_sample_time_ns == start_ns);

    portable::ConferenceTimelineSynchronizer synchronizer;
    synchronizer.push_microphone(portable::CapturePacket{
        .samples = std::move(microphone_output),
        .first_sample_time_ns = microphone_flush.first_sample_time_ns,
        .sample_rate = 16'000,
        .native_timestamp = true,
    });
    synchronizer.push_system(portable::CapturePacket{
        .samples = std::move(system_output),
        .first_sample_time_ns = system_flush.first_sample_time_ns,
        .sample_rate = 16'000,
        .native_timestamp = true,
    });
    synchronizer.finish_microphone();
    synchronizer.finish_system();
    const auto frame = synchronizer.pop();
    REQUIRE(frame.has_value());
    CHECK(frame->microphone.size() == 32);
    CHECK(frame->system.size() == 32);
    CHECK_FALSE(synchronizer.pop().has_value());
    CHECK(synchronizer.stats().drained);
    CHECK(synchronizer.stats().microphone.gap_samples == 0);
    CHECK(synchronizer.stats().microphone.overlap_samples == 0);
    CHECK(microphone_normalizer.flush().empty());
    CHECK(system_normalizer.flush().empty());
    CHECK(microphone_tracker.record_flush(0).accepted);
    CHECK(system_tracker.record_flush(0).accepted);
}

TEST_CASE("Apple ScreenCaptureKit adapter exposes gradual drift to conference sync") {
    constexpr std::int64_t callback_count = 120;
    for (const std::int64_t drift_ppm : {200, -200}) {
        CAPTURE(drift_ppm);
        SimulatedAppleResampledCapture microphone(1'000'000'000);
        SimulatedAppleResampledCapture system(
            1'000'000'000 + drift_ppm * 1'000
        );
        portable::ConferenceTimelineSynchronizer synchronizer;
        std::size_t conference_samples{};

        for (std::int64_t callback = 0; callback < callback_count; ++callback) {
            if (auto packet = microphone.push(callback)) {
                synchronizer.push_microphone(std::move(*packet));
            }
            if (auto packet = system.push(callback)) {
                synchronizer.push_system(std::move(*packet));
            }
            drain_apple_timeline(synchronizer, conference_samples);
        }

        if (auto packet = microphone.flush()) {
            synchronizer.push_microphone(std::move(*packet));
        }
        if (auto packet = system.flush()) {
            synchronizer.push_system(std::move(*packet));
        }
        synchronizer.finish_microphone();
        synchronizer.finish_system();
        drain_apple_timeline(synchronizer, conference_samples);

        REQUIRE(microphone.push_sizes.size() == callback_count);
        REQUIRE(system.push_sizes.size() == callback_count);
        CHECK(microphone.push_sizes.front() == 15'984);
        CHECK(system.push_sizes.front() == 15'984);
        for (std::size_t index = 1; index < microphone.push_sizes.size(); ++index) {
            CHECK(microphone.push_sizes[index] == 16'000);
            CHECK(system.push_sizes[index] == 16'000);
        }
        CHECK(microphone.flush_size == 16);
        CHECK(system.flush_size == 16);
        CHECK(microphone.emitted_samples == 1'920'000);
        CHECK(system.emitted_samples == 1'920'000);
        REQUIRE(microphone.packet_times.size() == callback_count);
        REQUIRE(system.packet_times.size() == callback_count);
        CHECK(microphone.packet_times.front() ==
              SimulatedAppleResampledCapture::start_ns);
        CHECK(system.packet_times.front() ==
              SimulatedAppleResampledCapture::start_ns);
        CHECK(microphone.packet_times[1] ==
              SimulatedAppleResampledCapture::start_ns +
                  microphone.step_ns - 1'000'000);
        CHECK(system.packet_times[1] ==
              SimulatedAppleResampledCapture::start_ns +
                  system.step_ns - 1'000'000);
        CHECK(std::is_sorted(
            microphone.packet_times.begin(), microphone.packet_times.end()
        ));
        CHECK(std::is_sorted(
            system.packet_times.begin(), system.packet_times.end()
        ));
        CHECK(microphone.flush_time ==
              SimulatedAppleResampledCapture::start_ns +
                  callback_count * microphone.step_ns - 1'000'000);
        CHECK(system.flush_time ==
              SimulatedAppleResampledCapture::start_ns +
                  callback_count * system.step_ns - 1'000'000);

        const auto stats = synchronizer.stats();
        CHECK(stats.initialized);
        CHECK(stats.drained);
        CHECK(stats.system.correction_samples ==
              (drift_ppm > 0 ? 382 : -382));
        CHECK(stats.system.timeline_error_samples ==
              (drift_ppm > 0 ? 2 : -2));
        CHECK(stats.system.gap_samples == 0);
        CHECK(stats.system.overlap_samples == 0);
        CHECK(std::abs(
            stats.system.estimated_drift_ppm -
            static_cast<double>(drift_ppm)
        ) <= 0.01);
        CHECK(std::abs(stats.system.timeline_error_samples) < 160);
        CHECK(stats.microphone.correction_samples == 0);
        CHECK(stats.microphone.timeline_error_samples == 0);
        CHECK(stats.microphone.gap_samples == 0);
        CHECK(stats.microphone.overlap_samples == 0);
        CHECK(stats.microphone.estimated_drift_ppm == doctest::Approx(0.0));
        CHECK(conference_samples ==
              (drift_ppm > 0 ? 1'920'382 : 1'920'000));
    }
}

TEST_CASE("Apple capture teardown disposes a partially initialized native unit") {
    const auto allocated_only = portable::apple_capture_teardown_plan(
        true, false, false
    );
    CHECK_FALSE(allocated_only.stop);
    CHECK_FALSE(allocated_only.uninitialize);
    CHECK(allocated_only.dispose);

    const auto initialized = portable::apple_capture_teardown_plan(
        true, true, false
    );
    CHECK_FALSE(initialized.stop);
    CHECK(initialized.uninitialize);
    CHECK(initialized.dispose);

    const auto running = portable::apple_capture_teardown_plan(
        true, true, true
    );
    CHECK(running.stop);
    CHECK(running.uninitialize);
    CHECK(running.dispose);

    const auto absent = portable::apple_capture_teardown_plan(
        false, true, true
    );
    CHECK_FALSE(absent.stop);
    CHECK_FALSE(absent.uninitialize);
    CHECK_FALSE(absent.dispose);
}

TEST_CASE("Apple capture packet queue publishes tail before Finished") {
    portable::AppleCapturePacketQueue queue(320);
    const auto enqueued = queue.enqueue_native(
        std::vector<std::int16_t>(160, 7), 1'000'000'000
    );
    REQUIRE(enqueued.accepted);
    CHECK(enqueued.dropped_samples == 0);
    queue.publish_finished();

    REQUIRE(queue.has_packets());
    auto tail = queue.pop();
    REQUIRE(tail.has_value());
    CHECK(tail->samples.size() == 160);
    CHECK(tail->first_sample_time_ns == 1'000'000'000);
    CHECK(tail->sample_rate == 16000);
    CHECK(tail->native_timestamp);
    CHECK(queue.finished());
    CHECK_FALSE(queue.has_packets());

    CHECK_FALSE(queue.enqueue_native({1}, 2'000'000'000).accepted);
    queue.reset();
    CHECK_FALSE(queue.finished());
    CHECK_FALSE(queue.has_packets());
    CHECK(queue.enqueue_native({2}, 3'000'000'000).accepted);

    queue.reset();
    REQUIRE(queue.enqueue_native(
        std::vector<std::int16_t>(200, 1), 4'000'000'000
    ).accepted);
    const auto replacement = queue.enqueue_native(
        std::vector<std::int16_t>(200, 2), 4'020'000'000
    );
    CHECK(replacement.accepted);
    CHECK(replacement.dropped_samples == 200);
    auto retained = queue.pop();
    REQUIRE(retained.has_value());
    CHECK(retained->samples.front() == 2);

    const auto oversized = queue.enqueue_native(
        std::vector<std::int16_t>(321, 3), 5'000'000'000
    );
    CHECK_FALSE(oversized.accepted);
    CHECK(oversized.dropped_samples == 321);
    CHECK_FALSE(queue.enqueue_native({4}, -1).accepted);
}

TEST_CASE("Apple capture error terminal retains the normalizer tail") {
    portable::NativeCaptureNormalizer normalizer(48000, 1);
    const std::vector<std::int16_t> native_samples(480, 7);
    (void)normalizer.push(native_samples);
    auto tail = normalizer.flush();
    REQUIRE_FALSE(tail.empty());
    const auto tail_size = tail.size();

    portable::AppleCaptureClock clock;
    REQUIRE(clock.anchor_host_time(1'000'000'000));
    portable::AppleCapturePacketQueue queue(320);
    const auto result = portable::finish_apple_capture_queue(
        queue, clock, std::move(tail)
    );

    CHECK(result.accepted);
    CHECK(result.dropped_samples == 0);
    CHECK(queue.finished());
    auto retained_tail = queue.pop();
    REQUIRE(retained_tail.has_value());
    CHECK(retained_tail->samples.size() == tail_size);
    CHECK(retained_tail->first_sample_time_ns == 1'000'000'000);
    CHECK_FALSE(queue.has_packets());

    portable::AppleCaptureClock unanchored_clock;
    portable::AppleCapturePacketQueue fail_closed_queue(320);
    CHECK_FALSE(portable::finish_apple_capture_queue(
        fail_closed_queue, unanchored_clock, {1}
    ).accepted);
    CHECK(fail_closed_queue.finished());
    CHECK_FALSE(fail_closed_queue.has_packets());
}

#ifdef __APPLE__
TEST_CASE("ScreenCaptureKit float layouts retain detected geometry") {
    AudioStreamBasicDescription interleaved{};
    interleaved.mSampleRate = 48000;
    interleaved.mFormatID = kAudioFormatLinearPCM;
    interleaved.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked;
    interleaved.mBitsPerChannel = 32;
    interleaved.mChannelsPerFrame = 2;
    auto format = portable::validate_screen_capture_format(interleaved);
    CHECK(format.sample_rate == 48000);
    CHECK(format.channels == 2);
    CHECK_FALSE(format.planar);

    interleaved.mFormatFlags |= kAudioFormatFlagIsNonInterleaved;
    format = portable::validate_screen_capture_format(interleaved);
    CHECK(format.planar);
}

TEST_CASE("ScreenCaptureKit rejects unsupported PCM descriptions") {
    AudioStreamBasicDescription invalid{};
    invalid.mSampleRate = 48000;
    invalid.mFormatID = kAudioFormatMPEG4AAC;
    invalid.mChannelsPerFrame = 2;
    CHECK_THROWS_AS(
        portable::validate_screen_capture_format(invalid), std::runtime_error
    );
}
#endif
