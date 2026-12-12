#pragma once

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <span>
#include <string>
#include <vector>

#include "funasr_portable/report.hpp"

namespace portable {

struct StreamEvent;

using Embedding = std::vector<float>;
using SpeakerFeature = std::vector<std::vector<float>>;

struct SpeakerClusterConfig {
    double threshold{0.55};
    int max_speakers{8};
};

Embedding l2_normalize(Embedding value);
double cosine_similarity(const Embedding& left, const Embedding& right);
SpeakerFeature speaker_fbank(std::span<const std::int16_t> pcm, int sample_rate);

class SpeakerClusterer {
public:
    explicit SpeakerClusterer(SpeakerClusterConfig config);

    std::vector<std::string> fit(std::span<const Embedding> embeddings);
    std::string assign_online(const Embedding& embedding);

private:
    SpeakerClusterConfig config_;
    std::vector<Embedding> centroids_;
    std::vector<std::size_t> counts_;
};

class CampPlus {
public:
    static constexpr std::size_t minimum_samples = 16000;
    explicit CampPlus(const std::filesystem::path& model_path);
    ~CampPlus();

    CampPlus(const CampPlus&) = delete;
    CampPlus& operator=(const CampPlus&) = delete;
    CampPlus(CampPlus&&) noexcept;
    CampPlus& operator=(CampPlus&&) noexcept;

    Embedding embed(std::span<const std::int16_t> pcm, int sample_rate);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

class SpeakerLabeler final : public ISpeakerLabeler {
public:
    SpeakerLabeler(const AppConfig& config, const std::filesystem::path& model_root);
    ~SpeakerLabeler() override;

    void label(const AudioBuffer& audio, std::vector<Segment>& segments) override;
    std::string label_online(
        std::span<const std::int16_t> audio,
        const StreamEvent& event
    );

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace portable
