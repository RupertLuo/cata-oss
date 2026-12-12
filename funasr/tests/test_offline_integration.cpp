#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <cstdlib>
#include <filesystem>

#include "funasr_portable/asr.hpp"
#include "funasr_portable/audio.hpp"

TEST_CASE("official offline runtime transcribes the public sample") {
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
    portable::OfflineAsr asr(config, std::filesystem::u8path(model_root), true);
    const auto result = asr.transcribe(audio.samples);

    CHECK_FALSE(result.text.empty());
    CHECK(result.audio_ms > 0);
    REQUIRE_FALSE(result.sentences.empty());
    CHECK(result.sentences.front().start_ms >= 0);
    CHECK(result.sentences.back().end_ms >= result.sentences.front().start_ms);
}
