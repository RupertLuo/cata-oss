#include <doctest/doctest.h>

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <sstream>
#include <span>
#include <string>
#include <string_view>
#include <vector>

#include <nlohmann/json.hpp>

#include "funasr_portable/serve.hpp"

namespace {

class FakeStdioBackend final : public portable::IServeBackend {
public:
    void begin_realtime(const portable::RealtimeStartRequest&) override {
        ++begin_calls;
    }

    std::vector<portable::StreamEvent> push_realtime(
        std::span<const std::int16_t>
    ) override {
        ++push_calls;
        return {{portable::StreamEventKind::Partial, "private partial"}};
    }

    std::vector<portable::StreamEvent> end_realtime() override {
        ++end_calls;
        return {{portable::StreamEventKind::Final, "private final", 0, 100}};
    }

    void abort_realtime() noexcept override {}
    void preserve_realtime() noexcept override {}

    portable::FileJobResult transcribe_file(
        const portable::FileStartRequest&,
        const std::atomic_bool&,
        const portable::FileProgressSink&,
        const portable::FilePreviewSink&,
        const std::function<bool()>&
    ) override {
        return {};
    }

    int begin_calls{};
    int push_calls{};
    int end_calls{};
};

std::vector<nlohmann::json> parse_lines(const std::string& value) {
    std::istringstream input(value);
    std::vector<nlohmann::json> lines;
    for (std::string line; std::getline(input, line);) {
        REQUIRE_FALSE(line.empty());
        lines.push_back(nlohmann::json::parse(line));
    }
    return lines;
}

}  // namespace

TEST_CASE("stdio server recovers from malformed input and flushes on EOF") {
    FakeStdioBackend backend;
    std::istringstream input(
        "not-json\n"
        R"({"protocolVersion":1,"type":"realtime.start","sessionId":"s1","sampleRate":16000,"channels":1,"format":"pcm_s16le","speaker":false,"outputDirectory":"out"})" "\n"
        R"({"protocolVersion":1,"type":"audio","sessionId":"s1","sequence":0,"pcmBase64":"AAABAA=="})" "\n"
        R"({"protocolVersion":1,"type":"realtime.stop","sessionId":"s1"})" "\n"
    );
    std::ostringstream output;

    CHECK(portable::run_stdio_server(backend, input, output) == 0);
    const auto lines = parse_lines(output.str());

    REQUIRE(lines.size() >= 6);
    CHECK(lines.front().at("type") == "ready");
    CHECK(lines.front().at("protocolVersion") == 1);
    CHECK(lines.front().at("capabilities") == nlohmann::json::array({
        "realtime", "file", "speaker"
    }));
    CHECK(lines.back().at("type") == "done");
    CHECK(std::count_if(lines.begin(), lines.end(), [](const auto& line) {
        return line.at("type") == "done";
    }) == 1);
    CHECK(std::count_if(lines.begin(), lines.end(), [](const auto& line) {
        return line.at("type") == "error" && line.value("code", "") == "invalid_json";
    }) == 1);
    CHECK(backend.begin_calls == 1);
    CHECK(backend.push_calls == 1);
    CHECK(backend.end_calls == 1);
}

TEST_CASE("stdio shutdown request is terminal and emits one done") {
    FakeStdioBackend backend;
    std::istringstream input(
        R"({"protocolVersion":1,"type":"shutdown"})" "\n"
        R"({"protocolVersion":1,"type":"realtime.start","sessionId":"ignored","sampleRate":16000,"channels":1,"format":"pcm_s16le","speaker":false,"outputDirectory":"out"})" "\n"
    );
    std::ostringstream output;

    CHECK(portable::run_stdio_server(backend, input, output) == 0);
    const auto lines = parse_lines(output.str());
    REQUIRE(lines.size() == 2);
    CHECK(lines[0].at("type") == "ready");
    CHECK(lines[1].at("type") == "done");
    CHECK(backend.begin_calls == 0);
}
