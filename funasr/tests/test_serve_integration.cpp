#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <optional>
#include <set>
#include <span>
#include <string>
#include <tuple>
#include <vector>

#include "funasr_portable/audio.hpp"
#include "funasr_portable/serve.hpp"

namespace {

std::filesystem::path temporary_output() {
    const auto path = std::filesystem::temp_directory_path() /
        "funasr-serve-native-integration";
    std::error_code ignored;
    std::filesystem::remove_all(path, ignored);
    return path;
}

}  // namespace

TEST_CASE("native serve backend completes file and sequential realtime sessions") {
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
    config.models_dir = std::filesystem::u8path(model_root);
    config.threads = 4;
    portable::ModelManifest manifest;
    manifest.digest = "integration-manifest";
    auto backend = portable::make_native_serve_backend(
        config,
        manifest,
        temporary_output() / "funasr-nano-sidecar"
    );
    const auto output = temporary_output();

    std::atomic_bool cancelled{false};
    std::vector<std::string> stages;
    const auto file = backend->transcribe_file(
        {"file-1", std::filesystem::u8path(audio_path), output / "file", std::nullopt, false},
        cancelled,
        [&](const portable::FileProgress& progress) {
            stages.emplace_back(portable::file_stage_name(progress.stage));
        },
        [](const portable::FilePreviewSegment&) {},
        [] { return true; }
    );
    CHECK(file.transcript.audio_ms > 0);
    CHECK_FALSE(file.transcript.segments.empty());
    CHECK(std::filesystem::is_regular_file(output / "file/transcript.json"));
    CHECK(std::filesystem::is_regular_file(output / "file/transcript.md"));
    CHECK(std::filesystem::is_regular_file(output / "file/subtitles.srt"));
    CHECK(std::filesystem::is_regular_file(output / "file/run.log"));
    REQUIRE(stages.size() >= 5);
    CHECK(stages.front() == "validating");
    CHECK(stages[1] == "decoding");
    CHECK(stages[2] == "segmenting");
    CHECK(std::find(stages.begin(), stages.end(), "transcribing") != stages.end());
    CHECK(stages[stages.size() - 2] == "merging");
    CHECK(stages.back() == "writing");

    const auto audio = portable::decode_audio(std::filesystem::u8path(audio_path));
    for (int session_index = 0; session_index < 2; ++session_index) {
        const auto id = "live-" + std::to_string(session_index);
        backend->begin_realtime({id, 16000, 1, false, output / id});
        std::vector<portable::StreamEvent> events;
        const std::size_t chunk_sizes[]{17, 311, 997};
        std::size_t offset = 0;
        std::size_t chunk_index = 0;
        while (offset < audio.samples.size()) {
            const auto count = std::min(
                chunk_sizes[chunk_index++ % 3],
                audio.samples.size() - offset
            );
            auto part = backend->push_realtime(
                std::span<const std::int16_t>(audio.samples).subspan(offset, count)
            );
            events.insert(events.end(), part.begin(), part.end());
            offset += count;
        }
        auto tail = backend->end_realtime();
        events.insert(events.end(), tail.begin(), tail.end());
        CHECK_FALSE(events.empty());
        CHECK(std::filesystem::is_regular_file(output / id / "transcript.json"));

        std::set<std::tuple<std::string, std::int64_t, std::int64_t>> finals;
        for (const auto& event : events) {
            if (event.kind == portable::StreamEventKind::Final) {
                CHECK(finals.emplace(event.text, event.start_ms, event.end_ms).second);
            }
        }
    }

    std::error_code ignored;
    std::filesystem::remove_all(output, ignored);
}
