#include "funasr_portable/streaming.hpp"

#include <algorithm>
#include <chrono>
#include <iterator>
#include <stdexcept>
#include <thread>

namespace portable {
namespace {

void append_events(
    std::vector<StreamEvent>& destination,
    std::vector<StreamEvent>&& source
) {
    destination.insert(
        destination.end(),
        std::make_move_iterator(source.begin()),
        std::make_move_iterator(source.end())
    );
}

}  // namespace

StreamingSession::StreamingSession(
    IStreamingAsr& engine,
    int sample_rate,
    int block_ms
) : engine_(engine) {
    if (sample_rate <= 0 || block_ms <= 0) {
        throw std::invalid_argument("streaming sample rate and block duration must be positive");
    }
    const auto product = static_cast<std::int64_t>(sample_rate) * block_ms;
    if (product % 1000 != 0) {
        throw std::invalid_argument("streaming block duration must resolve to whole samples");
    }
    block_samples_ = static_cast<std::size_t>(product / 1000);
}

std::vector<StreamEvent> StreamingSession::consume(
    std::span<const std::int16_t> pcm,
    bool final
) {
    auto events = engine_.push(pcm, final);
    for (const auto& event : events) {
        if (event.kind == StreamEventKind::Partial) {
            current_partial_ = event.text;
        } else {
            committed_.push_back(event);
            current_partial_.clear();
        }
    }
    return events;
}

std::vector<StreamEvent> StreamingSession::accept(
    std::span<const std::int16_t> pcm
) {
    if (flushed_) {
        throw std::logic_error("cannot accept audio after the streaming session is flushed");
    }

    pending_.insert(pending_.end(), pcm.begin(), pcm.end());
    std::vector<StreamEvent> events;
    std::size_t consumed = 0;
    while (pending_.size() - consumed >= block_samples_) {
        append_events(
            events,
            consume(
                std::span<const std::int16_t>{pending_}.subspan(consumed, block_samples_),
                false
            )
        );
        consumed += block_samples_;
    }
    if (consumed != 0) {
        pending_.erase(pending_.begin(), pending_.begin() + static_cast<std::ptrdiff_t>(consumed));
    }
    return events;
}

std::vector<StreamEvent> StreamingSession::flush() {
    if (flushed_) {
        return {};
    }
    flushed_ = true;
    auto events = consume(pending_, true);
    pending_.clear();
    return events;
}

StreamBenchmark run_paced_stream(const AudioBuffer& audio, IStreamingAsr& engine) {
    if (audio.sample_rate != 16000) {
        throw std::invalid_argument("paced streaming requires 16 kHz PCM");
    }

    constexpr std::size_t block_samples = 800;
    constexpr auto block_period = std::chrono::milliseconds(50);
    StreamingSession session(engine, audio.sample_rate, 50);
    StreamBenchmark benchmark;
    const auto origin = std::chrono::steady_clock::now();

    std::size_t offset = 0;
    std::size_t block_index = 0;
    while (offset < audio.samples.size()) {
        if (block_index != 0) {
            std::this_thread::sleep_until(origin + block_period * block_index);
        }
        const auto count = std::min(block_samples, audio.samples.size() - offset);
        const auto feed_started = std::chrono::steady_clock::now();
        auto events = session.accept(
            std::span<const std::int16_t>{audio.samples}.subspan(offset, count)
        );
        const auto feed_finished = std::chrono::steady_clock::now();
        benchmark.feed_latency_ms.push_back(
            std::chrono::duration<double, std::milli>(feed_finished - feed_started).count()
        );
        for (auto& event : events) {
            if (benchmark.first_text_ms < 0.0 && !event.text.empty()) {
                benchmark.first_text_ms = std::chrono::duration<double, std::milli>(
                    feed_finished - origin
                ).count();
            }
            benchmark.events.push_back(std::move(event));
        }
        offset += count;
        ++block_index;
    }

    const auto flush_started = std::chrono::steady_clock::now();
    auto final_events = session.flush();
    const auto flush_finished = std::chrono::steady_clock::now();
    benchmark.feed_latency_ms.push_back(
        std::chrono::duration<double, std::milli>(flush_finished - flush_started).count()
    );
    for (auto& event : final_events) {
        if (benchmark.first_text_ms < 0.0 && !event.text.empty()) {
            benchmark.first_text_ms = std::chrono::duration<double, std::milli>(
                flush_finished - origin
            ).count();
        }
        benchmark.events.push_back(std::move(event));
    }
    return benchmark;
}

}  // namespace portable
