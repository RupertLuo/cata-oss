#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <cstdlib>
#include <filesystem>
#include <set>
#include <tuple>

#include "funasr_portable/audio.hpp"
#include "funasr_portable/streaming.hpp"

TEST_CASE("official two-pass runtime streams the public sample") {
#ifndef NDEBUG
    MESSAGE("official funasr.dll is Release-only; skip STL ABI integration in Debug");
    return;
#endif
    const char* model_root = std::getenv("FUNASR_MODELS");
    const char* audio_path = std::getenv("FUNASR_TEST_AUDIO");
    if (model_root == nullptr || audio_path == nullptr) {
        MESSAGE("set FUNASR_MODELS and FUNASR_TEST_AUDIO to run this opt-in smoke test");
        return;
    }

    portable::AppConfig config;
    config.threads = 4;
    const auto audio = portable::decode_audio(std::filesystem::u8path(audio_path));
    portable::StreamingAsr asr(config, std::filesystem::u8path(model_root), true);
    const auto benchmark = portable::run_paced_stream(audio, asr);

    CHECK_FALSE(benchmark.events.empty());
    CHECK(benchmark.first_text_ms >= 0.0);
    CHECK_FALSE(benchmark.feed_latency_ms.empty());

    std::int64_t previous_start = -1;
    std::set<std::tuple<std::string, std::int64_t, std::int64_t>> finals;
    for (const auto& event : benchmark.events) {
        if (event.kind != portable::StreamEventKind::Final) {
            continue;
        }
        CHECK(event.start_ms >= previous_start);
        CHECK(event.end_ms >= event.start_ms);
        previous_start = event.start_ms;
        CHECK(finals.emplace(event.text, event.start_ms, event.end_ms).second);
    }
}
