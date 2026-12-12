#pragma once

#include <cstdint>
#include <filesystem>
#include <memory>
#include <span>
#include <string>
#include <vector>

#include "funasr_portable/audio.hpp"
#include "funasr_portable/config.hpp"

namespace portable {

enum class StreamEventKind { Partial, Final };

struct StreamEvent {
    StreamEventKind kind{StreamEventKind::Partial};
    std::string text;
    std::int64_t start_ms{-1};
    std::int64_t end_ms{-1};
    std::string speaker;
    std::int64_t inference_ms{};
};

struct StreamBenchmark {
    std::vector<double> feed_latency_ms;
    double first_text_ms{-1.0};
    std::vector<StreamEvent> events;
};

class IStreamingAsr {
public:
    virtual ~IStreamingAsr() = default;
    virtual std::vector<StreamEvent> push(
        std::span<const std::int16_t> pcm,
        bool final
    ) = 0;
};

class StreamingAsr final : public IStreamingAsr {
public:
    StreamingAsr(
        const AppConfig& config,
        const std::filesystem::path& model_root,
        bool quantized = true
    );
    ~StreamingAsr() override;

    StreamingAsr(const StreamingAsr&) = delete;
    StreamingAsr& operator=(const StreamingAsr&) = delete;
    StreamingAsr(StreamingAsr&&) noexcept;
    StreamingAsr& operator=(StreamingAsr&&) noexcept;

    std::vector<StreamEvent> push(
        std::span<const std::int16_t> pcm,
        bool final
    ) override;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

class StreamingSession {
public:
    StreamingSession(IStreamingAsr& engine, int sample_rate = 16000, int block_ms = 50);

    std::vector<StreamEvent> accept(std::span<const std::int16_t> pcm);
    std::vector<StreamEvent> flush();

    const std::string& current_partial() const noexcept { return current_partial_; }
    const std::vector<StreamEvent>& committed() const noexcept { return committed_; }

private:
    std::vector<StreamEvent> consume(std::span<const std::int16_t> pcm, bool final);

    IStreamingAsr& engine_;
    std::size_t block_samples_{};
    std::vector<std::int16_t> pending_;
    std::string current_partial_;
    std::vector<StreamEvent> committed_;
    bool flushed_{false};
};

StreamBenchmark run_paced_stream(const AudioBuffer& audio, IStreamingAsr& engine);

}  // namespace portable
