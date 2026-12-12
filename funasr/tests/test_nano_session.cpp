#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <filesystem>
#include <fstream>
#include <span>
#include <string>
#include <vector>

#include <nlohmann/json.hpp>

#include "funasr_portable/nano_session.hpp"

namespace {

std::filesystem::path fresh_session_root(const std::string& name) {
    const auto root = std::filesystem::temp_directory_path() / name;
    std::error_code error;
    std::filesystem::remove_all(root, error);
    std::filesystem::create_directories(root);
    return root;
}

nlohmann::json read_json(const std::filesystem::path& path) {
    std::ifstream input(path);
    return nlohmann::json::parse(input);
}

std::size_t line_count(const std::filesystem::path& path) {
    std::ifstream input(path);
    std::size_t count = 0;
    std::string line;
    while (std::getline(input, line)) {
        if (!line.empty()) {
            ++count;
        }
    }
    return count;
}

void append_pcm_bytes(
    const std::filesystem::path& path,
    std::span<const std::int16_t> samples,
    bool append_incomplete_byte = false
) {
    std::ofstream output(path, std::ios::binary | std::ios::app);
    for (const auto sample : samples) {
        const auto value = static_cast<std::uint16_t>(sample);
        output.put(static_cast<char>(value & 0xffU));
        output.put(static_cast<char>((value >> 8U) & 0xffU));
    }
    if (append_incomplete_byte) {
        output.put(static_cast<char>(0x7f));
    }
}

std::vector<std::int16_t> read_pcm_samples(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    const std::vector<unsigned char> bytes{
        std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()
    };
    REQUIRE((bytes.size() % sizeof(std::int16_t)) == 0);
    std::vector<std::int16_t> samples;
    samples.reserve(bytes.size() / sizeof(std::int16_t));
    for (std::size_t index = 0; index < bytes.size(); index += 2) {
        const auto value = static_cast<std::uint16_t>(bytes[index]) |
            (static_cast<std::uint16_t>(bytes[index + 1]) << 8U);
        samples.push_back(static_cast<std::int16_t>(value));
    }
    return samples;
}

std::string read_file_bytes(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    return {
        std::istreambuf_iterator<char>(input),
        std::istreambuf_iterator<char>()
    };
}

}  // namespace

TEST_CASE("Nano session creation writes a complete durable layout") {
    const auto root = fresh_session_root("funasr-nano-session-create");
    auto store = portable::NanoSessionStore::create(
        root / "meeting-a", "meeting-a", portable::NanoSessionSource::online
    );

    const auto snapshot = store.snapshot();
    CHECK(snapshot.schema_version == 1);
    CHECK(snapshot.session_id == "meeting-a");
    CHECK(snapshot.source == portable::NanoSessionSource::online);
    CHECK(snapshot.state == portable::NanoSessionState::capturing);
    CHECK(snapshot.sample_rate == 16000);
    CHECK(snapshot.captured_end_sample == 0);
    CHECK(std::filesystem::is_regular_file(root / "meeting-a/session.json"));
    CHECK(std::filesystem::is_regular_file(root / "meeting-a/audio.pcm"));
    CHECK(std::filesystem::is_regular_file(root / "meeting-a/audio-microphone.pcm"));
    CHECK(std::filesystem::is_regular_file(root / "meeting-a/audio-system.pcm"));
    CHECK(std::filesystem::is_regular_file(root / "meeting-a/segments.jsonl"));
    CHECK(std::filesystem::is_regular_file(root / "meeting-a/speaker-windows.jsonl"));
    CHECK(std::filesystem::is_regular_file(root / "meeting-a/transcript.md"));
}

TEST_CASE("online Nano session durably appends aligned microphone and system tracks") {
    const auto root = fresh_session_root("funasr-nano-session-conference");
    auto store = portable::NanoSessionStore::create(
        root / "meeting-online", "meeting-online", portable::NanoSessionSource::online
    );
    const std::vector<std::int16_t> microphone{10, 20, 30, 40};
    const std::vector<std::int16_t> system{100, 200, 300, 400};

    CHECK(store.append_conference_pcm(microphone, system) == 4);
    CHECK(std::filesystem::file_size(store.audio_path(
        portable::NanoAudioSource::microphone
    )) == 8);
    CHECK(std::filesystem::file_size(store.audio_path(
        portable::NanoAudioSource::system
    )) == 8);
    CHECK(store.snapshot().captured_end_sample == 4);
    CHECK_THROWS_WITH(
        store.append_conference_pcm(microphone, std::span(system).first(3)),
        "conference tracks must contain the same number of samples"
    );
}

TEST_CASE("Nano session publishes sample offsets only after PCM is appended") {
    const auto root = fresh_session_root("funasr-nano-session-append");
    auto store = portable::NanoSessionStore::create(
        root / "meeting-b", "meeting-b", portable::NanoSessionSource::offline
    );
    const std::vector<std::int16_t> samples{1, -2, 300, -400};

    CHECK(store.append_pcm(samples) == 4);
    CHECK(std::filesystem::file_size(store.audio_path()) == 8);
    CHECK(read_json(store.metadata_path())["captured_end_sample"] == 4);

    store.update_sidecar_ack(3);
    store.update_vad_consumed(2);
    CHECK(store.snapshot().sidecar_acked_sample == 3);
    CHECK(store.snapshot().vad_consumed_sample == 2);
    CHECK_THROWS_WITH(store.update_sidecar_ack(2), "sidecar acknowledgement cannot decrease");
    CHECK_THROWS_WITH(store.update_sidecar_ack(5), "sidecar acknowledgement exceeds captured audio");
}

TEST_CASE("Nano session recovers PCM written before a metadata checkpoint") {
    const auto root = fresh_session_root("funasr-nano-session-recover-audio");
    const auto directory = root / "meeting-c";
    {
        auto store = portable::NanoSessionStore::create(
            directory, "meeting-c", portable::NanoSessionSource::file
        );
        const std::vector<std::int16_t> samples{10, 20};
        CHECK(store.append_pcm(samples) == 2);
    }

    {
        std::ofstream audio(directory / "audio.pcm", std::ios::binary | std::ios::app);
        const char extra[] = {30, 0, 40, 0};
        audio.write(extra, sizeof(extra));
    }
    std::ofstream(directory / "session.json.tmp") << "{truncated";

    auto recovered = portable::NanoSessionStore::open(directory);
    CHECK(recovered.snapshot().captured_end_sample == 4);
    CHECK(read_json(directory / "session.json")["captured_end_sample"] == 4);
    CHECK_FALSE(std::filesystem::exists(directory / "session.json.tmp"));
}

TEST_CASE("Nano session truncates an incomplete PCM sample during recovery") {
    const auto root = fresh_session_root("funasr-nano-session-recover-byte");
    const auto directory = root / "meeting-d";
    {
        auto store = portable::NanoSessionStore::create(
            directory, "meeting-d", portable::NanoSessionSource::file
        );
        const std::vector<std::int16_t> samples{10};
        store.append_pcm(samples);
    }
    std::ofstream(directory / "audio.pcm", std::ios::binary | std::ios::app).put('x');

    auto recovered = portable::NanoSessionStore::open(directory);
    CHECK(std::filesystem::file_size(recovered.audio_path()) == 2);
    CHECK(recovered.snapshot().captured_end_sample == 1);
}

TEST_CASE("Nano live inspection reports complete offline PCM without modifying files") {
    const auto root = fresh_session_root("funasr-nano-session-inspect-offline");
    const auto directory = root / "meeting-inspect-offline";
    {
        auto store = portable::NanoSessionStore::create(
            directory,
            "meeting-inspect-offline",
            portable::NanoSessionSource::offline
        );
        const std::vector<std::int16_t> samples{10, 20, 30};
        store.append_pcm(samples);
        store.transition_to(portable::NanoSessionState::capture_stopped);
    }
    std::ofstream(directory / "audio.pcm", std::ios::binary | std::ios::app).put('x');
    const auto metadata_before = read_file_bytes(directory / "session.json");
    const auto audio_before = read_file_bytes(directory / "audio.pcm");

    const auto inspection = portable::NanoSessionStore::inspect(directory);

    CHECK(inspection.snapshot.session_id == "meeting-inspect-offline");
    CHECK(inspection.snapshot.source == portable::NanoSessionSource::offline);
    CHECK(inspection.snapshot.state == portable::NanoSessionState::capture_stopped);
    CHECK(inspection.mono_complete_samples == 3);
    CHECK(inspection.microphone_complete_samples == 0);
    CHECK(inspection.system_complete_samples == 0);
    CHECK(inspection.recoverable);
    CHECK(inspection.error_code.empty());
    CHECK(read_file_bytes(directory / "session.json") == metadata_before);
    CHECK(read_file_bytes(directory / "audio.pcm") == audio_before);
}

TEST_CASE("Nano live inspection reports online track health without creating files") {
    const auto root = fresh_session_root("funasr-nano-session-inspect-online");

    SUBCASE("both online tracks are present") {
        const auto directory = root / "healthy";
        {
            auto store = portable::NanoSessionStore::create(
                directory, "healthy", portable::NanoSessionSource::online
            );
            const std::vector<std::int16_t> microphone{1, 2, 3};
            const std::vector<std::int16_t> system{10, 20};
            append_pcm_bytes(store.audio_path(portable::NanoAudioSource::microphone),
                             microphone);
            append_pcm_bytes(store.audio_path(portable::NanoAudioSource::system), system);
            store.transition_to(portable::NanoSessionState::capture_stopped);
        }

        const auto inspection = portable::NanoSessionStore::inspect(directory);

        CHECK(inspection.microphone_complete_samples == 3);
        CHECK(inspection.system_complete_samples == 2);
        CHECK(inspection.recoverable);
        CHECK(inspection.error_code.empty());
    }

    SUBCASE("a required online track is missing") {
        const auto directory = root / "missing-system";
        {
            auto store = portable::NanoSessionStore::create(
                directory, "missing-system", portable::NanoSessionSource::online
            );
            const std::vector<std::int16_t> microphone{1, 2};
            append_pcm_bytes(store.audio_path(portable::NanoAudioSource::microphone),
                             microphone);
            store.transition_to(portable::NanoSessionState::capture_stopped);
        }
        std::filesystem::remove(directory / "audio-system.pcm");

        const auto inspection = portable::NanoSessionStore::inspect(directory);

        CHECK_FALSE(inspection.recoverable);
        CHECK(inspection.error_code == "live_system_audio_missing");
        CHECK_FALSE(std::filesystem::exists(directory / "audio-system.pcm"));
    }

    SUBCASE("all tracks are empty") {
        const auto directory = root / "empty";
        {
            auto store = portable::NanoSessionStore::create(
                directory, "empty", portable::NanoSessionSource::online
            );
            store.transition_to(portable::NanoSessionState::capture_stopped);
        }

        const auto inspection = portable::NanoSessionStore::inspect(directory);

        CHECK_FALSE(inspection.recoverable);
        CHECK(inspection.error_code == "live_audio_empty");
    }
}

TEST_CASE("online Nano recovery preserves the longer complete crash-boundary track") {
    struct Scenario {
        const char* name;
        std::vector<std::int16_t> microphone;
        std::vector<std::int16_t> system;
    };
    const std::vector<Scenario> scenarios{
        {"before either append", {}, {}},
        {"after microphone append", {11, 22, 33}, {}},
        {"after both appends", {11, 22}, {101, 202}},
    };

    for (const auto& scenario : scenarios) {
        CAPTURE(scenario.name);
        const auto root = fresh_session_root(
            std::string("funasr-nano-session-online-boundary-") + scenario.name
        );
        const auto directory = root / "meeting-online-boundary";
        {
            auto store = portable::NanoSessionStore::create(
                directory,
                "meeting-online-boundary",
                portable::NanoSessionSource::online
            );
        }
        append_pcm_bytes(directory / "audio-microphone.pcm", scenario.microphone);
        append_pcm_bytes(directory / "audio-system.pcm", scenario.system);

        auto recovered = portable::NanoSessionStore::open(directory);
        const auto snapshot = recovered.snapshot();
        const auto expected_samples = std::max(
            scenario.microphone.size(), scenario.system.size()
        );
        auto expected_microphone = scenario.microphone;
        auto expected_system = scenario.system;
        expected_microphone.resize(expected_samples, 0);
        expected_system.resize(expected_samples, 0);

        CHECK(snapshot.captured_end_sample == expected_samples);
        CHECK(snapshot.track_recovery.microphone_original_samples ==
              scenario.microphone.size());
        CHECK(snapshot.track_recovery.system_original_samples == scenario.system.size());
        CHECK(snapshot.track_recovery.microphone_padded_samples ==
              expected_samples - scenario.microphone.size());
        CHECK(snapshot.track_recovery.system_padded_samples ==
              expected_samples - scenario.system.size());
        CHECK(read_pcm_samples(directory / "audio-microphone.pcm") == expected_microphone);
        CHECK(read_pcm_samples(directory / "audio-system.pcm") == expected_system);

        const auto metadata = read_json(directory / "session.json");
        CHECK(metadata["track_recovery"]["microphone_original_samples"] ==
              scenario.microphone.size());
        CHECK(metadata["track_recovery"]["system_original_samples"] ==
              scenario.system.size());
        CHECK(metadata["track_recovery"]["microphone_padded_samples"] ==
              expected_samples - scenario.microphone.size());
        CHECK(metadata["track_recovery"]["system_padded_samples"] ==
              expected_samples - scenario.system.size());
    }
}

TEST_CASE("online Nano recovery removes only incomplete PCM16 bytes before padding") {
    const auto root = fresh_session_root("funasr-nano-session-online-odd-bytes");

    SUBCASE("microphone has the incomplete byte") {
        const auto directory = root / "microphone-odd";
        {
            auto store = portable::NanoSessionStore::create(
                directory, "microphone-odd", portable::NanoSessionSource::online
            );
        }
        const std::vector<std::int16_t> microphone{7, 8};
        const std::vector<std::int16_t> system{70};
        append_pcm_bytes(directory / "audio-microphone.pcm", microphone, true);
        append_pcm_bytes(directory / "audio-system.pcm", system);

        auto recovered = portable::NanoSessionStore::open(directory);
        CHECK(recovered.snapshot().captured_end_sample == 2);
        CHECK(recovered.snapshot().track_recovery.microphone_original_samples == 2);
        CHECK(recovered.snapshot().track_recovery.system_original_samples == 1);
        CHECK(recovered.snapshot().track_recovery.microphone_padded_samples == 0);
        CHECK(recovered.snapshot().track_recovery.system_padded_samples == 1);
        CHECK(read_pcm_samples(directory / "audio-microphone.pcm") == microphone);
        CHECK(read_pcm_samples(directory / "audio-system.pcm") ==
              std::vector<std::int16_t>{70, 0});
    }

    SUBCASE("system has the incomplete byte") {
        const auto directory = root / "system-odd";
        {
            auto store = portable::NanoSessionStore::create(
                directory, "system-odd", portable::NanoSessionSource::online
            );
        }
        const std::vector<std::int16_t> microphone{7};
        const std::vector<std::int16_t> system{70, 80};
        append_pcm_bytes(directory / "audio-microphone.pcm", microphone);
        append_pcm_bytes(directory / "audio-system.pcm", system, true);

        auto recovered = portable::NanoSessionStore::open(directory);
        CHECK(recovered.snapshot().captured_end_sample == 2);
        CHECK(recovered.snapshot().track_recovery.microphone_original_samples == 1);
        CHECK(recovered.snapshot().track_recovery.system_original_samples == 2);
        CHECK(recovered.snapshot().track_recovery.microphone_padded_samples == 1);
        CHECK(recovered.snapshot().track_recovery.system_padded_samples == 0);
        CHECK(read_pcm_samples(directory / "audio-microphone.pcm") ==
              std::vector<std::int16_t>{7, 0});
        CHECK(read_pcm_samples(directory / "audio-system.pcm") == system);
    }
}

TEST_CASE("Nano segment append is stable and idempotent across restart") {
    const auto root = fresh_session_root("funasr-nano-session-segments");
    const auto directory = root / "meeting-e";
    auto store = portable::NanoSessionStore::create(
        directory, "meeting-e", portable::NanoSessionSource::online
    );
    portable::NanoSessionSegment segment;
    segment.sequence = 7;
    segment.start_sample = 16000;
    segment.end_sample = 32000;
    segment.decoder_start_sample = 11200;
    segment.decoder_end_sample = 38400;
    segment.text = "测试";
    segment.source = portable::NanoAudioSource::system;
    segment.speaker = "SPK0";
    segment.speaker_committed = false;

    const auto expected_id = portable::stable_nano_segment_id(
        "meeting-e", segment.sequence, segment.start_sample, segment.end_sample
    );
    CHECK(expected_id.size() == 24);
    CHECK(store.append_segment(segment));
    CHECK_FALSE(store.append_segment(segment));
    CHECK(line_count(store.segments_path()) == 1);
    CHECK(store.snapshot().nano_completed_sequence == 7);

    auto reopened = portable::NanoSessionStore::open(directory);
    CHECK_FALSE(reopened.append_segment(segment));
    CHECK(line_count(reopened.segments_path()) == 1);
    const auto record = read_json(reopened.segments_path());
    CHECK(record["segment_id"] == expected_id);
    CHECK(record["start_sample"] == 16000);
    CHECK(record["end_sample"] == 32000);
    CHECK(record["source"] == "system");
}

TEST_CASE("Nano session metadata has no meeting duration or speaker ceiling") {
    const auto root = fresh_session_root("funasr-nano-session-unbounded");
    auto store = portable::NanoSessionStore::create(
        root / "meeting-f", "meeting-f", portable::NanoSessionSource::offline
    );
    store.update_speaker_commit_sample(16000ULL * 60ULL * 60ULL * 24ULL);

    const auto metadata = read_json(store.metadata_path());
    CHECK_FALSE(metadata.contains("duration_limit"));
    CHECK_FALSE(metadata.contains("max_speakers"));
    CHECK(metadata["speaker_commit_sample"] == 16000ULL * 60ULL * 60ULL * 24ULL);
}

TEST_CASE("Nano session drops only a truncated final journal record") {
    const auto root = fresh_session_root("funasr-nano-session-truncated-journal");
    const auto directory = root / "meeting-g";
    {
        auto store = portable::NanoSessionStore::create(
            directory, "meeting-g", portable::NanoSessionSource::file
        );
        portable::NanoSessionSegment segment;
        segment.sequence = 1;
        segment.start_sample = 100;
        segment.end_sample = 200;
        segment.decoder_start_sample = 50;
        segment.decoder_end_sample = 250;
        segment.text = "完整记录";
        CHECK(store.append_segment(segment));
    }
    std::ofstream(directory / "segments.jsonl", std::ios::binary | std::ios::app)
        << "{\"segment_id\":\"truncated";

    auto recovered = portable::NanoSessionStore::open(directory);
    CHECK(line_count(recovered.segments_path()) == 1);
    CHECK(recovered.snapshot().nano_completed_sequence == 1);
}

TEST_CASE("Nano speaker window commits are durable and idempotent across restart") {
    const auto root = fresh_session_root("funasr-nano-session-speaker-windows");
    const auto directory = root / "meeting-speakers";
    portable::NanoSpeakerWindowCommit commit{
        .window_id = "microphone:0-100",
        .source = "microphone",
        .committed_through_sample = 100,
        .assignments = {{"segment-a", "MIC-SPK0"}, {"segment-b", "MIC-SPK1"}},
    };
    {
        auto store = portable::NanoSessionStore::create(
            directory, "meeting-speakers", portable::NanoSessionSource::online
        );
        CHECK(store.append_speaker_window(commit));
        CHECK_FALSE(store.append_speaker_window(commit));
        CHECK(line_count(store.speaker_windows_path()) == 1);
    }
    std::ofstream(directory / "speaker-windows.jsonl", std::ios::binary | std::ios::app)
        << "{\"schema_version\":1,\"window_id\":\"truncated";

    auto reopened = portable::NanoSessionStore::open(directory);
    CHECK(line_count(reopened.speaker_windows_path()) == 1);
    CHECK_FALSE(reopened.append_speaker_window(commit));
    CHECK(reopened.snapshot().speaker_commit_sample == 100);

    const auto record = read_json(reopened.speaker_windows_path());
    CHECK(record.size() == 5);
    CHECK(record["schema_version"] == 1);
    CHECK(record["window_id"] == "microphone:0-100");
    CHECK(record["source"] == "microphone");
    CHECK(record["committed_through_sample"] == 100);
    CHECK(record["assignments"]["segment-a"] == "MIC-SPK0");
    CHECK(record["assignments"]["segment-b"] == "MIC-SPK1");
}
