#include <doctest/doctest.h>

#include "funasr_portable/speaker.hpp"

TEST_CASE("offline clustering is stable and labels by first appearance") {
    portable::SpeakerClusterer clusterer({.threshold = 0.80, .max_speakers = 4});
    const std::vector<portable::Embedding> input = {
        portable::l2_normalize({1.0F, 0.0F, 0.0F}),
        portable::l2_normalize({0.99F, 0.01F, 0.0F}),
        portable::l2_normalize({0.0F, 1.0F, 0.0F}),
        portable::l2_normalize({0.02F, 0.98F, 0.0F}),
    };

    CHECK(clusterer.fit(input) == std::vector<std::string>{"SPK0", "SPK0", "SPK1", "SPK1"});
}

TEST_CASE("online clustering updates an existing centroid") {
    portable::SpeakerClusterer clusterer({.threshold = 0.75, .max_speakers = 2});

    CHECK(clusterer.assign_online(portable::l2_normalize({1.0F, 0.0F})) == "SPK0");
    CHECK(clusterer.assign_online(portable::l2_normalize({0.95F, 0.05F})) == "SPK0");
    CHECK(clusterer.assign_online(portable::l2_normalize({0.0F, 1.0F})) == "SPK1");
}

TEST_CASE("speaker cap assigns an unmatched embedding to the nearest centroid") {
    portable::SpeakerClusterer clusterer({.threshold = 0.99, .max_speakers = 2});
    CHECK(clusterer.assign_online(portable::l2_normalize({1.0F, 0.0F})) == "SPK0");
    CHECK(clusterer.assign_online(portable::l2_normalize({0.0F, 1.0F})) == "SPK1");
    CHECK(clusterer.assign_online(portable::l2_normalize({0.8F, 0.2F})) == "SPK0");
}

TEST_CASE("normalization rejects a zero vector") {
    CHECK_THROWS_AS(portable::l2_normalize({0.0F, 0.0F}), std::invalid_argument);
}
