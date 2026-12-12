#include <doctest/doctest.h>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <thread>
#include <vector>
#include "funasr_portable/nano_protocol.hpp"
#include "funasr_portable/pcm_wav.hpp"
#include "funasr_portable/serve.hpp"

namespace {
struct SpeakerSession {
    std::filesystem::path root = std::filesystem::temp_directory_path() /
        ("funasr-native-speaker-" + std::to_string(
            std::chrono::steady_clock::now().time_since_epoch().count()));
    std::mutex mutex;
    std::condition_variable changed;
    std::vector<portable::ServeEvent> events;
    std::unique_ptr<portable::IServeBackend> backend;

    explicit SpeakerSession(const std::filesystem::path& model) {
        portable::AppConfig config;
        config.models_dir = root / "models";
        std::filesystem::create_directories(config.models_dir / "campplus");
        std::filesystem::copy_file(model, config.models_dir / "campplus/model.onnx");
        portable::ModelManifest manifest;
        manifest.digest = "native-speaker-test";
        backend = portable::make_native_serve_backend(config, manifest, FUNASR_SPEAKER_NANO_SIDECAR);
        backend->set_async_event_sink([this](portable::ServeEvent event) {
            std::lock_guard lock(mutex);
            events.push_back(std::move(event));
            changed.notify_all();
        });
    }
    ~SpeakerSession() {
        backend.reset();
        std::error_code ec;
        std::filesystem::remove_all(root, ec);
    }
    bool wait_for_segment(std::uint64_t sequence) {
        std::unique_lock lock(mutex);
        return changed.wait_for(lock, std::chrono::seconds(5), [&] {
            for (const auto& e : events) {
                if (e.type == "progress" && e.payload.at("completedSegments") == sequence) return true;
            }
            return false;
        });
    }
    bool failed() {
        std::lock_guard lock(mutex);
        for (const auto& e : events) if (e.type == "realtime.failed") return true;
        return false;
    }
    bool labeled(const std::string& id) {
        std::lock_guard lock(mutex);
        for (const auto& e : events) {
            if (e.type == "speaker.update" && e.payload.at("assignments").contains(id)) return true;
        }
        return false;
    }
    void write_wav(int samples) {
        const std::vector<std::int16_t> pcm(samples, 1000);
        std::ofstream out(root / "input.pcm", std::ios::binary);
        out.write(reinterpret_cast<const char*>(pcm.data()), pcm.size() * sizeof(std::int16_t));
        out.close();
        portable::finalize_pcm16_wav(root / "input.pcm", root / "input.wav");
    }
};
}

// Regression: short decoder ranges must preserve text, later PCM and labels in
// the SAME live session. Unique temp roots and the Nano protocol fixture are
// test-owned. Defaults to a tiny ONNX shape control; FUNASR_MODELS uses real
// pretrained CAM++ weights. No microphone/real VAD is exercised.
// FUNASR_MODELS=<model root> funasr_serve_integration_tests --test-case='native speaker*'
TEST_CASE("native speaker short replies preserve recording and later labels") {
    const char* models = std::getenv("FUNASR_MODELS");
    const auto model = models
        ? std::filesystem::path(models) / "campplus/model.onnx"
        : std::filesystem::path(FUNASR_TEST_SOURCE_DIR) / "tests/fixtures/speaker-valid.onnx";
    for (const auto samples : {8224, 15984, 16000}) {
        CAPTURE(samples);
        SpeakerSession session(model);
        session.backend->begin_realtime({"speaker-live", 16000, 1, true, session.root / "live"});
        session.backend->push_realtime(std::vector<std::int16_t>(samples, 1000));
        REQUIRE(session.wait_for_segment(1));
        CHECK_FALSE(session.failed());
        CHECK(session.labeled(portable::stable_nano_segment_id("speaker-live", 1, 0, samples))
              == (samples >= 16000));
        REQUIRE_NOTHROW(session.backend->push_realtime(std::vector<std::int16_t>(16000, 1000)));
        REQUIRE(session.wait_for_segment(2));
        CHECK_FALSE(session.failed());
        CHECK(std::filesystem::file_size(session.root / "live/audio.pcm") == (samples + 16000) * 2);
        session.backend->preserve_realtime();
        session.backend.reset();
        const auto second = portable::stable_nano_segment_id("speaker-live", 2, samples, samples + 16000);
        bool labeled = false;
        std::size_t finals = 0;
        for (const auto& e : session.events) {
            if (e.type == "final") { ++finals; CHECK(e.payload.at("text") == "short reply"); }
            if (e.type == "speaker.update" && e.payload.at("assignments").contains(second)) labeled = true;
        }
        CHECK(finals == 2);
        CHECK(labeled);
    }
}

// Always-on regression: valid ONNX fixture loads but throws at inference, so
// the actual CAM++ exception path must degrade without interrupting capture.
TEST_CASE("native speaker inference errors preserve live text and recording") {
    SpeakerSession session(std::filesystem::path(FUNASR_TEST_SOURCE_DIR) / "tests/fixtures/speaker-error.onnx");
    session.backend->begin_realtime({"speaker-live", 16000, 1, true, session.root / "live"});
    for (std::uint64_t sequence = 1; sequence <= 2; ++sequence) {
        REQUIRE_NOTHROW(session.backend->push_realtime(std::vector<std::int16_t>(16000, 1000)));
        REQUIRE(session.wait_for_segment(sequence));
        CHECK_FALSE(session.failed());
    }
    CHECK(std::filesystem::file_size(session.root / "live/audio.pcm") == 64000);
    session.backend->preserve_realtime();
    session.backend.reset();
    std::size_t finals = 0;
    for (const auto& e : session.events) {
        if (e.type == "final") { ++finals; CHECK(e.payload.at("text") == "short reply"); }
        CHECK(e.type != "speaker.update");
        CHECK(e.type != "realtime.failed");
    }
    CHECK(finals == 2);
}

// File finalization shares the embedding path. Covers both below-limit skip and
// inference failure; no external models required, and transcript must commit.
TEST_CASE("native speaker unavailable labels do not prevent file completion") {
    for (const int samples : {8224, 16000}) {
        CAPTURE(samples);
        SpeakerSession session(std::filesystem::path(FUNASR_TEST_SOURCE_DIR) / "tests/fixtures/speaker-error.onnx");
        session.write_wav(samples);
        std::atomic_bool cancelled{false};
        // Bound the red case: old code retries the observer exception forever.
        std::jthread deadline([&](std::stop_token stop) {
            std::mutex mutex;
            std::condition_variable_any changed;
            std::unique_lock lock(mutex);
            if (!changed.wait_for(lock, stop, std::chrono::seconds(5), [] { return false; })) {
                if (!stop.stop_requested()) cancelled.store(true);
            }
        });
        const auto result = session.backend->transcribe_file(
            {"speaker-file", session.root / "input.wav", session.root / "result", std::nullopt, true},
            cancelled, [](const auto&) {}, [](const auto&) {}, [] { return true; }
        );
        deadline.request_stop();
        CHECK(result.committed);
        REQUIRE(result.transcript.segments.size() == 1);
        CHECK(result.transcript.segments.front().text == "short reply");
        CHECK(result.transcript.segments.front().speaker.empty());
        CHECK(std::filesystem::is_regular_file(session.root / "result/transcript.json"));
    }
}
