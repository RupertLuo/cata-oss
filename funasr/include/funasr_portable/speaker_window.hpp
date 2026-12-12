#pragma once

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "funasr_portable/speaker.hpp"

namespace portable {

struct SpeakerWindowSegment {
    std::string segment_id;
    std::uint64_t start_sample{};
    std::uint64_t end_sample{};
    Embedding embedding;
};

struct SpeakerWindowAssignment {
    std::string segment_id;
    std::string speaker;
    bool committed{};
};

struct SpeakerWindowUpdate {
    std::string window_id;
    std::uint64_t window_start_sample{};
    std::uint64_t window_end_sample{};
    std::uint64_t committed_through_sample{};
    std::vector<SpeakerWindowAssignment> assignments;
};

struct SpeakerWindowConfig {
    std::uint64_t window_samples{16000ULL * 60ULL * 8ULL};
    std::uint64_t overlap_samples{16000ULL * 60ULL};
    double threshold{0.55};
    std::size_t profile_centroids{4};
};

class RollingSpeakerWindow {
public:
    explicit RollingSpeakerWindow(SpeakerWindowConfig config = {});
    ~RollingSpeakerWindow();
    RollingSpeakerWindow(RollingSpeakerWindow&&) noexcept;
    RollingSpeakerWindow& operator=(RollingSpeakerWindow&&) noexcept;
    SpeakerWindowUpdate add(SpeakerWindowSegment segment);
    SpeakerWindowUpdate flush();
    std::size_t canonical_speaker_count() const;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace portable
