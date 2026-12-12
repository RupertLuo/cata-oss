#include <doctest/doctest.h>

#include <stdexcept>

#include "funasr_portable/asr.hpp"

TEST_CASE("official sentence timestamp JSON becomes typed sentences") {
    const auto sentences = portable::parse_sentence_timestamps(R"([
        {
          "text_seg":"正 是 因 为",
          "punc":"，",
          "start":430,
          "end":1130,
          "ts_list":[[430,670],[670,810],[810,1030],[1030,1130]]
        }
    ])");

    REQUIRE(sentences.size() == 1);
    CHECK(sentences[0].text == "正是因为，");
    CHECK(sentences[0].punctuation == "，");
    CHECK(sentences[0].start_ms == 430);
    CHECK(sentences[0].end_ms == 1130);
    REQUIRE(sentences[0].token_timestamps.size() == 4);
    CHECK(sentences[0].token_timestamps.front().start_ms == 430);
    CHECK(sentences[0].token_timestamps.back().end_ms == 1130);
}

TEST_CASE("token timestamps accept the official pair-array format") {
    const auto timestamps = portable::parse_token_timestamps(
        "[[100,200],[200,500]]"
    );

    REQUIRE(timestamps.size() == 2);
    CHECK(timestamps[0].start_ms == 100);
    CHECK(timestamps[0].end_ms == 200);
    CHECK(timestamps[1].start_ms == 200);
    CHECK(timestamps[1].end_ms == 500);
}

TEST_CASE("empty official timestamp fields produce empty collections") {
    CHECK(portable::parse_token_timestamps("").empty());
    CHECK(portable::parse_sentence_timestamps("").empty());
}

TEST_CASE("malformed or decreasing timestamps are rejected") {
    CHECK_THROWS_AS(
        portable::parse_sentence_timestamps(
            R"([{"text_seg":"a","punc":"","start":50,"end":10,"ts_list":[]}])"
        ),
        std::runtime_error
    );
    CHECK_THROWS_AS(
        portable::parse_token_timestamps("not-json"),
        std::runtime_error
    );
    CHECK_THROWS_AS(
        portable::parse_token_timestamps("[[200,300],[100,150]]"),
        std::runtime_error
    );
}
