#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include "funasr_portable/cloud_capture.hpp"
#include "funasr_portable/audio.hpp"
#include "funasr_portable/nano_pipeline.hpp"
#include <barrier>
#include <thread>
#include "funasr_portable/hash.hpp"
#include "funasr_portable/pcm_wav.hpp"
#include <chrono>
#include <fstream>

namespace {
struct TemporaryDirectory {
    std::filesystem::path path = std::filesystem::temp_directory_path() /
        ("catalyst-cloud-capture-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    TemporaryDirectory() { REQUIRE(std::filesystem::create_directory(path)); }
    ~TemporaryDirectory() { std::error_code ignored; std::filesystem::remove_all(path, ignored); }
};
portable::RealtimeStartRequest request(const std::filesystem::path& path, bool conference = false) {
    return {"cloud-session", 16000, 1, false, path, conference};
}
}

TEST_CASE("model-free capture persists before notification and does not claim ASR completion") {
    TemporaryDirectory root;
    const auto directory = root.path / "session";
    auto backend = portable::make_cloud_capture_backend();
    std::vector<portable::ServeEvent> events;
    backend->set_async_event_sink([&](auto event) {
        if (event.type == "capture.audio") {
            CHECK(std::filesystem::file_size(directory / "audio.pcm") == event.payload["endSample"].template get<std::uint64_t>() * 2);
        }
        events.push_back(event);
    });
    backend->begin_realtime(request(directory));
    backend->push_realtime(std::vector<std::int16_t>(1600, 10));
    CHECK_THROWS(portable::publish_cloud_capture_artifacts(directory, {.mixed_m4a = false}));
    backend->end_realtime();
    REQUIRE(events.size() == 2);
    CHECK(events[0].type == "capture.audio");
    CHECK(events[1].type == "capture.closed");
    const auto sealed = portable::publish_cloud_capture_artifacts(directory, {.mixed_m4a = false});
    CHECK(sealed.snapshot.state == portable::NanoSessionState::capture_stopped);
    CHECK(sealed.snapshot.vad_consumed_sample == 0);
    REQUIRE(sealed.manifest.artifacts.size() == 1);
    CHECK(sealed.manifest.artifacts[0].duration_samples == 1600);
    CHECK(portable::decode_audio(directory / "recording-microphone.wav").samples == std::vector<std::int16_t>(1600, 10));
    CHECK_THROWS(portable::publish_live_artifacts(directory, {.mixed_m4a = false}));
}

TEST_CASE("conference continuation preserves source tracks and publishes full playback") {
    TemporaryDirectory root;
    const auto directory = root.path / "session";
    {
        auto backend = portable::make_cloud_capture_backend();
        backend->begin_realtime(request(directory, true));
        backend->push_realtime_channels(std::vector<std::int16_t>(800, 20), std::vector<std::int16_t>(800, 40));
        backend->preserve_realtime();
    }
    auto backend = portable::make_cloud_capture_backend();
    backend->continue_realtime(request(directory, true));
    backend->push_realtime_channels(std::vector<std::int16_t>(800, 30), std::vector<std::int16_t>(800, 50));
    backend->end_realtime();
    const auto sealed = portable::publish_cloud_capture_artifacts(directory, {.mixed_m4a = false});
    REQUIRE(sealed.manifest.artifacts.size() == 2);
    auto microphone = portable::decode_audio(directory / "recording-microphone.wav").samples;
    auto system = portable::decode_audio(directory / "recording-system.wav").samples;
    REQUIRE(microphone.size() == 1600);
    REQUIRE(system.size() == 1600);
    CHECK(microphone.front() == 20); CHECK(microphone.back() == 30);
    CHECK(system.front() == 40); CHECK(system.back() == 50);
    const auto playback = portable::publish_cloud_capture_artifacts(directory, {.mixed_m4a = true});
    REQUIRE(playback.manifest.artifacts.size() == 1);
    CHECK(playback.manifest.artifacts[0].duration_samples == 1600);
    CHECK(playback.manifest.artifacts[0].container == "m4a");
}

TEST_CASE("cloud capture rejects legacy and mismatched sessions without modifying them") {
    TemporaryDirectory root;
    const auto directory = root.path / "legacy";
    auto store = portable::NanoSessionStore::create(directory, "legacy", portable::NanoSessionSource::offline);
    store.append_pcm(std::vector<std::int16_t>(160, 1));
    const auto hash = portable::sha256_file(directory / "session.json");
    auto backend = portable::make_cloud_capture_backend();
    CHECK_THROWS(backend->continue_realtime(request(directory)));
    CHECK_THROWS(portable::publish_cloud_capture_artifacts(directory, {.mixed_m4a = false}));
    CHECK(portable::sha256_file(directory / "session.json") == hash);
    const auto cloud = root.path / "cloud";
    backend->begin_realtime(request(cloud));
    backend->end_realtime();
    CHECK_THROWS(backend->continue_realtime(request(cloud, true)));
}

TEST_CASE("file normalization bounds duration without truncation or source mutation") {
    TemporaryDirectory root;
    const auto pcm = root.path / "original.pcm";
    {
        const std::vector<std::int16_t> samples(3200, 123);
        std::ofstream output(pcm, std::ios::binary);
        output.write(reinterpret_cast<const char*>(samples.data()), samples.size() * 2);
    }
    const auto input = root.path / "original.wav";
    portable::finalize_pcm16_wav(pcm, input, 16000, 1);
    const auto original_hash = portable::sha256_file(input);
    CHECK_THROWS(portable::prepare_cloud_audio(input, root.path / "too-long", 199));
    CHECK_FALSE(std::filesystem::exists(root.path / "too-long"));
    const auto prepared = portable::prepare_cloud_audio(input, root.path / "prepared", 200);
    CHECK(prepared.samples == 3200);
    CHECK(prepared.size_bytes == 6444);
    CHECK(portable::sha256_file(prepared.wav_path) == original_hash);
    CHECK_THROWS(portable::prepare_cloud_audio(input, root.path / "prepared"));
    CHECK(portable::sha256_file(input) == original_hash);
    CHECK(portable::sha256_file(prepared.wav_path) == original_hash);
}

TEST_CASE("two simultaneous starts cannot overwrite the winning capture") {
    TemporaryDirectory root;
    const auto directory = root.path / "session";
    std::barrier start(2);
    std::atomic<int> succeeded{0};
    const auto launch = [&] {
        auto backend = portable::make_cloud_capture_backend();
        start.arrive_and_wait();
        try {
            backend->begin_realtime(request(directory));
            backend->push_realtime(std::vector<std::int16_t>(160, 77));
            backend->end_realtime();
            ++succeeded;
        } catch (const std::exception&) {}
    };
    std::thread first(launch), second(launch);
    first.join(); second.join();
    CHECK(succeeded == 1);
    CHECK(portable::NanoSessionStore::inspect(directory).snapshot.captured_end_sample == 160);
    CHECK(std::filesystem::file_size(directory / "audio.pcm") == 320);
}

TEST_CASE("legacy Nano recovery refuses cloud sessions before spawning a model") {
    TemporaryDirectory root;
    const auto directory = root.path / "session";
    auto backend = portable::make_cloud_capture_backend();
    backend->begin_realtime(request(directory));
    backend->push_realtime(std::vector<std::int16_t>(160, 77));
    backend->end_realtime();
    const auto before = portable::sha256_file(directory / "session.json");
    portable::NanoSidecarClient::TransportFactory no_model = []() -> std::unique_ptr<portable::INanoSidecarTransport> {
        throw std::runtime_error("must_not_start_model");
    };
    CHECK_THROWS_WITH(portable::NanoMeetingPipeline::resume(directory, no_model, {}), "capture_engine_mismatch");
    CHECK_THROWS_WITH(portable::NanoMeetingPipeline::continue_capture(directory, no_model, {}), "capture_engine_mismatch");
    CHECK(portable::sha256_file(directory / "session.json") == before);
}
