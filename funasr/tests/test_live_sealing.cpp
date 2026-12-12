#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <filesystem>
#include <fstream>
#include <iterator>
#include <sstream>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "funasr_portable/cli.hpp"
#include "funasr_portable/live_artifacts.hpp"
#include "funasr_portable/live_commands.hpp"
#include "funasr_portable/nano_session.hpp"

namespace {

std::filesystem::path fresh_directory(const std::string& name) {
    const auto directory = std::filesystem::temp_directory_path() / name;
    std::error_code ignored;
    std::filesystem::remove_all(directory, ignored);
    std::filesystem::create_directories(directory);
    return directory;
}

std::string read_all(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    return {
        std::istreambuf_iterator<char>(input),
        std::istreambuf_iterator<char>(),
    };
}

void mark_completed(portable::NanoSessionStore& store) {
    const auto end = store.snapshot().captured_end_sample;
    store.update_vad_consumed(end);
    store.transition_to(portable::NanoSessionState::completed);
}

}  // namespace

TEST_CASE("offline live sealing is idempotent and never rewrites PCM") {
    const auto directory = fresh_directory("funasr-live-sealing-offline");
    {
        auto store = portable::NanoSessionStore::create(
            directory, "offline-seal", portable::NanoSessionSource::offline
        );
        store.append_pcm(std::vector<std::int16_t>(1600, 1234));
        mark_completed(store);
    }
    const auto pcm_before = read_all(directory / "audio.pcm");

    const auto first = portable::seal_live_session(directory);
    REQUIRE(first.tracks.size() == 1);
    CHECK(first.tracks[0].source == "microphone");
    CHECK(first.tracks[0].pcm_samples == 1600);
    CHECK(first.tracks[0].wav_path == directory / "recording-microphone.wav");
    CHECK(std::filesystem::file_size(first.tracks[0].wav_path) == 3244);
    CHECK(read_all(directory / "audio.pcm") == pcm_before);
    const auto manifest = portable::load_live_artifact_manifest(directory);
    REQUIRE(manifest.has_value());
    REQUIRE(manifest->artifacts.size() == 1);
    CHECK(manifest->artifacts[0].role == "authoritative");
    CHECK(manifest->artifacts[0].source == "microphone");
    CHECK(manifest->artifacts[0].path == "recording-microphone.wav");
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a"));
    const auto wav_before = read_all(first.tracks[0].wav_path);
    const auto preserved_write_time =
        std::filesystem::file_time_type::clock::now() - std::chrono::hours(1);
    std::filesystem::last_write_time(first.tracks[0].wav_path, preserved_write_time);

    const auto second = portable::seal_live_session(directory);
    CHECK(second.tracks.size() == 1);
    CHECK(read_all(first.tracks[0].wav_path) == wav_before);
    CHECK(std::filesystem::last_write_time(first.tracks[0].wav_path) ==
          preserved_write_time);
    CHECK(read_all(directory / "audio.pcm") == pcm_before);
}

TEST_CASE("online live sealing uses authoritative samples for both repaired tracks") {
    const auto directory = fresh_directory("funasr-live-sealing-online");
    {
        auto store = portable::NanoSessionStore::create(
            directory, "online-seal", portable::NanoSessionSource::online
        );
        store.append_conference_pcm(
            std::vector<std::int16_t>{1, 2},
            std::vector<std::int16_t>{10, 20}
        );
        mark_completed(store);
    }
    {
        std::ofstream microphone(
            directory / "audio-microphone.pcm", std::ios::binary | std::ios::app
        );
        microphone.put(3);
        microphone.put(0);
    }
    {
        std::ifstream input(directory / "session.json");
        auto metadata = nlohmann::json::parse(input);
        metadata["captured_end_sample"] = 3;
        metadata["vad_consumed_sample"] = 3;
        std::ofstream(directory / "session.json") << metadata.dump(2) << '\n';
    }

    const auto sealed = portable::seal_live_session(directory);
    REQUIRE(sealed.tracks.size() == 2);
    CHECK(sealed.tracks[0].pcm_samples == 3);
    CHECK(sealed.tracks[1].pcm_samples == 3);
    CHECK(std::filesystem::file_size(directory / "recording-microphone.wav") == 50);
    CHECK(std::filesystem::file_size(directory / "recording-system.wav") == 50);
    CHECK(std::filesystem::file_size(directory / "audio-microphone.pcm") == 6);
    CHECK(std::filesystem::file_size(directory / "audio-system.pcm") == 6);
}

TEST_CASE("live sealing rejects an undrained session without changing PCM") {
    const auto directory = fresh_directory("funasr-live-sealing-undrained");
    {
        auto store = portable::NanoSessionStore::create(
            directory, "undrained-seal", portable::NanoSessionSource::online
        );
        store.append_conference_pcm(
            std::vector<std::int16_t>{1, 2},
            std::vector<std::int16_t>{10, 20}
        );
        store.transition_to(portable::NanoSessionState::capture_stopped);
    }
    {
        std::ofstream microphone(
            directory / "audio-microphone.pcm", std::ios::binary | std::ios::app
        );
        microphone.put(3);
        microphone.put(0);
    }
    const auto microphone_before = read_all(directory / "audio-microphone.pcm");
    const auto system_before = read_all(directory / "audio-system.pcm");

    CHECK_THROWS_WITH(
        portable::seal_live_session(directory),
        "live session must be fully recovered before sealing"
    );
    CHECK(read_all(directory / "audio-microphone.pcm") == microphone_before);
    CHECK(read_all(directory / "audio-system.pcm") == system_before);
    CHECK_FALSE(std::filesystem::exists(directory / "recording-microphone.wav"));
}

TEST_CASE("live sealing can retry after WAV publication fails") {
    const auto directory = fresh_directory("funasr-live-sealing-retry");
    {
        auto store = portable::NanoSessionStore::create(
            directory, "retry-seal", portable::NanoSessionSource::offline
        );
        store.append_pcm(std::vector<std::int16_t>(200, 42));
        mark_completed(store);
    }
    const auto pcm_before = read_all(directory / "audio.pcm");
    std::filesystem::create_directory(directory / "recording-microphone.wav");

    CHECK_THROWS(portable::seal_live_session(directory));
    CHECK(read_all(directory / "audio.pcm") == pcm_before);
    CHECK_FALSE(std::filesystem::exists(directory / "recording-microphone.wav.tmp"));

    std::filesystem::remove(directory / "recording-microphone.wav");
    const auto retry = portable::seal_live_session(directory);
    CHECK(retry.tracks.size() == 1);
    CHECK(std::filesystem::is_regular_file(directory / "recording-microphone.wav"));
    CHECK(read_all(directory / "audio.pcm") == pcm_before);
}

TEST_CASE("inspect live command emits stable recovery JSON without models") {
    const auto directory = fresh_directory("funasr-live-inspection-command");
    {
        auto store = portable::NanoSessionStore::create(
            directory, "inspect-command", portable::NanoSessionSource::offline
        );
        store.append_pcm(std::vector<std::int16_t>(320, 42));
        store.transition_to(portable::NanoSessionState::capture_stopped);
    }
    std::ostringstream output;
    auto* previous = std::cout.rdbuf(output.rdbuf());

    const auto code = portable::run_inspect_live_command(directory, true);

    std::cout.rdbuf(previous);
    REQUIRE(code == 0);
    const auto event = nlohmann::json::parse(output.str());
    CHECK(event["kind"] == "live.inspection.completed");
    CHECK(event["sessionId"] == "inspect-command");
    CHECK(event["source"] == "offline");
    CHECK(event["state"] == "capture-stopped");
    CHECK(event["recoverable"] == true);
    CHECK(event["monoCompleteSamples"] == 320);
    CHECK(event["microphoneCompleteSamples"] == 0);
    CHECK(event["systemCompleteSamples"] == 0);
    CHECK(event["errorCode"] == "");
}

TEST_CASE("inspect-live CLI accepts a session directory without model configuration") {
    const auto directory = fresh_directory("funasr-live-inspection-cli");
    {
        auto store = portable::NanoSessionStore::create(
            directory, "inspect-cli", portable::NanoSessionSource::offline
        );
        store.append_pcm(std::vector<std::int16_t>(160, 42));
        store.transition_to(portable::NanoSessionState::capture_stopped);
    }
    std::ostringstream output;
    auto* previous = std::cout.rdbuf(output.rdbuf());

    const auto code = portable::run_cli({
        "funasr",
        "inspect-live",
        "--output",
        directory.string(),
        "--jsonl-events",
    });

    std::cout.rdbuf(previous);
    REQUIRE(code == 0);
    CHECK(nlohmann::json::parse(output.str())["sessionId"] == "inspect-cli");
}

TEST_CASE("continue-live CLI exposes the explicit continuation command") {
    std::ostringstream output;
    auto* previous = std::cout.rdbuf(output.rdbuf());

    const auto code = portable::run_cli({"funasr", "continue-live", "--help"});

    std::cout.rdbuf(previous);
    REQUIRE(code == 0);
    CHECK(output.str().find("Continue capture into an existing live session") !=
          std::string::npos);
}

TEST_CASE("listen CLI accepts the caller-owned durable session identity") {
    std::ostringstream output;
    auto* previous = std::cout.rdbuf(output.rdbuf());

    const auto code = portable::run_cli({"funasr", "listen", "--help"});

    std::cout.rdbuf(previous);
    REQUIRE(code == 0);
    CHECK(output.str().find("--session-id") != std::string::npos);
}
