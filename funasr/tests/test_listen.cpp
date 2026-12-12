#include <doctest/doctest.h>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <span>
#include <string>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include "funasr_portable/capture.hpp"

namespace {

std::vector<std::int16_t> silence_ms(int duration_ms) {
    return std::vector<std::int16_t>(static_cast<std::size_t>(duration_ms * 16));
}

class FakeCapture final : public portable::IAudioCapture {
public:
    explicit FakeCapture(
        std::vector<std::vector<std::int16_t>> blocks,
        std::string terminal_error = {},
        std::vector<std::string>* startup_order = nullptr
    ) : blocks_(std::move(blocks)), terminal_error_(std::move(terminal_error)),
        startup_order_(startup_order) {}

    void start() override {
        started = true;
        if (startup_order_) startup_order_->push_back("capture");
    }

    portable::CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds
    ) override {
        if (next_ < blocks_.size()) {
            samples = blocks_[next_++];
            return portable::CaptureReadState::Data;
        }
        return portable::CaptureReadState::Finished;
    }

    void stop() noexcept override { stopped = true; }
    std::string error() const override { return terminal_error_; }
    std::uint64_t dropped_frames() const noexcept override { return dropped; }

    bool started{};
    bool stopped{};
    std::uint64_t dropped{};

private:
    std::vector<std::vector<std::int16_t>> blocks_;
    std::string terminal_error_;
    std::vector<std::string>* startup_order_{};
    std::size_t next_{};
};

class FakeStreamingAsr final : public portable::IStreamingAsr {
public:
    std::vector<portable::StreamEvent> push(
        std::span<const std::int16_t> pcm,
        bool final
    ) override {
        total_samples += pcm.size();
        final_flags.push_back(final);
        return {};
    }

    std::size_t total_samples{};
    std::vector<bool> final_flags;
};

class EventStreamingAsr final : public portable::IStreamingAsr {
public:
    std::vector<portable::StreamEvent> push(
        std::span<const std::int16_t>,
        bool final
    ) override {
        if (final) return {};
        if (calls++ == 0) {
            return {{portable::StreamEventKind::Final, "定稿", 0, 50}};
        }
        return {{portable::StreamEventKind::Partial, "草稿"}};
    }

    int calls{};
};

}  // namespace

TEST_CASE("listen reports ready only after backend and microphone startup") {
    std::vector<std::string> order;
    FakeCapture capture({}, {}, &order);

    portable::initialize_listen_capture(
        capture,
        [&] { order.push_back("backend"); },
        [&] { order.push_back("ready"); }
    );

    CHECK(order == std::vector<std::string>{"backend", "capture", "ready"});
}

TEST_CASE("listen drains capture blocks and flushes on stop") {
    FakeCapture capture({silence_ms(20), silence_ms(20), silence_ms(20)});
    FakeStreamingAsr engine;
    std::atomic_bool stop{false};

    const auto result = portable::run_listen(capture, engine, nullptr, stop);

    CHECK(capture.started);
    CHECK(capture.stopped);
    CHECK(engine.total_samples == 960);
    REQUIRE_FALSE(engine.final_flags.empty());
    CHECK(engine.final_flags.back());
    CHECK(result.complete);
    CHECK(result.audio_ms == 60);
}

TEST_CASE("device loss returns an incomplete result and still flushes") {
    FakeCapture capture({silence_ms(20)}, "capture_device_lost");
    FakeStreamingAsr engine;
    std::atomic_bool stop{false};

    const auto result = portable::run_listen(capture, engine, nullptr, stop);

    CHECK_FALSE(result.complete);
    CHECK(result.error == "capture_device_lost");
    REQUIRE_FALSE(engine.final_flags.empty());
    CHECK(engine.final_flags.back());
}

TEST_CASE("queue overflow marks a listen result incomplete") {
    FakeCapture capture({silence_ms(20)});
    capture.dropped = 320;
    FakeStreamingAsr engine;
    std::atomic_bool stop{false};

    const auto result = portable::run_listen(capture, engine, nullptr, stop);

    CHECK_FALSE(result.complete);
    CHECK(result.error == "capture_queue_overflow");
    CHECK(result.dropped_frames == 320);
}

TEST_CASE("final streaming events become transcript segments") {
    portable::ListenResult result;
    result.audio_ms = 1200;
    result.inference_ms = 7;
    result.events = {
        {portable::StreamEventKind::Partial, "draft"},
        {portable::StreamEventKind::Final, "final", 100, 900, "SPK0"},
    };

    const auto transcript = portable::listen_transcript(result);

    CHECK(transcript.audio_ms == 1200);
    CHECK(transcript.inference_ms == 7);
    REQUIRE(transcript.segments.size() == 1);
    CHECK(transcript.segments.front().text == "final");
    CHECK(transcript.segments.front().speaker == "SPK0");
}

TEST_CASE("realtime speaker labels finals and the following partial") {
    FakeCapture capture({silence_ms(100)});
    EventStreamingAsr engine;
    std::atomic_bool stop{false};
    const auto result = portable::run_listen(
        capture,
        engine,
        nullptr,
        stop,
        [](std::span<const std::int16_t> audio, const portable::StreamEvent& event) {
            CHECK(audio.size() >= 800);
            CHECK(event.kind == portable::StreamEventKind::Final);
            return std::string{"SPK2"};
        }
    );

    REQUIRE(result.events.size() >= 2);
    CHECK(result.events[0].speaker == "SPK2");
    CHECK(result.events[1].speaker == "SPK2");
}

TEST_CASE("listen events serialize as stable JSON lines for process consumers") {
    CHECK(nlohmann::json::parse(portable::serialize_listen_ready_json()) ==
          nlohmann::json{{"kind", "ready"}});

    const auto partial = nlohmann::json::parse(portable::serialize_listen_event_json({
        portable::StreamEventKind::Partial, "正在识别",
    }));
    CHECK(partial == nlohmann::json{
        {"kind", "partial"},
        {"text", "正在识别"},
    });
    const auto labelled_partial = nlohmann::json::parse(
        portable::serialize_listen_event_json({
            portable::StreamEventKind::Partial, "继续识别", -1, -1, "SPK0",
        })
    );
    CHECK(labelled_partial == nlohmann::json{
        {"kind", "partial"},
        {"text", "继续识别"},
        {"speaker", "SPK0"},
    });

    const auto final = nlohmann::json::parse(portable::serialize_listen_event_json({
        portable::StreamEventKind::Final, "最终内容", 710, 2'400, "SPK0",
    }));
    CHECK(final == nlohmann::json{
        {"kind", "final"},
        {"text", "最终内容"},
        {"startMs", 710},
        {"endMs", 2'400},
        {"speaker", "SPK0"},
    });
}

TEST_CASE("listen control accepts versioned pause resume and stop commands") {
    std::atomic_bool stop{false};
    std::atomic_bool paused{false};
    std::atomic_bool interrupted{false};

    CHECK(portable::apply_listen_control_json(
        R"({"schema":1,"command":"pause"})", stop, paused
    ));
    CHECK_FALSE(stop.load());
    CHECK(paused.load());

    CHECK(portable::apply_listen_control_json(
        R"({"schema":1,"command":"resume"})", stop, paused
    ));
    CHECK_FALSE(paused.load());

    CHECK(portable::apply_listen_control_json(
        R"({"schema":1,"command":"stop"})", stop, paused
    ));
    CHECK(stop.load());
    CHECK_FALSE(interrupted.load());

    stop.store(false);
    CHECK(portable::apply_listen_control_json(
        R"({"schema":1,"command":"interrupt"})", stop, paused, interrupted
    ));
    CHECK(stop.load());
    CHECK(interrupted.load());

    stop.store(false);
    interrupted.store(false);
    CHECK_FALSE(portable::apply_listen_control_json(
        R"({"schema":2,"command":"stop"})", stop, paused
    ));
    CHECK_FALSE(portable::apply_listen_control_json(
        R"({"schema":1,"command":"abort"})", stop, paused
    ));
    CHECK_FALSE(portable::apply_listen_control_json("not-json", stop, paused));
    CHECK_FALSE(stop.load());
}

TEST_CASE("native realtime final events are exposed as live transcript events") {
    CHECK(portable::is_listen_final_event_type("final"));
    CHECK_FALSE(portable::is_listen_final_event_type("segment.final"));
}
