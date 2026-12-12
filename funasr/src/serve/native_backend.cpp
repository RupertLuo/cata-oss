#include "funasr_portable/serve.hpp"

#include <atomic>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <functional>
#include <iterator>
#include <iostream>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <algorithm>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include <nlohmann/json.hpp>

#include "funasr_portable/audio.hpp"
#include "funasr_portable/audio_normalizer.hpp"
#include "funasr_portable/nano_pipeline.hpp"
#include "funasr_portable/pcm_wav.hpp"
#include "funasr_portable/report.hpp"
#include "funasr_portable/speaker.hpp"
#include "funasr_portable/speaker_window.hpp"

namespace portable {
namespace {

void throw_if_cancelled(const std::atomic_bool& cancel_requested) {
    if (cancel_requested.load()) throw std::runtime_error("file transcription cancelled");
}

std::string path_to_utf8(const std::filesystem::path& path) {
    const auto value = path.u8string();
    return {reinterpret_cast<const char*>(value.data()), value.size()};
}

std::vector<std::int16_t> read_pcm_range(
    const std::filesystem::path& path,
    std::uint64_t start_sample,
    std::uint64_t end_sample
) {
    if (end_sample <= start_sample) return {};
    std::ifstream input(path, std::ios::binary);
    if (!input) throw std::runtime_error("cannot open durable meeting audio");
    input.seekg(static_cast<std::streamoff>(start_sample * sizeof(std::int16_t)));
    std::vector<std::int16_t> output(
        static_cast<std::size_t>(end_sample - start_sample)
    );
    input.read(
        reinterpret_cast<char*>(output.data()),
        static_cast<std::streamsize>(output.size() * sizeof(std::int16_t))
    );
    output.resize(static_cast<std::size_t>(input.gcount()) / sizeof(std::int16_t));
    return output;
}

// A speaker label is optional enrichment. Keep durable audio and transcript
// failures outside this boundary; only embedding inference may degrade to an
// unknown speaker. Never pad/repeat a short reply into fabricated evidence.
std::optional<Embedding> speaker_embedding(
    CampPlus& model,
    std::span<const std::int16_t> pcm,
    const std::string& session_id,
    const std::string& segment_id
) {
    if (pcm.size() < CampPlus::minimum_samples) return std::nullopt;
    try {
        return model.embed(pcm, 16000);
    } catch (const std::exception& error) {
        std::cerr << nlohmann::json{
            {"level", "warning"}, {"code", "speaker_embedding_failed"},
            {"sessionId", session_id}, {"segmentId", segment_id},
            {"samples", pcm.size()}, {"message", error.what()},
        }.dump() << '\n';
        return std::nullopt;
    }
}

Transcript load_session_transcript(
    const std::filesystem::path& directory,
    std::string manifest_digest,
    int threads,
    const std::map<std::string, std::string>& speakers,
    std::string command
) {
    Transcript transcript;
    transcript.model_manifest_digest = std::move(manifest_digest);
    transcript.thread_count = threads;
    transcript.command = std::move(command);
    const auto snapshot = NanoSessionStore::open(directory).snapshot();
    transcript.audio_ms = static_cast<std::int64_t>(
        snapshot.captured_end_sample * 1000ULL / 16000ULL
    );

    std::ifstream input(directory / "segments.jsonl");
    std::string line;
    while (std::getline(input, line)) {
        if (line.empty()) continue;
        const auto record = nlohmann::json::parse(line);
        const auto id = record.at("segment_id").get<std::string>();
        transcript.segments.push_back({
            static_cast<std::int64_t>(record.at("start_sample").get<std::uint64_t>() * 1000ULL / 16000ULL),
            static_cast<std::int64_t>(record.at("end_sample").get<std::uint64_t>() * 1000ULL / 16000ULL),
            record.at("text").get<std::string>(),
            speakers.contains(id) ? speakers.at(id) : record.value("speaker", ""),
        });
    }
    std::stable_sort(
        transcript.segments.begin(), transcript.segments.end(),
        [](const auto& left, const auto& right) {
            if (left.start_ms != right.start_ms) return left.start_ms < right.start_ms;
            return left.end_ms < right.end_ms;
        }
    );
    return transcript;
}

class NativeServeBackend final : public IServeBackend {
public:
    NativeServeBackend(
        const AppConfig& config,
        const ModelManifest& manifest,
        std::filesystem::path sidecar_executable
    ) : config_(config),
        manifest_digest_(manifest.digest),
        sidecar_executable_(std::move(sidecar_executable)) {}

    ~NativeServeBackend() override {
        set_async_event_sink({});
        abort_realtime();
    }

    bool realtime_finalizes_async() const noexcept override { return true; }

    void set_async_event_sink(std::function<void(ServeEvent)> sink) override {
        std::lock_guard lock(sink_mutex_);
        async_sink_ = std::move(sink);
    }

    void begin_realtime(const RealtimeStartRequest& request) override {
        std::lock_guard lock(realtime_mutex_);
        if (realtime_ && !realtime_->completed.load()) {
            throw std::logic_error("a realtime session is already active");
        }
        realtime_.reset();
        auto state = std::make_shared<RealtimeState>(request, config_, manifest_digest_);
        const auto weak = std::weak_ptr<RealtimeState>(state);
        state->pipeline = NanoMeetingPipeline::create(
            request.output_directory,
            request.session_id,
            request.conference ? NanoSessionSource::online : NanoSessionSource::offline,
            transport_factory(),
            [this, weak](NanoProtocolMessage event) {
                if (const auto current = weak.lock()) handle_nano_event(current, event);
            }
        );
        realtime_ = std::move(state);
    }

    void continue_realtime(const RealtimeStartRequest& request) override {
        std::lock_guard lock(realtime_mutex_);
        if (realtime_ && !realtime_->completed.load()) {
            throw std::logic_error("a realtime session is already active");
        }
        const auto inspection = NanoSessionStore::inspect(request.output_directory);
        if (!inspection.recoverable) {
            throw std::runtime_error(inspection.error_code);
        }
        if (inspection.snapshot.source == NanoSessionSource::file) {
            throw std::runtime_error("live_session_not_resumable");
        }
        const bool conference =
            inspection.snapshot.source == NanoSessionSource::online;
        if (request.conference != conference ||
            request.session_id != inspection.snapshot.session_id) {
            throw std::runtime_error("live_session_identity_mismatch");
        }

        realtime_.reset();
        auto state = std::make_shared<RealtimeState>(request, config_, manifest_digest_);
        const auto weak = std::weak_ptr<RealtimeState>(state);
        state->pipeline = NanoMeetingPipeline::continue_capture(
            request.output_directory,
            transport_factory(),
            [this, weak](NanoProtocolMessage event) {
                if (const auto current = weak.lock()) handle_nano_event(current, event);
            }
        );
        realtime_ = std::move(state);
    }

    std::vector<StreamEvent> push_realtime(std::span<const std::int16_t> pcm) override {
        auto state = require_realtime();
        auto normalized = state->normalizer.push(pcm);
        if (!normalized.empty()) state->pipeline->append_audio(normalized);
        return {};
    }

    std::vector<StreamEvent> push_realtime_channels(
        std::span<const std::int16_t> microphone,
        std::span<const std::int16_t> system
    ) override {
        auto state = require_realtime();
        if (!state->request.conference) {
            throw std::logic_error("realtime session is not a conference");
        }
        state->pipeline->append_conference_audio(microphone, system);
        return {};
    }

    std::vector<StreamEvent> end_realtime() override {
        auto state = require_realtime();
        auto tail = state->normalizer.flush();
        if (!tail.empty()) state->pipeline->append_audio(tail);
        state->pipeline->stop_capture();
        return {};
    }

    void preserve_realtime() noexcept override {
        std::shared_ptr<RealtimeState> state;
        try {
            state = require_realtime();
            state->pipeline->interrupt_capture();
            state->completed.store(true);
            emit({
                "capture.interrupted",
                state->request.session_id,
                {
                    {"complete", false},
                    {"preserved", true},
                    {"outputDirectory", path_to_utf8(state->request.output_directory)},
                },
            });
        } catch (const std::exception& error) {
            emit({
                "realtime.failed",
                state ? state->request.session_id : std::string{},
                {{"code", "preserve_failed"}, {"message", error.what()}},
            });
        }
    }

    void abort_realtime() noexcept override {
        std::shared_ptr<RealtimeState> state;
        {
            std::lock_guard lock(realtime_mutex_);
            state = std::move(realtime_);
        }
        if (!state) return;
        if (state->completed.load()) return;
        state->final_cancel.store(true);
        try {
            state->pipeline->abort(false);
        } catch (...) {
        }
    }

    FileJobResult transcribe_file(
        const FileStartRequest& request,
        const std::atomic_bool& cancel_requested,
        const FileProgressSink& progress,
        const FilePreviewSink& preview,
        const std::function<bool()>& begin_commit
    ) override {
        progress({.stage = FileStage::Validating});
        throw_if_cancelled(cancel_requested);
        if (!std::filesystem::is_regular_file(request.path)) {
            throw std::runtime_error("audio input is not a regular file");
        }
        const auto output = std::filesystem::absolute(request.output_directory);
        if (std::filesystem::exists(output) && !std::filesystem::is_empty(output)) {
            throw std::runtime_error("serve file output directory already exists");
        }
        if (std::filesystem::exists(output)) std::filesystem::remove(output);
        auto staging = output;
        staging += L".serve-staging";
        std::error_code ignored;
        std::filesystem::remove_all(staging, ignored);

        progress({.stage = FileStage::Decoding});
        auto audio = decode_audio(request.path, request.limit_ms);
        const auto total_ms = static_cast<std::uint64_t>(audio.duration_ms());
        progress({
            .stage = FileStage::Segmenting,
            .total_ms = total_ms,
        });
        throw_if_cancelled(cancel_requested);
        auto normalizer = StreamingAudioNormalizer(audio.sample_rate, 1);
        std::map<std::string, std::string> speakers;
        std::mutex speaker_mutex;
        std::mutex file_progress_mutex;
        std::uint64_t latest_completed_segments = 0;
        std::optional<std::uint64_t> latest_total_segments;
        std::unique_ptr<CampPlus> campplus;
        RollingSpeakerWindow speaker_window({
            .window_samples = 16000ULL * 60ULL * 8ULL,
            .overlap_samples = 16000ULL * 60ULL,
            .threshold = config_.speaker.threshold,
            .profile_centroids = 4,
        });
        if (request.speaker) {
            campplus = std::make_unique<CampPlus>(
                config_.models_dir / "campplus" / "model.onnx"
            );
        }
        auto pipeline = NanoMeetingPipeline::create(
            staging,
            request.job_id,
            NanoSessionSource::file,
            transport_factory(),
            [&](NanoProtocolMessage event) {
                if (event.type == "segment.final") {
                    const auto id = event.fields.at("segmentId").get<std::string>();
                    preview({
                        .segment_id = id,
                        .start_ms = event.fields.at("startSample").get<std::uint64_t>() *
                            1000ULL / 16000ULL,
                        .end_ms = event.fields.at("endSample").get<std::uint64_t>() *
                            1000ULL / 16000ULL,
                        .text = event.fields.at("text").get<std::string>(),
                        .speaker = "",
                        .source = event.fields.value("source", "mono"),
                    });
                    if (!campplus) return;
                    const auto decoder_start =
                        event.fields.at("decoderStartSample").get<std::uint64_t>();
                    const auto decoder_end =
                        event.fields.at("decoderEndSample").get<std::uint64_t>();
                    auto pcm = read_pcm_range(staging / "audio.pcm", decoder_start, decoder_end);
                    auto embedding = speaker_embedding(*campplus, pcm, request.job_id, id);
                    if (!embedding) return;
                    auto update = speaker_window.add({
                        id,
                        event.fields.at("startSample").get<std::uint64_t>(),
                        event.fields.at("endSample").get<std::uint64_t>(),
                        std::move(*embedding),
                    });
                    std::lock_guard lock(speaker_mutex);
                    for (const auto& assignment : update.assignments) {
                        speakers[assignment.segment_id] = assignment.speaker;
                    }
                } else if (event.type == "progress") {
                    const auto total_known = event.fields.at("totalSegmentsKnown").get<bool>();
                    FileProgress value{
                        .stage = FileStage::Transcribing,
                        .processed_ms = event.fields.at("completedThroughSample")
                            .get<std::uint64_t>() * 1000ULL / 16000ULL,
                        .total_ms = total_ms,
                        .completed_segments = event.fields.at("completedSegments")
                            .get<std::uint64_t>(),
                    };
                    if (total_known) {
                        value.total_segments = event.fields.at("discoveredSegments")
                            .get<std::uint64_t>();
                    }
                    {
                        std::lock_guard lock(file_progress_mutex);
                        latest_completed_segments = value.completed_segments;
                        latest_total_segments = value.total_segments;
                    }
                    progress(value);
                } else if (event.type == "drained" && campplus) {
                    std::uint64_t completed_segments = 0;
                    std::optional<std::uint64_t> total_segments;
                    {
                        std::lock_guard lock(file_progress_mutex);
                        completed_segments = latest_completed_segments;
                        total_segments = latest_total_segments;
                    }
                    progress({
                        .stage = FileStage::Diarizing,
                        .processed_ms = total_ms,
                        .total_ms = total_ms,
                        .completed_segments = completed_segments,
                        .total_segments = total_segments,
                    });
                    const auto update = speaker_window.flush();
                    std::lock_guard lock(speaker_mutex);
                    for (const auto& assignment : update.assignments) {
                        speakers[assignment.segment_id] = assignment.speaker;
                    }
                }
            }
        );
        constexpr std::size_t chunk_samples = 16000;
        for (std::size_t cursor = 0; cursor < audio.samples.size(); cursor += chunk_samples) {
            throw_if_cancelled(cancel_requested);
            const auto count = std::min(chunk_samples, audio.samples.size() - cursor);
            auto normalized = normalizer.push(std::span(audio.samples).subspan(cursor, count));
            if (!normalized.empty()) pipeline->append_audio(normalized);
        }
        auto tail = normalizer.flush();
        if (!tail.empty()) pipeline->append_audio(tail);
        pipeline->stop_capture();
        while (!pipeline->wait_until_completed(std::chrono::milliseconds(100))) {
            if (cancel_requested.load()) {
                pipeline->abort(false);
                throw_if_cancelled(cancel_requested);
            }
        }
        // Drop the pipeline before touching the staging directory as a whole: it owns the
        // session lease, whose lock file keeps an open handle inside `staging`. On Windows a
        // directory cannot be renamed while any file inside it is held open, so leaving the
        // pipeline alive until the end of this function makes the commit below fail with
        // ACCESS_DENIED and strands the transcript in `staging`.
        pipeline.reset();
        auto transcript = load_session_transcript(
            staging, manifest_digest_, config_.threads, speakers, "serve-file"
        );
        progress({
            .stage = FileStage::Merging,
            .processed_ms = total_ms,
            .total_ms = total_ms,
            .completed_segments = transcript.segments.size(),
            .total_segments = transcript.segments.size(),
        });
        write_transcript_atomic(transcript, staging);
        progress({
            .stage = FileStage::Writing,
            .processed_ms = total_ms,
            .total_ms = total_ms,
            .completed_segments = transcript.segments.size(),
            .total_segments = transcript.segments.size(),
        });
        throw_if_cancelled(cancel_requested);
        if (!begin_commit()) throw std::runtime_error("file transcription cancelled before commit");
        std::filesystem::create_directories(output.parent_path());
        std::filesystem::rename(staging, output);
        return {std::move(transcript), output, true};
    }

private:
    struct RealtimeState {
        RealtimeStartRequest request;
        StreamingAudioNormalizer normalizer;
        std::unique_ptr<NanoMeetingPipeline> pipeline;
        std::unique_ptr<CampPlus> campplus;
        RollingSpeakerWindow mono_speakers;
        RollingSpeakerWindow microphone_speakers;
        RollingSpeakerWindow system_speakers;
        std::map<std::string, std::string> speakers;
        std::string manifest_digest;
        int threads{};
        std::mutex mutex;
        std::atomic_bool completed{};
        std::atomic_bool final_cancel{};
        std::map<std::string, std::uint64_t> speaker_committed_through;

        RealtimeState(
            const RealtimeStartRequest& value,
            const AppConfig& config,
            std::string digest
        ) : request(value),
            normalizer(value.sample_rate, value.channels),
            mono_speakers({
                .window_samples = 16000ULL * 60ULL * 8ULL,
                .overlap_samples = 16000ULL * 60ULL,
                .threshold = config.speaker.threshold,
                .profile_centroids = 4,
            }),
            microphone_speakers({
                .window_samples = 16000ULL * 60ULL * 8ULL,
                .overlap_samples = 16000ULL * 60ULL,
                .threshold = config.speaker.threshold,
                .profile_centroids = 4,
            }),
            system_speakers({
                .window_samples = 16000ULL * 60ULL * 8ULL,
                .overlap_samples = 16000ULL * 60ULL,
                .threshold = config.speaker.threshold,
                .profile_centroids = 4,
            }),
            manifest_digest(std::move(digest)),
            threads(config.threads) {
            if (request.speaker) {
                campplus = std::make_unique<CampPlus>(
                    config.models_dir / "campplus" / "model.onnx"
                );
            }
        }

        RollingSpeakerWindow& window_for(const std::string& source) {
            if (source == "microphone") return microphone_speakers;
            if (source == "system") return system_speakers;
            return mono_speakers;
        }

        std::filesystem::path audio_path_for(const std::string& source) const {
            if (source == "microphone") return request.output_directory / "audio-microphone.pcm";
            if (source == "system") return request.output_directory / "audio-system.pcm";
            return request.output_directory / "audio.pcm";
        }

        static std::string speaker_prefix(const std::string& source) {
            if (source == "microphone") return "MIC-";
            if (source == "system") return "SYS-";
            return {};
        }
    };

    NanoSidecarClient::TransportFactory transport_factory() const {
        const auto model_root = config_.models_dir / "nano";
        return [sidecar_executable = sidecar_executable_, model_root] {
            return spawn_nano_sidecar_transport(sidecar_executable, model_root);
        };
    }

    std::shared_ptr<RealtimeState> require_realtime() const {
        std::lock_guard lock(realtime_mutex_);
        if (!realtime_ || realtime_->completed.load()) {
            throw std::logic_error("no realtime session is active");
        }
        return realtime_;
    }

    void emit(ServeEvent event) noexcept {
        std::function<void(ServeEvent)> sink;
        {
            std::lock_guard lock(sink_mutex_);
            sink = async_sink_;
        }
        if (sink) {
            try { sink(std::move(event)); } catch (...) {}
        }
    }

    void publish_speaker_update(
        const std::shared_ptr<RealtimeState>& state,
        const std::string& source,
        const SpeakerWindowUpdate& update
    ) {
        nlohmann::json assignments = nlohmann::json::object();
        NanoSpeakerWindowCommit commit{
            .window_id = source + ":" + update.window_id,
            .source = source,
            .committed_through_sample = update.committed_through_sample,
        };
        {
            std::lock_guard lock(state->mutex);
            for (const auto& assignment : update.assignments) {
                const auto speaker = RealtimeState::speaker_prefix(source) +
                    assignment.speaker;
                state->speakers[assignment.segment_id] = speaker;
                assignments[assignment.segment_id] = speaker;
                if (assignment.committed) {
                    commit.assignments[assignment.segment_id] = speaker;
                }
            }
        }
        emit({
            "speaker.update", state->request.session_id,
            {{"windowId", commit.window_id}, {"assignments", assignments}},
        });

        if (commit.assignments.empty() ||
            commit.committed_through_sample <=
                state->speaker_committed_through[source]) {
            return;
        }
        if (!state->pipeline->commit_speaker_window(commit)) return;
        state->speaker_committed_through[source] = commit.committed_through_sample;
        emit({
            "speaker.commit", state->request.session_id,
            {
                {"windowId", commit.window_id},
                {"committedThroughMs",
                 commit.committed_through_sample * 1000ULL / 16000ULL},
                {"assignments", commit.assignments},
            },
        });
    }

    void handle_nano_event(
        const std::shared_ptr<RealtimeState>& state,
        const NanoProtocolMessage& event
    ) noexcept {
        try {
            if (event.type == "segment.final") {
                const auto segment_id = event.fields.at("segmentId").get<std::string>();
                const auto source = event.fields.value("source", "mono");
                emit({
                    "final", state->request.session_id,
                    {
                        {"segmentId", segment_id},
                        {"sequence", event.fields.at("sequence")},
                        {"startMs", event.fields.at("startSample").get<std::uint64_t>() * 1000ULL / 16000ULL},
                        {"endMs", event.fields.at("endSample").get<std::uint64_t>() * 1000ULL / 16000ULL},
                        {"text", event.fields.at("text")},
                        {"speaker", ""},
                        {"speakerCommitted", false},
                        {"source", source},
                    },
                });
                if (state->campplus) {
                    const auto start = event.fields.at("decoderStartSample").get<std::uint64_t>();
                    const auto end = event.fields.at("decoderEndSample").get<std::uint64_t>();
                    auto pcm = read_pcm_range(state->audio_path_for(source), start, end);
                    auto embedding = speaker_embedding(
                        *state->campplus, pcm, state->request.session_id, segment_id
                    );
                    if (embedding) {
                        auto update = state->window_for(source).add({
                            segment_id,
                            event.fields.at("startSample").get<std::uint64_t>(),
                            event.fields.at("endSample").get<std::uint64_t>(),
                            std::move(*embedding),
                        });
                        publish_speaker_update(state, source, update);
                    }
                }
            } else if (event.type == "progress") {
                emit({"progress", state->request.session_id, event.fields});
            } else if (event.type == "drained") {
                if (state->campplus) {
                    if (state->request.conference) {
                        publish_speaker_update(
                            state, "microphone", state->microphone_speakers.flush()
                        );
                        publish_speaker_update(
                            state, "system", state->system_speakers.flush()
                        );
                    } else {
                        publish_speaker_update(
                            state, "mono", state->mono_speakers.flush()
                        );
                    }
                }
                if (state->request.conference) {
                    finalize_pcm16_wav(
                        state->request.output_directory / "audio-microphone.pcm",
                        state->request.output_directory / "recording-microphone.wav"
                    );
                    finalize_pcm16_wav(
                        state->request.output_directory / "audio-system.pcm",
                        state->request.output_directory / "recording-system.wav"
                    );
                } else {
                    finalize_pcm16_wav(
                        state->request.output_directory / "audio.pcm",
                        state->request.output_directory / "recording-microphone.wav"
                    );
                }
                std::map<std::string, std::string> draft_speakers;
                {
                    std::lock_guard lock(state->mutex);
                    draft_speakers = state->speakers;
                }
                const auto draft = load_session_transcript(
                    state->request.output_directory,
                    state->manifest_digest,
                    state->threads,
                    draft_speakers,
                    "serve-realtime-draft"
                );
                const auto draft_directory = state->request.output_directory / ".draft-report";
                std::error_code draft_error;
                std::filesystem::remove_all(draft_directory, draft_error);
                write_transcript_atomic(draft, draft_directory);
                const auto draft_path = state->request.output_directory / "draft-transcript.json";
                std::filesystem::remove(draft_path, draft_error);
                std::filesystem::rename(draft_directory / "transcript.json", draft_path);
                std::filesystem::remove_all(draft_directory, draft_error);
                emit({
                    "realtime.finalizing",
                    state->request.session_id,
                    {
                        {"conference", state->request.conference},
                        {"recordingMicrophone", path_to_utf8(
                            state->request.output_directory / "recording-microphone.wav"
                        )},
                        {"recordingSystem", state->request.conference
                            ? nlohmann::json(path_to_utf8(
                                state->request.output_directory / "recording-system.wav"
                              ))
                            : nlohmann::json(nullptr)},
                    },
                });

                const auto run_track = [&](
                    std::string source,
                    const std::filesystem::path& recording,
                    const std::filesystem::path& output,
                    std::uint64_t track_index,
                    std::uint64_t track_count,
                    std::uint64_t completed_offset,
                    bool final_track
                ) {
                    std::error_code ignored;
                    std::filesystem::remove_all(output, ignored);
                    return transcribe_file(
                        {
                            state->request.session_id + ":final:" + source,
                            recording,
                            output,
                            std::nullopt,
                            state->request.speaker,
                        },
                        state->final_cancel,
                        [&, source, track_index, track_count, completed_offset, final_track](
                            const FileProgress& value
                        ) {
                            auto processed = value.processed_ms;
                            auto total = value.total_ms;
                            if (total && track_count > 1) {
                                processed = (track_index * *total + processed) / track_count;
                            }
                            const auto total_segments = final_track && value.total_segments
                                ? std::optional<std::uint64_t>{
                                    completed_offset + *value.total_segments
                                  }
                                : std::nullopt;
                            emit({
                                "progress",
                                state->request.session_id,
                                {
                                    {"stage", file_stage_name(value.stage)},
                                    {"source", source},
                                    {"processedMs", processed},
                                    {"totalMs", total},
                                    {"completedSegments", completed_offset + value.completed_segments},
                                    {"totalSegments", total_segments},
                                    {"authoritative", true},
                                },
                            });
                        },
                        [](const FilePreviewSegment&) {},
                        [&] { return !state->final_cancel.load(); }
                    );
                };

                Transcript transcript;
                if (state->request.conference) {
                    auto microphone = run_track(
                        "microphone",
                        state->request.output_directory / "recording-microphone.wav",
                        state->request.output_directory / "final-microphone",
                        0,
                        2,
                        0,
                        false
                    ).transcript;
                    const auto microphone_segments = microphone.segments.size();
                    auto system = run_track(
                        "system",
                        state->request.output_directory / "recording-system.wav",
                        state->request.output_directory / "final-system",
                        1,
                        2,
                        microphone_segments,
                        true
                    ).transcript;
                    transcript = merge_conference_transcripts(
                        std::move(microphone), std::move(system)
                    );
                } else {
                    transcript = run_track(
                        "microphone",
                        state->request.output_directory / "recording-microphone.wav",
                        state->request.output_directory / "final-microphone",
                        0,
                        1,
                        0,
                        true
                    ).transcript;
                    transcript.command = "serve-realtime-final";
                }
                write_transcript_atomic(transcript, state->request.output_directory);
                emit({
                    "realtime.completed", state->request.session_id,
                    {
                        {"complete", true},
                        {"outputDirectory", path_to_utf8(state->request.output_directory)},
                        {"segments", transcript.segments.size()},
                        {"audioMs", transcript.audio_ms},
                        {"authoritative", true},
                        {"recordingMicrophone", path_to_utf8(
                            state->request.output_directory / "recording-microphone.wav"
                        )},
                        {"recordingSystem", state->request.conference
                            ? nlohmann::json(path_to_utf8(
                                state->request.output_directory / "recording-system.wav"
                              ))
                            : nlohmann::json(nullptr)},
                    },
                });
                state->completed.store(true);
            } else if (event.type == "error") {
                emit({"realtime.failed", state->request.session_id, event.fields});
                state->completed.store(true);
            }
        } catch (const std::exception& error) {
            if (state->final_cancel.load()) {
                emit({
                    "realtime.finalization-cancelled",
                    state->request.session_id,
                    {"complete", false},
                });
                state->completed.store(true);
                return;
            }
            emit({
                "realtime.failed", state->request.session_id,
                {{"code", "postprocess_error"}, {"message", error.what()}},
            });
            state->completed.store(true);
        }
    }

    AppConfig config_;
    std::string manifest_digest_;
    std::filesystem::path sidecar_executable_;
    mutable std::mutex realtime_mutex_;
    std::shared_ptr<RealtimeState> realtime_;
    std::mutex sink_mutex_;
    std::function<void(ServeEvent)> async_sink_;
};

}  // namespace

Transcript merge_conference_transcripts(Transcript microphone, Transcript system) {
    for (auto& segment : microphone.segments) {
        segment.speaker = "MIC-" + (segment.speaker.empty() ? std::string{"SPK0"} : segment.speaker);
    }
    for (auto& segment : system.segments) {
        segment.speaker = "SYS-" + (segment.speaker.empty() ? std::string{"SPK0"} : segment.speaker);
    }

    Transcript merged;
    merged.audio_ms = std::max(microphone.audio_ms, system.audio_ms);
    merged.decode_ms = microphone.decode_ms + system.decode_ms;
    merged.inference_ms = microphone.inference_ms + system.inference_ms;
    merged.model_manifest_digest = !microphone.model_manifest_digest.empty()
        ? microphone.model_manifest_digest
        : system.model_manifest_digest;
    merged.command = "serve-realtime-final-conference";
    merged.thread_count = std::max(microphone.thread_count, system.thread_count);
    merged.complete = microphone.complete && system.complete;
    merged.warnings = std::move(microphone.warnings);
    merged.warnings.insert(
        merged.warnings.end(), system.warnings.begin(), system.warnings.end()
    );
    merged.segments = std::move(microphone.segments);
    merged.segments.insert(
        merged.segments.end(),
        std::make_move_iterator(system.segments.begin()),
        std::make_move_iterator(system.segments.end())
    );
    std::stable_sort(merged.segments.begin(), merged.segments.end(), [](const auto& left, const auto& right) {
        if (left.start_ms != right.start_ms) return left.start_ms < right.start_ms;
        const auto left_microphone = left.speaker.starts_with("MIC-");
        const auto right_microphone = right.speaker.starts_with("MIC-");
        if (left_microphone != right_microphone) return left_microphone;
        return left.end_ms < right.end_ms;
    });
    return merged;
}

std::unique_ptr<IServeBackend> make_native_serve_backend(
    const AppConfig& config,
    const ModelManifest& manifest,
    const std::filesystem::path& sidecar_executable
) {
    return std::make_unique<NativeServeBackend>(config, manifest, sidecar_executable);
}

}  // namespace portable
