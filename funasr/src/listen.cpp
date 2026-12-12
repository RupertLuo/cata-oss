#include "funasr_portable/capture.hpp"

#include <algorithm>
#include <exception>
#include <utility>

#include <nlohmann/json.hpp>

namespace portable {
namespace {

void append_events(
    ListenResult& result,
    std::vector<StreamEvent>&& events,
    const StreamEventCallback& on_event
) {
    for (auto& event : events) {
        if (on_event) {
            on_event(event);
        }
        result.events.push_back(std::move(event));
    }
}

}  // namespace

void initialize_listen_capture(
    IAudioCapture& capture,
    const std::function<void()>& initialize_backend,
    const std::function<void()>& report_ready
) {
    initialize_backend();
    capture.start();
    report_ready();
}

ListenResult run_listen(
    IAudioCapture& capture,
    IStreamingAsr& engine,
    StreamEventCallback on_event,
    std::atomic_bool& stop_requested,
    RealtimeSpeakerCallback speaker_for_final
) {
    ListenResult result;
    StreamingSession session(engine, 16000, 50);
    std::string latest_speaker;
    capture.start();

    auto consume = [&](std::vector<std::int16_t>& samples) {
        result.audio.insert(result.audio.end(), samples.begin(), samples.end());
        const auto started = std::chrono::steady_clock::now();
        auto events = session.accept(samples);
        const auto finished = std::chrono::steady_clock::now();
        result.inference_ms += std::chrono::duration_cast<std::chrono::milliseconds>(
            finished - started
        ).count();
        for (auto& event : events) {
            if (event.kind == StreamEventKind::Final && speaker_for_final) {
                event.speaker = speaker_for_final(result.audio, event);
                if (!event.speaker.empty()) latest_speaker = event.speaker;
            } else if (event.kind == StreamEventKind::Partial && !latest_speaker.empty()) {
                event.speaker = latest_speaker;
            }
        }
        append_events(result, std::move(events), on_event);
        samples.clear();
    };

    try {
        std::vector<std::int16_t> samples;
        while (!stop_requested.load(std::memory_order_relaxed)) {
            const auto state = capture.read(samples, std::chrono::milliseconds(100));
            if (state == CaptureReadState::Data) {
                consume(samples);
            } else if (state == CaptureReadState::Finished) {
                break;
            }
        }

        capture.stop();
        while (capture.read(samples, std::chrono::milliseconds(0)) == CaptureReadState::Data) {
            consume(samples);
        }
        const auto flush_started = std::chrono::steady_clock::now();
        auto final_events = session.flush();
        const auto flush_finished = std::chrono::steady_clock::now();
        result.inference_ms += std::chrono::duration_cast<std::chrono::milliseconds>(
            flush_finished - flush_started
        ).count();
        append_events(result, std::move(final_events), on_event);
    } catch (...) {
        capture.stop();
        throw;
    }

    result.audio_ms = static_cast<std::int64_t>(result.audio.size()) * 1000 / 16000;
    result.dropped_frames = capture.dropped_frames();
    result.error = capture.error();
    if (result.error.empty() && result.dropped_frames != 0) {
        result.error = "capture_queue_overflow";
    }
    result.complete = result.error.empty() && result.dropped_frames == 0;
    return result;
}

Transcript listen_transcript(const ListenResult& result) {
    Transcript transcript;
    transcript.audio_ms = result.audio_ms;
    transcript.inference_ms = result.inference_ms;
    transcript.complete = result.complete;
    if (!result.error.empty()) {
        transcript.warnings.push_back(result.error);
    }
    if (result.dropped_frames != 0 && result.error != "capture_queue_overflow") {
        transcript.warnings.push_back("capture_queue_overflow");
    }

    for (const auto& event : result.events) {
        if (event.kind != StreamEventKind::Final || event.text.empty()) {
            continue;
        }
        transcript.segments.push_back({
            std::max<std::int64_t>(0, event.start_ms),
            std::max<std::int64_t>(event.start_ms, event.end_ms),
            event.text,
            event.speaker,
        });
    }
    return transcript;
}

std::string serialize_listen_event_json(const StreamEvent& event) {
    nlohmann::json value{
        {"kind", event.kind == StreamEventKind::Partial ? "partial" : "final"},
        {"text", event.text},
    };
    if (event.kind == StreamEventKind::Final) {
        value["startMs"] = event.start_ms;
        value["endMs"] = event.end_ms;
    }
    if (!event.speaker.empty()) {
        value["speaker"] = event.speaker;
    }
    return value.dump();
}

std::string serialize_listen_ready_json() {
    return nlohmann::json{{"kind", "ready"}}.dump();
}

bool apply_listen_control_json(
    std::string_view line,
    std::atomic_bool& stop_requested,
    std::atomic_bool& paused
) {
    std::atomic_bool interrupted{false};
    return apply_listen_control_json(line, stop_requested, paused, interrupted);
}

bool apply_listen_control_json(
    std::string_view line,
    std::atomic_bool& stop_requested,
    std::atomic_bool& paused,
    std::atomic_bool& interrupted
) {
    const auto value = nlohmann::json::parse(line, nullptr, false);
    if (!value.is_object() || value.value("schema", 0) != 1) {
        return false;
    }
    const auto command = value.value("command", std::string{});
    if (command == "pause") {
        paused.store(true, std::memory_order_relaxed);
        return true;
    }
    if (command == "resume") {
        paused.store(false, std::memory_order_relaxed);
        return true;
    }
    if (command == "stop") {
        interrupted.store(false, std::memory_order_relaxed);
        stop_requested.store(true, std::memory_order_relaxed);
        return true;
    }
    if (command == "interrupt") {
        interrupted.store(true, std::memory_order_relaxed);
        stop_requested.store(true, std::memory_order_relaxed);
        return true;
    }
    return false;
}

bool is_listen_final_event_type(std::string_view type) noexcept {
    return type == "final";
}

}  // namespace portable
