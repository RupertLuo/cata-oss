#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <filesystem>
#include <fstream>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include "funasr_portable/nano_protocol.hpp"

namespace {

std::string golden_line() {
    std::ifstream input(
        std::filesystem::path(FUNASR_TEST_SOURCE_DIR) / "tests/fixtures/nano-protocol.jsonl"
    );
    std::string line;
    std::getline(input, line);
    return line;
}

std::string start_command(int sample_rate, std::string event_id = "1") {
    const auto session_path =
        (std::filesystem::temp_directory_path() / "funasr-nano-protocol-session")
            .lexically_normal();
    return nlohmann::json{
        {"schema", 1},
        {"sessionId", "s"},
        {"eventId", std::move(event_id)},
        {"type", "start"},
        {"sessionPath", session_path.string()},
        {"sampleRate", sample_rate},
        {"durableEndSample", 0},
    }.dump();
}

}  // namespace

TEST_CASE("Nano protocol round trips canonical command JSON") {
    portable::NanoProtocolMessage message;
    message.session_id = "meeting-a";
    message.event_id = "evt-2";
    message.type = "audio.appended";
    message.fields["endSample"] = 32000;

    const auto encoded = portable::serialize_nano_protocol(message);
    CHECK(encoded == golden_line());
    const auto decoded = portable::parse_nano_protocol(encoded, portable::NanoProtocolRole::command);
    CHECK(decoded.schema == 1);
    CHECK(decoded.session_id == "meeting-a");
    CHECK(decoded.event_id == "evt-2");
    CHECK(decoded.type == "audio.appended");
    CHECK(decoded.fields.at("endSample") == 32000);
}

TEST_CASE("Nano protocol validates every command shape") {
    const auto start = portable::parse_nano_protocol(
        start_command(16000),
        portable::NanoProtocolRole::command
    );
    CHECK(start.type == "start");
    CHECK(portable::parse_nano_protocol(
              R"({"schema":1,"sessionId":"s","eventId":"2","type":"stop","endSample":7})",
              portable::NanoProtocolRole::command
          ).type == "stop");
    CHECK(portable::parse_nano_protocol(
              R"({"schema":1,"sessionId":"s","eventId":"3","type":"abort","discard":false})",
              portable::NanoProtocolRole::command
          ).type == "abort");

    CHECK_THROWS_WITH(
        portable::parse_nano_protocol(
            R"({"schema":1,"sessionId":"s","eventId":"4","type":"start","sessionPath":"../escape","sampleRate":16000,"durableEndSample":0})",
            portable::NanoProtocolRole::command
        ),
        "start.sessionPath must be an absolute normalized path"
    );
    CHECK_THROWS_WITH(
        portable::parse_nano_protocol(
            start_command(8000, "5"),
            portable::NanoProtocolRole::command
        ),
        "start.sampleRate must be 16000"
    );
}

TEST_CASE("Nano protocol validates every event shape") {
    const std::vector<std::string> events{
        R"({"schema":1,"sessionId":"s","eventId":"1","type":"ready","ackedSample":0,"vadConsumedSample":0,"completedSequence":0})",
        R"({"schema":1,"sessionId":"s","eventId":"2","type":"audio.ack","endSample":10})",
        R"({"schema":1,"sessionId":"s","eventId":"3","type":"segment.final","segmentId":"seg","sequence":1,"startSample":10,"endSample":20,"decoderStartSample":5,"decoderEndSample":25,"text":"hi","speaker":"SPK0","speakerCommitted":false})",
        R"({"schema":1,"sessionId":"s","eventId":"4","type":"speaker.update","windowId":"w1","assignments":{"seg":"SPK1"}})",
        R"({"schema":1,"sessionId":"s","eventId":"5","type":"speaker.commit","windowId":"w1","committedThroughSample":20})",
        R"({"schema":1,"sessionId":"s","eventId":"6","type":"progress","queuedSegments":2,"discoveredSegments":3,"completedSegments":1,"completedThroughSample":16000,"totalSegmentsKnown":false,"speakerWindowState":"open"})",
        R"({"schema":1,"sessionId":"s","eventId":"7","type":"drained","consumedSample":20,"completedSequence":1})",
        R"({"schema":1,"sessionId":"s","eventId":"8","type":"error","code":"decode_failed","message":"bad","retryable":true,"segmentId":"seg"})",
    };
    for (const auto& event : events) {
        CHECK_NOTHROW(portable::parse_nano_protocol(event, portable::NanoProtocolRole::event));
    }
}

TEST_CASE("Nano protocol rejects malformed and cross-role records") {
    CHECK_THROWS_WITH(
        portable::parse_nano_protocol("not-json", portable::NanoProtocolRole::command),
        "invalid Nano protocol JSON"
    );
    CHECK_THROWS_WITH(
        portable::parse_nano_protocol(
            R"({"schema":2,"sessionId":"s","eventId":"1","type":"stop","endSample":1})",
            portable::NanoProtocolRole::command
        ),
        "unsupported Nano protocol schema"
    );
    CHECK_THROWS_WITH(
        portable::parse_nano_protocol(
            R"({"schema":1,"sessionId":"s","eventId":"1","type":"ready","ackedSample":0,"vadConsumedSample":0,"completedSequence":0})",
            portable::NanoProtocolRole::command
        ),
        "Nano protocol type is not a command: ready"
    );
}

TEST_CASE("Nano protocol stream validator binds session and monotonic offsets") {
    portable::NanoProtocolStreamValidator validator(portable::NanoProtocolRole::command);
    validator.accept(portable::parse_nano_protocol(
        R"({"schema":1,"sessionId":"s","eventId":"1","type":"audio.appended","endSample":20})",
        portable::NanoProtocolRole::command
    ));
    CHECK_THROWS_WITH(
        validator.accept(portable::parse_nano_protocol(
            R"({"schema":1,"sessionId":"s","eventId":"2","type":"audio.appended","endSample":19})",
            portable::NanoProtocolRole::command
        )),
        "Nano protocol sample offset cannot decrease"
    );
    CHECK_THROWS_WITH(
        validator.accept(portable::parse_nano_protocol(
            R"({"schema":1,"sessionId":"other","eventId":"3","type":"stop","endSample":20})",
            portable::NanoProtocolRole::command
        )),
        "Nano protocol session changed on one stream"
    );
}
