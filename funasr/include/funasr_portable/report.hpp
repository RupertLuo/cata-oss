#pragma once

#include <cstdint>
#include <filesystem>
#include <functional>
#include <optional>
#include <string_view>

#include "funasr_portable/asr.hpp"
#include "funasr_portable/audio.hpp"
#include "funasr_portable/types.hpp"

namespace portable {

struct TranscribeRequest {
    std::filesystem::path input;
    std::filesystem::path output;
    std::optional<std::int64_t> limit_ms;
    bool speaker{true};
};

class ISpeakerLabeler {
public:
    virtual ~ISpeakerLabeler() = default;
    virtual void label(const AudioBuffer& audio, std::vector<Segment>& segments) = 0;
};

using TranscribeStageCallback = std::function<void(std::string_view)>;

Transcript transcribe_audio(
    const AudioBuffer& audio,
    IOfflineAsr& asr,
    ISpeakerLabeler* speaker,
    TranscribeStageCallback on_stage
);

Transcript transcribe_audio(
    const AudioBuffer& audio,
    IOfflineAsr& asr,
    ISpeakerLabeler* speaker
);

Transcript transcribe_file(
    const TranscribeRequest& request,
    IOfflineAsr& asr,
    ISpeakerLabeler* speaker
);

void write_transcript_atomic(
    const Transcript& transcript,
    const std::filesystem::path& output_directory
);

}  // namespace portable
