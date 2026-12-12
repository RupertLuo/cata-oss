#include "funasr_portable/apple_capture_clock.hpp"

#include <limits>

namespace portable {
namespace {

constexpr std::uint64_t nanoseconds_per_second = 1'000'000'000;
constexpr std::uint64_t normalized_sample_rate = 16'000;

std::optional<std::int64_t> checked_add(
    std::int64_t left,
    std::int64_t right
) noexcept {
    constexpr auto minimum = std::numeric_limits<std::int64_t>::min();
    constexpr auto maximum = std::numeric_limits<std::int64_t>::max();
    if ((right > 0 && left > maximum - right) ||
        (right < 0 && left < minimum - right)) {
        return std::nullopt;
    }
    return left + right;
}

std::optional<std::int64_t> checked_subtract(
    std::int64_t left,
    std::int64_t right
) noexcept {
    constexpr auto minimum = std::numeric_limits<std::int64_t>::min();
    constexpr auto maximum = std::numeric_limits<std::int64_t>::max();
    if ((right > 0 && left < minimum + right) ||
        (right < 0 && left > maximum + right)) {
        return std::nullopt;
    }
    return left - right;
}

std::optional<std::int64_t> checked_seconds_to_nanoseconds(
    std::int64_t seconds
) noexcept {
    constexpr auto nanos = static_cast<std::int64_t>(nanoseconds_per_second);
    constexpr auto minimum = std::numeric_limits<std::int64_t>::min();
    constexpr auto maximum = std::numeric_limits<std::int64_t>::max();
    if (seconds > maximum / nanos || seconds < minimum / nanos) {
        return std::nullopt;
    }
    return seconds * nanos;
}

struct FloorParts {
    std::int64_t seconds{};
    std::uint64_t remainder{};
};

FloorParts split_floor(std::int64_t value, std::int32_t timescale) noexcept {
    auto seconds = value / timescale;
    auto remainder = value % timescale;
    if (remainder < 0) {
        --seconds;
        remainder += timescale;
    }
    return {
        seconds,
        static_cast<std::uint64_t>(remainder),
    };
}

struct UnsignedDivision {
    std::uint64_t quotient{};
    std::uint64_t remainder{};
};

UnsignedDivision multiply_divide_floor(
    std::uint64_t numerator,
    std::uint64_t multiplier,
    std::uint64_t denominator
) noexcept {
    UnsignedDivision result;
    for (int bit = 63; bit >= 0; --bit) {
        const auto next = result.remainder * 2 +
            (((numerator >> bit) & 1U) != 0 ? multiplier : 0U);
        result.quotient = result.quotient * 2 + next / denominator;
        result.remainder = next % denominator;
    }
    return result;
}

std::optional<std::int64_t> rounded_fraction_nanoseconds(
    std::int64_t numerator,
    std::uint64_t denominator
) noexcept {
    if (numerator == 0) return 0;

    const bool negative = numerator < 0;
    const auto magnitude = static_cast<std::uint64_t>(
        negative ? -numerator : numerator
    );
    auto division = multiply_divide_floor(
        magnitude, nanoseconds_per_second, denominator
    );
    if (division.remainder >= denominator - division.remainder) {
        ++division.quotient;
    }
    if (division.quotient > static_cast<std::uint64_t>(
            std::numeric_limits<std::int64_t>::max())) {
        return std::nullopt;
    }
    const auto rounded = static_cast<std::int64_t>(division.quotient);
    return negative ? -rounded : rounded;
}

std::optional<std::int64_t> stream_offset_nanoseconds(
    AppleStreamTime stream_time,
    AppleStreamTime anchor
) noexcept {
    if (stream_time.timescale <= 0 || anchor.timescale <= 0) {
        return std::nullopt;
    }

    const auto current = split_floor(stream_time.value, stream_time.timescale);
    const auto origin = split_floor(anchor.value, anchor.timescale);
    const auto whole_seconds = checked_subtract(current.seconds, origin.seconds);
    if (!whole_seconds) return std::nullopt;
    const auto whole_nanoseconds = checked_seconds_to_nanoseconds(*whole_seconds);
    if (!whole_nanoseconds) return std::nullopt;

    const auto current_scale = static_cast<std::uint64_t>(stream_time.timescale);
    const auto anchor_scale = static_cast<std::uint64_t>(anchor.timescale);
    const auto denominator = current_scale * anchor_scale;
    const auto current_numerator = current.remainder * anchor_scale;
    const auto origin_numerator = origin.remainder * current_scale;
    const auto fraction_numerator = static_cast<std::int64_t>(current_numerator) -
        static_cast<std::int64_t>(origin_numerator);
    const auto fraction_nanoseconds = rounded_fraction_nanoseconds(
        fraction_numerator, denominator
    );
    if (!fraction_nanoseconds) return std::nullopt;
    return checked_add(*whole_nanoseconds, *fraction_nanoseconds);
}

std::optional<std::int64_t> normalized_sample_offset_nanoseconds(
    std::uint64_t sample_count
) noexcept {
    const auto whole_seconds = sample_count / normalized_sample_rate;
    if (whole_seconds > static_cast<std::uint64_t>(
            std::numeric_limits<std::int64_t>::max() /
            static_cast<std::int64_t>(nanoseconds_per_second))) {
        return std::nullopt;
    }
    const auto whole_nanoseconds = static_cast<std::int64_t>(
        whole_seconds * nanoseconds_per_second
    );
    const auto remainder = sample_count % normalized_sample_rate;
    const auto fraction = multiply_divide_floor(
        remainder, nanoseconds_per_second, normalized_sample_rate
    );
    return checked_add(whole_nanoseconds, static_cast<std::int64_t>(fraction.quotient));
}

struct NonnegativeDuration {
    std::uint64_t whole_seconds{};
    std::uint64_t fraction_numerator{};
    std::uint64_t fraction_denominator{1};
};

std::optional<NonnegativeDuration> resampler_pending_duration(
    std::uint64_t input_frames,
    std::uint64_t emitted_samples,
    std::uint64_t input_sample_rate
) noexcept {
    if (input_sample_rate == 0) return std::nullopt;

    const auto input_whole = input_frames / input_sample_rate;
    const auto input_remainder = input_frames % input_sample_rate;
    const auto output_whole = emitted_samples / normalized_sample_rate;
    const auto output_remainder = emitted_samples % normalized_sample_rate;
    if (input_whole < output_whole) return std::nullopt;

    auto whole = input_whole - output_whole;
    const auto denominator = input_sample_rate * normalized_sample_rate;
    const auto input_fraction = input_remainder * normalized_sample_rate;
    const auto output_fraction = output_remainder * input_sample_rate;
    std::uint64_t fraction{};
    if (input_fraction >= output_fraction) {
        fraction = input_fraction - output_fraction;
    } else {
        if (whole == 0) return std::nullopt;
        --whole;
        fraction = denominator - (output_fraction - input_fraction);
    }
    return NonnegativeDuration{
        .whole_seconds = whole,
        .fraction_numerator = fraction,
        .fraction_denominator = denominator,
    };
}

std::optional<std::int64_t> duration_nanoseconds(
    NonnegativeDuration duration
) noexcept {
    constexpr auto maximum = static_cast<std::uint64_t>(
        std::numeric_limits<std::int64_t>::max()
    );
    if (duration.whole_seconds > maximum / nanoseconds_per_second) {
        return std::nullopt;
    }

    auto nanoseconds = duration.whole_seconds * nanoseconds_per_second;
    const auto fraction = multiply_divide_floor(
        duration.fraction_numerator,
        nanoseconds_per_second,
        duration.fraction_denominator
    );
    auto rounded_fraction = fraction.quotient;
    // Round the exact pending duration to the nearest nanosecond. A half-way
    // value rounds away from zero; the duration is always nonnegative here.
    if (fraction.remainder >=
        duration.fraction_denominator - fraction.remainder) {
        ++rounded_fraction;
    }
    if (rounded_fraction > maximum - nanoseconds) return std::nullopt;
    nanoseconds += rounded_fraction;
    return static_cast<std::int64_t>(nanoseconds);
}

std::optional<std::uint64_t> pending_output_sample_ceiling(
    std::uint64_t input_frames,
    std::uint64_t emitted_samples,
    std::uint64_t input_sample_rate
) noexcept {
    if (input_sample_rate == 0) return std::nullopt;
    const auto whole_input_seconds = input_frames / input_sample_rate;
    if (whole_input_seconds >
        std::numeric_limits<std::uint64_t>::max() / normalized_sample_rate) {
        return std::nullopt;
    }
    auto maximum_output = whole_input_seconds * normalized_sample_rate;
    const auto remainder_product =
        (input_frames % input_sample_rate) * normalized_sample_rate;
    const auto fractional_output = remainder_product / input_sample_rate +
        (remainder_product % input_sample_rate != 0 ? 1U : 0U);
    if (fractional_output >
        std::numeric_limits<std::uint64_t>::max() - maximum_output) {
        return std::nullopt;
    }
    maximum_output += fractional_output;
    if (emitted_samples > maximum_output) return std::nullopt;
    return maximum_output - emitted_samples;
}

void advance_revision(std::uint64_t& revision) noexcept {
    if (++revision == 0) ++revision;
}

std::optional<std::int64_t> absolute_stream_time_nanoseconds(
    AppleStreamTime stream_time
) noexcept {
    if (stream_time.timescale <= 0 || stream_time.epoch != 0) {
        return std::nullopt;
    }
    const auto parts = split_floor(stream_time.value, stream_time.timescale);
    const auto whole_nanoseconds = checked_seconds_to_nanoseconds(parts.seconds);
    if (!whole_nanoseconds) return std::nullopt;
    const auto fraction_nanoseconds = rounded_fraction_nanoseconds(
        static_cast<std::int64_t>(parts.remainder),
        static_cast<std::uint64_t>(stream_time.timescale)
    );
    if (!fraction_nanoseconds) return std::nullopt;
    const auto result = checked_add(*whole_nanoseconds, *fraction_nanoseconds);
    if (!result || *result <= 0) return std::nullopt;
    return result;
}

}  // namespace

std::optional<std::int64_t> map_sckit_presentation_time_to_host_ns(
    AppleStreamTime presentation_time,
    AppleSckitClockSource clock_source,
    std::optional<AppleStreamTime> synchronized_host_time
) noexcept {
    if (presentation_time.timescale <= 0) return std::nullopt;
    switch (clock_source) {
        case AppleSckitClockSource::synchronization_clock:
            if (!synchronized_host_time) return std::nullopt;
            return absolute_stream_time_nanoseconds(*synchronized_host_time);
        case AppleSckitClockSource::legacy_direct_host_clock:
            return absolute_stream_time_nanoseconds(presentation_time);
        case AppleSckitClockSource::unavailable:
            return std::nullopt;
    }
    return std::nullopt;
}

std::optional<std::int64_t> checked_apple_host_time_ns(
    std::uint64_t host_time_ns
) noexcept {
    if (host_time_ns == 0 || host_time_ns > static_cast<std::uint64_t>(
            std::numeric_limits<std::int64_t>::max())) {
        return std::nullopt;
    }
    return static_cast<std::int64_t>(host_time_ns);
}

bool apple_capture_queue_matches_session(
    const void* current_queue_value,
    const void* session_value
) noexcept {
    return session_value != nullptr && current_queue_value == session_value;
}

AppleCapturePacketQueue::AppleCapturePacketQueue(std::size_t capacity_samples)
    : capacity_samples_(capacity_samples) {}

AppleCaptureEnqueueResult AppleCapturePacketQueue::enqueue_native(
    std::vector<std::int16_t> samples,
    std::int64_t first_sample_time_ns
) {
    AppleCaptureEnqueueResult result;
    if (finished_ || first_sample_time_ns < 0) return result;
    if (samples.empty()) {
        result.accepted = true;
        return result;
    }

    while (!packets_.empty() && samples.size() > capacity_samples_ - queued_samples_) {
        const auto removed = packets_.front().samples.size();
        queued_samples_ -= removed;
        result.dropped_samples += removed;
        packets_.pop_front();
    }
    if (samples.size() > capacity_samples_) {
        result.dropped_samples += samples.size();
        return result;
    }

    queued_samples_ += samples.size();
    packets_.push_back(CapturePacket{
        .samples = std::move(samples),
        .first_sample_time_ns = first_sample_time_ns,
        .sample_rate = 16000,
        .native_timestamp = true,
    });
    result.accepted = true;
    return result;
}

std::optional<CapturePacket> AppleCapturePacketQueue::pop() {
    if (packets_.empty()) return std::nullopt;
    auto packet = std::move(packets_.front());
    queued_samples_ -= packet.samples.size();
    packets_.pop_front();
    return packet;
}

void AppleCapturePacketQueue::reset() noexcept {
    packets_.clear();
    queued_samples_ = 0;
    finished_ = false;
}

void AppleCapturePacketQueue::publish_finished() noexcept {
    finished_ = true;
}

bool AppleCapturePacketQueue::finished() const noexcept {
    return finished_;
}

bool AppleCapturePacketQueue::has_packets() const noexcept {
    return !packets_.empty();
}

std::uint64_t AppleCaptureSessionGeneration::begin() noexcept {
    std::lock_guard lock(mutex_);
    if (++generation_ == 0) ++generation_;
    return generation_;
}

void AppleCaptureSessionGeneration::invalidate() noexcept {
    std::lock_guard lock(mutex_);
    ++generation_;
}

bool AppleCaptureSessionGeneration::is_current(std::uint64_t token) const noexcept {
    std::lock_guard lock(mutex_);
    return token != 0 && generation_ == token;
}

void AppleCaptureTerminalState::begin(std::uint64_t generation) {
    std::lock_guard lock(mutex_);
    generation_ = generation;
    error_.clear();
}

bool AppleCaptureTerminalState::preserve_if_current(
    std::uint64_t generation,
    std::string error
) {
    std::lock_guard lock(mutex_);
    if (generation == 0 || generation_ != generation) return false;
    if (error_.empty() && !error.empty()) error_ = std::move(error);
    return true;
}

void AppleCaptureTerminalState::preserve(std::string error) {
    std::lock_guard lock(mutex_);
    if (error_.empty() && !error.empty()) error_ = std::move(error);
}

void AppleCaptureTerminalState::invalidate(std::uint64_t generation) noexcept {
    std::lock_guard lock(mutex_);
    if (generation_ == generation) generation_ = 0;
}

std::string AppleCaptureTerminalState::error() const {
    std::lock_guard lock(mutex_);
    return error_;
}

bool AppleResampledTimestampTracker::begin_segment(
    int input_sample_rate
) noexcept {
    reset();
    if (input_sample_rate <= 0) return false;
    input_sample_rate_ = input_sample_rate;
    active_ = true;
    return true;
}

AppleCaptureTimestampUpdate AppleResampledTimestampTracker::record_callback(
    std::int64_t mapped_start_host_ns,
    std::int64_t mapped_end_host_ns,
    std::uint64_t input_frames,
    std::uint64_t normalized_output_samples
) noexcept {
    const auto preparation = prepare_callback(
        mapped_start_host_ns, mapped_end_host_ns, input_frames
    );
    return commit_callback(preparation, normalized_output_samples);
}

AppleCaptureTimestampPreparation
AppleResampledTimestampTracker::prepare_callback(
    std::int64_t mapped_start_host_ns,
    std::int64_t mapped_end_host_ns,
    std::uint64_t input_frames
) const noexcept {
    AppleCaptureTimestampPreparation result;
    if (!active_ || flushed_ || input_frames == 0 ||
        mapped_start_host_ns <= 0 ||
        mapped_end_host_ns <= mapped_start_host_ns ||
        input_frames > std::numeric_limits<std::uint64_t>::max() - input_frames_) {
        return result;
    }

    const auto pending_before = resampler_pending_duration(
        input_frames_,
        emitted_samples_,
        static_cast<std::uint64_t>(input_sample_rate_)
    );
    if (!pending_before) return result;
    const auto pending_before_ns = duration_nanoseconds(*pending_before);
    if (!pending_before_ns) return result;

    const auto timestamp = checked_subtract(
        mapped_start_host_ns, *pending_before_ns
    );
    if (!timestamp || *timestamp <= 0) return result;
    if (last_packet_time_ns_ && *timestamp < *last_packet_time_ns_) {
        result.discontinuity = true;
        return result;
    }

    result.accepted = true;
    result.first_sample_time_ns = timestamp;
    result.owner_ = this;
    result.revision_ = revision_;
    result.input_frames_before_ = input_frames_;
    result.emitted_samples_before_ = emitted_samples_;
    result.input_frames_ = input_frames;
    result.mapped_end_host_ns_ = mapped_end_host_ns;
    result.prepared_first_sample_time_ns_ = *timestamp;
    return result;
}

AppleCaptureTimestampUpdate AppleResampledTimestampTracker::commit_callback(
    const AppleCaptureTimestampPreparation& preparation,
    std::uint64_t normalized_output_samples
) noexcept {
    AppleCaptureTimestampUpdate result;
    if (!preparation.accepted || preparation.owner_ != this ||
        preparation.revision_ != revision_ || !active_ || flushed_ ||
        preparation.input_frames_before_ != input_frames_ ||
        preparation.emitted_samples_before_ != emitted_samples_ ||
        normalized_output_samples >
            std::numeric_limits<std::uint64_t>::max() - emitted_samples_) {
        return result;
    }

    const auto next_input_frames = input_frames_ + preparation.input_frames_;
    const auto next_emitted_samples =
        emitted_samples_ + normalized_output_samples;
    const auto pending_after = resampler_pending_duration(
        next_input_frames,
        next_emitted_samples,
        static_cast<std::uint64_t>(input_sample_rate_)
    );
    if (!pending_after || !duration_nanoseconds(*pending_after)) return result;

    input_frames_ = next_input_frames;
    emitted_samples_ = next_emitted_samples;
    mapped_input_end_ns_ = preparation.mapped_end_host_ns_;
    if (normalized_output_samples != 0) {
        last_packet_time_ns_ = preparation.prepared_first_sample_time_ns_;
        result.first_sample_time_ns = preparation.prepared_first_sample_time_ns_;
    }
    advance_revision(revision_);
    result.accepted = true;
    return result;
}

AppleCaptureTimestampUpdate AppleResampledTimestampTracker::record_flush(
    std::uint64_t normalized_tail_samples
) noexcept {
    AppleCaptureTimestampUpdate result;
    if (!active_) return result;
    if (flushed_) {
        result.accepted = normalized_tail_samples == 0;
        return result;
    }
    if (normalized_tail_samples == 0) {
        flushed_ = true;
        advance_revision(revision_);
        result.accepted = true;
        return result;
    }
    if (!mapped_input_end_ns_ ||
        normalized_tail_samples >
            std::numeric_limits<std::uint64_t>::max() - emitted_samples_) {
        return result;
    }

    const auto pending = resampler_pending_duration(
        input_frames_,
        emitted_samples_,
        static_cast<std::uint64_t>(input_sample_rate_)
    );
    const auto maximum_tail = pending_output_sample_ceiling(
        input_frames_,
        emitted_samples_,
        static_cast<std::uint64_t>(input_sample_rate_)
    );
    if (!pending || !maximum_tail || normalized_tail_samples > *maximum_tail) {
        return result;
    }
    const auto pending_ns = duration_nanoseconds(*pending);
    if (!pending_ns) return result;
    const auto timestamp = checked_subtract(*mapped_input_end_ns_, *pending_ns);
    if (!timestamp || *timestamp <= 0 ||
        (last_packet_time_ns_ && *timestamp < *last_packet_time_ns_)) {
        return result;
    }

    emitted_samples_ += normalized_tail_samples;
    last_packet_time_ns_ = timestamp;
    flushed_ = true;
    advance_revision(revision_);
    result.accepted = true;
    result.first_sample_time_ns = timestamp;
    return result;
}

std::optional<std::int64_t>
AppleResampledTimestampTracker::expected_next_input_time_ns() const noexcept {
    return active_ && !flushed_ ? mapped_input_end_ns_ : std::nullopt;
}

void AppleResampledTimestampTracker::reset() noexcept {
    input_sample_rate_ = 0;
    input_frames_ = 0;
    emitted_samples_ = 0;
    mapped_input_end_ns_.reset();
    last_packet_time_ns_.reset();
    advance_revision(revision_);
    active_ = false;
    flushed_ = false;
}

bool AppleResampledTimestampTracker::active() const noexcept {
    return active_;
}

bool AppleCaptureClock::anchor_stream_time(
    AppleStreamTime stream_time,
    std::int64_t host_time_ns
) noexcept {
    reset();
    if (stream_time.timescale <= 0 || host_time_ns < 0) return false;
    stream_anchor_ = stream_time;
    host_anchor_ns_ = host_time_ns;
    return true;
}

bool AppleCaptureClock::anchor_host_time(std::int64_t host_time_ns) noexcept {
    reset();
    if (host_time_ns < 0) return false;
    host_anchor_ns_ = host_time_ns;
    return true;
}

std::optional<std::int64_t> AppleCaptureClock::map_stream_time(
    AppleStreamTime stream_time
) const noexcept {
    if (!stream_anchor_ || !host_anchor_ns_) return std::nullopt;
    if (stream_time.epoch != stream_anchor_->epoch) return std::nullopt;
    const auto offset = stream_offset_nanoseconds(stream_time, *stream_anchor_);
    if (!offset) return std::nullopt;
    const auto mapped = checked_add(*host_anchor_ns_, *offset);
    if (!mapped || *mapped < 0) return std::nullopt;
    return mapped;
}

std::optional<std::int64_t> AppleCaptureClock::reanchor_stream_time(
    AppleStreamTime stream_time,
    std::int64_t fallback_host_time_ns
) noexcept {
    const auto fallback = checked_apple_host_time_ns(
        static_cast<std::uint64_t>(fallback_host_time_ns)
    );
    std::optional<std::int64_t> selected_host_time;
    if (stream_anchor_ && host_anchor_ns_ &&
        stream_anchor_->epoch == stream_time.epoch) {
        selected_host_time = map_stream_time(stream_time);
        if (!selected_host_time) return std::nullopt;
    } else {
        if (fallback_host_time_ns <= 0 || !fallback) return std::nullopt;
        selected_host_time = fallback;
    }
    if (!anchor_stream_time(stream_time, *selected_host_time)) {
        return std::nullopt;
    }
    return selected_host_time;
}

std::optional<std::int64_t> AppleCaptureClock::timestamp_next_output(
    std::size_t sample_count
) noexcept {
    if (!host_anchor_ns_ ||
        sample_count > std::numeric_limits<std::uint64_t>::max() - emitted_samples_) {
        return std::nullopt;
    }
    const auto offset = normalized_sample_offset_nanoseconds(emitted_samples_);
    if (!offset) return std::nullopt;
    const auto timestamp = checked_add(*host_anchor_ns_, *offset);
    if (!timestamp || *timestamp < 0) return std::nullopt;
    emitted_samples_ += static_cast<std::uint64_t>(sample_count);
    return timestamp;
}

void AppleCaptureClock::reset() noexcept {
    stream_anchor_.reset();
    host_anchor_ns_.reset();
    emitted_samples_ = 0;
}

bool AppleCaptureClock::anchored() const noexcept {
    return host_anchor_ns_.has_value();
}

AppleCaptureEnqueueResult finish_apple_capture_queue(
    AppleCapturePacketQueue& queue,
    AppleCaptureClock& clock,
    std::vector<std::int16_t> tail
) {
    AppleCaptureEnqueueResult result{.accepted = true};
    try {
        if (!tail.empty()) {
            const auto timestamp = clock.timestamp_next_output(tail.size());
            if (timestamp) {
                result = queue.enqueue_native(std::move(tail), *timestamp);
            } else {
                result.accepted = false;
                result.dropped_samples = tail.size();
            }
        }
    } catch (...) {
        queue.publish_finished();
        throw;
    }
    queue.publish_finished();
    return result;
}

}  // namespace portable
