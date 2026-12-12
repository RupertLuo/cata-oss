#include "vad_segmenter.hpp"

#include <algorithm>
#include <cstring>
#include <stdexcept>
#include <utility>

#include "sherpa-onnx/c-api/c-api.h"

namespace nano_sidecar {

std::vector<DecodeRange> make_decode_ranges(
    SpeechRange speech,
    std::uint64_t durable_end_sample,
    const VadSettings& settings
) {
    if (speech.end_sample <= speech.start_sample) {
        throw std::runtime_error("VAD speech range must be non-empty");
    }
    if (speech.end_sample > durable_end_sample) {
        throw std::runtime_error("VAD speech range exceeds durable audio");
    }
    const auto maximum_samples = static_cast<std::uint64_t>(
        settings.maximum_speech_seconds * settings.sample_rate
    );
    if (maximum_samples == 0) {
        throw std::runtime_error("maximum VAD speech duration must be positive");
    }
    std::vector<DecodeRange> ranges;
    for (auto start = speech.start_sample; start < speech.end_sample;) {
        const auto end = start + std::min(maximum_samples, speech.end_sample - start);
        ranges.push_back({
            start,
            end,
            start > static_cast<std::uint64_t>(settings.leading_padding_samples)
                ? start - settings.leading_padding_samples
                : 0,
            std::min(
                durable_end_sample,
                end + static_cast<std::uint64_t>(settings.trailing_padding_samples)
            ),
        });
        start = end;
    }
    return ranges;
}

struct SileroVadSegmenter::Impl {
    const SherpaOnnxVoiceActivityDetector* vad{};
    VadSettings settings;
    std::uint64_t base_sample{};
    std::uint64_t real_samples{};
    std::vector<float> pending;
    bool flushed{};

    std::vector<SpeechRange> drain() {
        std::vector<SpeechRange> ranges;
        const auto real_end = base_sample + real_samples;
        while (!SherpaOnnxVoiceActivityDetectorEmpty(vad)) {
            const auto* segment = SherpaOnnxVoiceActivityDetectorFront(vad);
            if (segment == nullptr) throw std::runtime_error("Silero VAD returned a null segment");
            const auto start = base_sample + static_cast<std::uint64_t>(segment->start);
            const auto end = std::min(
                real_end, start + static_cast<std::uint64_t>(std::max(segment->n, 0))
            );
            if (end > start) ranges.push_back({start, end});
            SherpaOnnxDestroySpeechSegment(segment);
            SherpaOnnxVoiceActivityDetectorPop(vad);
        }
        return ranges;
    }
};

SileroVadSegmenter::SileroVadSegmenter(
    const std::filesystem::path& model,
    std::uint64_t base_sample,
    VadSettings settings
) : impl_(std::make_unique<Impl>()) {
    if (!std::filesystem::is_regular_file(model)) {
        throw std::runtime_error("Silero VAD model is missing: " + model.string());
    }
    impl_->settings = settings;
    impl_->base_sample = base_sample;
    const auto model_string = model.string();
    SherpaOnnxVadModelConfig config;
    std::memset(&config, 0, sizeof(config));
    config.silero_vad.model = model_string.c_str();
    config.silero_vad.threshold = settings.threshold;
    config.silero_vad.min_silence_duration = settings.minimum_silence_seconds;
    config.silero_vad.min_speech_duration = settings.minimum_speech_seconds;
    config.silero_vad.max_speech_duration = settings.maximum_speech_seconds;
    config.silero_vad.window_size = settings.window_samples;
    config.sample_rate = settings.sample_rate;
    config.num_threads = 1;
    config.provider = "cpu";
    impl_->vad = SherpaOnnxCreateVoiceActivityDetector(&config, 30.0F);
    if (impl_->vad == nullptr) throw std::runtime_error("cannot initialize Silero VAD");
}

SileroVadSegmenter::~SileroVadSegmenter() {
    if (impl_ && impl_->vad) SherpaOnnxDestroyVoiceActivityDetector(impl_->vad);
}
SileroVadSegmenter::SileroVadSegmenter(SileroVadSegmenter&&) noexcept = default;
SileroVadSegmenter& SileroVadSegmenter::operator=(SileroVadSegmenter&&) noexcept = default;

std::vector<SpeechRange> SileroVadSegmenter::accept(std::span<const float> samples) {
    if (impl_->flushed) throw std::runtime_error("cannot feed a flushed Silero VAD");
    impl_->real_samples += samples.size();
    impl_->pending.insert(impl_->pending.end(), samples.begin(), samples.end());
    std::size_t consumed = 0;
    while (impl_->pending.size() - consumed >=
           static_cast<std::size_t>(impl_->settings.window_samples)) {
        SherpaOnnxVoiceActivityDetectorAcceptWaveform(
            impl_->vad, impl_->pending.data() + consumed, impl_->settings.window_samples
        );
        consumed += impl_->settings.window_samples;
    }
    if (consumed != 0) {
        impl_->pending.erase(impl_->pending.begin(), impl_->pending.begin() + consumed);
    }
    return impl_->drain();
}

std::vector<SpeechRange> SileroVadSegmenter::flush() {
    if (impl_->flushed) return {};
    if (!impl_->pending.empty()) {
        impl_->pending.resize(impl_->settings.window_samples, 0.0F);
        SherpaOnnxVoiceActivityDetectorAcceptWaveform(
            impl_->vad, impl_->pending.data(), impl_->settings.window_samples
        );
        impl_->pending.clear();
    }
    SherpaOnnxVoiceActivityDetectorFlush(impl_->vad);
    impl_->flushed = true;
    return impl_->drain();
}

}  // namespace nano_sidecar
