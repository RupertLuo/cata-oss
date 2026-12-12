#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <chrono>
#include <condition_variable>
#include <deque>
#include <filesystem>
#include <fstream>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <vector>

#include "funasr_portable/nano_pipeline.hpp"

namespace {

struct RecoveryState {
    std::mutex mutex;
    std::condition_variable changed;
    std::deque<std::string> events;
    int starts{};
    int stops{};
};

class RecoveryTransport final : public portable::INanoSidecarTransport {
public:
    explicit RecoveryTransport(std::shared_ptr<RecoveryState> state)
        : state_(std::move(state)) {}

    void send_line(const std::string& line) override {
        const auto command = portable::parse_nano_protocol(
            line, portable::NanoProtocolRole::command
        );
        std::lock_guard lock(state_->mutex);
        if (command.type == "start") {
            ++state_->starts;
            push(command.session_id, "ready", {
                {"ackedSample", 800},
                {"vadConsumedSample", 800},
                {"completedSequence", 0},
            });
        } else if (command.type == "audio.appended") {
            push(command.session_id, "audio.ack", {
                {"endSample", command.fields.at("endSample")},
            });
        } else if (command.type == "stop") {
            ++state_->stops;
            const auto end = command.fields.at("endSample").get<std::uint64_t>();
            push(command.session_id, "segment.final", {
                {"segmentId", "tail-segment"},
                {"sequence", 1},
                {"startSample", 800},
                {"endSample", end},
                {"decoderStartSample", 800},
                {"decoderEndSample", end},
                {"text", "恢复的尾部"},
                {"speaker", ""},
                {"speakerCommitted", false},
                {"source", "mono"},
            });
            push(command.session_id, "drained", {
                {"consumedSample", end},
                {"completedSequence", 1},
            });
        }
    }

    std::optional<std::string> receive_line(std::chrono::milliseconds timeout) override {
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
        event.event_id = type + ":" + std::to_string(state_->events.size());
        event.type = type;
        event.fields = std::move(fields);
        state_->events.push_back(portable::serialize_nano_protocol(event));
        state_->changed.notify_all();
    }

    std::shared_ptr<RecoveryState> state_;
    bool terminated_{};
};

std::filesystem::path fresh_session() {
    const auto root = std::filesystem::temp_directory_path() /
        "funasr-live-tail-recovery";
    std::error_code ignored;
    std::filesystem::remove_all(root, ignored);
    std::filesystem::create_directories(root);
    return root;
}

std::string read_all(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    return {
        std::istreambuf_iterator<char>(input),
        std::istreambuf_iterator<char>(),
    };
}

}  // namespace

TEST_CASE("live recovery drains an interrupted tail once without capture") {
    const auto directory = fresh_session();
    {
        auto store = portable::NanoSessionStore::create(
            directory, "meeting-recovery", portable::NanoSessionSource::offline
        );
        store.append_pcm(std::vector<std::int16_t>(1600, 1200));
        store.update_vad_consumed(800);
        store.transition_to(portable::NanoSessionState::capture_stopped);
    }
    auto state = std::make_shared<RecoveryState>();
    const auto factory = [state] {
        return std::make_unique<RecoveryTransport>(state);
    };

    const auto first = portable::recover_live_session(
        directory, factory, std::chrono::seconds(2)
    );
    CHECK(first.snapshot.state == portable::NanoSessionState::completed);
    CHECK(first.snapshot.captured_end_sample == 1600);
    CHECK(first.snapshot.vad_consumed_sample == 1600);
    CHECK(first.stable_segment_count == 1);
    CHECK_FALSE(std::filesystem::exists(directory / "recording-microphone.wav"));
    const auto journal_after_first = read_all(directory / "segments.jsonl");

    const auto second = portable::recover_live_session(
        directory, factory, std::chrono::seconds(2)
    );
    CHECK(second.snapshot.state == portable::NanoSessionState::completed);
    CHECK(second.stable_segment_count == 1);
    CHECK(read_all(directory / "segments.jsonl") == journal_after_first);
    std::lock_guard lock(state->mutex);
    CHECK(state->starts == 2);
    CHECK(state->stops == 2);
}
