#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <filesystem>
#include <fstream>
#include <string>

#include "protocol.hpp"

TEST_CASE("sidecar command codec uses the shared canonical wire format") {
    std::ifstream input(
        std::filesystem::path(FUNASR_TEST_SOURCE_DIR) / "tests/fixtures/nano-protocol.jsonl"
    );
    std::string golden;
    std::getline(input, golden);

    const auto command = nano_sidecar::parse_command(golden);
    CHECK(command.type == "audio.appended");
    CHECK(nano_sidecar::serialize(command) == golden);
}

TEST_CASE("sidecar event codec rejects command records") {
    CHECK_THROWS_WITH(
        nano_sidecar::parse_event(
            R"({"schema":1,"sessionId":"s","eventId":"1","type":"stop","endSample":0})"
        ),
        "Nano protocol type is not an event: stop"
    );
}
