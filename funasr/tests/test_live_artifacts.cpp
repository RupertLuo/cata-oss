#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>
#include <nlohmann/json.hpp>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <numeric>
#include <string>
#include <string_view>
#include <vector>

#ifdef _WIN32
#include <Windows.h>
#endif

#include "funasr_portable/audio.hpp"
#include "funasr_portable/hash.hpp"
#include "funasr_portable/live_artifacts.hpp"
#include "funasr_portable/live_m4a_writer.hpp"
#include "funasr_portable/m4a_export.hpp"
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

std::string utf8_bytes(const std::u8string& value) {
    return {
        reinterpret_cast<const char*>(value.data()),
        value.size(),
    };
}

void write_manifest_json(
    const std::filesystem::path& directory,
    const std::string& numeric_field,
    const std::string& numeric_value
) {
    std::ofstream output(directory / "artifacts.json", std::ios::binary | std::ios::trunc);
    output << "{\n"
           << "  \"schema_version\": 1,\n"
           << "  \"session_id\": \"meeting-artifacts\",\n"
           << "  \"artifacts\": [{\n"
           << "    \"role\": \"authoritative\",\n"
           << "    \"source\": \"microphone\",\n"
           << "    \"path\": \"recording-microphone.wav\",\n"
           << "    \"container\": \"wav\",\n"
           << "    \"codec\": \"pcm_s16le\",\n"
           << "    \"sample_rate\": " << (numeric_field == "sample_rate" ? numeric_value : "16000") << ",\n"
           << "    \"channels\": " << (numeric_field == "channels" ? numeric_value : "1") << ",\n"
           << "    \"duration_samples\": "
           << (numeric_field == "duration_samples" ? numeric_value : "320") << ",\n"
           << "    \"byte_size\": " << (numeric_field == "byte_size" ? numeric_value : "684") << ",\n"
           << "    \"sha256\": \"" << std::string(64, 'a') << "\"\n"
           << "  }]\n"
           << "}\n";
}

void write_manifest_path_json(
    const std::filesystem::path& directory,
    std::string_view path_value
) {
    std::ofstream output(directory / "artifacts.json", std::ios::binary | std::ios::trunc);
    output << "{\n"
           << "  \"schema_version\": 1,\n"
           << "  \"session_id\": \"meeting-artifacts\",\n"
           << "  \"artifacts\": [{\n"
           << "    \"role\": \"authoritative\",\n"
           << "    \"source\": \"microphone\",\n"
           << "    \"path\": " << path_value << ",\n"
           << "    \"container\": \"wav\",\n"
           << "    \"codec\": \"pcm_s16le\",\n"
           << "    \"sample_rate\": 16000,\n"
           << "    \"channels\": 1,\n"
           << "    \"duration_samples\": 320,\n"
           << "    \"byte_size\": 684,\n"
           << "    \"sha256\": \"" << std::string(64, 'a') << "\"\n"
           << "  }]\n"
           << "}\n";
}

portable::LiveArtifactManifest valid_manifest() {
    return {
        .schema_version = 1,
        .session_id = "meeting-artifacts",
        .artifacts = {{
            .role = "authoritative",
            .source = "microphone",
            .path = "recording-microphone.wav",
            .container = "wav",
            .codec = "pcm_s16le",
            .sample_rate = 16000,
            .channels = 1,
            .duration_samples = 320,
            .byte_size = 684,
            .sha256 = std::string(64, 'a'),
        }},
    };
}

void complete_session(portable::NanoSessionStore& store) {
    const auto end = store.snapshot().captured_end_sample;
    store.update_sidecar_ack(end);
    store.update_vad_consumed(end);
    store.transition_to(portable::NanoSessionState::completed);
}

void create_live_session(
    const std::filesystem::path& directory,
    const std::string& session_id,
    portable::NanoSessionSource source,
    std::uint64_t samples = 8192
) {
    auto store = portable::NanoSessionStore::create(directory, session_id, source);
    if (source == portable::NanoSessionSource::online) {
        store.append_conference_pcm(
            std::vector<std::int16_t>(samples, 12000),
            std::vector<std::int16_t>(samples, 4000)
        );
    } else {
        store.append_pcm(std::vector<std::int16_t>(samples, -10000));
    }
    complete_session(store);
}

void create_offline_session(
    const std::filesystem::path& directory,
    const std::string& session_id,
    std::int16_t value,
    std::uint64_t samples = 8192
) {
    auto store = portable::NanoSessionStore::create(
        directory, session_id, portable::NanoSessionSource::offline
    );
    store.append_pcm(std::vector<std::int16_t>(samples, value));
    complete_session(store);
}

void write_constant_pcm(
    const std::filesystem::path& path,
    std::uint64_t samples,
    std::int16_t value
) {
    std::ofstream output(path, std::ios::binary | std::ios::trunc);
    REQUIRE(output.good());
    for (std::uint64_t index = 0; index < samples; ++index) {
        const auto bits = static_cast<std::uint16_t>(value);
        output.put(static_cast<char>(bits & 0xffU));
        output.put(static_cast<char>((bits >> 8U) & 0xffU));
    }
    REQUIRE(output.good());
}

const portable::LiveArtifact& find_artifact(
    const portable::LiveArtifactManifest& manifest,
    std::string_view role,
    std::string_view source
) {
    const auto found = std::find_if(
        manifest.artifacts.begin(), manifest.artifacts.end(),
        [&](const auto& artifact) {
            return artifact.role == role && artifact.source == source;
        }
    );
    REQUIRE(found != manifest.artifacts.end());
    return *found;
}

void check_committed_artifact(
    const std::filesystem::path& directory,
    const portable::LiveArtifact& artifact,
    std::uint64_t duration_samples
) {
    CHECK(artifact.path.is_relative());
    CHECK(artifact.sample_rate == 16000);
    CHECK(artifact.channels == 1);
    CHECK(artifact.duration_samples == duration_samples);
    const auto path = directory / artifact.path;
    REQUIRE(std::filesystem::is_regular_file(path));
    CHECK(artifact.byte_size == std::filesystem::file_size(path));
    CHECK(artifact.sha256 == portable::sha256_file(path));
}

double steady_average(const portable::AudioBuffer& audio) {
    REQUIRE(audio.samples.size() > 4096);
    const auto begin = audio.samples.begin() + 2048;
    const auto end = audio.samples.end() - 1024;
    const auto sum = std::accumulate(begin, end, std::int64_t{});
    return static_cast<double>(sum) / static_cast<double>(end - begin);
}

}  // namespace

TEST_CASE("publication adopts a capture-produced live M4A without re-encoding") {
    const auto directory = fresh_directory("funasr-live-publish-capture-m4a");
    const std::vector<std::int16_t> samples(8192, 3210);
    auto store = portable::NanoSessionStore::create(
        directory, "publish-capture-m4a", portable::NanoSessionSource::offline
    );
    auto writer = portable::LiveM4aWriter::create(
        directory, "publish-capture-m4a", portable::NanoSessionSource::offline
    );
    store.append_pcm(samples);
    writer->append_mono(samples);
    writer->finish(samples.size());
    complete_session(store);
    const auto before = read_all(directory / "recording.m4a");
    const auto modified = std::filesystem::last_write_time(directory / "recording.m4a");

    const auto publication = portable::publish_live_artifacts(directory, {});

    CHECK(publication.manifest.artifacts.size() == 1);
    CHECK(read_all(directory / "recording.m4a") == before);
    CHECK(std::filesystem::last_write_time(directory / "recording.m4a") == modified);
}

TEST_CASE("online publication exposes only mixed AAC playback") {
    const auto directory = fresh_directory("funasr-live-publish-online");
    create_live_session(
        directory, "publish-online", portable::NanoSessionSource::online
    );

    const auto publication = portable::publish_live_artifacts(directory, {});

    CHECK(publication.snapshot.session_id == "publish-online");
    CHECK(publication.manifest_path == directory / "artifacts.json");
    CHECK(publication.manifest.artifacts.size() == 1);
    const auto& playback = find_artifact(
        publication.manifest, "playback", "mixed"
    );
    CHECK(playback.path == "recording.m4a");
    CHECK(playback.container == "m4a");
    CHECK(playback.codec == "aac");
    check_committed_artifact(directory, playback, 8192);
    CHECK(std::filesystem::is_regular_file(directory / "audio-microphone.pcm"));
    CHECK(std::filesystem::is_regular_file(directory / "audio-system.pcm"));
    CHECK(portable::verify_m4a_export(directory / playback.path, 8192).byte_size ==
          playback.byte_size);
    const auto average = steady_average(
        portable::decode_audio(directory / playback.path)
    );
    CHECK(average > 6000.0);
    CHECK(average < 10000.0);
    CHECK(portable::load_live_artifact_manifest(directory) == publication.manifest);
    CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json.tmp"));
    CHECK_FALSE(std::filesystem::exists(
        directory / ".recording.m4a.provenance.json.tmp"
    ));
}

TEST_CASE("offline publication exposes only microphone AAC playback") {
    const auto directory = fresh_directory("funasr-live-publish-offline");
    create_live_session(
        directory, "publish-offline", portable::NanoSessionSource::offline
    );

    const auto publication = portable::publish_live_artifacts(directory, {});

    REQUIRE(publication.manifest.artifacts.size() == 1);
    const auto& playback = find_artifact(
        publication.manifest, "playback", "microphone"
    );
    check_committed_artifact(directory, playback, 8192);
    CHECK(std::filesystem::is_regular_file(directory / "audio.pcm"));
    CHECK(playback.codec == "aac");
    const auto average = steady_average(
        portable::decode_audio(directory / playback.path)
    );
    CHECK(average < -8000.0);
    CHECK(average > -12000.0);
}

TEST_CASE("M4A publication retains authoritative PCM but no WAV files") {
    const auto directory = fresh_directory("funasr-live-publish-m4a-no-wav");
    create_live_session(
        directory, "publish-m4a-no-wav", portable::NanoSessionSource::online
    );
    std::ofstream(directory / "recording-microphone.wav", std::ios::binary)
        << "stale microphone WAV";
    std::ofstream(directory / "recording-system.wav", std::ios::binary)
        << "stale system WAV";

    const auto publication = portable::publish_live_artifacts(directory, {});

    REQUIRE(publication.manifest.artifacts.size() == 1);
    CHECK(std::none_of(
        publication.manifest.artifacts.begin(), publication.manifest.artifacts.end(),
        [](const auto& artifact) {
            return artifact.container == "wav" || artifact.path.extension() == ".wav";
        }
    ));
    CHECK_FALSE(std::filesystem::exists(directory / "recording-microphone.wav"));
    CHECK_FALSE(std::filesystem::exists(directory / "recording-system.wav"));
    CHECK(std::filesystem::is_regular_file(directory / "recording.m4a"));
    CHECK(std::filesystem::is_regular_file(directory / "audio-microphone.pcm"));
    CHECK(std::filesystem::is_regular_file(directory / "audio-system.pcm"));
}

TEST_CASE("publication does not adopt an M4A copied from another session") {
    const auto root = fresh_directory("funasr-live-publish-cross-session-m4a");
    const auto first_directory = root / "first";
    const auto second_directory = root / "second";
    create_offline_session(first_directory, "publish-first", 10000);
    create_offline_session(second_directory, "publish-second", -10000);
    const auto first = portable::publish_live_artifacts(first_directory, {});
    const auto& first_m4a = find_artifact(
        first.manifest, "playback", "microphone"
    );
    const auto copied_bytes = read_all(first_directory / first_m4a.path);
    const auto second_m4a_path = second_directory / "recording.m4a";
    std::filesystem::copy_file(first_directory / first_m4a.path, second_m4a_path);
    const auto copied_time = std::filesystem::file_time_type::clock::now() -
        std::chrono::hours(2);
    std::filesystem::last_write_time(second_m4a_path, copied_time);
    REQUIRE_FALSE(std::filesystem::exists(second_directory / "artifacts.json"));

    const auto second = portable::publish_live_artifacts(second_directory, {});
    const auto& second_m4a = find_artifact(
        second.manifest, "playback", "microphone"
    );

    CHECK(read_all(second_m4a_path) != copied_bytes);
    CHECK(std::filesystem::last_write_time(second_m4a_path) != copied_time);
    CHECK(second_m4a.sha256 == portable::sha256_file(second_m4a_path));
    const auto average = steady_average(portable::decode_audio(second_m4a_path));
    CHECK(average < -8000.0);
    CHECK(average > -12000.0);
}

TEST_CASE("publication rebuilds playback when authoritative PCM changes at equal length") {
    const auto directory = fresh_directory("funasr-live-publish-pcm-replaced");
    create_offline_session(directory, "publish-pcm-replaced", 10000);
    const auto first = portable::publish_live_artifacts(directory, {});
    const auto pcm_path = directory / "audio.pcm";
    const auto m4a_path = directory / find_artifact(
        first.manifest, "playback", "microphone"
    ).path;
    const auto previous_pcm = read_all(pcm_path);
    const auto previous_m4a = read_all(m4a_path);
    write_constant_pcm(pcm_path, 8192, -10000);

    const auto republished = portable::publish_live_artifacts(directory, {});
    const auto& m4a = find_artifact(
        republished.manifest, "playback", "microphone"
    );

    CHECK(read_all(pcm_path) != previous_pcm);
    CHECK(read_all(m4a_path) != previous_m4a);
    check_committed_artifact(directory, m4a, 8192);
    const auto average = steady_average(portable::decode_audio(m4a_path));
    CHECK(average < -8000.0);
    CHECK(average > -12000.0);
}

TEST_CASE("publication retries and requested artifact set switches are idempotent") {
    const auto directory = fresh_directory("funasr-live-publish-idempotent");
    create_live_session(
        directory, "publish-idempotent", portable::NanoSessionSource::online
    );
    const auto microphone_pcm = directory / "audio-microphone.pcm";
    const auto system_pcm = directory / "audio-system.pcm";
    const auto microphone_pcm_hash = portable::sha256_file(microphone_pcm);
    const auto system_pcm_hash = portable::sha256_file(system_pcm);
    const auto first = portable::publish_live_artifacts(directory, {});
    std::vector<std::filesystem::path> paths{directory / "artifacts.json"};
    for (const auto& artifact : first.manifest.artifacts) {
        paths.push_back(directory / artifact.path);
    }
    std::vector<std::string> bytes;
    std::vector<std::filesystem::file_time_type> times;
    for (std::size_t index = 0; index < paths.size(); ++index) {
        const auto time = std::filesystem::file_time_type::clock::now() -
            std::chrono::hours(static_cast<int>(index + 1));
        std::filesystem::last_write_time(paths[index], time);
        bytes.push_back(read_all(paths[index]));
        times.push_back(std::filesystem::last_write_time(paths[index]));
    }

    const auto retry = portable::publish_live_artifacts(directory, {});

    CHECK(retry.manifest == first.manifest);
    for (std::size_t index = 0; index < paths.size(); ++index) {
        CHECK(read_all(paths[index]) == bytes[index]);
        CHECK(std::filesystem::last_write_time(paths[index]) == times[index]);
    }

    const auto without_m4a = portable::publish_live_artifacts(
        directory, {.mixed_m4a = false}
    );
    CHECK(without_m4a.manifest.artifacts.size() == 2);
    CHECK(std::none_of(
        without_m4a.manifest.artifacts.begin(), without_m4a.manifest.artifacts.end(),
        [](const auto& artifact) { return artifact.container == "m4a"; }
    ));
    CHECK(std::filesystem::is_regular_file(
        directory / "recording-microphone.wav"
    ));
    CHECK(std::filesystem::is_regular_file(directory / "recording-system.wav"));
    for (std::size_t index = 1; index < paths.size(); ++index) {
        CHECK(read_all(paths[index]) == bytes[index]);
        CHECK(std::filesystem::last_write_time(paths[index]) == times[index]);
    }

    const auto with_m4a_again = portable::publish_live_artifacts(directory, {});
    CHECK(with_m4a_again.manifest == first.manifest);
    for (std::size_t index = 1; index + 1 < paths.size(); ++index) {
        CHECK(read_all(paths[index]) == bytes[index]);
        CHECK(std::filesystem::last_write_time(paths[index]) == times[index]);
    }
    CHECK(std::filesystem::last_write_time(paths.back()) != times.back());
    CHECK_FALSE(std::filesystem::exists(directory / "recording-microphone.wav"));
    CHECK_FALSE(std::filesystem::exists(directory / "recording-system.wav"));
    CHECK(portable::sha256_file(microphone_pcm) == microphone_pcm_hash);
    CHECK(portable::sha256_file(system_pcm) == system_pcm_hash);
}

TEST_CASE("publication rebuilds only a missing or corrupt derived artifact") {
    const auto root = fresh_directory("funasr-live-publish-rebuild");
    for (const bool remove_artifact : {false, true}) {
        CAPTURE(remove_artifact);
        const auto directory = root / (remove_artifact ? "missing" : "corrupt");
        create_live_session(
            directory, remove_artifact ? "publish-missing" : "publish-corrupt",
            portable::NanoSessionSource::online
        );
        const auto first = portable::publish_live_artifacts(directory, {});
        const auto microphone = directory / "audio-microphone.pcm";
        const auto system = directory / "audio-system.pcm";
        const auto playback = directory / find_artifact(
            first.manifest, "playback", "mixed"
        ).path;
        const auto microphone_bytes = read_all(microphone);
        const auto system_bytes = read_all(system);
        const auto microphone_time = std::filesystem::file_time_type::clock::now() -
            std::chrono::hours(3);
        const auto system_time = std::filesystem::file_time_type::clock::now() -
            std::chrono::hours(4);
        std::filesystem::last_write_time(microphone, microphone_time);
        std::filesystem::last_write_time(system, system_time);
        if (remove_artifact) {
            std::filesystem::remove(playback);
        } else {
            std::ofstream(playback, std::ios::binary | std::ios::trunc) << "corrupt";
        }

        const auto repaired = portable::publish_live_artifacts(directory, {});

        CHECK(repaired.manifest == first.manifest);
        CHECK(read_all(microphone) == microphone_bytes);
        CHECK(read_all(system) == system_bytes);
        CHECK(std::filesystem::last_write_time(microphone) == microphone_time);
        CHECK(std::filesystem::last_write_time(system) == system_time);
        check_committed_artifact(
            directory,
            find_artifact(repaired.manifest, "playback", "mixed"),
            8192
        );
    }
}

TEST_CASE("publication verifies media even when a forged manifest matches its hash") {
    const auto root = fresh_directory("funasr-live-publish-decodability");
    SUBCASE("WAV must match authoritative PCM") {
        const auto directory = root / "wav";
        create_live_session(
            directory, "publish-verify-wav", portable::NanoSessionSource::offline
        );
        auto first = portable::publish_live_artifacts(
            directory, {.mixed_m4a = false}
        );
        auto& wav = first.manifest.artifacts.front();
        const auto wav_path = directory / wav.path;
        const auto expected = read_all(wav_path);
        {
            std::fstream corrupt(wav_path, std::ios::binary | std::ios::in | std::ios::out);
            corrupt.seekp(0);
            corrupt.write("NOPE", 4);
        }
        wav.sha256 = portable::sha256_file(wav_path);
        portable::commit_live_artifact_manifest(directory, first.manifest);

        const auto repaired = portable::publish_live_artifacts(
            directory, {.mixed_m4a = false}
        );

        CHECK(read_all(wav_path) == expected);
        check_committed_artifact(directory, repaired.manifest.artifacts.front(), 8192);
    }
    SUBCASE("M4A must remain fully decodable AAC-LC") {
        const auto directory = root / "m4a";
        create_live_session(
            directory, "publish-verify-m4a", portable::NanoSessionSource::offline
        );
        auto first = portable::publish_live_artifacts(directory, {});
        auto& m4a = const_cast<portable::LiveArtifact&>(find_artifact(
            first.manifest, "playback", "microphone"
        ));
        const auto m4a_path = directory / m4a.path;
        const auto expected_hash = m4a.sha256;
        {
            std::fstream corrupt(m4a_path, std::ios::binary | std::ios::in | std::ios::out);
            corrupt.seekp(0);
            corrupt.write("NOPE", 4);
        }
        m4a.sha256 = portable::sha256_file(m4a_path);
        portable::commit_live_artifact_manifest(directory, first.manifest);

        const auto repaired = portable::publish_live_artifacts(directory, {});
        const auto& repaired_m4a = find_artifact(
            repaired.manifest, "playback", "microphone"
        );

        CHECK(repaired_m4a.sha256 == expected_hash);
        CHECK(portable::verify_m4a_export(m4a_path, 8192).byte_size ==
              repaired_m4a.byte_size);
    }
}

TEST_CASE("publication republishes manifests with stale identity or geometry") {
    const auto root = fresh_directory("funasr-live-publish-stale-manifest");
    for (const bool stale_identity : {true, false}) {
        CAPTURE(stale_identity);
        const auto directory = root / (stale_identity ? "identity" : "geometry");
        create_live_session(
            directory, "publish-stale", portable::NanoSessionSource::offline
        );
        auto first = portable::publish_live_artifacts(
            directory, {.mixed_m4a = false}
        );
        const auto wav_path = directory / first.manifest.artifacts.front().path;
        const auto wav_bytes = read_all(wav_path);
        const auto wav_time = std::filesystem::file_time_type::clock::now() -
            std::chrono::hours(2);
        std::filesystem::last_write_time(wav_path, wav_time);
        if (stale_identity) {
            first.manifest.session_id = "another-session";
        } else {
            first.manifest.artifacts.front().sample_rate = 8000;
        }
        portable::commit_live_artifact_manifest(directory, first.manifest);

        const auto repaired = portable::publish_live_artifacts(
            directory, {.mixed_m4a = false}
        );

        CHECK(repaired.manifest.session_id == "publish-stale");
        CHECK(repaired.manifest.artifacts.front().sample_rate == 16000);
        CHECK(read_all(wav_path) == wav_bytes);
        CHECK(std::filesystem::last_write_time(wav_path) == wav_time);
        CHECK(portable::load_live_artifact_manifest(directory) == repaired.manifest);
    }
}

#ifdef _WIN32
TEST_CASE("publication failure leaves a prior valid manifest and PCM untouched") {
    const auto directory = fresh_directory("funasr-live-publish-manifest-failure");
    create_live_session(
        directory, "publish-manifest-failure", portable::NanoSessionSource::offline
    );
    const auto pcm = directory / "audio.pcm";
    const auto pcm_hash = portable::sha256_file(pcm);
    portable::publish_live_artifacts(directory, {.mixed_m4a = false});
    const auto manifest_path = directory / "artifacts.json";
    const auto previous_manifest = read_all(manifest_path);
    const auto handle = CreateFileW(
        manifest_path.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING,
        FILE_ATTRIBUTE_NORMAL, nullptr
    );
    REQUIRE(handle != INVALID_HANDLE_VALUE);

    CHECK_THROWS(portable::publish_live_artifacts(directory, {}));
    CloseHandle(handle);

    CHECK(read_all(manifest_path) == previous_manifest);
    CHECK(portable::sha256_file(pcm) == pcm_hash);
    CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json.tmp"));
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.tmp"));
}
#endif

TEST_CASE("publication rejects sessions that are not completed drained live sessions") {
    const auto root = fresh_directory("funasr-live-publish-reject");
    for (const auto state : {
             portable::NanoSessionState::completed,
             portable::NanoSessionState::failed,
             portable::NanoSessionState::aborted,
         }) {
        CAPTURE(static_cast<int>(state));
        const auto directory = root / std::to_string(static_cast<int>(state));
        auto store = portable::NanoSessionStore::create(
            directory, "publish-rejected", portable::NanoSessionSource::offline
        );
        store.append_pcm(std::vector<std::int16_t>(320, 1));
        if (state != portable::NanoSessionState::completed) {
            store.update_sidecar_ack(320);
            store.update_vad_consumed(320);
        }
        store.transition_to(state);
        CHECK_THROWS_WITH(
            portable::publish_live_artifacts(directory, {.mixed_m4a = false}),
            "live session must be fully recovered before sealing"
        );
        CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json"));
    }

    const auto file_directory = root / "file";
    create_live_session(
        file_directory, "publish-file", portable::NanoSessionSource::file, 320
    );
    CHECK_THROWS_WITH(
        portable::publish_live_artifacts(
            file_directory, {.mixed_m4a = false}
        ),
        "file transcription sessions cannot be sealed as live audio"
    );
    CHECK_FALSE(std::filesystem::exists(file_directory / "artifacts.json"));
}

TEST_CASE("live artifact manifest round-trips through an atomic commit") {
    const auto directory = fresh_directory("funasr-live-artifact-round-trip");
    const auto manifest = valid_manifest();

    portable::commit_live_artifact_manifest(directory, manifest);

    CHECK(portable::load_live_artifact_manifest(directory) == manifest);
    CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json.tmp"));
}

TEST_CASE("live artifact manifest load enforces bounded schema-v1 input") {
    const auto root = fresh_directory("funasr-live-artifact-load-limits");

    SUBCASE("oversized manifest") {
        const auto directory = root / "oversized";
        portable::commit_live_artifact_manifest(directory, valid_manifest());
        std::ofstream output(
            directory / "artifacts.json", std::ios::binary | std::ios::app
        );
        output << std::string(1024 * 1024, ' ');
        output.close();

        CHECK_THROWS_WITH(
            portable::load_live_artifact_manifest(directory),
            "live artifact manifest exceeds size limit"
        );
    }

    SUBCASE("too many artifacts") {
        const auto directory = root / "too-many";
        portable::commit_live_artifact_manifest(directory, valid_manifest());
        const auto path = directory / "artifacts.json";
        auto json = nlohmann::json::parse(read_all(path));
        const auto artifact = json.at("artifacts").at(0);
        json["artifacts"] = nlohmann::json::array();
        for (int index = 0; index < 17; ++index) {
            auto entry = artifact;
            entry["path"] = "recording-" + std::to_string(index) + ".wav";
            json["artifacts"].push_back(std::move(entry));
        }
        std::ofstream(path, std::ios::binary | std::ios::trunc) << json.dump();

        CHECK_THROWS_WITH(
            portable::load_live_artifact_manifest(directory),
            "live artifact manifest contains too many artifacts"
        );
    }
}

TEST_CASE("live artifact manifest commit enforces the loader size limit atomically") {
    const auto root = fresh_directory("funasr-live-artifact-commit-size-limit");

    SUBCASE("oversized UTF-8 manifest preserves prior bytes") {
        const auto directory = root / "oversized";
        portable::commit_live_artifact_manifest(directory, valid_manifest());
        const auto path = directory / "artifacts.json";
        const auto previous = read_all(path);
        auto oversized = valid_manifest();
        oversized.session_id.clear();
        for (int index = 0; index < 30000; ++index) {
            oversized.session_id += utf8_bytes(u8"会");
        }

        CHECK_THROWS_WITH(
            portable::commit_live_artifact_manifest(directory, oversized),
            "live artifact manifest exceeds size limit"
        );
        CHECK(read_all(path) == previous);
        CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json.tmp"));
    }

    SUBCASE("large manifest below the limit round-trips") {
        const auto directory = root / "within-limit";
        auto within_limit = valid_manifest();
        within_limit.session_id.clear();
        for (int index = 0; index < 20000; ++index) {
            within_limit.session_id += utf8_bytes(u8"会");
        }

        portable::commit_live_artifact_manifest(directory, within_limit);

        CHECK(portable::load_live_artifact_manifest(directory) == within_limit);
        CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json.tmp"));
    }
}

TEST_CASE("live artifact manifest rejects invalid values before replacing a prior manifest") {
    const auto directory = fresh_directory("funasr-live-artifact-validation");
    const auto manifest = valid_manifest();
    portable::commit_live_artifact_manifest(directory, manifest);
    const auto previous = read_all(directory / "artifacts.json");

    SUBCASE("unsupported schema version") {
        auto invalid = manifest;
        invalid.schema_version = 2;
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, invalid));
    }
    SUBCASE("absolute artifact path") {
        auto invalid = manifest;
        invalid.artifacts[0].path = directory / "recording-microphone.wav";
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, invalid));
    }
    SUBCASE("parent traversal artifact path") {
        auto invalid = manifest;
        invalid.artifacts[0].path = "../recording-microphone.wav";
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, invalid));
    }
    SUBCASE("dot artifact path components") {
        for (const auto* path : {
                 ".", "./recording-microphone.wav",
                 "folder/./recording-microphone.wav",
             }) {
            CAPTURE(path);
            auto invalid = manifest;
            invalid.artifacts[0].path = path;
            CHECK_THROWS(portable::commit_live_artifact_manifest(directory, invalid));
        }
    }
    SUBCASE("duplicate artifact path") {
        auto invalid = manifest;
        invalid.artifacts.push_back(invalid.artifacts[0]);
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, invalid));
    }
    SUBCASE("invalid SHA string") {
        auto invalid = manifest;
        invalid.artifacts[0].sha256 = "not-a-sha";
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, invalid));
    }

    CHECK(read_all(directory / "artifacts.json") == previous);
    CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json.tmp"));
}

TEST_CASE("live artifact manifest removes its temporary file when the destination is a directory") {
    const auto directory = fresh_directory("funasr-live-artifact-destination-directory");
    std::filesystem::create_directory(directory / "artifacts.json");

    CHECK_THROWS(portable::commit_live_artifact_manifest(directory, valid_manifest()));
    CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json.tmp"));
}

#ifdef _WIN32
TEST_CASE("live artifact manifest preserves the prior file when replacement fails") {
    const auto directory = fresh_directory("funasr-live-artifact-replacement-failure");
    const auto manifest = valid_manifest();
    portable::commit_live_artifact_manifest(directory, manifest);
    const auto destination = directory / "artifacts.json";
    const auto previous = read_all(destination);
    const auto handle = CreateFileW(
        destination.c_str(), GENERIC_READ, 0, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL,
        nullptr
    );
    REQUIRE(handle != INVALID_HANDLE_VALUE);

    auto replacement = manifest;
    replacement.session_id = "meeting-artifacts-replacement";
    CHECK_THROWS(portable::commit_live_artifact_manifest(directory, replacement));
    CloseHandle(handle);

    CHECK(read_all(destination) == previous);
    CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json.tmp"));
}
#endif

TEST_CASE("live artifact manifest rejects temporary artifact paths") {
    const auto directory = fresh_directory("funasr-live-artifact-temporary-path");

    SUBCASE("recording temporary path") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "recording-microphone.wav.tmp";
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
    SUBCASE("manifest temporary path") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "artifacts.json.tmp";
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
    SUBCASE("uppercase temporary path") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "recording-microphone.wav.TMP";
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
}

TEST_CASE("live artifact manifest rejects aliasing artifact paths") {
    const auto directory = fresh_directory("funasr-live-artifact-alias-path");

    SUBCASE("dot component alias") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "foo/bar.wav";
        auto alias = manifest.artifacts[0];
        alias.path = "foo/./bar.wav";
        manifest.artifacts.push_back(std::move(alias));
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
#ifdef _WIN32
    SUBCASE("case alias") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "Foo/Bar.wav";
        auto alias = manifest.artifacts[0];
        alias.path = "foo/bar.WAV";
        manifest.artifacts.push_back(std::move(alias));
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
#endif
}

TEST_CASE("live artifact manifest rejects malformed numeric JSON fields") {
    const auto directory = fresh_directory("funasr-live-artifact-malformed-numbers");

    SUBCASE("floating sample rate") {
        write_manifest_json(directory, "sample_rate", "1.5");
        CHECK_THROWS(portable::load_live_artifact_manifest(directory));
    }
    SUBCASE("out of range channels") {
        write_manifest_json(directory, "channels", "4294967297");
        CHECK_THROWS(portable::load_live_artifact_manifest(directory));
    }
    SUBCASE("negative duration samples") {
        write_manifest_json(directory, "duration_samples", "-1");
        CHECK_THROWS(portable::load_live_artifact_manifest(directory));
    }
    SUBCASE("floating byte size") {
        write_manifest_json(directory, "byte_size", "684.5");
        CHECK_THROWS(portable::load_live_artifact_manifest(directory));
    }
    SUBCASE("out of range byte size") {
        write_manifest_json(directory, "byte_size", "18446744073709551616");
        CHECK_THROWS(portable::load_live_artifact_manifest(directory));
    }
}

TEST_CASE("live artifact manifest rejects malformed paths from disk") {
    const auto directory = fresh_directory("funasr-live-artifact-malformed-paths");

    SUBCASE("embedded NUL after a temporary suffix") {
        write_manifest_path_json(directory, "\"recording.wav.tmp\\u0000x\"");
        CHECK_THROWS(portable::load_live_artifact_manifest(directory));
    }
    SUBCASE("invalid UTF-8") {
        std::string path_value = "\"recording.wav";
        path_value.push_back(static_cast<char>(0xc3));
        path_value += "x\"";
        write_manifest_path_json(directory, path_value);
        CHECK_THROWS(portable::load_live_artifact_manifest(directory));
    }
    SUBCASE("dot components") {
        for (const auto* path : {
                 "\".\"", "\"./recording.wav\"",
                 "\"folder/./recording.wav\"",
             }) {
            CAPTURE(path);
            write_manifest_path_json(directory, path);
            CHECK_THROWS_WITH(
                portable::load_live_artifact_manifest(directory),
                "live artifact manifest contains an unsafe path"
            );
        }
    }
}

TEST_CASE("live artifact manifest rejects textual separator aliases") {
    const auto directory = fresh_directory("funasr-live-artifact-separator-aliases");

    SUBCASE("repeated separators") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "foo/bar.wav";
        auto alias = manifest.artifacts[0];
        alias.path = "foo//bar.wav";
        manifest.artifacts.push_back(std::move(alias));
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
    SUBCASE("trailing separator") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "foo/bar.wav/";
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
#ifdef _WIN32
    SUBCASE("mixed separators") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "foo/bar.wav";
        auto alias = manifest.artifacts[0];
        alias.path = R"(foo/\bar.wav)";
        manifest.artifacts.push_back(std::move(alias));
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
#endif
}

#ifdef _WIN32
TEST_CASE("live artifact manifest rejects Windows namespace aliases") {
    const auto directory = fresh_directory("funasr-live-artifact-windows-names");

    SUBCASE("temporary suffix with a trailing dot") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "recording.wav.tmp.";
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
    SUBCASE("component with a trailing space") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "folder/foo.wav ";
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
    SUBCASE("alternate data stream") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "recording.wav:stream";
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
    SUBCASE("reserved DOS device name") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "CON.wav";
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
    SUBCASE("reserved Unicode and console device aliases") {
        const std::vector<std::wstring> names{
            L"COM\u00b9",
            L"com\u00b2.wav",
            L"LPT\u00b3.TxT",
            L"lpt\u00b9 .wav",
            L"CONIN$",
            L"conout$.log",
        };
        for (std::size_t index = 0; index < names.size(); ++index) {
            CAPTURE(index);
            auto manifest = valid_manifest();
            manifest.artifacts[0].path = names[index];
            CHECK_THROWS(
                portable::commit_live_artifact_manifest(directory, manifest)
            );
        }
    }
    SUBCASE("trailing dot alias") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "foo.wav";
        auto alias = manifest.artifacts[0];
        alias.path = "foo.wav.";
        manifest.artifacts.push_back(std::move(alias));
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
    SUBCASE("trailing space alias") {
        auto manifest = valid_manifest();
        manifest.artifacts[0].path = "foo.wav";
        auto alias = manifest.artifacts[0];
        alias.path = "foo.wav ";
        manifest.artifacts.push_back(std::move(alias));
        CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
    }
}

TEST_CASE("live artifact manifest preserves non-ASCII paths as UTF-8") {
    const auto directory = fresh_directory("funasr-live-artifact-utf8-path");
    auto manifest = valid_manifest();
    manifest.artifacts[0].path = std::filesystem::path{u8"录音/Ä.wav"};

    portable::commit_live_artifact_manifest(directory, manifest);

    const auto json = nlohmann::json::parse(read_all(directory / "artifacts.json"));
    CHECK(json.at("artifacts").at(0).at("path").get<std::string>() ==
          utf8_bytes(u8"录音/Ä.wav"));
    CHECK(portable::load_live_artifact_manifest(directory) == manifest);
}

TEST_CASE("live artifact manifest rejects Unicode case aliases on Windows") {
    const auto directory = fresh_directory("funasr-live-artifact-unicode-case-alias");
    auto manifest = valid_manifest();
    manifest.artifacts[0].path = L"Ä.wav";
    auto alias = manifest.artifacts[0];
    alias.path = L"ä.wav";
    manifest.artifacts.push_back(std::move(alias));

    CHECK_THROWS(portable::commit_live_artifact_manifest(directory, manifest));
}
#endif
