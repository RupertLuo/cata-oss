#include <doctest/doctest.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <mutex>
#include <span>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "funasr_portable/serve.hpp"

namespace {

using namespace std::chrono_literals;

class CollectingSink final : public portable::IServeEventSink {
public:
    void emit(portable::ServeEvent event) override {
        std::lock_guard lock(mutex_);
        events_.push_back(std::move(event));
    }

    std::size_t count(std::string_view type) const {
        std::lock_guard lock(mutex_);
        return static_cast<std::size_t>(std::count_if(
            events_.begin(), events_.end(), [type](const auto& event) {
                return event.type == type;
            }
        ));
    }

    std::size_t count_error(std::string_view code) const {
        std::lock_guard lock(mutex_);
        return static_cast<std::size_t>(std::count_if(
            events_.begin(), events_.end(), [code](const auto& event) {
                return event.type == "error" &&
                    event.payload.value("code", "") == code;
            }
        ));
    }

    nlohmann::json first_payload(std::string_view type) const {
        std::lock_guard lock(mutex_);
        const auto found = std::find_if(events_.begin(), events_.end(), [type](const auto& event) {
            return event.type == type;
        });
        REQUIRE(found != events_.end());
        return found->payload;
    }

private:
    mutable std::mutex mutex_;
    std::vector<portable::ServeEvent> events_;
};

class FakeBackend final : public portable::IServeBackend {
public:
    void begin_realtime(const portable::RealtimeStartRequest&) override {
        ++begin_calls;
        if (fail_next) {
            fail_next = false;
            throw std::runtime_error("fake backend failure");
        }
    }

    std::vector<portable::StreamEvent> push_realtime(
        std::span<const std::int16_t>
    ) override {
        ++push_calls;
        if (fail_push) {
            throw std::runtime_error("fake push failure");
        }
        {
            std::unique_lock lock(block_mutex);
            audio_entered = true;
            block_cv.notify_all();
            block_cv.wait(lock, [this] { return !block_audio; });
        }
        return {{portable::StreamEventKind::Partial, "private partial"}};
    }

    std::vector<portable::StreamEvent> end_realtime() override {
        ++end_calls;
        if (fail_end) {
            throw std::runtime_error("fake end failure");
        }
        return {{portable::StreamEventKind::Final, "private final", 0, 100}};
    }

    void abort_realtime() noexcept override {
        ++abort_calls;
    }

    void preserve_realtime() noexcept override {
        ++preserve_calls;
    }

    bool realtime_finalizes_async() const noexcept override {
        return async_realtime;
    }

    void set_async_event_sink(
        std::function<void(portable::ServeEvent)> sink
    ) override {
        std::lock_guard lock(async_mutex);
        async_sink = std::move(sink);
    }

    void emit_async(portable::ServeEvent event) {
        std::function<void(portable::ServeEvent)> sink;
        {
            std::lock_guard lock(async_mutex);
            sink = async_sink;
        }
        REQUIRE(sink);
        sink(std::move(event));
    }

    portable::FileJobResult transcribe_file(
        const portable::FileStartRequest&,
        const std::atomic_bool& cancel_requested,
        const portable::FileProgressSink& progress,
        const portable::FilePreviewSink& preview,
        const std::function<bool()>& begin_commit
    ) override {
        ++file_calls;
        progress({
            .stage = portable::FileStage::Transcribing,
            .processed_ms = 120000,
            .total_ms = 300000,
            .completed_segments = 8,
            .total_segments = 20,
        });
        preview({
            .segment_id = "file-8",
            .start_ms = 105000,
            .end_ms = 120000,
            .text = "测试内容",
            .speaker = "",
            .source = "mono",
        });
        const auto committed = commit_before_block && begin_commit();
        {
            std::unique_lock lock(block_mutex);
            file_entered = true;
            block_cv.notify_all();
            block_cv.wait(lock, [this] { return !block_file; });
        }
        observed_cancel = cancel_requested.load();
        if (fail_next) {
            fail_next = false;
            throw std::runtime_error("fake backend failure");
        }
        portable::Transcript transcript;
        transcript.audio_ms = 1000;
        transcript.segments.resize(2);
        return {
            std::move(transcript),
            "out",
            committed || file_result_committed,
        };
    }

    bool wait_file_entered() {
        std::unique_lock lock(block_mutex);
        return block_cv.wait_for(lock, 1s, [this] { return file_entered; });
    }

    bool wait_audio_entered() {
        std::unique_lock lock(block_mutex);
        return block_cv.wait_for(lock, 1s, [this] { return audio_entered; });
    }

    void release_file() {
        std::lock_guard lock(block_mutex);
        block_file = false;
        block_cv.notify_all();
    }

    void release_audio() {
        std::lock_guard lock(block_mutex);
        block_audio = false;
        block_cv.notify_all();
    }

    std::atomic_int begin_calls{};
    std::atomic_int push_calls{};
    std::atomic_int end_calls{};
    std::atomic_int abort_calls{};
    std::atomic_int preserve_calls{};
    std::atomic_int file_calls{};
    std::atomic_bool observed_cancel{};
    bool fail_next{};
    bool fail_end{};
    bool fail_push{};
    bool file_result_committed{};
    bool commit_before_block{};
    bool block_file{};
    bool block_audio{};
    bool file_entered{};
    bool audio_entered{};
    bool async_realtime{};
    std::mutex async_mutex;
    std::function<void(portable::ServeEvent)> async_sink;
    std::mutex block_mutex;
    std::condition_variable block_cv;
};

portable::RealtimeStartRequest realtime_start(std::string id) {
    return {std::move(id), 16000, 1, false, "out"};
}

portable::AudioRequest audio(
    std::string id,
    std::uint64_t sequence,
    std::vector<std::int16_t> pcm
) {
    return {std::move(id), sequence, std::move(pcm)};
}

portable::FileStartRequest file_start(std::string id) {
    return {std::move(id), "input.wav", "out", std::nullopt, false};
}

}  // namespace

TEST_CASE("realtime sequence is strict and stop flushes once") {
    FakeBackend backend;
    CollectingSink sink;
    portable::ServeService service(backend, sink);

    service.submit(realtime_start("s1"));
    service.submit(audio("s1", 0, {1, 2, 3}));
    service.submit(audio("s1", 2, {4}));
    service.submit(portable::RealtimeStopRequest{"s1"});
    service.submit(portable::RealtimeStopRequest{"s1"});

    REQUIRE(service.wait_idle(1s));
    CHECK(backend.end_calls == 1);
    CHECK(sink.count_error("sequence_mismatch") == 1);
    CHECK(sink.count("final") == 1);
}

TEST_CASE("asynchronous realtime remains active until backend terminal event") {
    FakeBackend backend;
    backend.async_realtime = true;
    CollectingSink sink;
    portable::ServeService service(backend, sink);

    service.submit(realtime_start("s1"));
    service.submit(audio("s1", 0, {1, 2, 3}));
    service.submit(portable::RealtimeStopRequest{"s1"});

    for (int attempt = 0; attempt < 100 &&
         sink.count("realtime.capture-stopped") == 0; ++attempt) {
        std::this_thread::sleep_for(5ms);
    }
    CHECK(sink.count("realtime.capture-stopped") == 1);
    CHECK(sink.count("realtime.completed") == 0);
    CHECK_FALSE(service.wait_idle(20ms));

    service.submit(realtime_start("s2"));
    CHECK(sink.count_error("asr_busy") == 1);

    backend.emit_async({
        "realtime.completed", "s1", {{"complete", true}}
    });
    REQUIRE(service.wait_idle(1s));
    CHECK(sink.count("realtime.completed") == 1);
}

TEST_CASE("file and realtime starts conflict without implicit queueing") {
    FakeBackend backend;
    backend.block_file = true;
    CollectingSink sink;
    portable::ServeService service(backend, sink);

    service.submit(file_start("file-1"));
    REQUIRE(backend.wait_file_entered());
    service.submit(realtime_start("live-1"));
    CHECK(sink.count_error("asr_busy") == 1);
    backend.release_file();

    REQUIRE(service.wait_idle(1s));
    CHECK(backend.begin_calls == 0);
    CHECK(sink.count("file.completed") == 1);
}

TEST_CASE("file progress and preview segments retain their JSONL fields") {
    FakeBackend backend;
    CollectingSink sink;
    portable::ServeService service(backend, sink);

    service.submit(file_start("file-1"));
    REQUIRE(service.wait_idle(1s));

    CHECK(sink.first_payload("progress") == nlohmann::json{
        {"stage", "transcribing"},
        {"processedMs", 120000},
        {"totalMs", 300000},
        {"completedSegments", 8},
        {"totalSegments", 20},
    });
    CHECK(sink.first_payload("final") == nlohmann::json{
        {"segmentId", "file-8"},
        {"startMs", 105000},
        {"endMs", 120000},
        {"text", "测试内容"},
        {"speaker", ""},
        {"source", "mono"},
    });
}

TEST_CASE("authoritative conference tracks merge by timestamps with stable source speakers") {
    portable::Transcript microphone;
    microphone.audio_ms = 30000;
    microphone.inference_ms = 100;
    microphone.segments = {
        {5000, 7000, "本地发言", "SPK1"},
        {12000, 13000, "继续", "SPK1"},
    };
    portable::Transcript system;
    system.audio_ms = 30000;
    system.inference_ms = 200;
    system.segments = {
        {1000, 3000, "远端发言", "SPK0"},
        {5000, 6000, "同时说话", "SPK2"},
    };

    const auto merged = portable::merge_conference_transcripts(
        std::move(microphone), std::move(system)
    );

    REQUIRE(merged.segments.size() == 4);
    CHECK(merged.audio_ms == 30000);
    CHECK(merged.inference_ms == 300);
    CHECK(merged.segments[0].text == "远端发言");
    CHECK(merged.segments[0].speaker == "SYS-SPK0");
    CHECK(merged.segments[1].text == "本地发言");
    CHECK(merged.segments[1].speaker == "MIC-SPK1");
    CHECK(merged.segments[2].text == "同时说话");
    CHECK(merged.segments[2].speaker == "SYS-SPK2");
    CHECK(merged.segments[3].text == "继续");
}

TEST_CASE("file cancellation is cooperative and suppresses completion") {
    FakeBackend backend;
    backend.block_file = true;
    CollectingSink sink;
    portable::ServeService service(backend, sink);

    service.submit(file_start("file-1"));
    REQUIRE(backend.wait_file_entered());
    service.submit(portable::CancelRequest{"file-1"});
    backend.release_file();

    REQUIRE(service.wait_idle(1s));
    CHECK(backend.observed_cancel);
    CHECK(sink.count("file.cancelled") == 1);
    CHECK(sink.count("file.completed") == 0);
}

TEST_CASE("service rejects invalid lifecycle requests and duplicate identifiers") {
    FakeBackend backend;
    CollectingSink sink;
    portable::ServeService service(backend, sink);

    service.submit(audio("missing", 0, {1}));
    service.submit(portable::RealtimeStopRequest{"missing"});
    service.submit(portable::CancelRequest{"missing"});
    service.submit(realtime_start("s1"));
    service.submit(audio("wrong", 0, {1}));
    service.submit(portable::RealtimeStopRequest{"s1"});
    REQUIRE(service.wait_idle(1s));
    service.submit(realtime_start("s1"));

    CHECK(sink.count_error("no_active_realtime") == 2);
    CHECK(sink.count_error("unknown_task") == 1);
    CHECK(sink.count_error("session_mismatch") == 1);
    CHECK(sink.count_error("duplicate_id") == 1);
}

TEST_CASE("shutdown flushes realtime once and emits one done event") {
    FakeBackend backend;
    CollectingSink sink;
    portable::ServeService service(backend, sink);

    service.submit(realtime_start("s1"));
    service.submit(audio("s1", 0, {1}));
    service.shutdown();
    service.shutdown();

    CHECK(backend.end_calls == 1);
    CHECK(sink.count("done") == 1);
}

TEST_CASE("backend and sink exceptions do not kill service recovery") {
    FakeBackend backend;
    backend.fail_next = true;
    CollectingSink collecting;
    class ThrowingSink final : public portable::IServeEventSink {
    public:
        explicit ThrowingSink(CollectingSink& fallback) : fallback_(fallback) {}
        void emit(portable::ServeEvent event) override {
            fallback_.emit(event);
            if (throw_once.exchange(false)) {
                throw std::runtime_error("sink failure");
            }
        }
        std::atomic_bool throw_once{true};
    private:
        CollectingSink& fallback_;
    } sink(collecting);

    portable::ServeService service(backend, sink);
    service.submit(file_start("bad"));
    REQUIRE(service.wait_idle(1s));
    service.submit(file_start("good"));
    REQUIRE(service.wait_idle(1s));

    CHECK(collecting.count_error("backend_error") == 1);
    CHECK(collecting.count("file.completed") == 1);
}

TEST_CASE("a failing realtime flush is never retried") {
    FakeBackend backend;
    backend.fail_end = true;
    CollectingSink sink;
    portable::ServeService service(backend, sink);

    service.submit(realtime_start("s1"));
    service.submit(portable::RealtimeStopRequest{"s1"});
    REQUIRE(service.wait_idle(1s));

    CHECK(backend.end_calls == 1);
    CHECK(sink.count_error("backend_error") == 1);
}

TEST_CASE("service destructor performs an EOF-equivalent shutdown") {
    FakeBackend backend;
    CollectingSink sink;
    {
        portable::ServeService service(backend, sink);
        service.submit(realtime_start("s1"));
        service.submit(audio("s1", 0, {1}));
    }

    CHECK(backend.end_calls == 1);
    CHECK(sink.count("done") == 1);
}

TEST_CASE("realtime audio queue is bounded and reports overflow") {
    FakeBackend backend;
    backend.block_audio = true;
    CollectingSink sink;
    portable::ServeService service(backend, sink);

    service.submit(realtime_start("s1"));
    service.submit(audio("s1", 0, {1}));
    REQUIRE(backend.wait_audio_entered());
    for (std::uint64_t sequence = 1; sequence < 130; ++sequence) {
        service.submit(audio("s1", sequence, {1}));
    }
    service.submit(portable::RealtimeStopRequest{"s1"});

    CHECK(sink.count_error("capture_overflow") > 0);
    backend.release_audio();
    REQUIRE(service.wait_idle(2s));
    CHECK(backend.end_calls == 1);
}

TEST_CASE("realtime rejects an audio message longer than one second") {
    FakeBackend backend;
    CollectingSink sink;
    portable::ServeService service(backend, sink);

    service.submit(portable::RealtimeStartRequest{"s1", 8000, 1, false, "out"});
    service.submit(audio("s1", 0, std::vector<std::int16_t>(8001)));
    service.submit(portable::RealtimeStopRequest{"s1"});
    REQUIRE(service.wait_idle(1s));

    CHECK(backend.push_calls == 0);
    CHECK(sink.count_error("audio_chunk_too_large") == 1);
}

TEST_CASE("a cancellation arriving after file commit is too late") {
    FakeBackend backend;
    backend.block_file = true;
    backend.commit_before_block = true;
    CollectingSink sink;
    portable::ServeService service(backend, sink);

    service.submit(file_start("file-1"));
    REQUIRE(backend.wait_file_entered());
    service.submit(portable::CancelRequest{"file-1"});
    backend.release_file();
    REQUIRE(service.wait_idle(1s));

    CHECK(sink.count("file.completed") == 1);
    CHECK(sink.count("file.cancelled") == 0);
    CHECK(sink.count_error("cancel_too_late") == 1);
}

TEST_CASE("realtime inference failure aborts without flushing a report") {
    FakeBackend backend;
    backend.fail_push = true;
    CollectingSink sink;
    portable::ServeService service(backend, sink);

    service.submit(realtime_start("s1"));
    service.submit(audio("s1", 0, {1}));
    REQUIRE(service.wait_idle(1s));

    CHECK(backend.abort_calls == 1);
    CHECK(backend.end_calls == 0);
    CHECK(sink.count_error("backend_error") == 1);
}
