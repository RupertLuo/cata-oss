#include "funasr_portable/report.hpp"

#ifdef _WIN32
#include <Windows.h>
#else
#include <chrono>
#include <ctime>
#endif

#include <algorithm>
#include <format>
#include <fstream>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>

#include <nlohmann/json.hpp>

namespace portable {
namespace {

#ifdef _WIN32
void atomic_write(const std::filesystem::path& final_path, const std::string& contents) {
    auto temporary_path = final_path;
    temporary_path += L".tmp";

    try {
        {
            std::ofstream output(temporary_path, std::ios::binary | std::ios::trunc);
            if (!output) {
                throw std::runtime_error("cannot open temporary report: " + temporary_path.string());
            }
            output.write(contents.data(), static_cast<std::streamsize>(contents.size()));
            output.flush();
            if (!output) {
                throw std::runtime_error("cannot write temporary report: " + temporary_path.string());
            }
        }

        if (!MoveFileExW(
                temporary_path.c_str(),
                final_path.c_str(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH
            )) {
            throw std::runtime_error(
                "cannot replace report (Windows error " +
                std::to_string(GetLastError()) + "): " + final_path.string()
            );
        }
    } catch (...) {
        std::error_code ignored;
        std::filesystem::remove(temporary_path, ignored);
        throw;
    }
}

std::string utc_timestamp() {
    SYSTEMTIME time{};
    GetSystemTime(&time);
    return std::format(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        time.wYear,
        time.wMonth,
        time.wDay,
        time.wHour,
        time.wMinute,
        time.wSecond,
        time.wMilliseconds
    );
}
#else  // macOS / Linux
void atomic_write(const std::filesystem::path& final_path, const std::string& contents) {
    auto temporary_path = final_path;
    temporary_path += ".tmp";

    try {
        {
            std::ofstream output(temporary_path, std::ios::binary | std::ios::trunc);
            if (!output) {
                throw std::runtime_error("cannot open temporary report: " + temporary_path.string());
            }
            output.write(contents.data(), static_cast<std::streamsize>(contents.size()));
            output.flush();
            if (!output) {
                throw std::runtime_error("cannot write temporary report: " + temporary_path.string());
            }
        }

        // rename() is atomic on the same filesystem on macOS/Linux
        std::error_code ec;
        std::filesystem::rename(temporary_path, final_path, ec);
        if (ec) {
            throw std::runtime_error(
                "cannot replace report: " + final_path.string() + " (" + ec.message() + ")"
            );
        }
    } catch (...) {
        std::error_code ignored;
        std::filesystem::remove(temporary_path, ignored);
        throw;
    }
}

std::string utc_timestamp() {
    const auto now = std::chrono::system_clock::now();
    const auto time_t_now = std::chrono::system_clock::to_time_t(now);
    const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        now.time_since_epoch()
    ) % 1000;

    std::tm tm_now{};
    gmtime_r(&time_t_now, &tm_now);

    return std::format(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        tm_now.tm_year + 1900,
        tm_now.tm_mon + 1,
        tm_now.tm_mday,
        tm_now.tm_hour,
        tm_now.tm_min,
        tm_now.tm_sec,
        ms.count()
    );
}
#endif

std::string srt_time(std::int64_t value) {
    value = std::max<std::int64_t>(0, value);
    const auto hours = value / 3'600'000;
    value %= 3'600'000;
    const auto minutes = value / 60'000;
    value %= 60'000;
    const auto seconds = value / 1000;
    const auto milliseconds = value % 1000;
    return std::format(
        "{:02}:{:02}:{:02},{:03}",
        hours,
        minutes,
        seconds,
        milliseconds
    );
}

nlohmann::json transcript_json(const Transcript& transcript) {
    nlohmann::json segments = nlohmann::json::array();
    for (const auto& segment : transcript.segments) {
        segments.push_back({
            {"start_ms", segment.start_ms},
            {"end_ms", segment.end_ms},
            {"text", segment.text},
            {"speaker", segment.speaker},
        });
    }

    return {
        {"schema_version", 1},
        {"complete", transcript.complete},
        {"audio_ms", transcript.audio_ms},
        {"decode_ms", transcript.decode_ms},
        {"inference_ms", transcript.inference_ms},
        {"model_manifest_digest", transcript.model_manifest_digest},
        {"warnings", transcript.warnings},
        {"segments", std::move(segments)},
    };
}

std::string markdown_report(const Transcript& transcript) {
    std::ostringstream output;
    output << "# Transcript\n\n";
    output << "- Audio: " << transcript.audio_ms << " ms\n";
    output << "- Inference: " << transcript.inference_ms << " ms\n";
    output << "- Complete: " << (transcript.complete ? "yes" : "no") << "\n\n";
    for (const auto& segment : transcript.segments) {
        output << "- [" << srt_time(segment.start_ms) << " - "
               << srt_time(segment.end_ms) << "] ";
        if (!segment.speaker.empty()) {
            output << "**" << segment.speaker << ":** ";
        }
        output << segment.text << '\n';
    }
    return output.str();
}

std::string srt_report(const Transcript& transcript) {
    std::ostringstream output;
    for (std::size_t index = 0; index < transcript.segments.size(); ++index) {
        const auto& segment = transcript.segments[index];
        output << index + 1 << '\n'
               << srt_time(segment.start_ms) << " --> " << srt_time(segment.end_ms) << '\n';
        if (!segment.speaker.empty()) {
            output << '[' << segment.speaker << "] ";
        }
        output << segment.text << "\n\n";
    }
    return output.str();
}

std::string run_log(const Transcript& transcript) {
    std::set<std::string> speakers;
    for (const auto& segment : transcript.segments) {
        if (!segment.speaker.empty()) {
            speakers.insert(segment.speaker);
        }
    }

    std::ostringstream output;
    output << "timestamp_utc=" << utc_timestamp() << '\n';
    output << "command=" << transcript.command << '\n';
    output << "audio_ms=" << transcript.audio_ms << '\n';
    output << "model_manifest_digest=" << transcript.model_manifest_digest << '\n';
    output << "thread_count=" << transcript.thread_count << '\n';
    output << "decode_ms=" << transcript.decode_ms << '\n';
    output << "inference_ms=" << transcript.inference_ms << '\n';
    output << "segment_count=" << transcript.segments.size() << '\n';
    output << "speaker_count=" << speakers.size() << '\n';
    output << "complete=" << (transcript.complete ? "true" : "false") << '\n';
    output << "warnings=";
    for (std::size_t index = 0; index < transcript.warnings.size(); ++index) {
        if (index != 0) {
            output << ',';
        }
        output << transcript.warnings[index];
    }
    output << '\n';
    return output.str();
}

}  // namespace

void write_transcript_atomic(
    const Transcript& transcript,
    const std::filesystem::path& output_directory
) {
    std::filesystem::create_directories(output_directory);
    atomic_write(
        output_directory / "transcript.json",
        transcript_json(transcript).dump(2) + '\n'
    );
    atomic_write(output_directory / "transcript.md", markdown_report(transcript));
    atomic_write(output_directory / "subtitles.srt", srt_report(transcript));
    atomic_write(output_directory / "run.log", run_log(transcript));
}

}  // namespace portable
