#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <deque>
#include <filesystem>
#include <future>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

#include "funasr_portable/nano_pipeline.hpp"

namespace {

struct SharedTransportState {
    std::mutex mutex;
    std::condition_variable changed;
    std::deque<std::string> events;
    std::vector<std::uint64_t> observed_audio_ends;
    int starts{};
    int stops{};
    int terminations{};
    int crashes_remaining{};
};

class FakeTransport final : public portable::INanoSidecarTransport {
public:
    explicit FakeTransport(std::shared_ptr<SharedTransportState> state) : state_(std::move(state)) {}

    void send_line(const std::string& line) override {
        const auto command = portable::parse_nano_protocol(
            line, portable::NanoProtocolRole::command
        );
        if (command.type == "start") {
            std::lock_guard lock(state_->mutex);
            ++state_->starts;
            const auto end = command.fields.at("durableEndSample").get<std::uint64_t>();
            if (end != 0) state_->observed_audio_ends.push_back(end);
            push_event(command.session_id, "ready", {
                {"ackedSample", 0}, {"vadConsumedSample", 0}, {"completedSequence", 0}
            });
        } else if (command.type == "audio.appended") {
            {
                std::lock_guard lock(state_->mutex);
                if (state_->crashes_remaining > 0) {
                    --state_->crashes_remaining;
                    throw std::runtime_error("simulated sidecar crash");
                }
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(200));
            const auto end = command.fields.at("endSample").get<std::uint64_t>();
            std::lock_guard lock(state_->mutex);
            state_->observed_audio_ends.push_back(end);
            push_event(command.session_id, "audio.ack", {{"endSample", end}});
        } else if (command.type == "stop") {
            const auto end = command.fields.at("endSample").get<std::uint64_t>();
            std::lock_guard lock(state_->mutex);
            ++state_->stops;
            push_event(command.session_id, "drained", {
                {"consumedSample", end}, {"completedSequence", 0}
            });
        }
    }

    std::optional<std::string> receive_line(std::chrono::milliseconds timeout) override {
        std::unique_lock lock(state_->mutex);
        state_->changed.wait_for(lock, timeout, [&] { return terminated_ || !state_->events.empty(); });
        if (state_->events.empty()) return std::nullopt;
        auto line = std::move(state_->events.front());
        state_->events.pop_front();
        return line;
    }

    void terminate() noexcept override {
        std::lock_guard lock(state_->mutex);
        terminated_ = true;
        ++state_->terminations;
        state_->changed.notify_all();
    }

private:
    void push_event(
        const std::string& session_id,
        const std::string& type,
        nlohmann::json fields
    ) {
        portable::NanoProtocolMessage event;
        event.session_id = session_id;
        event.event_id = type + ":" + std::to_string(state_->events.size());
        event.type = type;
        event.fields = std::move(fields);
        state_->events.push_back(portable::serialize_nano_protocol(event));
        state_->changed.notify_all();
    }

    std::shared_ptr<SharedTransportState> state_;
    bool terminated_{};
};

struct BlockingTransportState {
    std::mutex mutex;
    std::condition_variable changed;
    bool started{};
    bool send_blocked{};
    bool released{};
    bool terminated{};
    int terminations{};
};

class BlockingSendTransport final : public portable::INanoSidecarTransport {
public:
    explicit BlockingSendTransport(std::shared_ptr<BlockingTransportState> state)
        : state_(std::move(state)) {}

    void send_line(const std::string& line) override {
        const auto command = portable::parse_nano_protocol(
            line, portable::NanoProtocolRole::command
        );
        std::unique_lock lock(state_->mutex);
        if (command.type == "start") {
            state_->started = true;
            state_->changed.notify_all();
            return;
        }
        if (command.type != "audio.appended") return;

        state_->send_blocked = true;
        state_->changed.notify_all();
        state_->changed.wait(lock, [&] {
            return state_->released || state_->terminated;
        });
        if (state_->terminated) {
            throw std::runtime_error("transport terminated during blocked send");
        }
    }

    std::optional<std::string> receive_line(std::chrono::milliseconds timeout) override {
        std::unique_lock lock(state_->mutex);
        state_->changed.wait_for(lock, timeout, [&] { return state_->terminated; });
        return std::nullopt;
    }

    void terminate() noexcept override {
        std::lock_guard lock(state_->mutex);
        state_->terminated = true;
        ++state_->terminations;
        state_->changed.notify_all();
    }

private:
    std::shared_ptr<BlockingTransportState> state_;
};

std::filesystem::path fresh_session(const std::string& name) {
    const auto root = std::filesystem::temp_directory_path() / name;
    std::error_code ignored;
    std::filesystem::remove_all(root, ignored);
    std::filesystem::create_directories(root);
    return root;
}

}  // namespace

TEST_CASE("sidecar client coalesces audio notifications without blocking capture") {
    auto state = std::make_shared<SharedTransportState>();
    std::mutex events_mutex;
    std::vector<portable::NanoProtocolMessage> events;
    portable::NanoSidecarClient client(
        [state] { return std::make_unique<FakeTransport>(state); },
        fresh_session("funasr-nano-client-slow"),
        "meeting-client",
        [&](portable::NanoProtocolMessage event) {
            std::lock_guard lock(events_mutex);
            events.push_back(std::move(event));
        }
    );
    client.start(0);
    client.notify_audio_appended(800);
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
    const auto before = std::chrono::steady_clock::now();
    client.notify_audio_appended(1600);
    CHECK(std::chrono::steady_clock::now() - before < std::chrono::milliseconds(20));
    client.stop(1600);
    REQUIRE(client.wait_until_drained(std::chrono::seconds(2)));

    std::lock_guard lock(state->mutex);
    CHECK(state->observed_audio_ends.back() == 1600);
}

TEST_CASE("sidecar client abort interrupts a transport blocked in send") {
    auto state = std::make_shared<BlockingTransportState>();
    portable::NanoSidecarClient client(
        [state] { return std::make_unique<BlockingSendTransport>(state); },
        fresh_session("funasr-nano-client-blocked-send"),
        "meeting-blocked-send",
        [](portable::NanoProtocolMessage) {}
    );
    client.start(0);
    {
        std::unique_lock lock(state->mutex);
        REQUIRE(state->changed.wait_for(lock, std::chrono::seconds(2), [&] {
            return state->started;
        }));
    }
    client.notify_audio_appended(800);
    {
        std::unique_lock lock(state->mutex);
        REQUIRE(state->changed.wait_for(lock, std::chrono::seconds(2), [&] {
            return state->send_blocked;
        }));
    }

    auto abort = std::async(std::launch::async, [&] { client.abort(); });
    const auto status = abort.wait_for(std::chrono::milliseconds(250));
    if (status != std::future_status::ready) {
        std::lock_guard lock(state->mutex);
        state->released = true;
        state->changed.notify_all();
    }

    CHECK(status == std::future_status::ready);
    REQUIRE(abort.wait_for(std::chrono::seconds(2)) == std::future_status::ready);
    abort.get();
    std::lock_guard lock(state->mutex);
    CHECK(state->terminations >= 1);
}

TEST_CASE("sidecar client restarts and replays the latest durable end") {
    auto state = std::make_shared<SharedTransportState>();
    state->crashes_remaining = 1;
    portable::NanoSidecarClient client(
        [state] { return std::make_unique<FakeTransport>(state); },
        fresh_session("funasr-nano-client-restart"),
        "meeting-restart",
        [](portable::NanoProtocolMessage) {}
    );
    client.start(0);
    std::this_thread::sleep_for(std::chrono::milliseconds(30));
    client.notify_audio_appended(3200);
    client.stop(3200);
    REQUIRE(client.wait_until_drained(std::chrono::seconds(2)));

    std::lock_guard lock(state->mutex);
    CHECK(state->starts >= 2);
    CHECK(state->observed_audio_ends.back() == 3200);
}

TEST_CASE("sidecar client rethrows fatal factory errors without retrying") {
    std::atomic<int> factory_calls{};
    portable::NanoSidecarClient client(
        [&]() -> std::unique_ptr<portable::INanoSidecarTransport> {
            ++factory_calls;
            throw portable::NanoFatalTransportError("fatal transport configuration");
        },
        fresh_session("funasr-nano-client-fatal-factory"),
        "meeting-fatal-factory",
        [](portable::NanoProtocolMessage) {}
    );
    client.start(0);
    client.stop(0);

    CHECK_THROWS_WITH(
        client.wait_until_drained(std::chrono::milliseconds(50)),
        "fatal transport configuration"
    );
    CHECK(factory_calls == 1);
}

TEST_CASE("sidecar client keeps retrying ordinary factory errors") {
    std::atomic<int> factory_calls{};
    portable::NanoSidecarClient client(
        [&]() -> std::unique_ptr<portable::INanoSidecarTransport> {
            ++factory_calls;
            throw std::runtime_error("transient transport failure");
        },
        fresh_session("funasr-nano-client-retry-factory"),
        "meeting-retry-factory",
        [](portable::NanoProtocolMessage) {}
    );
    client.start(0);
    client.stop(0);

    CHECK_FALSE(client.wait_until_drained(std::chrono::milliseconds(75)));
    CHECK(factory_calls >= 2);
}

TEST_CASE("missing packaged sidecar is a fatal transport error") {
    const auto missing = fresh_session("funasr-nano-missing-sidecar") / "missing-sidecar";

    CHECK_THROWS_AS(
        portable::spawn_nano_sidecar_transport(
            missing, std::filesystem::temp_directory_path()
        ),
        portable::NanoFatalTransportError
    );
}

TEST_CASE("process transport exchanges JSONL with a child executable") {
    const auto session = fresh_session("funasr-nano-client-process");
    std::mutex event_mutex;
    std::condition_variable event_changed;
    bool saw_ready = false;
    bool saw_live_segment = false;
    portable::NanoSidecarClient client(
        [] {
            return portable::spawn_nano_sidecar_transport(
                FUNASR_FAKE_NANO_SIDECAR, std::filesystem::temp_directory_path()
            );
        },
        session,
        "meeting-process",
        [&](portable::NanoProtocolMessage event) {
            std::lock_guard lock(event_mutex);
            if (event.type == "ready") saw_ready = true;
            if (event.type == "segment.final") saw_live_segment = true;
            event_changed.notify_all();
        }
    );
    client.start(0);
    {
        std::unique_lock lock(event_mutex);
        REQUIRE(event_changed.wait_for(lock, std::chrono::seconds(2), [&] {
            return saw_ready;
        }));
    }
    client.notify_audio_appended(640);
    {
        std::unique_lock lock(event_mutex);
        CHECK(event_changed.wait_for(lock, std::chrono::seconds(2), [&] {
            return saw_live_segment;
        }));
    }
    client.stop(640);
    CHECK(client.wait_until_drained(std::chrono::seconds(2)));
}

TEST_CASE("meeting pipeline writes audio before notifying a slow sidecar") {
    auto state = std::make_shared<SharedTransportState>();
    const auto directory = fresh_session("funasr-nano-durable-pipeline");
    auto pipeline = portable::NanoMeetingPipeline::create(
        directory,
        "meeting-durable",
        portable::NanoSessionSource::offline,
        [state] { return std::make_unique<FakeTransport>(state); }
    );
    const std::vector<std::int16_t> first(800, 1000);
    const std::vector<std::int16_t> second(800, 2000);
    pipeline->append_audio(first);
    std::this_thread::sleep_for(std::chrono::milliseconds(20));
    const auto before = std::chrono::steady_clock::now();
    CHECK(pipeline->append_audio(second) == 1600);
    CHECK(std::chrono::steady_clock::now() - before < std::chrono::milliseconds(50));
    CHECK(std::filesystem::file_size(directory / "audio.pcm") == 3200);
    pipeline->stop_capture();
    CHECK(std::filesystem::is_regular_file(directory / "recording.m4a"));
    CHECK(std::filesystem::is_regular_file(directory / "recording.m4a.capture.json"));
    REQUIRE(pipeline->wait_until_completed(std::chrono::seconds(2)));
    CHECK(pipeline->snapshot().state == portable::NanoSessionState::completed);
    pipeline->abort(false);
    CHECK(pipeline->snapshot().state == portable::NanoSessionState::completed);
}

TEST_CASE("online meeting pipeline persists aligned microphone and system audio") {
    auto state = std::make_shared<SharedTransportState>();
    const auto directory = fresh_session("funasr-nano-dual-track-pipeline");
    auto pipeline = portable::NanoMeetingPipeline::create(
        directory,
        "meeting-dual-track",
        portable::NanoSessionSource::online,
        [state] { return std::make_unique<FakeTransport>(state); }
    );
    const std::vector<std::int16_t> microphone(800, 1000);
    const std::vector<std::int16_t> system(800, 2000);

    CHECK(pipeline->append_conference_audio(microphone, system) == 800);
    CHECK(std::filesystem::file_size(directory / "audio-microphone.pcm") == 1600);
    CHECK(std::filesystem::file_size(directory / "audio-system.pcm") == 1600);
    pipeline->stop_capture();
    CHECK(std::filesystem::is_regular_file(directory / "recording.m4a"));
    CHECK(std::filesystem::is_regular_file(directory / "recording.m4a.capture.json"));
    REQUIRE(pipeline->wait_until_completed(std::chrono::seconds(2)));
}

TEST_CASE("meeting pipeline resumes captured PCM after parent restart") {
    auto state = std::make_shared<SharedTransportState>();
    const auto directory = fresh_session("funasr-nano-parent-restart");
    {
        auto pipeline = portable::NanoMeetingPipeline::create(
            directory,
            "meeting-parent-restart",
            portable::NanoSessionSource::offline,
            [state] { return std::make_unique<FakeTransport>(state); }
        );
        pipeline->append_audio(std::vector<std::int16_t>(800, 1000));
    }

    auto resumed = portable::NanoMeetingPipeline::resume(
        directory, [state] { return std::make_unique<FakeTransport>(state); }
    );
    CHECK(resumed->snapshot().captured_end_sample == 800);
    CHECK(resumed->append_audio(std::vector<std::int16_t>(800, 2000)) == 1600);
    resumed->stop_capture();
    CHECK(resumed->wait_until_completed(std::chrono::seconds(2)));
    CHECK(std::filesystem::file_size(directory / "audio.pcm") == 3200);
}

TEST_CASE("meeting pipeline durably commits stable speaker assignments") {
    auto state = std::make_shared<SharedTransportState>();
    const auto directory = fresh_session("funasr-nano-speaker-commit-pipeline");
    auto pipeline = portable::NanoMeetingPipeline::create(
        directory,
        "meeting-speaker-commit",
        portable::NanoSessionSource::offline,
        [state] { return std::make_unique<FakeTransport>(state); }
    );
    const portable::NanoSpeakerWindowCommit commit{
        .window_id = "mono:0-100",
        .source = "mono",
        .committed_through_sample = 100,
        .assignments = {{"segment-a", "SPK0"}},
    };

    CHECK(pipeline->commit_speaker_window(commit));
    CHECK_FALSE(pipeline->commit_speaker_window(commit));
    CHECK(pipeline->snapshot().speaker_commit_sample == 100);
    CHECK(pipeline->commit_speaker_window({
        .window_id = "system:0-50",
        .source = "system",
        .committed_through_sample = 50,
        .assignments = {{"segment-b", "SYS-SPK0"}},
    }));
    CHECK(pipeline->snapshot().speaker_commit_sample == 100);
    std::ifstream journal(directory / "speaker-windows.jsonl");
    std::string line;
    REQUIRE(std::getline(journal, line));
    const nlohmann::json record = nlohmann::json::parse(line);
    CHECK(record["assignments"]["segment-a"] == "SPK0");
}

TEST_CASE("meeting pipeline interrupt preserves recoverable live artifacts without drain") {
    auto state = std::make_shared<SharedTransportState>();
    const auto directory = fresh_session("funasr-nano-interrupt-preserve");
    {
        auto pipeline = portable::NanoMeetingPipeline::create(
            directory,
            "meeting-interrupt",
            portable::NanoSessionSource::offline,
            [state] { return std::make_unique<FakeTransport>(state); }
        );
        pipeline->append_audio(std::vector<std::int16_t>(800, 1000));
        pipeline->append_audio(std::vector<std::int16_t>(800, 2000));
        const auto before = std::chrono::steady_clock::now();
        pipeline->interrupt_capture();
        CHECK(std::chrono::steady_clock::now() - before < std::chrono::milliseconds(500));
        CHECK(pipeline->snapshot().state == portable::NanoSessionState::capture_stopped);
        CHECK(std::filesystem::is_regular_file(directory / "recording.m4a"));
        CHECK(std::filesystem::is_regular_file(directory / "recording.m4a.capture.json"));
    }

    const auto recovered = portable::NanoSessionStore::open(directory).snapshot();
    CHECK(recovered.state == portable::NanoSessionState::capture_stopped);
    CHECK(recovered.captured_end_sample == 1600);
    CHECK(std::filesystem::file_size(directory / "audio.pcm") == 3200);
    CHECK_FALSE(std::filesystem::exists(directory / "recording-microphone.wav"));
    CHECK_FALSE(std::filesystem::exists(directory / "draft-transcript.json"));
    std::lock_guard lock(state->mutex);
    CHECK(state->stops == 0);
    CHECK(state->terminations >= 1);
}

TEST_CASE("continued capture appends to the same interrupted PCM session") {
    auto state = std::make_shared<SharedTransportState>();
    const auto directory = fresh_session("funasr-nano-continue-same-pcm");
    {
        auto pipeline = portable::NanoMeetingPipeline::create(
            directory,
            "meeting-continue-same-pcm",
            portable::NanoSessionSource::offline,
            [state] { return std::make_unique<FakeTransport>(state); }
        );
        CHECK(pipeline->append_audio(std::vector<std::int16_t>(800, 1000)) == 800);
        pipeline->interrupt_capture();
    }

    auto continued = portable::NanoMeetingPipeline::continue_capture(
        directory, [state] { return std::make_unique<FakeTransport>(state); }
    );

    CHECK(continued->snapshot().state == portable::NanoSessionState::capturing);
    CHECK(continued->snapshot().captured_end_sample == 800);
    CHECK(continued->append_audio(std::vector<std::int16_t>(800, 2000)) == 1600);
    CHECK(std::filesystem::file_size(directory / "audio.pcm") == 3200);
}

TEST_CASE("continued capture accepts stale capturing state after process exit") {
    auto state = std::make_shared<SharedTransportState>();
    const auto directory = fresh_session("funasr-nano-continue-stale-capturing");
    {
        auto pipeline = portable::NanoMeetingPipeline::create(
            directory,
            "meeting-continue-stale-capturing",
            portable::NanoSessionSource::offline,
            [state] { return std::make_unique<FakeTransport>(state); }
        );
        pipeline->append_audio(std::vector<std::int16_t>(400, 1000));
    }

    auto continued = portable::NanoMeetingPipeline::continue_capture(
        directory, [state] { return std::make_unique<FakeTransport>(state); }
    );

    CHECK(continued->snapshot().state == portable::NanoSessionState::capturing);
    CHECK(continued->append_audio(std::vector<std::int16_t>(400, 2000)) == 800);
}

TEST_CASE("session lease prevents two capture writers for one live session") {
    auto state = std::make_shared<SharedTransportState>();
    const auto directory = fresh_session("funasr-nano-single-writer");
    auto active = portable::NanoMeetingPipeline::create(
        directory,
        "meeting-single-writer",
        portable::NanoSessionSource::offline,
        [state] { return std::make_unique<FakeTransport>(state); }
    );
    active->append_audio(std::vector<std::int16_t>(400, 1000));

    CHECK_THROWS_WITH(
        portable::NanoMeetingPipeline::continue_capture(
            directory, [state] { return std::make_unique<FakeTransport>(state); }
        ),
        "live_session_in_use"
    );
}

TEST_CASE("continued capture rejects sessions after finalization has started") {
    auto state = std::make_shared<SharedTransportState>();
    const auto directory = fresh_session("funasr-nano-continue-finalizing");
    {
        auto store = portable::NanoSessionStore::create(
            directory,
            "meeting-continue-finalizing",
            portable::NanoSessionSource::offline
        );
        store.append_pcm(std::vector<std::int16_t>(400, 1000));
        store.transition_to(portable::NanoSessionState::finalizing);
    }

    CHECK_THROWS_WITH(
        portable::NanoMeetingPipeline::continue_capture(
            directory, [state] { return std::make_unique<FakeTransport>(state); }
        ),
        "live_session_not_resumable"
    );
}
