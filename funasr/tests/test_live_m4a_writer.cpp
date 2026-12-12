#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <filesystem>
#include <fstream>
#include <vector>

#include <nlohmann/json.hpp>

#include "funasr_portable/live_m4a_writer.hpp"
#include "funasr_portable/m4a_export.hpp"

namespace {

std::filesystem::path fresh_directory(const std::string& name) {
    const auto path = std::filesystem::temp_directory_path() / name;
    std::error_code ignored;
    std::filesystem::remove_all(path, ignored);
    std::filesystem::create_directories(path);
    return path;
}

void write_pcm(
    const std::filesystem::path& path,
    const std::vector<std::int16_t>& samples
) {
    std::ofstream output(path, std::ios::binary | std::ios::trunc);
    output.write(
        reinterpret_cast<const char*>(samples.data()),
        static_cast<std::streamsize>(samples.size() * sizeof(std::int16_t))
    );
}

}  // namespace

TEST_CASE("live m4a writer incrementally publishes a verified offline recording") {
    const auto directory = fresh_directory("funasr-live-m4a-writer-offline");
    std::vector<std::int16_t> samples(2500);
    for (std::size_t index = 0; index < samples.size(); ++index) {
        samples[index] = static_cast<std::int16_t>((index % 1000) - 500);
    }
    write_pcm(directory / "audio.pcm", samples);
    auto writer = portable::LiveM4aWriter::create(
        directory, "meeting-live-writer", portable::NanoSessionSource::offline
    );
    writer->append_mono(std::span(samples).first(777));
    writer->append_mono(std::span(samples).subspan(777, 901));
    writer->append_mono(std::span(samples).subspan(1678));

    const auto checkpoint = writer->finish(samples.size());

    CHECK(checkpoint.session_id == "meeting-live-writer");
    CHECK(checkpoint.duration_samples == samples.size());
    CHECK(checkpoint.mono_pcm_sha256.has_value());
    CHECK(std::filesystem::is_regular_file(directory / "recording.m4a"));
    CHECK(std::filesystem::is_regular_file(directory / "recording.m4a.capture.json"));
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.staging"));
    CHECK(
        portable::verify_m4a_export(directory / "recording.m4a", samples.size())
            .duration_samples == samples.size()
    );
    std::ifstream input(directory / "recording.m4a.capture.json");
    const auto json = nlohmann::json::parse(input);
    CHECK(json.at("sessionId") == "meeting-live-writer");
    CHECK(json.at("durationSamples") == samples.size());
}

TEST_CASE("live m4a checkpoint loader accepts nullable source hashes") {
    const auto directory = fresh_directory("funasr-live-m4a-checkpoint-nullable-hashes");
    std::ofstream output(directory / "recording.m4a.capture.json");
    output << R"({
  "schemaVersion": 1,
  "sessionId": "meeting-live-checkpoint",
  "source": "online",
  "durationSamples": 16000,
  "monoPcmSha256": null,
  "microphonePcmSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "systemPcmSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "m4aSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
  "m4aByteSize": 1024
})";
    output.close();

    const auto checkpoint = portable::load_live_m4a_checkpoint(directory);

    REQUIRE(checkpoint.has_value());
    CHECK_FALSE(checkpoint->mono_pcm_sha256.has_value());
    CHECK(checkpoint->microphone_pcm_sha256 == std::string(64, 'a'));
    CHECK(checkpoint->system_pcm_sha256 == std::string(64, 'b'));
}

TEST_CASE("abandon removes private live m4a staging") {
    const auto directory = fresh_directory("funasr-live-m4a-writer-abandon");
    auto writer = portable::LiveM4aWriter::create(
        directory, "meeting-live-abandon", portable::NanoSessionSource::offline
    );
    const std::vector<std::int16_t> samples(800, 10);
    writer->append_mono(samples);
    writer->abandon();
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.staging"));
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.capture.json"));
}
