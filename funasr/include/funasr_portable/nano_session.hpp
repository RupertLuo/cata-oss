#pragma once

#include <cstdint>
#include <filesystem>
#include <map>
#include <memory>
#include <span>
#include <string>

namespace portable {

enum class NanoSessionSource {
    file,
    offline,
    online,
};

enum class NanoAudioSource {
    mono,
    microphone,
    system,
};

enum class NanoSessionState {
    capturing,
    capture_stopped,
    finalizing,
    completed,
    failed,
    aborted,
};

struct NanoTrackRecovery {
    std::uint64_t microphone_original_samples{};
    std::uint64_t system_original_samples{};
    std::uint64_t microphone_padded_samples{};
    std::uint64_t system_padded_samples{};
};

struct NanoSessionSnapshot {
    int schema_version{1};
    std::string session_id;
    NanoSessionSource source{NanoSessionSource::file};
    NanoSessionState state{NanoSessionState::capturing};
    int sample_rate{16000};
    std::uint64_t captured_end_sample{};
    std::uint64_t sidecar_acked_sample{};
    std::uint64_t vad_consumed_sample{};
    std::uint64_t nano_completed_sequence{};
    std::uint64_t speaker_commit_sample{};
    NanoTrackRecovery track_recovery;
};

struct NanoLiveInspection {
    NanoSessionSnapshot snapshot;
    std::uint64_t mono_complete_samples{};
    std::uint64_t microphone_complete_samples{};
    std::uint64_t system_complete_samples{};
    bool recoverable{};
    std::string error_code;
};

struct NanoSessionSegment {
    std::uint64_t sequence{};
    std::uint64_t start_sample{};
    std::uint64_t end_sample{};
    std::uint64_t decoder_start_sample{};
    std::uint64_t decoder_end_sample{};
    std::string text;
    std::string speaker;
    bool speaker_committed{};
    NanoAudioSource source{NanoAudioSource::mono};
};

struct NanoSpeakerWindowCommit {
    std::string window_id;
    std::string source;
    std::uint64_t committed_through_sample{};
    std::map<std::string, std::string> assignments;
};

std::string stable_nano_segment_id(
    const std::string& session_id,
    std::uint64_t sequence,
    std::uint64_t start_sample,
    std::uint64_t end_sample
);

class NanoSessionStore {
public:
    static NanoSessionStore create(
        const std::filesystem::path& directory,
        std::string session_id,
        NanoSessionSource source
    );
    static NanoSessionStore open(const std::filesystem::path& directory);
    static NanoLiveInspection inspect(const std::filesystem::path& directory);

    NanoSessionStore(NanoSessionStore&&) noexcept;
    NanoSessionStore& operator=(NanoSessionStore&&) noexcept;
    NanoSessionStore(const NanoSessionStore&) = delete;
    NanoSessionStore& operator=(const NanoSessionStore&) = delete;
    ~NanoSessionStore();

    NanoSessionSnapshot snapshot() const;
    std::uint64_t append_pcm(std::span<const std::int16_t> samples);
    std::uint64_t append_conference_pcm(
        std::span<const std::int16_t> microphone,
        std::span<const std::int16_t> system
    );
    bool append_segment(const NanoSessionSegment& segment);
    bool append_speaker_window(const NanoSpeakerWindowCommit& commit);
    void update_sidecar_ack(std::uint64_t end_sample);
    void update_vad_consumed(std::uint64_t end_sample);
    void update_speaker_commit_sample(std::uint64_t end_sample);
    void transition_to(NanoSessionState state);

    const std::filesystem::path& directory() const;
    std::filesystem::path metadata_path() const;
    std::filesystem::path audio_path() const;
    std::filesystem::path audio_path(NanoAudioSource source) const;
    std::filesystem::path segments_path() const;
    std::filesystem::path speaker_windows_path() const;
    std::filesystem::path transcript_path() const;

private:
    struct Impl;
    explicit NanoSessionStore(std::unique_ptr<Impl> impl);
    std::unique_ptr<Impl> impl_;
};

}  // namespace portable
