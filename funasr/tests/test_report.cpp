#include <doctest/doctest.h>

#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>

#include <nlohmann/json.hpp>

#include "funasr_portable/report.hpp"

namespace {

std::filesystem::path report_temp_dir() {
    const auto root = std::filesystem::temp_directory_path() / "funasr-portable-report-test";
    std::error_code error;
    std::filesystem::remove_all(root, error);
    std::filesystem::create_directories(root);
    return root;
}

std::string read_report_text(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    return {std::istreambuf_iterator<char>{input}, std::istreambuf_iterator<char>{}};
}

}  // namespace

TEST_CASE("report writes parseable JSON Markdown and SRT atomically") {
    portable::Transcript value;
    value.audio_ms = 3000;
    value.inference_ms = 321;
    value.model_manifest_digest = "manifest-digest";
    value.segments = {
        {0, 1200, "你好。", "SPK0"},
        {1500, 3000, "欢迎。", "SPK1"},
    };
    const auto output = report_temp_dir();

    portable::write_transcript_atomic(value, output);

    CHECK(std::filesystem::exists(output / "transcript.json"));
    CHECK(std::filesystem::exists(output / "transcript.md"));
    CHECK(std::filesystem::exists(output / "subtitles.srt"));
    CHECK(std::filesystem::exists(output / "run.log"));
    CHECK_FALSE(std::filesystem::exists(output / "transcript.json.tmp"));
    CHECK_FALSE(std::filesystem::exists(output / "transcript.md.tmp"));
    CHECK_FALSE(std::filesystem::exists(output / "subtitles.srt.tmp"));
    CHECK_FALSE(std::filesystem::exists(output / "run.log.tmp"));

    const auto json = nlohmann::json::parse(std::ifstream(output / "transcript.json"));
    CHECK(json.at("schema_version") == 1);
    CHECK(json.at("complete") == true);
    CHECK(json.at("model_manifest_digest") == "manifest-digest");
    CHECK(json.at("segments").at(1).at("speaker") == "SPK1");
    CHECK(read_report_text(output / "subtitles.srt").find(
        "00:00:01,500 --> 00:00:03,000"
    ) != std::string::npos);
    CHECK(read_report_text(output / "transcript.md").find("你好。") != std::string::npos);

    const auto log = read_report_text(output / "run.log");
    CHECK(log.find("你好") == std::string::npos);
    CHECK(log.find("欢迎") == std::string::npos);
    CHECK(log.find("segment_count=2") != std::string::npos);
}

TEST_CASE("report replacement leaves complete files and no temporary artifacts") {
    portable::Transcript first;
    first.audio_ms = 1000;
    first.segments = {{0, 1000, "旧内容", ""}};
    const auto output = report_temp_dir();
    portable::write_transcript_atomic(first, output);

    portable::Transcript second;
    second.audio_ms = 500;
    second.segments = {{0, 500, "新内容", ""}};
    portable::write_transcript_atomic(second, output);

    const auto markdown = read_report_text(output / "transcript.md");
    CHECK(markdown.find("新内容") != std::string::npos);
    CHECK(markdown.find("旧内容") == std::string::npos);
    CHECK_FALSE(std::filesystem::exists(output / "transcript.md.tmp"));
}
