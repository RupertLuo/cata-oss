#include "funasr_portable/echo_canceller.hpp"

#include <cmath>
#include <stdexcept>
#include <string>
#include <utility>

#if defined(__APPLE__) || defined(_WIN32)
#include <catalyst_webrtc_aec.h>
#endif

namespace portable {
namespace {

struct RmsAccumulator {
    double sum_squares{};
    std::uint64_t samples{};

    void add(const AecBlock& block) noexcept {
        for (const auto sample : block) {
            const auto value = static_cast<double>(sample);
            sum_squares += value * value;
        }
        samples += block.size();
    }

    double value() const noexcept {
        return samples == 0 ? 0.0 :
            std::sqrt(sum_squares / static_cast<double>(samples));
    }
};

class EchoCancellerBase : public IEchoCanceller {
public:
    EchoCancellerStats stats() const noexcept override {
        auto result = stats_;
        result.render_rms = render_.value();
        result.capture_input_rms = capture_input_.value();
        result.capture_output_rms = capture_output_.value();
        return result;
    }

protected:
    void reset_statistics() noexcept {
        stats_ = {};
        render_ = {};
        capture_input_ = {};
        capture_output_ = {};
    }

    void record_success(
        const AecBlock& render,
        const AecBlock& capture,
        const AecBlock& output
    ) noexcept {
        ++stats_.processed_blocks;
        render_.add(render);
        capture_input_.add(capture);
        capture_output_.add(output);
    }

    EchoCancellerStats stats_;

private:
    RmsAccumulator render_;
    RmsAccumulator capture_input_;
    RmsAccumulator capture_output_;
};

class BypassEchoCanceller final : public EchoCancellerBase {
public:
    void reset() override { reset_statistics(); }

    AecBlock process(const AecBlock& render, const AecBlock& capture) override {
        record_success(render, capture, capture);
        return capture;
    }
};

#if defined(__APPLE__) || defined(_WIN32)

struct AecDeleter {
    void operator()(catalyst_webrtc_aec* instance) const noexcept {
        catalyst_webrtc_aec_destroy(instance);
    }
};

class WebRtcEchoCanceller final : public EchoCancellerBase {
public:
    explicit WebRtcEchoCanceller(int delay_ms)
        : delay_ms_(delay_ms), instance_(create_instance(delay_ms)) {}

    void reset() override {
        auto replacement = create_instance(delay_ms_);
        instance_ = std::move(replacement);
        reset_statistics();
    }

    AecBlock process(const AecBlock& render, const AecBlock& capture) override {
        AecBlock output{};
        const auto result = catalyst_webrtc_aec_process(
            instance_.get(), render.data(), capture.data(), capture.size(), output.data()
        );
        if (result != 0) {
            ++stats_.processing_failures;
            const auto* error = catalyst_webrtc_aec_last_error(instance_.get());
            throw std::runtime_error(
                "aec_process_failed: " + std::string(error == nullptr ? "unknown" : error)
            );
        }
        record_success(render, capture, output);
        return output;
    }

private:
    static std::unique_ptr<catalyst_webrtc_aec, AecDeleter> create_instance(
        int delay_ms
    ) {
        std::unique_ptr<catalyst_webrtc_aec, AecDeleter> instance(
            catalyst_webrtc_aec_create(16000, delay_ms)
        );
        if (!instance) {
            throw std::runtime_error("aec_create_failed");
        }
        return instance;
    }

    int delay_ms_{};
    std::unique_ptr<catalyst_webrtc_aec, AecDeleter> instance_;
};

#endif

}  // namespace

std::unique_ptr<IEchoCanceller> make_webrtc_echo_canceller(int delay_ms) {
    if (delay_ms < 0 || delay_ms > 500) {
        throw std::invalid_argument("AEC delay must be between 0 and 500 ms");
    }
#if defined(__APPLE__) || defined(_WIN32)
    return std::make_unique<WebRtcEchoCanceller>(delay_ms);
#else
    throw std::runtime_error("WebRTC AEC is unavailable on this platform");
#endif
}

std::unique_ptr<IEchoCanceller> make_bypass_echo_canceller() {
    return std::make_unique<BypassEchoCanceller>();
}

}  // namespace portable
