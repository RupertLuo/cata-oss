#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <set>
#include <string>

#include "funasr_portable/speaker_window.hpp"

namespace {

portable::SpeakerWindowSegment segment(
    std::string id,
    std::uint64_t second,
    portable::Embedding embedding
) {
    return {
        std::move(id), second * 16000, (second + 2) * 16000,
        portable::l2_normalize(std::move(embedding))
    };
}

std::string speaker_for(const portable::SpeakerWindowUpdate& update, const std::string& id) {
    for (const auto& assignment : update.assignments) {
        if (assignment.segment_id == id) return assignment.speaker;
    }
    return {};
}

bool committed_for(const portable::SpeakerWindowUpdate& update, const std::string& id) {
    for (const auto& assignment : update.assignments) {
        if (assignment.segment_id == id) return assignment.committed;
    }
    return false;
}

}  // namespace

TEST_CASE("speaker windows use eight minutes with one minute overlap") {
    portable::RollingSpeakerWindow windows;
    windows.add(segment("early", 10, {1.0F, 0.0F, 0.0F}));
    windows.add(segment("anchor", 430, {1.0F, 0.0F, 0.0F}));
    const auto advanced = windows.add(segment("next", 481, {1.0F, 0.0F, 0.0F}));

    CHECK(advanced.window_start_sample == 7ULL * 60ULL * 16000ULL);
    CHECK(advanced.window_end_sample == 15ULL * 60ULL * 16000ULL);
    CHECK(advanced.committed_through_sample == 7ULL * 60ULL * 16000ULL);
    CHECK(speaker_for(advanced, "anchor") == speaker_for(advanced, "next"));
    CHECK(speaker_for(advanced, "early") == "SPK0");
    CHECK(committed_for(advanced, "early"));
    CHECK_FALSE(committed_for(advanced, "anchor"));
}

TEST_CASE("overlap anchors keep canonical labels across windows") {
    portable::RollingSpeakerWindow windows({
        .window_samples = 80,
        .overlap_samples = 10,
        .threshold = 0.8,
        .profile_centroids = 4,
    });
    const auto first = windows.add({"a0", 0, 10, portable::l2_normalize({1.0F, 0.0F})});
    windows.add({"b0", 20, 30, portable::l2_normalize({0.0F, 1.0F})});
    windows.add({"a-anchor", 72, 78, portable::l2_normalize({0.99F, 0.01F})});
    const auto next = windows.add({"a-next", 82, 88, portable::l2_normalize({0.98F, 0.02F})});

    CHECK(speaker_for(first, "a0") == "SPK0");
    CHECK(speaker_for(next, "a-anchor") == "SPK0");
    CHECK(speaker_for(next, "a-next") == "SPK0");
}

TEST_CASE("persistent profiles restore a speaker after an anchorless window") {
    portable::RollingSpeakerWindow windows({
        .window_samples = 80,
        .overlap_samples = 10,
        .threshold = 0.75,
        .profile_centroids = 3,
    });
    windows.add({"a0", 0, 10, portable::l2_normalize({1.0F, 0.0F, 0.0F})});
    windows.add({"advance", 82, 88, portable::l2_normalize({0.0F, 1.0F, 0.0F})});
    windows.add({"advance2", 152, 158, portable::l2_normalize({0.0F, 1.0F, 0.0F})});
    const auto returned = windows.add({"a-return", 160, 168, portable::l2_normalize({0.99F, 0.01F, 0.0F})});

    CHECK(speaker_for(returned, "a-return") == "SPK0");
}

TEST_CASE("rolling clustering has no default speaker ceiling") {
    portable::RollingSpeakerWindow windows({
        .window_samples = 1000,
        .overlap_samples = 100,
        .threshold = 0.99,
        .profile_centroids = 2,
    });
    portable::SpeakerWindowUpdate update;
    for (int index = 0; index < 12; ++index) {
        portable::Embedding embedding(12, 0.0F);
        embedding[index] = 1.0F;
        update = windows.add({
            "s" + std::to_string(index),
            static_cast<std::uint64_t>(index * 10),
            static_cast<std::uint64_t>(index * 10 + 5),
            std::move(embedding),
        });
    }
    std::set<std::string> speakers;
    for (const auto& assignment : update.assignments) speakers.insert(assignment.speaker);
    CHECK(speakers.size() == 12);
    CHECK(windows.canonical_speaker_count() == 12);
}
