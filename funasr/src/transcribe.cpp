#include "funasr_portable/report.hpp"

#include <chrono>

namespace portable {

Transcript transcribe_audio(
    const AudioBuffer& audio,
    IOfflineAsr& asr,
    ISpeakerLabeler* speaker,
    TranscribeStageCallback on_stage
) {
    if (on_stage) {
        on_stage("inference");
    }
    const auto result = asr.transcribe(audio.samples);

    Transcript transcript;
    transcript.audio_ms = audio.duration_ms();
    transcript.inference_ms = result.inference_ms;
    for (const auto& sentence : result.sentences) {
        transcript.segments.push_back({
            sentence.start_ms,
            sentence.end_ms,
            sentence.text,
            {},
        });
    }

    if (transcript.segments.empty() && !result.text.empty()) {
        transcript.segments.push_back({0, transcript.audio_ms, result.text, {}});
        transcript.warnings.push_back("missing_sentence_timestamps");
    }

    if (speaker != nullptr) {
        if (on_stage) {
            on_stage("speaker");
        }
        speaker->label(audio, transcript.segments);
    }
    return transcript;
}

Transcript transcribe_audio(
    const AudioBuffer& audio,
    IOfflineAsr& asr,
    ISpeakerLabeler* speaker
) {
    return transcribe_audio(audio, asr, speaker, {});
}

Transcript transcribe_file(
    const TranscribeRequest& request,
    IOfflineAsr& asr,
    ISpeakerLabeler* speaker
) {
    const auto started = std::chrono::steady_clock::now();
    const auto audio = decode_audio(request.input, request.limit_ms);
    const auto decoded = std::chrono::steady_clock::now();
    auto transcript = transcribe_audio(audio, asr, speaker);
    transcript.decode_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        decoded - started
    ).count();
    return transcript;
}

}  // namespace portable
