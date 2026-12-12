#include "funasr_portable/conference_timeline.hpp"

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <limits>
#include <utility>

namespace portable {

namespace {

std::vector<std::int16_t> resample_linear(
    const std::vector<std::int16_t>& input,
    std::size_t output_size
) {
    if (output_size == input.size()) {
        return input;
    }
    if (output_size == 0 || input.empty()) {
        return {};
    }
    if (output_size == 1 || input.size() == 1) {
        return std::vector<std::int16_t>(output_size, input.front());
    }

    std::vector<std::int16_t> output(output_size);
    const auto scale = static_cast<double>(input.size() - 1) /
        static_cast<double>(output_size - 1);
    double source_position = 0.0;
    for (std::size_t index = 0; index < output_size; ++index) {
        const auto left = std::min(
            static_cast<std::size_t>(source_position), input.size() - 1
        );
        const auto right = std::min(left + 1, input.size() - 1);
        const auto fraction = source_position - static_cast<double>(left);
        const auto interpolated =
            static_cast<double>(input[left]) * (1.0 - fraction) +
            static_cast<double>(input[right]) * fraction;
        output[index] = static_cast<std::int16_t>(std::clamp<long long>(
            std::llround(interpolated),
            std::numeric_limits<std::int16_t>::min(),
            std::numeric_limits<std::int16_t>::max()
        ));
        source_position += scale;
    }
    return output;
}

}  // namespace

void ConferenceTimelineSynchronizer::push_microphone(CapturePacket packet) {
    if (packet.samples.empty()) {
        return;
    }
    microphone_.has_data = true;
    if (packet.native_timestamp && packet.first_sample_time_ns.has_value() &&
        !microphone_.first_native_time_ns.has_value()) {
        microphone_.first_native_time_ns = packet.first_sample_time_ns;
    }
    if (!initialized_) {
        microphone_.pending_sample_count += packet.samples.size();
        microphone_.pending_packets.push_back(std::move(packet));
        initialize_if_ready();
        return;
    }
    append_packet(microphone_, stats_.microphone, std::move(packet));
}

void ConferenceTimelineSynchronizer::push_system(CapturePacket packet) {
    if (packet.samples.empty()) {
        return;
    }
    system_.has_data = true;
    if (packet.native_timestamp && packet.first_sample_time_ns.has_value() &&
        !system_.first_native_time_ns.has_value()) {
        system_.first_native_time_ns = packet.first_sample_time_ns;
    }
    if (!initialized_) {
        system_.pending_sample_count += packet.samples.size();
        system_.pending_packets.push_back(std::move(packet));
        initialize_if_ready();
        return;
    }
    append_packet(system_, stats_.system, std::move(packet));
}

void ConferenceTimelineSynchronizer::finish_microphone() {
    finish(microphone_);
}

void ConferenceTimelineSynchronizer::finish_system() {
    finish(system_);
}

std::optional<ConferenceAudioFrame> ConferenceTimelineSynchronizer::pop() {
    if (!initialized_) {
        initialize_if_ready();
    }
    if (!initialized_) {
        return std::nullopt;
    }

    if ((!microphone_.finished && microphone_.queued_sample_count == 0) ||
        (!system_.finished && system_.queued_sample_count == 0)) {
        return std::nullopt;
    }

    std::int64_t available = 0;
    if (microphone_.finished && system_.finished) {
        available = std::max(
            microphone_.queued_sample_count, system_.queued_sample_count
        );
    } else if (microphone_.finished) {
        available = system_.queued_sample_count;
    } else if (system_.finished) {
        available = microphone_.queued_sample_count;
    } else {
        available = std::min(
            microphone_.queued_sample_count, system_.queued_sample_count
        );
    }
    if (available == 0) {
        return std::nullopt;
    }

    if (!(microphone_.finished && system_.finished) && available < 160) {
        return std::nullopt;
    }
    const auto count = microphone_.finished && system_.finished
        ? static_cast<std::size_t>(std::min<std::int64_t>(160, available))
        : std::size_t{160};
    ConferenceAudioFrame frame;
    frame.microphone = take_samples(microphone_, count);
    frame.system = take_samples(system_, count);
    output_cursor_ += static_cast<std::int64_t>(count);
    return frame;
}

ConferenceSynchronizationStats ConferenceTimelineSynchronizer::stats() const {
    auto result = stats_;
    result.microphone.buffered_segments = microphone_.segments.size();
    result.system.buffered_segments = system_.segments.size();
    result.microphone.queued_samples = microphone_.queued_sample_count;
    result.system.queued_samples = system_.queued_sample_count;
    result.microphone.pre_origin_queued_samples =
        microphone_.pending_sample_count;
    result.system.pre_origin_queued_samples = system_.pending_sample_count;
    result.initialized = initialized_;
    result.drained = initialized_ && microphone_.finished && system_.finished &&
        microphone_.queued_sample_count == 0 && system_.queued_sample_count == 0;
    return result;
}

void ConferenceTimelineSynchronizer::finish(Source& source) {
    source.finished = true;
    initialize_if_ready();
}

void ConferenceTimelineSynchronizer::initialize_if_ready() {
    if (initialized_ || (!microphone_.has_data && !microphone_.finished) ||
        (!system_.has_data && !system_.finished)) {
        return;
    }

    std::optional<std::int64_t> earliest;
    if (microphone_.first_native_time_ns.has_value()) {
        earliest = microphone_.first_native_time_ns;
    }
    if (system_.first_native_time_ns.has_value()) {
        earliest = earliest.has_value()
            ? std::min(*earliest, *system_.first_native_time_ns)
            : system_.first_native_time_ns;
    }
    origin_ns_ = earliest.value_or(0);
    initialized_ = true;

    while (!microphone_.pending_packets.empty()) {
        auto packet = std::move(microphone_.pending_packets.front());
        microphone_.pending_packets.pop_front();
        microphone_.pending_sample_count -= packet.samples.size();
        append_packet(microphone_, stats_.microphone, std::move(packet));
    }
    while (!system_.pending_packets.empty()) {
        auto packet = std::move(system_.pending_packets.front());
        system_.pending_packets.pop_front();
        system_.pending_sample_count -= packet.samples.size();
        append_packet(system_, stats_.system, std::move(packet));
    }
}

void ConferenceTimelineSynchronizer::append_silence(
    Source& source,
    std::int64_t count
) {
    if (count <= 0) {
        return;
    }
    if (!source.segments.empty() && source.segments.back().samples.empty()) {
        source.segments.back().silence_samples += count;
    } else {
        source.segments.push_back(BufferedSegment{
            .silence_samples = count,
        });
    }
    source.queued_sample_count += count;
}

void ConferenceTimelineSynchronizer::append_samples(
    Source& source,
    std::vector<std::int16_t> samples
) {
    if (samples.empty()) {
        return;
    }
    source.queued_sample_count += static_cast<std::int64_t>(samples.size());
    source.segments.push_back(BufferedSegment{
        .samples = std::move(samples),
    });
}

std::vector<std::int16_t> ConferenceTimelineSynchronizer::take_samples(
    Source& source,
    std::size_t count
) {
    std::vector<std::int16_t> output;
    output.reserve(count);
    while (output.size() < count) {
        if (source.segments.empty()) {
            output.resize(count, 0);
            break;
        }

        auto& segment = source.segments.front();
        const auto remaining = count - output.size();
        if (segment.samples.empty()) {
            const auto amount = static_cast<std::size_t>(std::min<std::int64_t>(
                static_cast<std::int64_t>(remaining), segment.silence_samples
            ));
            output.insert(output.end(), amount, std::int16_t{0});
            segment.silence_samples -= static_cast<std::int64_t>(amount);
            source.queued_sample_count -= static_cast<std::int64_t>(amount);
            if (segment.silence_samples == 0) {
                source.segments.pop_front();
            }
            continue;
        }

        const auto segment_remaining = segment.samples.size() - segment.offset;
        const auto amount = std::min(remaining, segment_remaining);
        output.insert(
            output.end(),
            segment.samples.begin() + static_cast<std::ptrdiff_t>(segment.offset),
            segment.samples.begin() +
                static_cast<std::ptrdiff_t>(segment.offset + amount)
        );
        segment.offset += amount;
        source.queued_sample_count -= static_cast<std::int64_t>(amount);
        if (segment.offset == segment.samples.size()) {
            source.segments.pop_front();
        }
    }
    return output;
}

void ConferenceTimelineSynchronizer::append_packet(
    Source& source,
    ConferenceSourceSynchronizationStats& source_stats,
    CapturePacket packet
) {
    const auto original_size = static_cast<std::int64_t>(packet.samples.size());
    std::int64_t packet_position = source.next_sample;
    if (packet.native_timestamp && packet.first_sample_time_ns.has_value()) {
        packet_position = time_to_sample(*packet.first_sample_time_ns, origin_ns_);
    }

    const auto timing_error = packet_position - source.next_sample;
    bool discontinuity = false;
    if (!source.started) {
        source_stats.initial_offset_samples = packet_position;
    }
    if (!source.started && packet_position > 0) {
        append_silence(source, packet_position);
        source.next_sample = packet_position;
    } else if (source.started && timing_error >= 320) {
        discontinuity = true;
        append_silence(source, timing_error);
        source_stats.gap_samples += timing_error;
        source.next_sample = packet_position;
    } else if (source.started && timing_error <= -320) {
        discontinuity = true;
        const auto overlap = std::min<std::int64_t>(
            -timing_error, static_cast<std::int64_t>(packet.samples.size())
        );
        source_stats.overlap_samples += overlap;
        packet.samples.erase(packet.samples.begin(), packet.samples.begin() + overlap);
    } else if (source.started && packet.native_timestamp &&
               packet.first_sample_time_ns.has_value() && timing_error != 0) {
        const auto correction_limit = (original_size + 159) / 160;
        const auto correction = std::clamp(
            timing_error, -correction_limit, correction_limit
        );
        const auto corrected_size = original_size + correction;
        packet.samples = resample_linear(
            packet.samples, static_cast<std::size_t>(corrected_size)
        );
        source_stats.correction_samples += correction;
    }

    const auto corrected_size = static_cast<std::int64_t>(packet.samples.size());
    append_samples(source, std::move(packet.samples));
    source.next_sample += corrected_size;
    source.started = true;

    if (packet.native_timestamp && packet.first_sample_time_ns.has_value()) {
        observe_native_timestamp(
            source, source_stats, *packet.first_sample_time_ns, discontinuity
        );
        source.native_sample_count += original_size;
        source_stats.timeline_error_samples =
            packet_position + original_size - source.next_sample;
    }
}

void ConferenceTimelineSynchronizer::observe_native_timestamp(
    Source& source,
    ConferenceSourceSynchronizationStats& source_stats,
    std::int64_t time_ns,
    bool discontinuity
) {
    if (!source.drift_reference_time_ns.has_value() || discontinuity) {
        source.drift_reference_time_ns = time_ns;
        source.drift_reference_sample_count = source.native_sample_count;
        return;
    }

    const auto elapsed_samples =
        source.native_sample_count - source.drift_reference_sample_count;
    if (elapsed_samples <= 0) {
        return;
    }
    const auto elapsed_time_ns =
        static_cast<long double>(time_ns) -
        static_cast<long double>(*source.drift_reference_time_ns);
    const auto ratio = elapsed_time_ns * 16000.0L /
        (static_cast<long double>(elapsed_samples) * 1'000'000'000.0L);
    source_stats.estimated_drift_ppm =
        static_cast<double>((ratio - 1.0L) * 1'000'000.0L);
}

std::int64_t ConferenceTimelineSynchronizer::time_to_sample(
    std::int64_t time_ns,
    std::int64_t origin_ns
) {
    const auto delta =
        static_cast<long double>(time_ns) - static_cast<long double>(origin_ns);
    return static_cast<std::int64_t>(std::llround(
        delta * 16000.0L / 1'000'000'000.0L
    ));
}

}  // namespace portable
