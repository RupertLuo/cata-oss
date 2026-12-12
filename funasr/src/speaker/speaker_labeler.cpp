#include "funasr_portable/speaker.hpp"
#include "funasr_portable/streaming.hpp"

#include <algorithm>
#include <limits>
#include <optional>
#include <stdexcept>

namespace portable {

struct SpeakerLabeler::Impl {
    SpeakerConfig config;
    CampPlus model;
    SpeakerClusterer online_clusterer;
    std::string latest_online_speaker;

    Impl(const AppConfig& app_config, const std::filesystem::path& model_root)
        : config(app_config.speaker),
          model(model_root / "campplus/model.onnx"),
          online_clusterer({
              .threshold = app_config.speaker.threshold,
              .max_speakers = app_config.speaker.max_speakers,
          }) {}
};

SpeakerLabeler::SpeakerLabeler(
    const AppConfig& config,
    const std::filesystem::path& model_root
) : impl_(std::make_unique<Impl>(config, model_root)) {}

SpeakerLabeler::~SpeakerLabeler() = default;

std::string SpeakerLabeler::label_online(
    std::span<const std::int16_t> audio,
    const StreamEvent& event
) {
    if (event.kind != StreamEventKind::Final || event.start_ms < 0 ||
        event.end_ms < event.start_ms) {
        throw std::invalid_argument("online speaker labeling requires a final event");
    }
    const auto audio_ms = static_cast<std::int64_t>(audio.size()) * 1000 / 16000;
    if (event.end_ms > audio_ms) {
        throw std::runtime_error("online speaker timestamp is outside captured audio");
    }
    const auto fallback = [&] {
        if (impl_->latest_online_speaker.empty()) {
            impl_->latest_online_speaker = "SPK0";
        }
        return impl_->latest_online_speaker;
    };
    if (event.end_ms - event.start_ms < impl_->config.min_ms) {
        return fallback();
    }

    const auto expanded_start = std::max<std::int64_t>(0, event.start_ms - 250);
    const auto expanded_end = std::min<std::int64_t>(audio_ms, event.end_ms + 250);
    const auto first_sample = static_cast<std::size_t>(expanded_start * 16);
    const auto last_sample = std::min<std::size_t>(
        audio.size(), static_cast<std::size_t>(expanded_end * 16)
    );
    if (last_sample <= first_sample || last_sample - first_sample < 16000) {
        return fallback();
    }
    impl_->latest_online_speaker = impl_->online_clusterer.assign_online(
        impl_->model.embed(audio.subspan(first_sample, last_sample - first_sample), 16000)
    );
    return impl_->latest_online_speaker;
}

void SpeakerLabeler::label(const AudioBuffer& audio, std::vector<Segment>& segments) {
    if (audio.sample_rate != 16000) {
        throw std::invalid_argument("speaker labeling requires 16 kHz audio");
    }

    std::vector<std::size_t> embedded_indices;
    std::vector<Embedding> embeddings;
    for (std::size_t index = 0; index < segments.size(); ++index) {
        auto& segment = segments[index];
        if (segment.start_ms < 0 || segment.end_ms < segment.start_ms ||
            segment.end_ms > audio.duration_ms()) {
            throw std::runtime_error("speaker segment timestamp is outside the audio");
        }
        if (segment.end_ms - segment.start_ms < impl_->config.min_ms) {
            continue;
        }

        const auto expanded_start = std::max<std::int64_t>(0, segment.start_ms - 250);
        const auto expanded_end = std::min<std::int64_t>(
            audio.duration_ms(),
            segment.end_ms + 250
        );
        const auto first_sample = static_cast<std::size_t>(expanded_start * 16);
        const auto last_sample = std::min<std::size_t>(
            audio.samples.size(),
            static_cast<std::size_t>(expanded_end * 16)
        );
        if (last_sample <= first_sample || last_sample - first_sample < 16000) {
            continue;
        }
        embeddings.push_back(impl_->model.embed(
            std::span<const std::int16_t>{audio.samples}.subspan(
                first_sample,
                last_sample - first_sample
            ),
            audio.sample_rate
        ));
        embedded_indices.push_back(index);
    }

    SpeakerClusterer clusterer({
        .threshold = impl_->config.threshold,
        .max_speakers = impl_->config.max_speakers,
    });
    const auto labels = clusterer.fit(embeddings);
    for (std::size_t index = 0; index < labels.size(); ++index) {
        segments[embedded_indices[index]].speaker = labels[index];
    }

    for (std::size_t index = 0; index < segments.size(); ++index) {
        if (!segments[index].speaker.empty()) {
            continue;
        }

        std::optional<std::pair<std::size_t, std::int64_t>> previous;
        for (std::size_t candidate = index; candidate > 0; --candidate) {
            const auto previous_index = candidate - 1;
            if (!segments[previous_index].speaker.empty()) {
                previous = {
                    previous_index,
                    std::max<std::int64_t>(
                        0,
                        segments[index].start_ms - segments[previous_index].end_ms
                    ),
                };
                break;
            }
        }

        std::optional<std::pair<std::size_t, std::int64_t>> next;
        for (std::size_t candidate = index + 1; candidate < segments.size(); ++candidate) {
            if (!segments[candidate].speaker.empty()) {
                next = {
                    candidate,
                    std::max<std::int64_t>(
                        0,
                        segments[candidate].start_ms - segments[index].end_ms
                    ),
                };
                break;
            }
        }

        const auto limit = static_cast<std::int64_t>(impl_->config.merge_gap_ms);
        if (previous && previous->second <= limit &&
            (!next || next->second > limit || previous->second <= next->second)) {
            segments[index].speaker = segments[previous->first].speaker;
        } else if (next && next->second <= limit) {
            segments[index].speaker = segments[next->first].speaker;
        }
    }

    const auto original = segments;
    for (std::size_t index = 1; index + 1 < segments.size(); ++index) {
        const auto& left = original[index - 1];
        const auto& middle = original[index];
        const auto& right = original[index + 1];
        const auto left_gap = std::max<std::int64_t>(0, middle.start_ms - left.end_ms);
        const auto right_gap = std::max<std::int64_t>(0, right.start_ms - middle.end_ms);
        if (!left.speaker.empty() && left.speaker == right.speaker &&
            middle.speaker != left.speaker && middle.end_ms - middle.start_ms < 1500 &&
            left_gap <= impl_->config.merge_gap_ms &&
            right_gap <= impl_->config.merge_gap_ms) {
            segments[index].speaker = left.speaker;
        }
    }
}

}  // namespace portable
