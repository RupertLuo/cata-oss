#pragma once

#include <cstdint>
#include <filesystem>
#include <memory>
#include <span>
#include <string>
#include <vector>

#include "funasr_portable/types.hpp"

namespace portable {

struct OfflineResult {
    std::string text;
    std::vector<Timestamp> token_timestamps;
    std::vector<Sentence> sentences;
    std::int64_t audio_ms{};
    std::int64_t inference_ms{};
};

std::vector<Timestamp> parse_token_timestamps(const std::string& json_text);
std::vector<Sentence> parse_sentence_timestamps(const std::string& json_text);

class IOfflineAsr {
public:
    virtual ~IOfflineAsr() = default;
    virtual OfflineResult transcribe(std::span<const std::int16_t> pcm) = 0;
};

class OfflineAsr final : public IOfflineAsr {
public:
    OfflineAsr(
        const AppConfig& config,
        const std::filesystem::path& model_root,
        bool quantized = true
    );
    ~OfflineAsr() override;

    OfflineAsr(const OfflineAsr&) = delete;
    OfflineAsr& operator=(const OfflineAsr&) = delete;
    OfflineAsr(OfflineAsr&&) noexcept;
    OfflineAsr& operator=(OfflineAsr&&) noexcept;

    OfflineResult transcribe(std::span<const std::int16_t> pcm) override;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace portable
