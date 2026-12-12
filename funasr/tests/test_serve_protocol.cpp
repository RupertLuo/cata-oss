#include <doctest/doctest.h>

#include <cstdint>
#include <string>
#include <variant>
#include <vector>

#include <nlohmann/json.hpp>

#include "funasr_portable/serve_protocol.hpp"

TEST_CASE("protocol decodes a bounded PCM16 audio message") {
    const auto request = portable::parse_serve_request(
        R"({"protocolVersion":1,"type":"audio","sessionId":"s1","sequence":0,"pcmBase64":"AAABAAIAAwA="})"
    );

    const auto& audio = std::get<portable::AudioRequest>(request);
    CHECK(audio.session_id == "s1");
    CHECK(audio.sequence == 0);
    CHECK(audio.interleaved_pcm == std::vector<std::int16_t>{0, 1, 2, 3});
}

TEST_CASE("protocol decodes realtime file cancel and shutdown requests") {
    const auto realtime = portable::parse_serve_request(
        R"({"protocolVersion":1,"type":"realtime.start","sessionId":"live-1","sampleRate":48000,"channels":2,"format":"pcm_s16le","speaker":true,"conference":true,"outputDirectory":"D:/转录/live"})"
    );
    const auto& start = std::get<portable::RealtimeStartRequest>(realtime);
    CHECK(start.session_id == "live-1");
    CHECK(start.sample_rate == 48000);
    CHECK(start.channels == 2);
    CHECK(start.speaker);
    CHECK(start.conference);
    CHECK(start.output_directory.filename() == L"live");

    const auto file = portable::parse_serve_request(
        R"({"protocolVersion":1,"type":"file.start","jobId":"file-1","path":"D:/录音/a.mp3","speaker":false,"outputDirectory":"D:/转录/file","limitMs":120000})"
    );
    const auto& job = std::get<portable::FileStartRequest>(file);
    CHECK(job.job_id == "file-1");
    CHECK(job.limit_ms == 120000);
    CHECK_FALSE(job.speaker);

    CHECK(std::holds_alternative<portable::RealtimeStopRequest>(
        portable::parse_serve_request(
            R"({"protocolVersion":1,"type":"realtime.stop","sessionId":"live-1"})"
        )
    ));
    CHECK(std::holds_alternative<portable::CancelRequest>(
        portable::parse_serve_request(
            R"({"protocolVersion":1,"type":"cancel","id":"file-1"})"
        )
    ));
    CHECK(std::holds_alternative<portable::ShutdownRequest>(
        portable::parse_serve_request(
            R"({"protocolVersion":1,"type":"shutdown"})"
        )
    ));
}

TEST_CASE("protocol rejects unknown fields versions and malformed base64") {
    CHECK_THROWS(portable::parse_serve_request(
        R"({"protocolVersion":2,"type":"shutdown"})"
    ));
    CHECK_THROWS(portable::parse_serve_request(
        R"({"protocolVersion":1,"type":"shutdown","extra":true})"
    ));
    CHECK_THROWS(portable::parse_serve_request(
        R"({"protocolVersion":1,"type":"audio","sessionId":"s","sequence":0,"pcmBase64":"%%%"})"
    ));
    CHECK_THROWS(portable::parse_serve_request(
        R"({"protocolVersion":1,"type":"audio","sessionId":"s","sequence":0,"pcmBase64":"AA=="})"
    ));
    CHECK_THROWS(portable::parse_serve_request(
        R"({"protocolVersion":1,"type":"realtime.start","sessionId":"s","sampleRate":7999,"channels":1,"format":"pcm_s16le","speaker":false,"outputDirectory":"out"})"
    ));
    CHECK_THROWS(portable::parse_serve_request(
        R"({"protocolVersion":1,"type":"file.start","jobId":"f","path":"a.wav","speaker":false,"outputDirectory":"out","limitMs":0})"
    ));
}

TEST_CASE("protocol rejects oversized lines and empty identifiers") {
    CHECK_THROWS(portable::parse_serve_request(std::string(1024 * 1024 + 1, 'x')));
    CHECK_THROWS(portable::parse_serve_request(
        R"({"protocolVersion":1,"type":"cancel","id":""})"
    ));
}

TEST_CASE("event serialization is compact versioned JSONL payload") {
    const auto line = portable::serialize_serve_event({
        "metrics",
        "live-1",
        {{"inferenceMs", 24}, {"droppedFrames", 0}},
    });
    CHECK(line.find('\n') == std::string::npos);
    const auto json = nlohmann::json::parse(line);
    CHECK(json.at("protocolVersion") == 1);
    CHECK(json.at("type") == "metrics");
    CHECK(json.at("id") == "live-1");
    CHECK(json.at("inferenceMs") == 24);
}

TEST_CASE("file progress and preview events serialize exact counters") {
    const auto progress = nlohmann::json::parse(portable::serialize_serve_event({
        "progress",
        "file-1",
        {
            {"stage", "transcribing"},
            {"processedMs", std::uint64_t{120000}},
            {"totalMs", std::uint64_t{300000}},
            {"completedSegments", std::uint64_t{8}},
            {"totalSegments", std::uint64_t{20}},
        },
    }));
    CHECK(progress.at("stage") == "transcribing");
    CHECK(progress.at("processedMs") == 120000);
    CHECK(progress.at("totalMs") == 300000);
    CHECK(progress.at("completedSegments") == 8);
    CHECK(progress.at("totalSegments") == 20);

    const auto segment = nlohmann::json::parse(portable::serialize_serve_event({
        "final",
        "file-1",
        {
            {"segmentId", "file-8"},
            {"startMs", std::uint64_t{105000}},
            {"endMs", std::uint64_t{120000}},
            {"text", "测试内容"},
            {"speaker", ""},
            {"source", "mono"},
        },
    }));
    CHECK(segment.at("segmentId") == "file-8");
    CHECK(segment.at("text") == "测试内容");
}

TEST_CASE("file progress rejects unknown stages and inconsistent counters") {
    CHECK_THROWS(portable::serialize_serve_event({
        "progress", "file-1", {
            {"stage", "guessing"},
            {"processedMs", 0}, {"totalMs", 1},
            {"completedSegments", 0}, {"totalSegments", 1},
        },
    }));
    CHECK_THROWS(portable::serialize_serve_event({
        "progress", "file-1", {
            {"stage", "transcribing"},
            {"processedMs", 2}, {"totalMs", 1},
            {"completedSegments", 0}, {"totalSegments", 1},
        },
    }));
    CHECK_THROWS(portable::serialize_serve_event({
        "progress", "file-1", {
            {"stage", "transcribing"},
            {"processedMs", -1}, {"totalMs", nullptr},
            {"completedSegments", 0}, {"totalSegments", nullptr},
        },
    }));
}
