#include <doctest/doctest.h>

#include <utility>
#include <string>
#include <vector>

#include "funasr_portable/report.hpp"

namespace {

class FakeOfflineAsr final : public portable::IOfflineAsr {
public:
    explicit FakeOfflineAsr(portable::OfflineResult result) : result_(std::move(result)) {}

    portable::OfflineResult transcribe(std::span<const std::int16_t> pcm) override {
        samples_seen = pcm.size();
        return result_;
    }

    std::size_t samples_seen{};

private:
    portable::OfflineResult result_;
};

class FakeSpeakerLabeler final : public portable::ISpeakerLabeler {
public:
    void label(
        const portable::AudioBuffer& audio,
        std::vector<portable::Segment>& segments
    ) override {
        audio_ms = audio.duration_ms();
        for (auto& segment : segments) {
            segment.speaker = "SPK0";
        }
    }

    std::int64_t audio_ms{};
};

portable::AudioBuffer silence_ms(std::int64_t duration_ms) {
    portable::AudioBuffer audio;
    audio.samples.resize(static_cast<std::size_t>(duration_ms * 16));
    return audio;
}

}  // namespace

TEST_CASE("transcribe orchestration uses sentence timestamps as absolute segments") {
    FakeOfflineAsr asr({
        "你好。",
        {},
        {{"你好。", "。", 100, 900, {}}},
        1000,
        12,
    });
    const auto audio = silence_ms(1000);

    const auto transcript = portable::transcribe_audio(audio, asr, nullptr);

    REQUIRE(transcript.segments.size() == 1);
    CHECK(transcript.segments[0].start_ms == 100);
    CHECK(transcript.segments[0].end_ms == 900);
    CHECK(transcript.segments[0].speaker.empty());
    CHECK(transcript.inference_ms == 12);
    CHECK(asr.samples_seen == audio.samples.size());
}

TEST_CASE("text without sentence timestamps receives an explicit warning") {
    FakeOfflineAsr asr({"只有文本", {}, {}, 500, 4});

    const auto transcript = portable::transcribe_audio(silence_ms(500), asr, nullptr);

    REQUIRE(transcript.segments.size() == 1);
    CHECK(transcript.segments[0].start_ms == 0);
    CHECK(transcript.segments[0].end_ms == 500);
    CHECK(transcript.warnings == std::vector<std::string>{"missing_sentence_timestamps"});
}

TEST_CASE("speaker labeler receives decoded audio and generated segments") {
    FakeOfflineAsr asr({
        "一句。",
        {},
        {{"一句。", "。", 10, 400, {}}},
        500,
        3,
    });
    FakeSpeakerLabeler speaker;

    const auto transcript = portable::transcribe_audio(silence_ms(500), asr, &speaker);

    CHECK(speaker.audio_ms == 500);
    REQUIRE(transcript.segments.size() == 1);
    CHECK(transcript.segments[0].speaker == "SPK0");
}

TEST_CASE("transcribe stage callback reports only real work boundaries") {
    FakeOfflineAsr asr({"一句。", {}, {{"一句。", "。", 10, 400, {}}}, 500, 3});
    FakeSpeakerLabeler speaker;
    std::vector<std::string> stages;

    portable::transcribe_audio(
        silence_ms(500),
        asr,
        &speaker,
        [&](std::string_view stage) { stages.emplace_back(stage); }
    );

    CHECK(stages == std::vector<std::string>{"inference", "speaker"});
}
