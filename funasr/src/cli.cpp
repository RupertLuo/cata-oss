#include "funasr_portable/cli.hpp"

#ifdef _WIN32
#include <Windows.h>
#include <fcntl.h>
#include <io.h>
#else
#include <unistd.h>
#include <signal.h>
#include <climits>
#endif

#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif

#include <atomic>
#include <cmath>
#include <condition_variable>
#include <filesystem>
#include <format>
#include <iostream>
#include <limits>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <map>

#include <CLI/CLI.hpp>

#include "funasr_portable/config.hpp"
#include "funasr_portable/audio.hpp"
#include "funasr_portable/benchmark.hpp"
#include "funasr_portable/capture.hpp"
#include "funasr_portable/cloud_capture.hpp"
#include "funasr_portable/manifest.hpp"
#include "funasr_portable/live_commands.hpp"
#include "funasr_portable/report.hpp"
#include "funasr_portable/runtime_paths.hpp"
#include "funasr_portable/speaker.hpp"
#include "funasr_portable/serve.hpp"
#include "funasr_portable/streaming.hpp"
#include "live_capture_support.hpp"

namespace portable {
namespace {

class CallbackServeSink final : public IServeEventSink {
public:
    explicit CallbackServeSink(std::function<void(ServeEvent)> callback)
        : callback_(std::move(callback)) {}
    void emit(ServeEvent event) override { callback_(std::move(event)); }

private:
    std::function<void(ServeEvent)> callback_;
};

std::string stream_time(std::int64_t milliseconds) {
    milliseconds = std::max<std::int64_t>(0, milliseconds);
    const auto hours = milliseconds / 3'600'000;
    milliseconds %= 3'600'000;
    const auto minutes = milliseconds / 60'000;
    milliseconds %= 60'000;
    return std::format(
        "[{:02}:{:02}:{:02}.{:03}]",
        hours,
        minutes,
        milliseconds / 1000,
        milliseconds % 1000
    );
}

std::string path_to_utf8(const std::filesystem::path& path) {
    const auto value = path.u8string();
    return {reinterpret_cast<const char*>(value.data()), value.size()};
}

std::filesystem::path path_from_utf8(const std::string& value) {
    if (value.empty()) {
        return {};
    }

#ifdef _WIN32
    const auto length = MultiByteToWideChar(
        CP_UTF8,
        MB_ERR_INVALID_CHARS,
        value.data(),
        static_cast<int>(value.size()),
        nullptr,
        0
    );
    if (length <= 0) {
        throw std::runtime_error("invalid UTF-8 path");
    }

    std::wstring wide(static_cast<std::size_t>(length), L'\0');
    if (MultiByteToWideChar(
            CP_UTF8,
            MB_ERR_INVALID_CHARS,
            value.data(),
            static_cast<int>(value.size()),
            wide.data(),
            length
        ) != length) {
        throw std::runtime_error("failed to convert UTF-8 path");
    }
    return std::filesystem::path(wide);
#else
    return std::filesystem::path(value);
#endif
}

std::filesystem::path resolve_program_executable(const std::string& program) {
    std::filesystem::path executable;
#ifdef _WIN32
    std::wstring module_buffer(32'768, L'\0');
    const auto module_length = GetModuleFileNameW(
        nullptr,
        module_buffer.data(),
        static_cast<DWORD>(module_buffer.size())
    );
    executable = module_length > 0 && module_length < module_buffer.size()
        ? std::filesystem::path(module_buffer.data(), module_buffer.data() + module_length)
        : std::filesystem::absolute(path_from_utf8(program));
#elif defined(__APPLE__)
    char path_buffer[PATH_MAX];
    std::uint32_t size = sizeof(path_buffer);
    if (_NSGetExecutablePath(path_buffer, &size) == 0) {
        executable = std::filesystem::path(path_buffer);
    } else {
        executable = std::filesystem::absolute(path_from_utf8(program));
    }
#else
    executable = std::filesystem::absolute(path_from_utf8(program));
#endif
    return executable;
}

std::filesystem::path resolve_default_config(const std::string& program) {
    const auto working_directory_config = std::filesystem::path{"config.json"};
    if (std::filesystem::is_regular_file(working_directory_config)) {
        return working_directory_config;
    }

    const auto executable = resolve_program_executable(program);

    const auto packaged_config = executable.parent_path() / "config.json";
    if (std::filesystem::is_regular_file(packaged_config)) {
        return packaged_config;
    }

    auto development_root = executable.parent_path();
    for (int level = 0; level < 4; ++level) {
        development_root = development_root.parent_path();
    }
    const auto development_config = development_root / "resources/config.json";
    if (std::filesystem::is_regular_file(development_config)) {
        return development_config;
    }

    return working_directory_config;
}

bool print_verification_errors(
    const ModelManifest& manifest,
    const std::filesystem::path& models_dir,
    bool require_nano = false
) {
    const auto report = require_nano
        ? verify_nano_runtime(manifest, models_dir)
        : verify_models(manifest, models_dir);
    if (report.ok) {
        return true;
    }
    for (const auto& error : report.errors) {
        std::cerr << error << '\n';
    }
    return false;
}

}  // namespace

std::unique_ptr<IEchoCanceller> make_conference_echo_canceller(
    const AecConfig& config
) {
    if (config.initial_delay_ms < 0 || config.initial_delay_ms > 500) {
        throw std::invalid_argument("AEC delay must be between 0 and 500 ms");
    }
    return config.enabled
        ? make_webrtc_echo_canceller(config.initial_delay_ms)
        : make_bypass_echo_canceller();
}

int run_cli(
    const std::vector<std::string>& args,
    std::chrono::milliseconds finish_live_timeout
) {
    if (args.empty()) {
        std::cerr << "missing program name\n";
        return 2;
    }

    CLI::App app{"Offline CPU FunASR portable runtime", "funasr"};
    app.require_subcommand(1);

    std::string config_value;
    auto* verify = app.add_subcommand("verify-models", "Verify model manifest and SHA-256 values");
    verify->add_option("--config", config_value, "Configuration JSON path");

    std::string transcribe_config_value;
    std::string input_value;
    std::string output_value;
    double limit_seconds{};
    bool speaker_requested{};
    bool speaker_disabled{};
    bool transcribe_jsonl_events{};
    auto* transcribe = app.add_subcommand("transcribe", "Transcribe an audio file offline");
    transcribe->add_option("input", input_value, "Input audio or video path")->required();
    transcribe->add_option("--output", output_value, "Output directory");
    transcribe->add_option("--config", transcribe_config_value, "Configuration JSON path");
    transcribe->add_option("--limit", limit_seconds, "Maximum audio seconds")
        ->check(CLI::PositiveNumber);
    transcribe->add_flag(
        "--jsonl-events",
        transcribe_jsonl_events,
        "Emit flushed JSON lines for file progress and completed segments"
    );
    auto* speaker_option = transcribe->add_flag("--speaker", speaker_requested, "Enable speaker labels");
    auto* no_speaker_option = transcribe->add_flag(
        "--no-speaker",
        speaker_disabled,
        "Disable speaker labels"
    );
    speaker_option->excludes(no_speaker_option);
    no_speaker_option->excludes(speaker_option);

    auto* devices = app.add_subcommand("devices", "List active capture devices");

    std::string listen_config_value;
    std::string listen_output_value;
    std::string listen_device_value{"default"};
    std::string listen_session_id_value{"listen"};
    bool listen_speaker_requested{};
    bool listen_speaker_disabled{};
    bool conference_flag{};
    bool listen_jsonl_events{};
    bool listen_control_stdin{};
    bool listen_capture_only{};
    double listen_duration_seconds{};
    auto* listen = app.add_subcommand("listen", "Transcribe a microphone in real time");
    listen->add_flag("--capture-only", listen_capture_only, "Capture durable PCM for host-managed cloud ASR without loading models");
    listen->add_option("--device", listen_device_value, "Capture endpoint ID or default");
    listen->add_option("--output", listen_output_value, "Output directory");
    listen->add_option("--config", listen_config_value, "Configuration JSON path");
    listen->add_option(
        "--session-id",
        listen_session_id_value,
        "Caller-owned durable session identity"
    );
    listen->add_option(
        "--duration", listen_duration_seconds,
        "Stop automatically after this many seconds"
    )->check(CLI::PositiveNumber);
    auto* listen_speaker_option = listen->add_flag(
        "--speaker", listen_speaker_requested, "Enable speaker labels in final reports"
    );
    auto* listen_no_speaker_option = listen->add_flag(
        "--no-speaker", listen_speaker_disabled, "Disable speaker labels"
    );
    listen_speaker_option->excludes(listen_no_speaker_option);
    listen_no_speaker_option->excludes(listen_speaker_option);

    listen->add_flag("--conference", conference_flag,
        "Capture system audio in addition to microphone");

    auto* continue_live = app.add_subcommand(
        "continue-live", "Continue capture into an existing live session"
    );
    continue_live->add_flag("--capture-only", listen_capture_only, "Continue cloud capture without loading models");
    continue_live->add_option(
        "--device", listen_device_value, "Capture endpoint ID or default"
    );
    continue_live->add_option(
        "--output", listen_output_value, "Capture segment directory"
    )->required();
    continue_live->add_option(
        "--config", listen_config_value, "Configuration JSON path"
    );
    continue_live->add_option(
        "--duration", listen_duration_seconds,
        "Stop automatically after this many seconds"
    )->check(CLI::PositiveNumber);
    auto* continue_speaker_option = continue_live->add_flag(
        "--speaker", listen_speaker_requested, "Enable speaker labels in final reports"
    );
    auto* continue_no_speaker_option = continue_live->add_flag(
        "--no-speaker", listen_speaker_disabled, "Disable speaker labels"
    );
    continue_speaker_option->excludes(continue_no_speaker_option);
    continue_no_speaker_option->excludes(continue_speaker_option);
    continue_live->add_flag(
        "--jsonl-events", listen_jsonl_events,
        "Emit flushed JSON lines for partial and final transcription events"
    );
    continue_live->add_flag(
        "--control-stdin", listen_control_stdin,
        "Accept versioned JSON Lines control commands on stdin"
    );

    std::string inspect_live_output_value;
    bool inspect_live_jsonl_events{};
    auto* inspect_live = app.add_subcommand(
        "inspect-live", "Inspect a durable live session without modifying it"
    );
    inspect_live->add_option(
        "--output", inspect_live_output_value, "Capture segment directory"
    )->required();
    inspect_live->add_flag(
        "--jsonl-events", inspect_live_jsonl_events, "Emit flushed JSON lines"
    );

    std::string recover_live_config_value;
    std::string recover_live_output_value;
    bool recover_live_jsonl_events{};
    auto* recover_live = app.add_subcommand(
        "recover-live", "Recover the stable transcript tail of a durable live session"
    );
    recover_live->add_option(
        "--output", recover_live_output_value, "Capture segment directory"
    )->required();
    recover_live->add_option(
        "--config", recover_live_config_value, "Configuration JSON path"
    );
    recover_live->add_flag(
        "--jsonl-events", recover_live_jsonl_events, "Emit flushed JSON lines"
    );

    std::string finish_live_config_value;
    std::string finish_live_output_value;
    bool finish_live_m4a_requested{};
    bool finish_live_no_m4a_requested{};
    bool finish_live_jsonl_events{};
    auto* finish_live = app.add_subcommand(
        "finish-live", "Finish a durable live session and publish its artifacts"
    );
    finish_live->add_option(
        "--output", finish_live_output_value, "Capture segment directory"
    )->required();
    finish_live->add_option(
        "--config", finish_live_config_value, "Configuration JSON path"
    );
    auto* finish_live_m4a_option = finish_live->add_flag(
        "--m4a", finish_live_m4a_requested,
        "Publish one compressed M4A without WAV artifacts"
    );
    auto* finish_live_no_m4a_option = finish_live->add_flag(
        "--no-m4a", finish_live_no_m4a_requested, "Do not publish a playback M4A"
    );
    finish_live_m4a_option->excludes(finish_live_no_m4a_option);
    finish_live_no_m4a_option->excludes(finish_live_m4a_option);
    finish_live->add_flag(
        "--jsonl-events", finish_live_jsonl_events, "Emit one flushed JSON line"
    );

    std::string seal_live_output_value;
    bool seal_live_jsonl_events{};
    auto* seal_live = app.add_subcommand(
        "seal-live", "Seal fully recovered durable live PCM as WAV"
    );
    seal_live->add_option(
        "--output", seal_live_output_value, "Capture segment directory"
    )->required();
    seal_live->add_flag(
        "--jsonl-events", seal_live_jsonl_events, "Emit flushed JSON lines"
    );

    std::string benchmark_config_value;
    std::string benchmark_input_value;
    std::string benchmark_output_value;
    std::string benchmark_reference_value;
    std::string benchmark_baseline_value;
    double benchmark_limit_seconds{};
    bool benchmark_no_streaming{};
    auto* benchmark = app.add_subcommand(
        "benchmark", "Measure offline and paced-streaming CPU performance"
    );
    listen->add_flag(
        "--jsonl-events", listen_jsonl_events,
        "Emit flushed JSON lines for partial and final transcription events"
    );
    listen->add_flag(
        "--control-stdin", listen_control_stdin,
        "Accept versioned JSON Lines control commands on stdin"
    );
    benchmark->add_option("input", benchmark_input_value, "Input audio or video path")
        ->required();
    benchmark->add_option("--output", benchmark_output_value, "Output directory")
        ->required();
    benchmark->add_option("--config", benchmark_config_value, "Configuration JSON path");
    benchmark->add_option(
        "--reference-models", benchmark_reference_value,
        "FP32 model root for precision comparison"
    );
    benchmark->add_option(
        "--baseline-json", benchmark_baseline_value,
        "Existing transcript JSON for normalized comparison"
    );
    benchmark->add_option("--limit", benchmark_limit_seconds, "Maximum audio seconds")
        ->check(CLI::PositiveNumber);
    benchmark->add_flag(
        "--no-streaming", benchmark_no_streaming,
        "Skip the real-time-paced streaming latency pass"
    );

    std::string serve_config_value;
    bool serve_stdio{};
    auto* serve = app.add_subcommand(
        "serve", "Run the long-lived local ASR integration service"
    );
    serve->add_flag("--stdio", serve_stdio, "Use UTF-8 JSON Lines over stdin/stdout")
        ->required();
    serve->add_option("--config", serve_config_value, "Configuration JSON path");

    std::string seal_capture_output;
    bool seal_capture_m4a{};
    auto* seal_capture = app.add_subcommand("seal-capture", "Publish cloud capture audio without local ASR");
    seal_capture->add_option("--output", seal_capture_output)->required();
    seal_capture->add_flag("--m4a", seal_capture_m4a, "Publish playback M4A instead of source WAV files");

    std::string prepare_input;
    std::string prepare_output;
    auto* prepare_audio = app.add_subcommand("prepare-audio", "Normalize audio for cloud ASR without loading models");
    prepare_audio->add_option("input", prepare_input)->required();
    prepare_audio->add_option("--output", prepare_output, "New output directory")->required();

    int result = 2;
    prepare_audio->callback([&] {
        const auto audio = prepare_cloud_audio(path_from_utf8(prepare_input), path_from_utf8(prepare_output));
        std::cout << nlohmann::json{
            {"kind", "audio.prepared"}, {"wavPath", path_to_utf8(audio.wav_path)},
            {"samples", audio.samples}, {"durationMs", (audio.samples + 15) / 16},
            {"sizeBytes", audio.size_bytes}, {"sampleRate", 16000}, {"channels", 1}
        }.dump() << '\n' << std::flush;
        result = 0;
    });
    seal_capture->callback([&] {
        const auto publication = publish_cloud_capture_artifacts(
            path_from_utf8(seal_capture_output), {.mixed_m4a = seal_capture_m4a}
        );
        auto artifacts = nlohmann::json::array();
        for (const auto& artifact : publication.manifest.artifacts) {
            artifacts.push_back({{"role", artifact.role}, {"source", artifact.source},
                {"path", path_to_utf8(artifact.path)}});
        }
        std::cout << nlohmann::json{
            {"kind", "capture.sealed"}, {"sessionId", publication.snapshot.session_id},
            {"state", "capture-stopped"},
            {"manifestPath", path_to_utf8(publication.manifest_path)},
            {"artifacts", std::move(artifacts)}
        }.dump() << '\n' << std::flush;
        result = 0;
    });
    verify->callback([&] {
        const auto config_path = config_value.empty()
            ? resolve_default_config(args.front())
            : path_from_utf8(config_value);
        const auto config = load_config(config_path);
        const auto manifest = load_manifest(config.models_dir / "manifest.json");
        if (!print_verification_errors(manifest, config.models_dir)) {
            result = 3;
            return;
        }
        std::cout << "models verified\n";
        result = 0;
    });

    transcribe->callback([&] {
        const auto config_path = transcribe_config_value.empty()
            ? resolve_default_config(args.front())
            : path_from_utf8(transcribe_config_value);
        const auto config = load_config(config_path);
        const auto manifest = load_manifest(config.models_dir / "manifest.json");
        if (!print_verification_errors(manifest, config.models_dir, true)) {
            result = 3;
            return;
        }

        const bool wants_speaker = speaker_requested ||
            (!speaker_disabled && config.speaker.enabled);

        TranscribeRequest request;
        request.input = path_from_utf8(input_value);
        request.output = output_value.empty()
            ? config.output_dir
            : path_from_utf8(output_value);
        request.speaker = wants_speaker;
        if (limit_seconds > 0.0) {
            const auto milliseconds = limit_seconds * 1000.0;
            if (!std::isfinite(milliseconds) ||
                milliseconds > static_cast<double>(std::numeric_limits<std::int64_t>::max())) {
                throw std::runtime_error("--limit is too large");
            }
            request.limit_ms = static_cast<std::int64_t>(milliseconds);
        }

        auto backend = make_native_serve_backend(
            config,
            manifest,
            nano_sidecar_executable(resolve_program_executable(args.front()))
        );
        std::atomic_bool cancelled{false};
        const auto job_id = "transcribe-" + std::to_string(
            std::chrono::steady_clock::now().time_since_epoch().count()
        );
        auto completed = backend->transcribe_file(
            {job_id, request.input, request.output, request.limit_ms, wants_speaker},
            cancelled,
            [&](const FileProgress& progress) {
                if (!transcribe_jsonl_events) return;
                std::cout << serialize_serve_event({
                    "progress",
                    job_id,
                    {
                        {"stage", file_stage_name(progress.stage)},
                        {"processedMs", progress.processed_ms},
                        {"totalMs", progress.total_ms},
                        {"completedSegments", progress.completed_segments},
                        {"totalSegments", progress.total_segments},
                    },
                }) << '\n' << std::flush;
            },
            [&](const FilePreviewSegment& segment) {
                if (!transcribe_jsonl_events) return;
                std::cout << serialize_serve_event({
                    "final",
                    job_id,
                    {
                        {"segmentId", segment.segment_id},
                        {"startMs", segment.start_ms},
                        {"endMs", segment.end_ms},
                        {"text", segment.text},
                        {"speaker", segment.speaker},
                        {"source", segment.source},
                    },
                }) << '\n' << std::flush;
            },
            [] { return true; }
        );
        auto& transcript_value = completed.transcript;
        if (transcribe_jsonl_events) {
            std::cout << serialize_serve_event({
                "file.completed",
                job_id,
                {
                    {"complete", true},
                    {"audioMs", transcript_value.audio_ms},
                    {"segments", transcript_value.segments.size()},
                    {"outputDirectory", request.output.string()},
                },
            }) << '\n' << std::flush;
        } else {
            std::cout << "wrote " << transcript_value.segments.size()
                      << " segments to " << request.output.string() << '\n';
        }
        result = 0;
    });

    devices->callback([&] {
        const auto capture_devices = enumerate_capture_devices();
        for (const auto& device : capture_devices) {
            std::cout << device.id << '\t' << device.name;
            if (device.is_default) {
                std::cout << "\t(default)";
            }
            std::cout << '\n';
        }
        result = 0;
    });

    inspect_live->callback([&] {
        result = run_inspect_live_command(
            path_from_utf8(inspect_live_output_value), inspect_live_jsonl_events
        );
    });

    recover_live->callback([&] {
        const auto config_path = recover_live_config_value.empty()
            ? resolve_default_config(args.front())
            : path_from_utf8(recover_live_config_value);
        const auto config = load_config(config_path);
        const auto manifest = load_manifest(config.models_dir / "manifest.json");
        if (!print_verification_errors(manifest, config.models_dir, true)) {
            result = 3;
            return;
        }
        result = run_recover_live_command(
            config,
            path_from_utf8(recover_live_output_value),
            nano_sidecar_executable(resolve_program_executable(args.front())),
            recover_live_jsonl_events
        );
    });

    finish_live->callback([&] {
        const auto output_directory = path_from_utf8(finish_live_output_value);
        const auto transport_factory = [
            program = args.front(),
            config_value = finish_live_config_value
        ] {
            AppConfig config;
            try {
                const auto config_path = config_value.empty()
                    ? resolve_default_config(program)
                    : path_from_utf8(config_value);
                config = load_config(config_path);
                const auto manifest = load_manifest(config.models_dir / "manifest.json");
                if (!verify_nano_runtime(manifest, config.models_dir).ok) {
                    throw std::runtime_error("model verification failed");
                }
            } catch (...) {
                throw NanoFatalTransportError("live_finish_configuration_invalid");
            }
            const auto sidecar = nano_sidecar_executable(
                resolve_program_executable(program)
            );
            return spawn_nano_sidecar_transport(sidecar, config.models_dir / "nano");
        };
        result = run_finish_live_command(
            output_directory,
            {.mixed_m4a = finish_live_m4a_requested ||
                !finish_live_no_m4a_requested},
            transport_factory,
            finish_live_jsonl_events,
            finish_live_timeout
        );
    });

    seal_live->callback([&] {
        result = run_seal_live_command(
            path_from_utf8(seal_live_output_value), seal_live_jsonl_events
        );
    });

    const auto live_capture_callback = [&] {
        if (listen_capture_only && listen_output_value.empty()) {
            throw std::invalid_argument("capture-only requires --output");
        }
        const auto config_path = listen_config_value.empty()
            ? resolve_default_config(args.front())
            : path_from_utf8(listen_config_value);
        const auto config = listen_capture_only && listen_config_value.empty()
            ? AppConfig{} : load_config(config_path);
        ModelManifest manifest;
        if (!listen_capture_only) {
            manifest = load_manifest(config.models_dir / "manifest.json");
            if (!print_verification_errors(manifest, config.models_dir, true)) {
                result = 3;
                return;
            }
        }

        const bool wants_speaker = listen_speaker_requested ||
            (!listen_speaker_disabled && config.speaker.enabled);
        const auto output = listen_output_value.empty()
            ? config.output_dir
            : path_from_utf8(listen_output_value);
        const bool continuing = continue_live->parsed();
        const auto inspection = continuing
            ? std::optional<NanoLiveInspection>{NanoSessionStore::inspect(output)}
            : std::nullopt;
        if (inspection && !inspection->recoverable) {
            throw std::runtime_error(inspection->error_code);
        }
        const bool capture_conference = inspection
            ? inspection->snapshot.source == NanoSessionSource::online
            : conference_flag;
        const auto session_id = inspection
            ? inspection->snapshot.session_id
            : listen_session_id_value;

        auto backend = listen_capture_only ? make_cloud_capture_backend() : make_native_serve_backend(
            config,
            manifest,
            nano_sidecar_executable(resolve_program_executable(args.front()))
        );
        std::unique_ptr<IAudioCapture> capture;
        ConferenceCapture* conference_capture = nullptr;
        if (capture_conference) {
            auto echo_canceller = make_conference_echo_canceller(config.aec);
            if (!config.aec.enabled) {
                std::cerr << "warning: conference echo cancellation is disabled\n";
            }
            auto diagnostics_output = output;
            diagnostics_output += ".aec-diagnostics";
            auto diagnostics = make_wav_aec_diagnostics(
                diagnostics_output, config.aec.diagnostics, config.aec.initial_delay_ms
            );
            if (config.aec.diagnostics) {
                std::cerr << "warning: AEC diagnostics will write captured user audio to "
                          << diagnostics_output.string() << '\n';
            }
            auto conference = std::make_unique<ConferenceCapture>(
                make_microphone_capture(listen_device_value),
                make_system_audio_capture(),
                std::move(echo_canceller),
                std::move(diagnostics)
            );
            conference_capture = conference.get();
            capture = std::move(conference);
        } else {
            capture = make_microphone_capture(listen_device_value);
        }
        IAudioCapture& audio_capture = *capture;
        auto stop = std::make_shared<std::atomic_bool>(false);
        auto paused = std::make_shared<std::atomic_bool>(false);
        auto interrupted = std::make_shared<std::atomic_bool>(false);
        ConsoleControlGuard control_guard(*stop, *interrupted);
        if (listen_control_stdin) {
            std::thread([stop, paused, interrupted] {
                std::string line;
                while (std::getline(std::cin, line)) {
                    if (apply_listen_control_json(
                            line, *stop, *paused, *interrupted
                        ) &&
                        stop->load(std::memory_order_relaxed)) {
                        return;
                    }
                }
                interrupted->store(true, std::memory_order_relaxed);
                stop->store(true, std::memory_order_relaxed);
            }).detach();
        }
        ListenStopTimer stop_timer;
        if (listen_duration_seconds > 0.0) {
            const auto milliseconds = listen_duration_seconds * 1000.0;
            if (!std::isfinite(milliseconds) ||
                milliseconds > static_cast<double>(std::numeric_limits<std::int64_t>::max())) {
                throw std::runtime_error("--duration is too large");
            }
            const auto duration = std::chrono::milliseconds(
                static_cast<std::int64_t>(milliseconds)
            );
            stop_timer.start(duration, *stop);
        }
#ifdef _WIN32
        SetConsoleOutputCP(CP_UTF8);
#endif
        std::mutex completion_mutex;
        std::condition_variable completion_condition;
        bool completed = false;
        bool failed = false;
        std::size_t final_segments = 0;
        backend->set_async_event_sink([&](ServeEvent event) {
            if (event.type == "capture.audio" || event.type == "capture.closed") {
                if (listen_jsonl_events) {
                    event.payload["kind"] = event.type;
                    event.payload["sessionId"] = event.id;
                    event.payload["complete"] = false;
                    std::cout << event.payload.dump() << '\n' << std::flush;
                }
                if (event.type == "capture.closed") {
                    std::lock_guard lock(completion_mutex);
                    completed = true;
                    completion_condition.notify_all();
                }
            } else if (is_listen_final_event_type(event.type)) {
                ++final_segments;
                if (listen_jsonl_events) {
                    nlohmann::json value{
                        {"kind", "final"},
                        {"segmentId", event.payload.at("segmentId")},
                        {"text", event.payload.at("text")},
                        {"startMs", event.payload.at("startMs")},
                        {"endMs", event.payload.at("endMs")},
                    };
                    std::cout << value.dump() << '\n' << std::flush;
                } else {
                    std::cout << stream_time(event.payload.at("startMs").get<std::int64_t>())
                              << ' ' << event.payload.at("text").get<std::string>() << '\n';
                }
            } else if (event.type == "speaker.update" && listen_jsonl_events) {
                std::cout << nlohmann::json{
                    {"kind", "speaker.update"},
                    {"windowId", event.payload.at("windowId")},
                    {"assignments", event.payload.at("assignments")},
                }.dump() << '\n' << std::flush;
            } else if (event.type == "speaker.commit" && listen_jsonl_events) {
                std::cout << nlohmann::json{
                    {"kind", "speaker.commit"},
                    {"windowId", event.payload.at("windowId")},
                    {"committedThroughMs", event.payload.at("committedThroughMs")},
                    {"assignments", event.payload.at("assignments")},
                }.dump() << '\n' << std::flush;
            } else if (event.type == "realtime.finalizing" && listen_jsonl_events) {
                std::cout << nlohmann::json{
                    {"kind", "capture.stopped"},
                    {"complete", false},
                    {"finalizing", true},
                    {"recordingMicrophone", event.payload.at("recordingMicrophone")},
                    {"recordingSystem", event.payload.at("recordingSystem")},
                }.dump() << '\n' << std::flush;
            } else if (event.type == "progress" && listen_jsonl_events &&
                       event.payload.value("authoritative", false)) {
                std::cout << nlohmann::json{
                    {"kind", "progress"},
                    {"stage", event.payload.at("stage")},
                    {"source", event.payload.at("source")},
                    {"processedMs", event.payload.at("processedMs")},
                    {"totalMs", event.payload.at("totalMs")},
                    {"completedSegments", event.payload.at("completedSegments")},
                    {"totalSegments", event.payload.at("totalSegments")},
                }.dump() << '\n' << std::flush;
            } else if (event.type == "realtime.completed" && listen_jsonl_events) {
                std::cout << nlohmann::json{
                    {"kind", "completed"},
                    {"complete", true},
                    {"audioMs", event.payload.at("audioMs")},
                    {"segments", event.payload.at("segments")},
                    {"recordingMicrophone", event.payload.at("recordingMicrophone")},
                    {"recordingSystem", event.payload.at("recordingSystem")},
                }.dump() << '\n' << std::flush;
                std::lock_guard lock(completion_mutex);
                completed = true;
                completion_condition.notify_all();
            } else if (event.type == "realtime.failed" && listen_jsonl_events) {
                std::cout << nlohmann::json{
                    {"kind", "error"},
                    {"code", event.payload.value("code", "meeting_finalization_failed")},
                    {"retryable", true},
                }.dump() << '\n' << std::flush;
                std::lock_guard lock(completion_mutex);
                failed = true;
                completed = true;
                completion_condition.notify_all();
            } else if (event.type == "capture.interrupted") {
                if (listen_jsonl_events) {
                    std::cout << nlohmann::json{
                        {"kind", "capture.interrupted"},
                        {"complete", false},
                        {"preserved", true},
                    }.dump() << '\n' << std::flush;
                }
            } else if (event.type == "realtime.completed" ||
                       event.type == "realtime.failed") {
                std::lock_guard lock(completion_mutex);
                failed = event.type == "realtime.failed";
                completed = true;
                completion_condition.notify_all();
            }
        });

        initialize_listen_capture(
            audio_capture,
            [&] {
                const RealtimeStartRequest request{
                    session_id,
                    16000,
                    1,
                    wants_speaker,
                    output,
                    capture_conference,
                };
                if (continuing) {
                    backend->continue_realtime(request);
                } else {
                    backend->begin_realtime(request);
                }
            },
            [&] {
                if (listen_jsonl_events) {
                    std::cout << serialize_listen_ready_json() << '\n' << std::flush;
                    std::cerr << "listening; press Ctrl+C to stop\n";
                } else {
                    std::cout << "listening; press Ctrl+C to stop\n";
                }
            }
        );
        RealtimePreserveGuard preserve_guard(*backend);
        std::vector<std::int16_t> samples;
        const auto realtime_batch_samples = realtime_backend_batch_samples(16000);
        RealtimeAudioBatcher realtime_batcher(realtime_batch_samples);
        ConferenceAudioFrame conference_frame;
        std::optional<ConferenceAudioBatcher> conference_batcher;
        if (conference_capture) {
            conference_batcher.emplace(realtime_batch_samples);
        }
        const auto push_conference_frame = [&](const ConferenceAudioFrame& frame) {
            const auto batch = conference_batcher->push(frame);
            if (batch) {
                backend->push_realtime_channels(batch->microphone, batch->system);
            }
        };
        const auto push_realtime_samples = [&](std::span<const std::int16_t> value) {
            for (auto& batch : realtime_batcher.push(value)) {
                backend->push_realtime(batch);
            }
        };
        const auto flush_realtime_tail = [&] {
            if (conference_capture) {
                if (const auto tail = conference_batcher->flush()) {
                    backend->push_realtime_channels(tail->microphone, tail->system);
                }
            } else if (const auto tail = realtime_batcher.flush()) {
                backend->push_realtime(*tail);
            }
        };
        bool was_paused = false;
        while (!stop->load(std::memory_order_relaxed)) {
            const bool is_paused = paused->load(std::memory_order_relaxed);
            if (is_paused && !was_paused) {
                flush_realtime_tail();
            }
            was_paused = is_paused;
            const auto state =
                conference_capture
                    ? conference_capture->read_channels(
                        conference_frame, std::chrono::milliseconds(100)
                    )
                    :
                      audio_capture.read(samples, std::chrono::milliseconds(100));
            if (state == CaptureReadState::Data) {
                if (paused->load(std::memory_order_relaxed)) {
                    conference_frame = {};
                } else if (conference_capture) {
                    push_conference_frame(conference_frame);
                    conference_frame = {};
                } else
                {
                    push_realtime_samples(samples);
                }
                samples.clear();
            } else if (state == CaptureReadState::Finished) {
                interrupted->store(true, std::memory_order_relaxed);
                break;
            }
        }
        audio_capture.stop();
        const bool discard_tail = paused->load(std::memory_order_relaxed);
        if (conference_capture) {
            while (conference_capture->read_channels(
                       conference_frame, std::chrono::milliseconds(0)
                   ) == CaptureReadState::Data) {
                if (!discard_tail) push_conference_frame(conference_frame);
                conference_frame = {};
            }
            if (!discard_tail) flush_realtime_tail();
        } else
        {
            while (audio_capture.read(samples, std::chrono::milliseconds(0)) ==
                   CaptureReadState::Data) {
                if (!discard_tail) push_realtime_samples(samples);
                samples.clear();
            }
            if (!discard_tail) flush_realtime_tail();
        }
        stop_timer.cancel();
        if (interrupted->load(std::memory_order_relaxed)) {
            backend->preserve_realtime();
            preserve_guard.release();
            const auto capture_error = audio_capture.error();
            const auto dropped_frames = audio_capture.dropped_frames();
            result = !capture_error.empty() || dropped_frames != 0 ? 4 : 0;
            return;
        }
        backend->end_realtime();
        preserve_guard.release();
        {
            std::unique_lock lock(completion_mutex);
            completion_condition.wait(lock, [&] { return completed; });
        }
        std::cout << "wrote " << final_segments
                  << " final segments to " << output.string() << '\n';
        const auto capture_error = audio_capture.error();
        const auto dropped_frames = audio_capture.dropped_frames();
        result = failed || !capture_error.empty() || dropped_frames != 0 ? 4 : 0;
    };
    listen->callback(live_capture_callback);
    continue_live->callback(live_capture_callback);

    benchmark->callback([&] {
        const auto config_path = benchmark_config_value.empty()
            ? resolve_default_config(args.front())
            : path_from_utf8(benchmark_config_value);
        const auto config = load_config(config_path);
        const auto manifest = load_manifest(config.models_dir / "manifest.json");
        if (!print_verification_errors(manifest, config.models_dir)) {
            result = 3;
            return;
        }

        BenchmarkRequest request;
        request.input = path_from_utf8(benchmark_input_value);
        request.output = path_from_utf8(benchmark_output_value);
        request.paced_streaming = !benchmark_no_streaming;
        if (!benchmark_reference_value.empty()) {
            request.reference_models = path_from_utf8(benchmark_reference_value);
        }
        if (!benchmark_baseline_value.empty()) {
            request.baseline_json = path_from_utf8(benchmark_baseline_value);
        }
        if (benchmark_limit_seconds > 0.0) {
            const auto milliseconds = benchmark_limit_seconds * 1000.0;
            if (!std::isfinite(milliseconds) ||
                milliseconds > static_cast<double>(std::numeric_limits<std::int64_t>::max())) {
                throw std::runtime_error("--limit is too large");
            }
            request.limit_ms = static_cast<std::int64_t>(milliseconds);
        }

        const auto report = run_benchmark(request, config, manifest.digest);
        write_benchmark_atomic(report, request.output);
        std::cout << "benchmark complete: "
                  << report.offline_realtime_multiple << "x real-time, "
                  << report.peak_private_bytes << " peak private bytes";
        if (request.paced_streaming) {
            std::cout << ", " << report.streaming_p95_ms << " ms streaming p95";
        }
        std::cout << '\n';
        result = 0;
    });

    serve->callback([&] {
        const auto config_path = serve_config_value.empty()
            ? resolve_default_config(args.front())
            : path_from_utf8(serve_config_value);
        const auto config = load_config(config_path);
        const auto manifest = load_manifest(config.models_dir / "manifest.json");
        if (!print_verification_errors(manifest, config.models_dir, true)) {
            result = 3;
            return;
        }
#ifdef _WIN32
        if (!serve_stdio || _setmode(_fileno(stdin), _O_BINARY) == -1 ||
            _setmode(_fileno(stdout), _O_BINARY) == -1) {
            throw std::runtime_error("failed to configure stdio transport");
        }
#else
        (void)serve_stdio;
#endif
        result = run_stdio_server(
            config,
            manifest,
            nano_sidecar_executable(resolve_program_executable(args.front())),
            std::cin,
            std::cout
        );
    });

    std::vector<const char*> raw_args;
    raw_args.reserve(args.size());
    for (const auto& argument : args) {
        raw_args.push_back(argument.c_str());
    }

    try {
        app.parse(static_cast<int>(raw_args.size()), raw_args.data());
        return result;
    } catch (const CLI::ParseError& error) {
        if (error.get_exit_code() == 0) {
            std::cout << app.help() << std::endl;
            return 0;
        }
        std::cerr << error.what() << '\n';
        return 2;
    } catch (const std::exception& error) {
        std::cerr << error.what() << '\n';
        return 2;
    }
}

}  // namespace portable
