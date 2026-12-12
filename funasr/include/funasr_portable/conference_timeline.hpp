#pragma once

#include <cstddef>
#include <cstdint>
#include <deque>
#include <optional>
#include <vector>

#include "funasr_portable/capture.hpp"

namespace portable {

class ConferenceTimelineSynchronizer {
public:
    void push_microphone(CapturePacket packet);
    void push_system(CapturePacket packet);
    void finish_microphone();
    void finish_system();
    std::optional<ConferenceAudioFrame> pop();
    ConferenceSynchronizationStats stats() const;

private:
    struct BufferedSegment {
        std::vector<std::int16_t> samples;
        std::size_t offset{};
        std::int64_t silence_samples{};
    };

    struct Source {
        std::deque<CapturePacket> pending_packets;
        std::deque<BufferedSegment> segments;
        std::optional<std::int64_t> first_native_time_ns;
        std::optional<std::int64_t> drift_reference_time_ns;
        std::int64_t drift_reference_sample_count{};
        std::int64_t native_sample_count{};
        std::int64_t next_sample{};
        std::int64_t queued_sample_count{};
        std::size_t pending_sample_count{};
        bool has_data{};
        bool started{};
        bool finished{};
    };

    void finish(Source& source);
    void initialize_if_ready();
    static void append_silence(Source& source, std::int64_t count);
    static void append_samples(
        Source& source,
        std::vector<std::int16_t> samples
    );
    static std::vector<std::int16_t> take_samples(
        Source& source,
        std::size_t count
    );
    void append_packet(
        Source& source,
        ConferenceSourceSynchronizationStats& source_stats,
        CapturePacket packet
    );
    static void observe_native_timestamp(
        Source& source,
        ConferenceSourceSynchronizationStats& source_stats,
        std::int64_t time_ns,
        bool discontinuity
    );
    static std::int64_t time_to_sample(
        std::int64_t time_ns,
        std::int64_t origin_ns
    );

    Source microphone_;
    Source system_;
    ConferenceSynchronizationStats stats_;
    std::int64_t origin_ns_{};
    std::int64_t output_cursor_{};
    bool initialized_{};
};

}  // namespace portable
