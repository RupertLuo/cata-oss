#include "funasr_portable/serve.hpp"

#include <algorithm>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <filesystem>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <type_traits>
#include <unordered_set>
#include <utility>
#include <variant>

namespace portable {
namespace {

std::string path_to_utf8(const std::filesystem::path& path) {
    const auto value = path.u8string();
    return std::string(
        reinterpret_cast<const char*>(value.data()),
        value.size()
    );
}

ServeEvent error_event(std::string id, std::string code) {
    return {
        "error",
        std::move(id),
        {{"code", std::move(code)}, {"recoverable", true}},
    };
}

ServeEvent stream_event(std::string_view id, const StreamEvent& event) {
    nlohmann::json payload{{"text", event.text}};
    if (event.kind == StreamEventKind::Final) {
        payload["startMs"] = event.start_ms;
        payload["endMs"] = event.end_ms;
        if (!event.speaker.empty()) {
            payload["speaker"] = event.speaker;
        }
    }
    if (event.inference_ms > 0) {
        payload["inferenceMs"] = event.inference_ms;
    }
    return {
        event.kind == StreamEventKind::Partial ? "partial" : "final",
        std::string(id),
        std::move(payload),
    };
}

}  // namespace

struct ServeService::Impl {
    static constexpr std::size_t maximum_queued_audio_chunks = 64;
    enum class ActiveKind { None, Realtime, File };
    struct WorkerStop {};
    struct RealtimeAbort {
        std::string session_id;
    };
    using Command = std::variant<
        RealtimeStartRequest,
        AudioRequest,
        RealtimeStopRequest,
        RealtimeAbort,
        FileStartRequest,
        WorkerStop
    >;

    Impl(IServeBackend& backend_value, IServeEventSink& sink_value)
        : backend(backend_value), sink(sink_value), worker([this] { run(); }) {
        backend.set_async_event_sink([this](ServeEvent event) {
            const auto terminal = event.type == "realtime.completed" ||
                                  event.type == "realtime.aborted" ||
                                  event.type == "realtime.failed";
            const auto id = event.id;
            safe_emit(std::move(event));
            if (terminal) clear_active(id);
        });
    }

    ~Impl() {
        shutdown();
        backend.set_async_event_sink({});
    }

    void safe_emit(ServeEvent event) noexcept {
        try {
            sink.emit(std::move(event));
        } catch (...) {
            // A consumer must not be able to terminate inference or the worker.
        }
    }

    void emit_error(std::string id, std::string code) noexcept {
        safe_emit(error_event(std::move(id), std::move(code)));
    }

    void enqueue(Command command) {
        queue.push_back(std::move(command));
        condition.notify_one();
    }

    void submit(ServeRequest request) {
        if (std::holds_alternative<ShutdownRequest>(request)) {
            shutdown();
            return;
        }

        std::optional<std::pair<std::string, std::string>> error;
        {
            std::lock_guard lock(mutex);
            std::visit([&](auto&& value) {
                using Request = std::decay_t<decltype(value)>;
                if constexpr (std::is_same_v<Request, RealtimeStartRequest>) {
                    if (!accepting) {
                        error = {{value.session_id, "shutting_down"}};
                    } else if (used_ids.contains(value.session_id)) {
                        error = {{value.session_id, "duplicate_id"}};
                    } else if (active_kind != ActiveKind::None) {
                        error = {{value.session_id, "asr_busy"}};
                    } else {
                        used_ids.insert(value.session_id);
                        active_kind = ActiveKind::Realtime;
                        active_id = value.session_id;
                        next_sequence = 0;
                        realtime_channels = value.channels;
                        maximum_audio_samples = static_cast<std::size_t>(value.sample_rate) *
                            static_cast<std::size_t>(value.channels);
                        realtime_stop_enqueued = false;
                        enqueue(std::move(value));
                    }
                } else if constexpr (std::is_same_v<Request, FileStartRequest>) {
                    if (!accepting) {
                        error = {{value.job_id, "shutting_down"}};
                    } else if (used_ids.contains(value.job_id)) {
                        error = {{value.job_id, "duplicate_id"}};
                    } else if (active_kind != ActiveKind::None) {
                        error = {{value.job_id, "asr_busy"}};
                    } else {
                        used_ids.insert(value.job_id);
                        active_kind = ActiveKind::File;
                        active_id = value.job_id;
                        file_cancel_requested.store(false);
                        file_commit_started = false;
                        enqueue(std::move(value));
                    }
                } else if constexpr (std::is_same_v<Request, AudioRequest>) {
                    if (!accepting) {
                        error = {{value.session_id, "shutting_down"}};
                    } else if (active_kind != ActiveKind::Realtime) {
                        error = {{value.session_id, "no_active_realtime"}};
                    } else if (active_id != value.session_id) {
                        error = {{value.session_id, "session_mismatch"}};
                    } else if (realtime_stop_enqueued) {
                        error = {{value.session_id, "session_stopping"}};
                    } else if (value.interleaved_pcm.size() > maximum_audio_samples) {
                        error = {{value.session_id, "audio_chunk_too_large"}};
                    } else if (value.interleaved_pcm.size() %
                        static_cast<std::size_t>(realtime_channels) != 0) {
                        error = {{value.session_id, "invalid_audio_geometry"}};
                    } else if (value.sequence != next_sequence) {
                        error = {{value.session_id, "sequence_mismatch"}};
                    } else {
                        ++next_sequence;
                        if (queued_audio_chunks >= maximum_queued_audio_chunks) {
                            error = {{value.session_id, "capture_overflow"}};
                        } else {
                            ++queued_audio_chunks;
                            enqueue(std::move(value));
                        }
                    }
                } else if constexpr (std::is_same_v<Request, RealtimeStopRequest>) {
                    if (active_kind != ActiveKind::Realtime) {
                        error = {{value.session_id, "no_active_realtime"}};
                    } else if (active_id != value.session_id) {
                        error = {{value.session_id, "session_mismatch"}};
                    } else if (!realtime_stop_enqueued) {
                        realtime_stop_enqueued = true;
                        enqueue(std::move(value));
                    }
                } else if constexpr (std::is_same_v<Request, CancelRequest>) {
                    if (active_kind == ActiveKind::File && active_id == value.id) {
                        if (file_commit_started) {
                            error = {{value.id, "cancel_too_late"}};
                        } else {
                            file_cancel_requested.store(true);
                        }
                    } else if (active_kind == ActiveKind::Realtime && active_id == value.id) {
                        if (!realtime_stop_enqueued) {
                            realtime_stop_enqueued = true;
                            enqueue(RealtimeAbort{value.id});
                        }
                    } else {
                        error = {{value.id, "unknown_task"}};
                    }
                }
            }, std::move(request));
        }
        if (error) {
            emit_error(std::move(error->first), std::move(error->second));
        }
    }

    void clear_active(std::string_view id) {
        std::lock_guard lock(mutex);
        if (active_id == id) {
            active_kind = ActiveKind::None;
            active_id.clear();
            realtime_stop_enqueued = false;
            realtime_channels = 0;
            maximum_audio_samples = 0;
            file_commit_started = false;
        }
        condition.notify_all();
    }

    void discard_realtime_commands(std::string_view id) {
        std::lock_guard lock(mutex);
        std::erase_if(queue, [id](const Command& command) {
            if (const auto* audio = std::get_if<AudioRequest>(&command)) {
                return audio->session_id == id;
            }
            if (const auto* stop = std::get_if<RealtimeStopRequest>(&command)) {
                return stop->session_id == id;
            }
            return false;
        });
        // The matching commands have already been removed, so derive the
        // authoritative count from all audio commands still in the queue.
        queued_audio_chunks = static_cast<std::size_t>(std::count_if(
            queue.begin(), queue.end(), [](const Command& command) {
                return std::holds_alternative<AudioRequest>(command);
            }
        ));
    }

    void fail_realtime(std::string_view id) {
        if (worker_realtime_id == id) {
            backend.abort_realtime();
            worker_realtime_id.clear();
        }
        emit_error(std::string(id), "backend_error");
        discard_realtime_commands(id);
        clear_active(id);
    }

    void process(const RealtimeStartRequest& request) {
        try {
            backend.begin_realtime(request);
            worker_realtime_id = request.session_id;
        } catch (...) {
            fail_realtime(request.session_id);
        }
    }

    void process(const AudioRequest& request) {
        if (worker_realtime_id != request.session_id) {
            return;
        }
        try {
            for (const auto& event : backend.push_realtime(request.interleaved_pcm)) {
                safe_emit(stream_event(request.session_id, event));
            }
        } catch (...) {
            fail_realtime(request.session_id);
        }
    }

    void process(const RealtimeStopRequest& request) {
        if (worker_realtime_id != request.session_id) {
            clear_active(request.session_id);
            return;
        }
        try {
            for (const auto& event : backend.end_realtime()) {
                safe_emit(stream_event(request.session_id, event));
            }
            worker_realtime_id.clear();
            if (backend.realtime_finalizes_async()) {
                safe_emit({
                    "realtime.capture-stopped",
                    request.session_id,
                    {{"complete", false}, {"finalizing", true}},
                });
            } else {
                safe_emit({"realtime.completed", request.session_id, {{"complete", true}}});
                clear_active(request.session_id);
            }
        } catch (...) {
            // end_realtime may have partially flushed before failing; retrying it
            // could duplicate final output or violate the backend lifecycle.
            worker_realtime_id.clear();
            fail_realtime(request.session_id);
        }
    }

    void process(const RealtimeAbort& request) {
        backend.abort_realtime();
        worker_realtime_id.clear();
        safe_emit({"realtime.aborted", request.session_id, {{"complete", false}}});
        clear_active(request.session_id);
    }

    void process(const FileStartRequest& request) {
        try {
            const auto result = backend.transcribe_file(
                request,
                file_cancel_requested,
                [this, id = request.job_id](const FileProgress& progress) {
                    safe_emit({"progress", id, {
                        {"stage", file_stage_name(progress.stage)},
                        {"processedMs", progress.processed_ms},
                        {"totalMs", progress.total_ms},
                        {"completedSegments", progress.completed_segments},
                        {"totalSegments", progress.total_segments},
                    }});
                },
                [this, id = request.job_id](const FilePreviewSegment& segment) {
                    safe_emit({"final", id, {
                        {"segmentId", segment.segment_id},
                        {"startMs", segment.start_ms},
                        {"endMs", segment.end_ms},
                        {"text", segment.text},
                        {"speaker", segment.speaker},
                        {"source", segment.source},
                    }});
                },
                [this, id = request.job_id] {
                    std::lock_guard lock(mutex);
                    if (active_kind != ActiveKind::File || active_id != id ||
                        file_cancel_requested.load()) {
                        return false;
                    }
                    file_commit_started = true;
                    return true;
                }
            );
            if (file_cancel_requested.load() && !result.committed) {
                safe_emit({"file.cancelled", request.job_id, {{"complete", false}}});
            } else {
                safe_emit({
                    "file.completed",
                    request.job_id,
                    {
                        {"outputDirectory", path_to_utf8(result.output_directory)},
                        {"segments", result.transcript.segments.size()},
                        {"audioMs", result.transcript.audio_ms},
                    },
                });
            }
        } catch (...) {
            if (file_cancel_requested.load()) {
                safe_emit({"file.cancelled", request.job_id, {{"complete", false}}});
            } else {
                emit_error(request.job_id, "backend_error");
            }
        }
        clear_active(request.job_id);
    }

    void run() noexcept {
        while (true) {
            Command command;
            {
                std::unique_lock lock(mutex);
                condition.wait(lock, [this] { return !queue.empty(); });
                command = std::move(queue.front());
                queue.pop_front();
                if (std::holds_alternative<AudioRequest>(command)) {
                    --queued_audio_chunks;
                }
                worker_busy = true;
            }

            if (std::holds_alternative<WorkerStop>(command)) {
                std::lock_guard lock(mutex);
                worker_busy = false;
                condition.notify_all();
                return;
            }

            std::visit([this](const auto& value) {
                using Value = std::decay_t<decltype(value)>;
                if constexpr (!std::is_same_v<Value, WorkerStop>) {
                    process(value);
                }
            }, command);

            {
                std::lock_guard lock(mutex);
                worker_busy = false;
                condition.notify_all();
            }
        }
    }

    bool wait_idle(std::chrono::milliseconds timeout) {
        std::unique_lock lock(mutex);
        return condition.wait_for(lock, timeout, [this] {
            return active_kind == ActiveKind::None && queue.empty() && !worker_busy;
        });
    }

    void shutdown() noexcept {
        std::lock_guard shutdown_lock(shutdown_mutex);
        if (worker_joined) {
            return;
        }
        {
            std::lock_guard lock(mutex);
            accepting = false;
            if (active_kind == ActiveKind::File) {
                file_cancel_requested.store(true);
            } else if (active_kind == ActiveKind::Realtime && !realtime_stop_enqueued) {
                realtime_stop_enqueued = true;
                enqueue(RealtimeStopRequest{active_id});
            }
            enqueue(WorkerStop{});
        }
        if (worker.joinable()) {
            worker.join();
        }
        worker_joined = true;
        if (!done_emitted) {
            done_emitted = true;
            safe_emit({"done", {}, {{"complete", true}}});
        }
    }

    IServeBackend& backend;
    IServeEventSink& sink;
    std::mutex mutex;
    std::condition_variable condition;
    std::deque<Command> queue;
    ActiveKind active_kind{ActiveKind::None};
    std::string active_id;
    std::uint64_t next_sequence{};
    int realtime_channels{};
    std::size_t maximum_audio_samples{};
    std::size_t queued_audio_chunks{};
    bool realtime_stop_enqueued{};
    bool file_commit_started{};
    bool accepting{true};
    bool worker_busy{};
    std::unordered_set<std::string> used_ids;
    std::atomic_bool file_cancel_requested{};
    std::string worker_realtime_id;
    std::thread worker;
    std::mutex shutdown_mutex;
    bool worker_joined{};
    bool done_emitted{};
};

ServeService::ServeService(IServeBackend& backend, IServeEventSink& sink)
    : impl_(std::make_unique<Impl>(backend, sink)) {}

ServeService::~ServeService() = default;

void ServeService::submit(ServeRequest request) {
    impl_->submit(std::move(request));
}

void ServeService::shutdown() noexcept {
    impl_->shutdown();
}

bool ServeService::wait_idle(std::chrono::milliseconds timeout) {
    return impl_->wait_idle(timeout);
}

}  // namespace portable
