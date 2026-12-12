#pragma once

#include <cstddef>
#include <cstdint>
#include <deque>
#include <mutex>
#include <optional>
#include <string>
#include <utility>
#include <vector>

#include "funasr_portable/capture.hpp"

namespace portable {

struct AppleStreamTime {
    std::int64_t value{};
    std::int32_t timescale{};
    std::int64_t epoch{};
};

enum class AppleSckitClockSource {
    synchronization_clock,
    legacy_direct_host_clock,
    unavailable,
};

std::optional<std::int64_t> map_sckit_presentation_time_to_host_ns(
    AppleStreamTime presentation_time,
    AppleSckitClockSource clock_source,
    std::optional<AppleStreamTime> synchronized_host_time = std::nullopt
) noexcept;

std::optional<std::int64_t> checked_apple_host_time_ns(
    std::uint64_t host_time_ns
) noexcept;

struct AppleCaptureTeardownPlan {
    bool stop{};
    bool uninitialize{};
    bool dispose{};
};

constexpr AppleCaptureTeardownPlan apple_capture_teardown_plan(
    bool resource_allocated,
    bool resource_initialized,
    bool resource_started
) noexcept {
    if (!resource_allocated) return {};
    return {
        .stop = resource_started,
        .uninitialize = resource_initialized,
        .dispose = true,
    };
}

bool apple_capture_queue_matches_session(
    const void* current_queue_value,
    const void* session_value
) noexcept;

struct AppleCaptureEnqueueResult {
    bool accepted{};
    std::size_t dropped_samples{};
};

class AppleCapturePacketQueue {
public:
    explicit AppleCapturePacketQueue(std::size_t capacity_samples);

    AppleCaptureEnqueueResult enqueue_native(
        std::vector<std::int16_t> samples,
        std::int64_t first_sample_time_ns
    );
    std::optional<CapturePacket> pop();
    void reset() noexcept;
    void publish_finished() noexcept;
    bool finished() const noexcept;
    bool has_packets() const noexcept;

private:
    std::size_t capacity_samples_{};
    std::size_t queued_samples_{};
    std::deque<CapturePacket> packets_;
    bool finished_{};
};

class AppleCaptureSessionGeneration {
public:
    std::uint64_t begin() noexcept;
    void invalidate() noexcept;
    bool is_current(std::uint64_t token) const noexcept;
    template <typename Callback>
    bool run_if_current(std::uint64_t token, Callback&& callback) {
        std::lock_guard lock(mutex_);
        if (token == 0 || generation_ != token) return false;
        std::forward<Callback>(callback)();
        return true;
    }

private:
    mutable std::mutex mutex_;
    std::uint64_t generation_{};
};

class AppleCaptureLifecycleState {
public:
    template <typename BeginGeneration>
    std::optional<std::uint64_t> begin_start(
        BeginGeneration&& begin_generation
    ) {
        if (!idle()) return std::nullopt;
        const auto generation = static_cast<std::uint64_t>(
            std::forward<BeginGeneration>(begin_generation)()
        );
        if (generation == 0) return std::nullopt;
        active_generation_ = generation;
        return generation;
    }

    std::optional<std::uint64_t> claim_stop() noexcept {
        if (active_generation_ == 0 || stopping_generation_ != 0) {
            return std::nullopt;
        }
        stopping_generation_ = active_generation_;
        return stopping_generation_;
    }

    template <typename Cleanup>
    bool complete_stop_if_owner(
        std::uint64_t generation,
        Cleanup&& cleanup
    ) {
        if (generation == 0 ||
            active_generation_ != generation ||
            stopping_generation_ != generation) {
            return false;
        }
        std::forward<Cleanup>(cleanup)();
        active_generation_ = 0;
        stopping_generation_ = 0;
        return true;
    }

    bool idle() const noexcept {
        return active_generation_ == 0 && stopping_generation_ == 0;
    }

private:
    std::uint64_t active_generation_{};
    std::uint64_t stopping_generation_{};
};

class AppleCaptureTerminalState {
public:
    void begin(std::uint64_t generation);
    bool preserve_if_current(
        std::uint64_t generation,
        std::string error
    );
    void preserve(std::string error);
    void invalidate(std::uint64_t generation) noexcept;
    std::string error() const;

private:
    mutable std::mutex mutex_;
    std::uint64_t generation_{};
    std::string error_;
};

template <typename DrainProducer>
void drain_apple_capture_producer_without_lifecycle_lock(
    std::unique_lock<std::mutex>& lifecycle_lock,
    DrainProducer&& drain_producer
) {
    lifecycle_lock.unlock();
    try {
        std::forward<DrainProducer>(drain_producer)();
    } catch (...) {
        lifecycle_lock.lock();
        throw;
    }
    lifecycle_lock.lock();
}

struct AppleCaptureTimestampUpdate {
    bool accepted{};
    std::optional<std::int64_t> first_sample_time_ns;
};

class AppleResampledTimestampTracker;

struct AppleCaptureTimestampPreparation {
    bool accepted{};
    bool discontinuity{};
    std::optional<std::int64_t> first_sample_time_ns;

private:
    friend class AppleResampledTimestampTracker;
    const AppleResampledTimestampTracker* owner_{};
    std::uint64_t revision_{};
    std::uint64_t input_frames_before_{};
    std::uint64_t emitted_samples_before_{};
    std::uint64_t input_frames_{};
    std::int64_t mapped_end_host_ns_{};
    std::int64_t prepared_first_sample_time_ns_{};
};

// Tracks the exact duration buffered by a native-rate resampler. Each output
// packet is tied to the latest mapped input observation instead of extrapolated
// forever from the segment's first timestamp.
class AppleResampledTimestampTracker {
public:
    bool begin_segment(int input_sample_rate) noexcept;
    AppleCaptureTimestampPreparation prepare_callback(
        std::int64_t mapped_start_host_ns,
        std::int64_t mapped_end_host_ns,
        std::uint64_t input_frames
    ) const noexcept;
    AppleCaptureTimestampUpdate commit_callback(
        const AppleCaptureTimestampPreparation& preparation,
        std::uint64_t normalized_output_samples
    ) noexcept;
    AppleCaptureTimestampUpdate record_callback(
        std::int64_t mapped_start_host_ns,
        std::int64_t mapped_end_host_ns,
        std::uint64_t input_frames,
        std::uint64_t normalized_output_samples
    ) noexcept;
    AppleCaptureTimestampUpdate record_flush(
        std::uint64_t normalized_tail_samples
    ) noexcept;
    std::optional<std::int64_t> expected_next_input_time_ns() const noexcept;
    void reset() noexcept;
    bool active() const noexcept;

private:
    int input_sample_rate_{};
    std::uint64_t input_frames_{};
    std::uint64_t emitted_samples_{};
    std::optional<std::int64_t> mapped_input_end_ns_;
    std::optional<std::int64_t> last_packet_time_ns_;
    std::uint64_t revision_{};
    bool active_{};
    bool flushed_{};
};

class AppleCaptureClock {
public:
    bool anchor_stream_time(
        AppleStreamTime stream_time,
        std::int64_t host_time_ns
    ) noexcept;
    bool anchor_host_time(std::int64_t host_time_ns) noexcept;
    std::optional<std::int64_t> map_stream_time(
        AppleStreamTime stream_time
    ) const noexcept;
    std::optional<std::int64_t> reanchor_stream_time(
        AppleStreamTime stream_time,
        std::int64_t fallback_host_time_ns
    ) noexcept;
    std::optional<std::int64_t> timestamp_next_output(
        std::size_t sample_count
    ) noexcept;
    void reset() noexcept;
    bool anchored() const noexcept;

private:
    std::optional<AppleStreamTime> stream_anchor_;
    std::optional<std::int64_t> host_anchor_ns_;
    std::uint64_t emitted_samples_{};
};

AppleCaptureEnqueueResult finish_apple_capture_queue(
    AppleCapturePacketQueue& queue,
    AppleCaptureClock& clock,
    std::vector<std::int16_t> tail
);

}  // namespace portable
