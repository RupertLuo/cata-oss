#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iterator>
#include <iostream>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include "funasr_portable/live_commands.hpp"
#include "funasr_portable/live_artifacts.hpp"
#include "funasr_portable/cli.hpp"
#include "funasr_portable/nano_pipeline.hpp"
#include "funasr_portable/session_lease.hpp"

namespace {

using namespace std::chrono_literals;

struct FinishTransportState {
    std::mutex mutex;
    std::condition_variable changed;
    std::deque<std::string> events;
    std::atomic<int> factory_calls{};
    int starts{};
    int stops{};
    std::uint64_t tail_start{800};
    bool drain_on_stop{true};
    std::uint64_t event_sequence{};
};

class FinishTransport final : public portable::INanoSidecarTransport {
public:
    explicit FinishTransport(std::shared_ptr<FinishTransportState> state)
        : state_(std::move(state)) {}

    void send_line(const std::string& line) override {
        const auto command = portable::parse_nano_protocol(
            line, portable::NanoProtocolRole::command
        );
        std::lock_guard lock(state_->mutex);
        if (command.type == "start") {
            ++state_->starts;
            push(command.session_id, "ready", {
                {"ackedSample", state_->tail_start},
                {"vadConsumedSample", state_->tail_start},
                {"completedSequence", 0},
            });
            return;
        }
        if (command.type == "audio.appended") {
            push(command.session_id, "audio.ack", {
                {"endSample", command.fields.at("endSample")},
            });
            return;
        }
        if (command.type != "stop") return;

        ++state_->stops;
        if (!state_->drain_on_stop) return;
        const auto end = command.fields.at("endSample").get<std::uint64_t>();
        if (end > state_->tail_start) {
            push(command.session_id, "segment.final", {
                {"segmentId", "finish-tail"},
                {"sequence", 1},
                {"startSample", state_->tail_start},
                {"endSample", end},
                {"decoderStartSample", state_->tail_start},
                {"decoderEndSample", end},
                {"text", "recovered tail"},
                {"speaker", ""},
                {"speakerCommitted", false},
                {"source", "mono"},
            });
        }
        push(command.session_id, "drained", {
            {"consumedSample", end},
            {"completedSequence", end > state_->tail_start ? 1 : 0},
        });
    }

    std::optional<std::string> receive_line(
        std::chrono::milliseconds timeout
    ) override {
        std::unique_lock lock(state_->mutex);
        state_->changed.wait_for(lock, timeout, [&] {
            return terminated_ || !state_->events.empty();
        });
        if (state_->events.empty()) return std::nullopt;
        auto line = std::move(state_->events.front());
        state_->events.pop_front();
        return line;
    }

    void terminate() noexcept override {
        std::lock_guard lock(state_->mutex);
        terminated_ = true;
        state_->changed.notify_all();
    }

private:
    void push(
        const std::string& session_id,
        const std::string& type,
        nlohmann::json fields
    ) {
        portable::NanoProtocolMessage event;
        event.session_id = session_id;
        event.event_id = type + ":" + std::to_string(++state_->event_sequence);
        event.type = type;
        event.fields = std::move(fields);
        state_->events.push_back(portable::serialize_nano_protocol(event));
        state_->changed.notify_all();
    }

    std::shared_ptr<FinishTransportState> state_;
    bool terminated_{};
};

portable::NanoSidecarClient::TransportFactory factory_for(
    const std::shared_ptr<FinishTransportState>& state
) {
    return [state] {
        ++state->factory_calls;
        return std::make_unique<FinishTransport>(state);
    };
}

portable::NanoSidecarClient::TransportFactory null_factory() {
    return [] { return std::unique_ptr<portable::INanoSidecarTransport>{}; };
}

std::filesystem::path fresh_session(std::string_view label) {
    static std::atomic<unsigned> sequence{};
    const auto directory = std::filesystem::temp_directory_path() /
        ("funasr-live-finish-" + std::string(label) + "-" +
         std::to_string(++sequence));
    std::error_code ignored;
    std::filesystem::remove_all(directory, ignored);
    std::filesystem::create_directories(directory);
    return directory;
}

void create_session(
    const std::filesystem::path& directory,
    portable::NanoSessionState state,
    portable::NanoSessionSource source = portable::NanoSessionSource::offline,
    std::uint64_t samples = 1600,
    std::string session_id = "finish-session"
) {
    auto store = portable::NanoSessionStore::create(
        directory, std::move(session_id), source
    );
    if (samples != 0) {
        if (source == portable::NanoSessionSource::online) {
            store.append_conference_pcm(
                std::vector<std::int16_t>(samples, 1200),
                std::vector<std::int16_t>(samples, 400)
            );
        } else {
            store.append_pcm(std::vector<std::int16_t>(samples, 1200));
        }
    }
    if (state == portable::NanoSessionState::completed) {
        store.update_sidecar_ack(samples);
        store.update_vad_consumed(samples);
        store.transition_to(state);
        return;
    }
    if (samples != 0) {
        const auto consumed = std::min<std::uint64_t>(800, samples);
        store.update_sidecar_ack(consumed);
        store.update_vad_consumed(consumed);
    }
    if (state != portable::NanoSessionState::capturing) {
        store.transition_to(state);
    }
}

std::string read_all(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    REQUIRE(input.good());
    return {
        std::istreambuf_iterator<char>(input),
        std::istreambuf_iterator<char>(),
    };
}

void set_vad_consumed_sample(
    const std::filesystem::path& directory,
    std::uint64_t sample
) {
    const auto metadata_path = directory / "session.json";
    std::ifstream input(metadata_path);
    REQUIRE(input.good());
    auto metadata = nlohmann::json::parse(input);
    input.close();
    metadata["vad_consumed_sample"] = sample;
    std::ofstream output(metadata_path, std::ios::trunc);
    REQUIRE(output.good());
    output << metadata.dump(2) << '\n';
}

std::size_t nonempty_line_count(const std::filesystem::path& path) {
    std::ifstream input(path);
    std::size_t count{};
    for (std::string line; std::getline(input, line);) {
        if (!line.empty()) ++count;
    }
    return count;
}

std::string thrown_message(const std::function<void()>& action) {
    try {
        action();
    } catch (const std::exception& error) {
        return error.what();
    }
    return {};
}

std::vector<std::string> artifact_bytes(
    const std::filesystem::path& directory,
    const portable::LiveArtifactManifest& manifest
) {
    std::vector<std::string> bytes;
    for (const auto& artifact : manifest.artifacts) {
        bytes.push_back(read_all(directory / artifact.path));
    }
    return bytes;
}

std::string path_utf8(const std::filesystem::path& path) {
    const auto value = path.u8string();
    return {reinterpret_cast<const char*>(value.data()), value.size()};
}

class SyncCountingBuffer final : public std::stringbuf {
public:
    int sync() override {
        ++sync_calls;
        return std::stringbuf::sync();
    }

    int sync_calls{};
};

class FailingFlushBuffer final : public std::stringbuf {
public:
    int sync() override {
        ++sync_calls;
        return -1;
    }

    int sync_calls{};
};

struct CapturedCommand {
    int code{};
    std::string output;
    int flushes{};
};

CapturedCommand capture_stdout(const std::function<int()>& command) {
    SyncCountingBuffer buffer;
    auto* previous = std::cout.rdbuf(&buffer);
    const auto code = command();
    std::cout.rdbuf(previous);
    return {.code = code, .output = buffer.str(), .flushes = buffer.sync_calls};
}

}  // namespace

TEST_CASE("finish-live CLI documents durable finishing and its M4A choice") {
    std::ostringstream output;
    auto* previous = std::cout.rdbuf(output.rdbuf());

    const auto code = portable::run_cli({"funasr", "finish-live", "--help"});

    std::cout.rdbuf(previous);
    REQUIRE(code == 0);
    CHECK(output.str().find("Finish a durable live session") != std::string::npos);
    CHECK(output.str().find("--output") != std::string::npos);
    CHECK(output.str().find("--config") != std::string::npos);
    CHECK(output.str().find("--m4a") != std::string::npos);
    CHECK(output.str().find("--no-m4a") != std::string::npos);
    CHECK(output.str().find("--jsonl-events") != std::string::npos);
    CHECK(output.str().find("Publish one compressed M4A without WAV artifacts") !=
        std::string::npos);
    CHECK(output.str().find("mixed M4A") == std::string::npos);
}

TEST_CASE("finish-live CLI lazily finishes a completed session as one flushed JSON event") {
    const auto directory = fresh_session("cli-completed") /
        std::filesystem::path{std::u8string{u8"会议"}};
    std::filesystem::create_directories(directory);
    create_session(
        directory,
        portable::NanoSessionState::completed,
        portable::NanoSessionSource::online,
        1600,
        "meeting-a"
    );
    SyncCountingBuffer output;
    auto* previous = std::cout.rdbuf(&output);

    const auto code = portable::run_cli({
        "funasr",
        "finish-live",
        "--output",
        path_utf8(directory),
        "--config",
        path_utf8(directory / "must-not-be-read.json"),
        "--jsonl-events",
    });

    std::cout.rdbuf(previous);
    REQUIRE(code == 0);
    CHECK(output.sync_calls == 1);
    const auto serialized = output.str();
    REQUIRE(std::count(serialized.begin(), serialized.end(), '\n') == 1);
    const auto event = nlohmann::json::parse(serialized);
    CHECK(event.size() == 5);
    CHECK(event["kind"] == "live.finished");
    CHECK(event["sessionId"] == "meeting-a");
    CHECK(event["state"] == "completed");
    CHECK(event["manifestPath"] == path_utf8(directory / "artifacts.json"));
    const auto expected = nlohmann::json::array({
        {{"role", "playback"}, {"source", "mixed"},
         {"path", "recording.m4a"}},
    });
    CHECK(event["artifacts"] == expected);
    CHECK_FALSE(std::filesystem::exists(directory / "recording-microphone.wav"));
    CHECK_FALSE(std::filesystem::exists(directory / "recording-system.wav"));
}

TEST_CASE("finish live command skips its sidecar factory for completed sessions") {
    const auto directory = fresh_session("command-completed");
    create_session(
        directory,
        portable::NanoSessionState::completed,
        portable::NanoSessionSource::offline,
        1600,
        "meeting-a"
    );
    std::atomic<int> factory_calls{};

    const auto captured = capture_stdout([&] {
        return portable::run_finish_live_command(
            directory,
            {},
            [&]() -> std::unique_ptr<portable::INanoSidecarTransport> {
                ++factory_calls;
                throw std::runtime_error("sidecar factory must stay lazy");
            },
            true
        );
    });

    REQUIRE(captured.code == 0);
    CHECK(captured.flushes == 1);
    CHECK(factory_calls == 0);
    const auto event = nlohmann::json::parse(captured.output);
    CHECK(event["kind"] == "live.finished");
    CHECK(event["sessionId"] == "meeting-a");
    CHECK(event["state"] == "completed");
    CHECK(event["artifacts"] == nlohmann::json::array({
        {{"role", "playback"}, {"source", "microphone"},
         {"path", "recording.m4a"}},
    }));
    CHECK_FALSE(std::filesystem::exists(directory / "recording-microphone.wav"));
}

TEST_CASE("finish-live no-M4A and duplicate calls publish the same authoritative artifacts") {
    const auto directory = fresh_session("command-duplicate");
    create_session(directory, portable::NanoSessionState::capture_stopped);
    auto state = std::make_shared<FinishTransportState>();

    const auto first = capture_stdout([&] {
        return portable::run_finish_live_command(
            directory, {.mixed_m4a = false}, factory_for(state), true, 2s
        );
    });
    const auto second = capture_stdout([&] {
        return portable::run_finish_live_command(
            directory, {.mixed_m4a = false}, factory_for(state), true, 2s
        );
    });

    REQUIRE(first.code == 0);
    REQUIRE(second.code == 0);
    CHECK(first.flushes == 1);
    CHECK(second.flushes == 1);
    CHECK(nlohmann::json::parse(second.output) == nlohmann::json::parse(first.output));
    CHECK(state->factory_calls == 1);
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a"));
}

TEST_CASE("finish-live CLI honors no-M4A without reading configuration") {
    const auto directory = fresh_session("cli-no-m4a");
    create_session(directory, portable::NanoSessionState::completed);

    const auto captured = capture_stdout([&] {
        return portable::run_cli({
            "funasr",
            "finish-live",
            "--output",
            path_utf8(directory),
            "--config",
            path_utf8(directory / "must-not-be-read.json"),
            "--no-m4a",
            "--jsonl-events",
        });
    });

    REQUIRE(captured.code == 0);
    const auto event = nlohmann::json::parse(captured.output);
    REQUIRE(event["artifacts"].size() == 1);
    CHECK(event["artifacts"][0]["role"] == "authoritative");
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a"));
}

TEST_CASE("finish-live CLI reports invalid recovery configuration immediately") {
    const auto directory = fresh_session("cli-invalid-config");
    create_session(directory, portable::NanoSessionState::capture_stopped);
    const auto before = std::chrono::steady_clock::now();

    const auto captured = capture_stdout([&] {
        return portable::run_cli(
            {
                "funasr",
                "finish-live",
                "--output",
                path_utf8(directory),
                "--config",
                path_utf8(directory / "private-session.tmp.json"),
                "--jsonl-events",
            },
            250ms
        );
    });

    CHECK(std::chrono::steady_clock::now() - before < 2s);
    REQUIRE(captured.code == 4);
    REQUIRE(captured.flushes == 1);
    const auto event = nlohmann::json::parse(captured.output);
    CHECK(event == nlohmann::json{
        {"kind", "error"},
        {"code", "live_finish_failed"},
        {"message", "live finish model configuration is invalid"},
        {"retryable", false},
    });
    CHECK(captured.output.find(path_utf8(directory)) == std::string::npos);
    CHECK(captured.output.find(".tmp") == std::string::npos);
}

TEST_CASE("finish live human output is the UTF-8 manifest path") {
    const auto directory = fresh_session("command-human") /
        std::filesystem::path{std::u8string{u8"完成"}};
    std::filesystem::create_directories(directory);
    create_session(directory, portable::NanoSessionState::completed);

    const auto captured = capture_stdout([&] {
        return portable::run_finish_live_command(
            directory, {.mixed_m4a = false}, null_factory(), false
        );
    });

    CHECK(captured.code == 0);
    CHECK(captured.output == path_utf8(directory / "artifacts.json") + "\n");
}

TEST_CASE("finish-live CLI rejects simultaneous M4A choices") {
    std::ostringstream errors;
    auto* previous = std::cerr.rdbuf(errors.rdbuf());

    const auto code = portable::run_cli({
        "funasr", "finish-live", "--output", "unused", "--m4a", "--no-m4a"
    });

    std::cerr.rdbuf(previous);
    CHECK(code == 2);
    CHECK(errors.str().find("--m4a") != std::string::npos);
    CHECK(errors.str().find("--no-m4a") != std::string::npos);
}

TEST_CASE("finish live human errors return operational status with a stable summary") {
    const auto directory = fresh_session("command-human-lease");
    create_session(directory, portable::NanoSessionState::completed);
    auto lease = portable::SessionLease::try_acquire(directory);
    REQUIRE(lease.has_value());
    std::ostringstream errors;
    auto* previous = std::cerr.rdbuf(errors.rdbuf());

    const auto code = portable::run_cli({
        "funasr",
        "finish-live",
        "--output",
        path_utf8(directory),
        "--config",
        path_utf8(directory / "must-not-be-read.tmp.json"),
        "--no-m4a",
    });

    std::cerr.rdbuf(previous);
    CHECK(code == 4);
    CHECK(errors.str() == "live session is in use\n");
    CHECK(errors.str().find(path_utf8(directory)) == std::string::npos);
    CHECK(errors.str().find(".tmp") == std::string::npos);
    CHECK(errors.str().find("pid") == std::string::npos);
}

TEST_CASE("finish live reports a failed JSON flush without writing a second event") {
    const auto directory = fresh_session("command-bad-stdout");
    create_session(directory, portable::NanoSessionState::completed);
    FailingFlushBuffer output;
    auto* previous = std::cout.rdbuf(&output);
    std::cout.clear();

    const auto code = portable::run_finish_live_command(
        directory, {.mixed_m4a = false}, null_factory(), true
    );

    std::cout.rdbuf(previous);
    std::cout.clear();
    CHECK(code != 0);
    CHECK(output.sync_calls == 1);
    const auto serialized = output.str();
    CHECK(std::count(serialized.begin(), serialized.end(), '\n') == 1);
    const auto first_kind = serialized.find("\"kind\"");
    REQUIRE(first_kind != std::string::npos);
    CHECK(serialized.find("\"kind\"", first_kind + 1) == std::string::npos);
}

TEST_CASE("finish live JSON errors are stable, minimal, and classified by retryability") {
    struct Scenario {
        const char* name;
        bool retryable;
        std::string expected_message;
        std::function<CapturedCommand(const std::filesystem::path&)> run;
    };
    const std::vector<Scenario> scenarios{
        {
            "lease",
            true,
            "live session is in use",
            [](const std::filesystem::path& directory) {
                create_session(directory, portable::NanoSessionState::completed);
                auto lease = portable::SessionLease::try_acquire(directory);
                if (!lease) throw std::runtime_error("test lease acquisition failed");
                return capture_stdout([&] {
                    return portable::run_finish_live_command(
                        directory, {.mixed_m4a = false}, null_factory(), true
                    );
                });
            },
        },
        {
            "timeout",
            true,
            "live transcript recovery timed out",
            [](const std::filesystem::path& directory) {
                create_session(directory, portable::NanoSessionState::capture_stopped);
                auto stalled = std::make_shared<FinishTransportState>();
                stalled->drain_on_stop = false;
                return capture_stdout([&] {
                    return portable::run_finish_live_command(
                        directory,
                        {.mixed_m4a = false},
                        factory_for(stalled),
                        true,
                        30ms
                    );
                });
            },
        },
        {
            "export",
            true,
            "live artifact export failed",
            [](const std::filesystem::path& directory) {
                create_session(directory, portable::NanoSessionState::completed);
                std::filesystem::create_directory(directory / "recording.m4a");
                return capture_stdout([&] {
                    return portable::run_finish_live_command(
                        directory, {}, null_factory(), true
                    );
                });
            },
        },
        {
            "terminal",
            false,
            "live session is not valid for finishing",
            [](const std::filesystem::path& directory) {
                create_session(directory, portable::NanoSessionState::aborted);
                return capture_stdout([&] {
                    return portable::run_finish_live_command(
                        directory, {.mixed_m4a = false}, null_factory(), true
                    );
                });
            },
        },
        {
            "completed-file",
            false,
            "live session is not valid for finishing",
            [](const std::filesystem::path& directory) {
                create_session(
                    directory,
                    portable::NanoSessionState::completed,
                    portable::NanoSessionSource::file
                );
                return capture_stdout([&] {
                    return portable::run_finish_live_command(
                        directory, {.mixed_m4a = false}, null_factory(), true
                    );
                });
            },
        },
        {
            "missing-pcm",
            false,
            "live session is not valid for finishing",
            [](const std::filesystem::path& directory) {
                create_session(directory, portable::NanoSessionState::completed);
                std::filesystem::remove(directory / "audio.pcm");
                return capture_stdout([&] {
                    return portable::run_finish_live_command(
                        directory, {.mixed_m4a = false}, null_factory(), true
                    );
                });
            },
        },
        {
            "incomplete-pcm",
            false,
            "live session is not valid for finishing",
            [](const std::filesystem::path& directory) {
                create_session(directory, portable::NanoSessionState::completed);
                std::ofstream(directory / "audio.pcm", std::ios::binary | std::ios::app)
                    .put('\0');
                return capture_stdout([&] {
                    return portable::run_finish_live_command(
                        directory, {.mixed_m4a = false}, null_factory(), true
                    );
                });
            },
        },
        {
            "pcm-length",
            false,
            "live session is not valid for finishing",
            [](const std::filesystem::path& directory) {
                create_session(directory, portable::NanoSessionState::completed);
                std::filesystem::resize_file(directory / "audio.pcm", 3198);
                return capture_stdout([&] {
                    return portable::run_finish_live_command(
                        directory, {.mixed_m4a = false}, null_factory(), true
                    );
                });
            },
        },
        {
            "completed-vad-lagging",
            false,
            "live session is not valid for finishing",
            [](const std::filesystem::path& directory) {
                create_session(directory, portable::NanoSessionState::completed);
                set_vad_consumed_sample(directory, 1599);
                return capture_stdout([&] {
                    return portable::run_finish_live_command(
                        directory, {.mixed_m4a = false}, null_factory(), true
                    );
                });
            },
        },
        {
            "completed-vad-overshot",
            false,
            "live session is not valid for finishing",
            [](const std::filesystem::path& directory) {
                create_session(directory, portable::NanoSessionState::completed);
                set_vad_consumed_sample(directory, 1601);
                return capture_stdout([&] {
                    return portable::run_finish_live_command(
                        directory, {.mixed_m4a = false}, null_factory(), true
                    );
                });
            },
        },
    };

    for (const auto& scenario : scenarios) {
        CAPTURE(scenario.name);
        const auto directory = fresh_session(
            std::string{"command-error-"} + scenario.name
        );
        const auto captured = scenario.run(directory);
        REQUIRE(captured.code == 4);
        CHECK(captured.flushes == 1);
        REQUIRE(std::count(captured.output.begin(), captured.output.end(), '\n') == 1);
        const auto event = nlohmann::json::parse(captured.output);
        CHECK(event.size() == 4);
        CHECK(event["kind"] == "error");
        CHECK(event["code"] == (
            std::string_view{scenario.name} == "lease"
                ? "live_session_in_use"
                : "live_finish_failed"
        ));
        CHECK(event["message"] == scenario.expected_message);
        CHECK(event["retryable"] == scenario.retryable);
        CHECK(captured.output.find(path_utf8(directory)) == std::string::npos);
        CHECK(captured.output.find(".tmp") == std::string::npos);
        CHECK(captured.output.find("pid") == std::string::npos);
    }
}

TEST_CASE("finish live keeps retrying ordinary factory errors until timeout") {
    const auto directory = fresh_session("command-factory-timeout");
    create_session(directory, portable::NanoSessionState::capture_stopped);
    std::atomic<int> factory_calls{};

    const auto captured = capture_stdout([&] {
        return portable::run_finish_live_command(
            directory,
            {.mixed_m4a = false},
            [&]() -> std::unique_ptr<portable::INanoSidecarTransport> {
                ++factory_calls;
                throw std::runtime_error("temporary spawn failure at private.tmp pid 42");
            },
            true,
            75ms
        );
    });

    REQUIRE(captured.code == 4);
    CHECK(factory_calls >= 2);
    const auto event = nlohmann::json::parse(captured.output);
    CHECK(event == nlohmann::json{
        {"kind", "error"},
        {"code", "live_finish_failed"},
        {"message", "live transcript recovery timed out"},
        {"retryable", true},
    });
    CHECK(captured.output.find("private.tmp") == std::string::npos);
    CHECK(captured.output.find("pid") == std::string::npos);
}

TEST_CASE("completed live finish publishes without constructing a sidecar transport") {
    const auto directory = fresh_session("completed");
    create_session(directory, portable::NanoSessionState::completed);
    auto state = std::make_shared<FinishTransportState>();

    const auto result = portable::finish_live_session(
        directory, {.mixed_m4a = false}, factory_for(state), 2s
    );

    CHECK(result.snapshot.state == portable::NanoSessionState::completed);
    CHECK(result.manifest_path == directory / "artifacts.json");
    CHECK(std::filesystem::is_regular_file(result.manifest_path));
    CHECK(state->factory_calls == 0);
}

TEST_CASE("live finish finalizes each recoverable interrupted state") {
    for (const auto state_value : {
             portable::NanoSessionState::capture_stopped,
             portable::NanoSessionState::capturing,
             portable::NanoSessionState::finalizing,
         }) {
        CAPTURE(static_cast<int>(state_value));
        const auto directory = fresh_session("recoverable-state");
        create_session(directory, state_value);
        auto state = std::make_shared<FinishTransportState>();
        std::mutex observer_mutex;
        std::vector<std::string> observed;

        const auto result = portable::finish_live_session(
            directory,
            {.mixed_m4a = false},
            factory_for(state),
            2s,
            [&](portable::NanoProtocolMessage event) {
                std::lock_guard lock(observer_mutex);
                observed.push_back(std::move(event.type));
            }
        );

        CHECK(result.snapshot.state == portable::NanoSessionState::completed);
        CHECK(result.snapshot.vad_consumed_sample == 1600);
        CHECK(state->factory_calls == 1);
        CHECK(state->starts == 1);
        CHECK(state->stops == 1);
        CHECK(nonempty_line_count(directory / "segments.jsonl") == 1);
        std::lock_guard lock(observer_mutex);
        CHECK(std::find(observed.begin(), observed.end(), "ready") != observed.end());
        CHECK(std::find(observed.begin(), observed.end(), "segment.final") != observed.end());
        CHECK(std::find(observed.begin(), observed.end(), "drained") != observed.end());
    }
}

TEST_CASE("live finish maps actual lease conflicts to live_session_in_use") {
    struct Scenario {
        const char* name;
        portable::NanoSessionState state;
        portable::NanoSessionSource source;
        std::uint64_t samples;
    };
    for (const auto& scenario : {
             Scenario{"completed", portable::NanoSessionState::completed,
                      portable::NanoSessionSource::offline, 1600},
             Scenario{"capture-stopped", portable::NanoSessionState::capture_stopped,
                      portable::NanoSessionSource::offline, 1600},
             Scenario{"zero-sample-capturing", portable::NanoSessionState::capturing,
                      portable::NanoSessionSource::offline, 0},
             Scenario{"failed", portable::NanoSessionState::failed,
                      portable::NanoSessionSource::offline, 1600},
             Scenario{"aborted", portable::NanoSessionState::aborted,
                      portable::NanoSessionSource::offline, 1600},
             Scenario{"file", portable::NanoSessionState::completed,
                      portable::NanoSessionSource::file, 1600},
         }) {
        CAPTURE(scenario.name);
        const auto directory = fresh_session("held-lease");
        create_session(
            directory, scenario.state, scenario.source, scenario.samples
        );
        auto state = std::make_shared<FinishTransportState>();
        auto lease = portable::SessionLease::try_acquire(directory);
        REQUIRE(lease.has_value());

        const auto message = thrown_message([&] {
            static_cast<void>(portable::finish_live_session(
                directory, {.mixed_m4a = false}, factory_for(state), 50ms
            ));
        });

        CHECK(message == "live_session_in_use");
        CHECK(state->factory_calls == 0);
        CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json"));
    }
}

TEST_CASE("fast drained recovery keeps one lease continuously through publication") {
    for (int iteration = 0; iteration < 3; ++iteration) {
        CAPTURE(iteration);
        const auto directory = fresh_session("fast-drained-lease");
        create_session(
            directory,
            portable::NanoSessionState::capture_stopped,
            portable::NanoSessionSource::offline,
            1600000
        );
        auto state = std::make_shared<FinishTransportState>();
        std::mutex gate_mutex;
        std::condition_variable gate_changed;
        bool drained_observed{};
        bool release_observer{};
        std::atomic<bool> contender_ready{};
        std::atomic<bool> finisher_done{};
        std::atomic<bool> lease_gap_before_manifest{};
        std::atomic<bool> contender_timed_out{};
        std::optional<portable::LiveFinishResult> result;
        std::exception_ptr finish_error;

        std::thread finisher([&] {
            try {
                result = portable::finish_live_session(
                    directory,
                    {},
                    factory_for(state),
                    10s,
                    [&](portable::NanoProtocolMessage event) {
                        if (event.type != "drained") return;
                        std::unique_lock lock(gate_mutex);
                        drained_observed = true;
                        gate_changed.notify_all();
                        gate_changed.wait(lock, [&] { return release_observer; });
                    }
                );
            } catch (...) {
                finish_error = std::current_exception();
            }
            finisher_done.store(true, std::memory_order_release);
        });

        bool saw_drained{};
        {
            std::unique_lock lock(gate_mutex);
            saw_drained = gate_changed.wait_for(
                lock, 2s, [&] { return drained_observed; }
            );
        }
        if (!saw_drained) {
            {
                std::lock_guard lock(gate_mutex);
                release_observer = true;
            }
            gate_changed.notify_all();
            finisher.join();
            REQUIRE(saw_drained);
        }
        const auto seal_message = thrown_message([&] {
            static_cast<void>(portable::seal_live_session(directory));
        });
        CHECK(seal_message == "live_session_in_use");
        CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json"));
        CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json.tmp"));
        CHECK_FALSE(std::filesystem::exists(directory / "recording-microphone.wav"));
        CHECK_FALSE(std::filesystem::exists(directory / "recording-microphone.wav.tmp"));
        CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a"));
        CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.tmp"));
        std::thread contender([&] {
            const auto manifest_path = directory / "artifacts.json";
            const auto deadline = std::chrono::steady_clock::now() + 10s;
            contender_ready.store(true, std::memory_order_release);
            gate_changed.notify_all();
            while (std::chrono::steady_clock::now() < deadline) {
                if (std::filesystem::is_regular_file(manifest_path) ||
                    finisher_done.load(std::memory_order_acquire)) {
                    return;
                }
                auto lease = portable::SessionLease::try_acquire(directory);
                if (lease) {
                    if (!std::filesystem::is_regular_file(manifest_path)) {
                        lease_gap_before_manifest = true;
                    }
                    return;
                }
                std::this_thread::yield();
            }
            contender_timed_out = true;
        });
        bool contender_became_ready{};
        {
            std::unique_lock lock(gate_mutex);
            contender_became_ready = gate_changed.wait_for(lock, 2s, [&] {
                return contender_ready.load(std::memory_order_acquire);
            });
        }
        if (!contender_became_ready) {
            {
                std::lock_guard lock(gate_mutex);
                release_observer = true;
            }
            gate_changed.notify_all();
            finisher.join();
            contender.join();
            REQUIRE(contender_became_ready);
        }
        {
            std::lock_guard lock(gate_mutex);
            release_observer = true;
        }
        gate_changed.notify_all();

        finisher.join();
        contender.join();

        CHECK_FALSE(finish_error);
        REQUIRE(result.has_value());
        CHECK(result->snapshot.state == portable::NanoSessionState::completed);
        CHECK(std::filesystem::is_regular_file(result->manifest_path));
        CHECK_FALSE(lease_gap_before_manifest);
        CHECK_FALSE(contender_timed_out);
        CHECK(state->factory_calls == 1);
    }
}

TEST_CASE("live finish does not map inspection failures to lease conflicts") {
    const auto directory = fresh_session("missing-metadata");
    auto state = std::make_shared<FinishTransportState>();

    const auto message = thrown_message([&] {
        static_cast<void>(portable::finish_live_session(
            directory, {.mixed_m4a = false}, factory_for(state), 50ms
        ));
    });

    CHECK(message == "live_session_metadata_missing");
    CHECK(state->factory_calls == 0);
}

TEST_CASE("live finish rejects terminal file and nonrecoverable sessions before transport") {
    const auto root = fresh_session("rejected");
    struct Scenario {
        const char* name;
        portable::NanoSessionState state;
        portable::NanoSessionSource source;
        std::uint64_t samples;
    };
    for (const auto& scenario : {
             Scenario{"failed", portable::NanoSessionState::failed,
                      portable::NanoSessionSource::offline, 1600},
             Scenario{"aborted", portable::NanoSessionState::aborted,
                      portable::NanoSessionSource::offline, 1600},
             Scenario{"file", portable::NanoSessionState::completed,
                      portable::NanoSessionSource::file, 1600},
             Scenario{"empty", portable::NanoSessionState::capture_stopped,
                      portable::NanoSessionSource::offline, 0},
         }) {
        CAPTURE(scenario.name);
        const auto directory = root / scenario.name;
        std::filesystem::create_directories(directory);
        create_session(directory, scenario.state, scenario.source, scenario.samples);
        auto state = std::make_shared<FinishTransportState>();

        CHECK_THROWS(portable::finish_live_session(
            directory, {.mixed_m4a = false}, factory_for(state), 50ms
        ));
        CHECK(state->factory_calls == 0);
        CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json"));
    }
}

TEST_CASE("duplicate live finish preserves one transcript tail and identical artifacts") {
    const auto directory = fresh_session("duplicate");
    create_session(directory, portable::NanoSessionState::capture_stopped);
    auto state = std::make_shared<FinishTransportState>();

    const auto first = portable::finish_live_session(
        directory, {.mixed_m4a = false}, factory_for(state), 2s
    );
    const auto first_manifest_bytes = read_all(first.manifest_path);
    const auto first_artifacts = artifact_bytes(directory, first.manifest);
    const auto journal = read_all(directory / "segments.jsonl");

    const auto second = portable::finish_live_session(
        directory, {.mixed_m4a = false}, factory_for(state), 2s
    );

    CHECK(state->factory_calls == 1);
    CHECK(nonempty_line_count(directory / "segments.jsonl") == 1);
    CHECK(read_all(directory / "segments.jsonl") == journal);
    CHECK(second.manifest == first.manifest);
    CHECK(read_all(second.manifest_path) == first_manifest_bytes);
    CHECK(artifact_bytes(directory, second.manifest) == first_artifacts);
}

TEST_CASE("live finish timeout publishes no manifest and remains retryable") {
    const auto directory = fresh_session("timeout");
    create_session(directory, portable::NanoSessionState::capture_stopped);
    auto stalled = std::make_shared<FinishTransportState>();
    stalled->drain_on_stop = false;

    const auto message = thrown_message([&] {
        static_cast<void>(portable::finish_live_session(
            directory, {.mixed_m4a = false}, factory_for(stalled), 30ms
        ));
    });

    CHECK(message == "live transcript recovery timed out");
    CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json"));
    CHECK(portable::NanoSessionStore::inspect(directory).snapshot.state ==
          portable::NanoSessionState::capture_stopped);

    auto retry = std::make_shared<FinishTransportState>();
    const auto result = portable::finish_live_session(
        directory, {.mixed_m4a = false}, factory_for(retry), 2s
    );
    CHECK(result.snapshot.state == portable::NanoSessionState::completed);
    CHECK(std::filesystem::is_regular_file(result.manifest_path));
}

TEST_CASE("live finish export failure preserves authoritative PCM and completed retry state") {
    const auto directory = fresh_session("export-failure");
    create_session(directory, portable::NanoSessionState::completed);
    const auto pcm_path = directory / "audio.pcm";
    const auto pcm_before = read_all(pcm_path);
    std::filesystem::create_directory(directory / "recording.m4a");
    auto state = std::make_shared<FinishTransportState>();

    CHECK_THROWS(portable::finish_live_session(
        directory, {}, factory_for(state), 2s
    ));

    CHECK(state->factory_calls == 0);
    CHECK(read_all(pcm_path) == pcm_before);
    CHECK(portable::NanoSessionStore::inspect(directory).snapshot.state ==
          portable::NanoSessionState::completed);
    CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json"));

    std::filesystem::remove(directory / "recording.m4a");
    const auto result = portable::finish_live_session(
        directory, {}, factory_for(state), 2s
    );
    CHECK(result.snapshot.state == portable::NanoSessionState::completed);
    CHECK(read_all(pcm_path) == pcm_before);
    CHECK(std::filesystem::is_regular_file(result.manifest_path));
    CHECK(state->factory_calls == 0);
}

TEST_CASE("live finish rethrows observer failures without retrying recovery") {
    const auto directory = fresh_session("observer-failure");
    create_session(directory, portable::NanoSessionState::capture_stopped);
    auto state = std::make_shared<FinishTransportState>();

    const auto message = thrown_message([&] {
        static_cast<void>(portable::finish_live_session(
            directory,
            {.mixed_m4a = false},
            factory_for(state),
            500ms,
            [](portable::NanoProtocolMessage event) {
                if (event.type == "drained") {
                    throw std::runtime_error("observer failed");
                }
            }
        ));
    });

    CHECK(message == "observer failed");
    CHECK(state->factory_calls == 1);
    CHECK(portable::NanoSessionStore::inspect(directory).snapshot.state ==
          portable::NanoSessionState::completed);
    CHECK_FALSE(std::filesystem::exists(directory / "artifacts.json"));

    const auto calls_after_failure = state->factory_calls.load();
    const auto retry = portable::finish_live_session(
        directory, {.mixed_m4a = false}, factory_for(state), 2s
    );
    CHECK(retry.snapshot.state == portable::NanoSessionState::completed);
    CHECK(std::filesystem::is_regular_file(retry.manifest_path));
    CHECK(state->factory_calls == calls_after_failure);
}
