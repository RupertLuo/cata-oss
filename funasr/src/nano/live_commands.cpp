#include "funasr_portable/live_commands.hpp"

#include <atomic>
#include <chrono>
#include <exception>
#include <fstream>
#include <iostream>
#include <memory>
#include <mutex>

#include <nlohmann/json.hpp>

#include "funasr_portable/live_artifacts.hpp"
#include "funasr_portable/nano_pipeline.hpp"
#include "funasr_portable/session_lease.hpp"

namespace portable {

namespace {

std::string path_to_utf8(const std::filesystem::path& path) {
    const auto value = path.u8string();
    return {reinterpret_cast<const char*>(value.data()), value.size()};
}

void require_recovered_session(const std::filesystem::path& output_directory) {
    std::ifstream input(output_directory / "session.json");
    if (!input) {
        throw std::runtime_error("live session metadata does not exist");
    }
    const auto metadata = nlohmann::json::parse(input);
    if (metadata.value("state", std::string{}) != "completed" ||
        metadata.value("vad_consumed_sample", 0ULL) !=
            metadata.value("captured_end_sample", 0ULL)) {
        throw std::runtime_error("live session must be fully recovered before sealing");
    }
}

std::string source_name(NanoSessionSource source) {
    switch (source) {
        case NanoSessionSource::file: return "file";
        case NanoSessionSource::offline: return "offline";
        case NanoSessionSource::online: return "online";
    }
    throw std::runtime_error("unknown Nano session source");
}

std::string state_name(NanoSessionState state) {
    switch (state) {
        case NanoSessionState::capturing: return "capturing";
        case NanoSessionState::capture_stopped: return "capture-stopped";
        case NanoSessionState::finalizing: return "finalizing";
        case NanoSessionState::completed: return "completed";
        case NanoSessionState::failed: return "failed";
        case NanoSessionState::aborted: return "aborted";
    }
    throw std::runtime_error("unknown Nano session state");
}

void require_finishable_session(const NanoLiveInspection& inspection) {
    if (inspection.snapshot.source == NanoSessionSource::file) {
        throw std::runtime_error(
            "file transcription sessions cannot be finished as live audio"
        );
    }
    if (inspection.snapshot.state == NanoSessionState::failed) {
        throw std::runtime_error("failed live sessions cannot be finished");
    }
    if (inspection.snapshot.state == NanoSessionState::aborted) {
        throw std::runtime_error("aborted live sessions cannot be finished");
    }
    if (!inspection.recoverable) {
        throw std::runtime_error(
            inspection.error_code.empty()
                ? "live_session_not_recoverable"
                : inspection.error_code
        );
    }
}

LiveFinishResult finish_result(LiveArtifactPublication publication) {
    return {
        .snapshot = std::move(publication.snapshot),
        .manifest = std::move(publication.manifest),
        .manifest_path = std::move(publication.manifest_path),
    };
}

struct FinishObserverState {
    std::mutex mutex;
    std::exception_ptr first_error;
};

void rethrow_observer_error(const std::shared_ptr<FinishObserverState>& state) {
    std::exception_ptr error;
    {
        std::lock_guard lock(state->mutex);
        error = state->first_error;
    }
    if (error) std::rethrow_exception(error);
}

struct FinishCommandError {
    std::string code{"live_finish_failed"};
    std::string message;
    bool retryable{};
};

bool emit_json_event(const nlohmann::json& event) {
    const auto serialized = event.dump();
    try {
        std::cout << serialized << '\n' << std::flush;
        return std::cout.good();
    } catch (const std::ios_base::failure&) {
        return false;
    }
}

FinishCommandError classify_finish_error(
    const std::filesystem::path& output_directory,
    const std::string& message
) {
    if (message == "live_session_in_use") {
        return {
            .code = "live_session_in_use",
            .message = "live session is in use",
            .retryable = true,
        };
    }
    if (message == "live_finish_configuration_invalid") {
        return {
            .message = "live finish model configuration is invalid",
            .retryable = false,
        };
    }
    if (message == "live transcript recovery timed out") {
        return {.message = message, .retryable = true};
    }
    if (message == "file transcription sessions cannot be finished as live audio" ||
        message == "file transcription sessions cannot be sealed as live audio" ||
        message == "PCM recording length exceeds supported range" ||
        message == "PCM recording does not exist" ||
        message == "PCM recording ends with an incomplete sample" ||
        message == "PCM recording length does not match live session") {
        return {
            .message = "live session is not valid for finishing",
            .retryable = false,
        };
    }

    try {
        const auto inspection = NanoSessionStore::inspect(output_directory);
        if (inspection.snapshot.source == NanoSessionSource::file ||
            inspection.snapshot.state == NanoSessionState::failed ||
            inspection.snapshot.state == NanoSessionState::aborted ||
            !inspection.recoverable ||
            (inspection.snapshot.state == NanoSessionState::completed &&
             inspection.snapshot.vad_consumed_sample !=
                 inspection.snapshot.captured_end_sample)) {
            return {
                .message = "live session is not valid for finishing",
                .retryable = false,
            };
        }
        if (inspection.snapshot.state == NanoSessionState::completed) {
            return {
                .message = "live artifact export failed",
                .retryable = true,
            };
        }
        return {
            .message = "live transcript recovery failed",
            .retryable = true,
        };
    } catch (...) {
        return {
            .message = "live session is not valid for finishing",
            .retryable = false,
        };
    }
}

}  // namespace

LiveFinishResult finish_live_session(
    const std::filesystem::path& session_directory,
    LiveArtifactRequest request,
    NanoSidecarClient::TransportFactory transport_factory,
    std::chrono::milliseconds timeout,
    NanoSidecarClient::EventSink observer
) {
    if (std::filesystem::exists(session_directory / "capture-engine.json")) {
        throw std::runtime_error("capture_engine_mismatch");
    }

    auto preflight_lease = SessionLease::try_acquire(session_directory);
    if (!preflight_lease) throw std::runtime_error("live_session_in_use");

    const auto inspection = NanoSessionStore::inspect(session_directory);
    require_finishable_session(inspection);

    if (inspection.snapshot.state == NanoSessionState::completed) {
        auto result = finish_result(publish_live_artifacts(
            session_directory, request
        ));
        return result;
    }

    preflight_lease.reset();
    auto transport_started = std::make_shared<std::atomic<bool>>(false);
    const NanoSidecarClient::TransportFactory guarded_factory = [
        session_directory,
        transport_factory,
        transport_started
    ] {
        const auto authoritative = NanoSessionStore::inspect(session_directory);
        require_finishable_session(authoritative);
        if (authoritative.snapshot.state == NanoSessionState::completed) {
            throw std::runtime_error(
                "live session completed before sidecar transport started"
            );
        }
        auto transport = transport_factory();
        if (transport) {
            transport_started->store(true, std::memory_order_release);
        }
        return transport;
    };
    auto observer_state = std::make_shared<FinishObserverState>();
    const NanoSidecarClient::EventSink guarded_observer = [
        observer = std::move(observer),
        observer_state
    ](NanoProtocolMessage event) mutable {
        if (!observer) return;
        try {
            observer(std::move(event));
        } catch (...) {
            std::lock_guard lock(observer_state->mutex);
            if (!observer_state->first_error) {
                observer_state->first_error = std::current_exception();
            }
        }
    };
    auto pipeline = NanoMeetingPipeline::resume(
        session_directory,
        guarded_factory,
        guarded_observer,
        NanoResumeMode::finalize
    );
    const auto authoritative = NanoSessionStore::inspect(session_directory);
    require_finishable_session(authoritative);
    const auto started = transport_started->load(std::memory_order_acquire);
    if ((authoritative.snapshot.state != NanoSessionState::completed || started) &&
        !pipeline->wait_until_completed(timeout)) {
        throw std::runtime_error("live transcript recovery timed out");
    }
    rethrow_observer_error(observer_state);
    auto result = finish_result(publish_live_artifacts(
        session_directory, request
    ));
    return result;
}

LiveSealingResult seal_live_session(const std::filesystem::path& output_directory) {
    if (std::filesystem::exists(output_directory / "capture-engine.json")) {
        throw std::runtime_error("capture_engine_mismatch");
    }

    auto lease = SessionLease::try_acquire(output_directory);
    if (!lease) throw std::runtime_error("live_session_in_use");

    require_recovered_session(output_directory);
    {
        auto recovered_store = NanoSessionStore::open(output_directory);
    }
    const auto publication = publish_live_artifacts(
        output_directory, {.mixed_m4a = false}
    );
    LiveSealingResult result{.snapshot = publication.snapshot};
    for (const auto& artifact : publication.manifest.artifacts) {
        if (artifact.role != "authoritative") continue;
        result.tracks.push_back({
            .source = artifact.source,
            .pcm_samples = artifact.duration_samples,
            .wav_path = output_directory / artifact.path,
        });
    }
    return result;
}

int run_finish_live_command(
    const std::filesystem::path& output_directory,
    LiveArtifactRequest request,
    NanoSidecarClient::TransportFactory transport_factory,
    bool jsonl_events,
    std::chrono::milliseconds timeout
) {
    try {
        const auto finished = finish_live_session(
            output_directory,
            request,
            std::move(transport_factory),
            timeout
        );
        auto artifacts = nlohmann::json::array();
        for (const auto& artifact : finished.manifest.artifacts) {
            artifacts.push_back({
                {"role", artifact.role},
                {"source", artifact.source},
                {"path", path_to_utf8(artifact.path)},
            });
        }
        const nlohmann::json event{
            {"kind", "live.finished"},
            {"sessionId", finished.snapshot.session_id},
            {"state", state_name(finished.snapshot.state)},
            {"manifestPath", path_to_utf8(finished.manifest_path)},
            {"artifacts", std::move(artifacts)},
        };
        if (jsonl_events) {
            return emit_json_event(event) ? 0 : 4;
        } else {
            std::cout << path_to_utf8(finished.manifest_path) << '\n';
        }
        return 0;
    } catch (const std::exception& error) {
        const auto classified = classify_finish_error(output_directory, error.what());
        if (jsonl_events) {
            static_cast<void>(emit_json_event({
                {"kind", "error"},
                {"code", classified.code},
                {"message", classified.message},
                {"retryable", classified.retryable},
            }));
        } else {
            std::cerr << classified.message << '\n';
        }
        return 4;
    }
}

int run_inspect_live_command(
    const std::filesystem::path& output_directory,
    bool jsonl_events
) {
    try {
        const auto inspection = NanoSessionStore::inspect(output_directory);
        const nlohmann::json event{
            {"kind", "live.inspection.completed"},
            {"sessionId", inspection.snapshot.session_id},
            {"source", source_name(inspection.snapshot.source)},
            {"state", state_name(inspection.snapshot.state)},
            {"sampleRate", inspection.snapshot.sample_rate},
            {"capturedEndSample", inspection.snapshot.captured_end_sample},
            {"monoCompleteSamples", inspection.mono_complete_samples},
            {"microphoneCompleteSamples", inspection.microphone_complete_samples},
            {"systemCompleteSamples", inspection.system_complete_samples},
            {"recoverable", inspection.recoverable},
            {"errorCode", inspection.error_code},
        };
        if (jsonl_events) {
            std::cout << event.dump() << '\n' << std::flush;
        } else {
            std::cout << "live session " << inspection.snapshot.session_id
                      << (inspection.recoverable ? " is recoverable\n"
                                                : " is not recoverable\n");
        }
        return inspection.recoverable ? 0 : 4;
    } catch (const std::exception& error) {
        if (!jsonl_events) throw;
        const std::string message = error.what();
        const auto code = message.starts_with("live_")
            ? message
            : std::string{"live_inspection_failed"};
        std::cout << nlohmann::json{
            {"kind", "error"},
            {"code", code},
            {"message", message},
            {"retryable", false},
        }.dump() << '\n' << std::flush;
        return 4;
    }
}

int run_seal_live_command(
    const std::filesystem::path& output_directory,
    bool jsonl_events
) {
    try {
        const auto sealed = seal_live_session(output_directory);
        auto tracks = nlohmann::json::array();
        for (const auto& track : sealed.tracks) {
            tracks.push_back({
                {"source", track.source},
                {"pcmSamples", track.pcm_samples},
                {"wavPath", path_to_utf8(track.wav_path)},
            });
        }
        const nlohmann::json event{
            {"kind", "live.sealing.completed"},
            {"sessionId", sealed.snapshot.session_id},
            {"tracks", std::move(tracks)},
        };
        if (jsonl_events) {
            std::cout << event.dump() << '\n' << std::flush;
        } else {
            std::cout << "live PCM sealing completed for "
                      << sealed.snapshot.session_id << '\n';
        }
        return 0;
    } catch (const std::exception& error) {
        if (!jsonl_events) throw;
        std::cout << nlohmann::json{
            {"kind", "error"},
            {"code", "live_sealing_failed"},
            {"message", error.what()},
            {"retryable", true},
        }.dump() << '\n' << std::flush;
        return 4;
    }
}

int run_recover_live_command(
    const AppConfig& config,
    const std::filesystem::path& output_directory,
    const std::filesystem::path& sidecar_executable,
    bool jsonl_events
) {
    if (std::filesystem::exists(output_directory / "capture-engine.json")) {
        throw std::runtime_error("capture_engine_mismatch");
    }

    try {
        const auto model_root = config.models_dir / "nano";
        const auto recovered = recover_live_session(
            output_directory,
            [sidecar_executable, model_root] {
                return spawn_nano_sidecar_transport(sidecar_executable, model_root);
            },
            std::chrono::minutes(30)
        );
        const auto& repair = recovered.snapshot.track_recovery;
        const nlohmann::json event{
            {"kind", "live.recovery.completed"},
            {"sessionId", recovered.snapshot.session_id},
            {"capturedEndSample", recovered.snapshot.captured_end_sample},
            {"stableSegmentCount", recovered.stable_segment_count},
            {"microphoneOriginalSamples", repair.microphone_original_samples},
            {"systemOriginalSamples", repair.system_original_samples},
            {"microphonePaddedSamples", repair.microphone_padded_samples},
            {"systemPaddedSamples", repair.system_padded_samples},
        };
        if (jsonl_events) {
            std::cout << event.dump() << '\n' << std::flush;
        } else {
            std::cout << "live transcript recovery completed for "
                      << recovered.snapshot.session_id << '\n';
        }
        return 0;
    } catch (const std::exception& error) {
        if (!jsonl_events) throw;
        std::cout << nlohmann::json{
            {"kind", "error"},
            {"code", "live_recovery_failed"},
            {"message", error.what()},
            {"retryable", true},
        }.dump() << '\n' << std::flush;
        return 4;
    }
}

}  // namespace portable
