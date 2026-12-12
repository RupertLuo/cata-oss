#include "funasr_portable/cloud_capture.hpp"
#include "funasr_portable/live_m4a_writer.hpp"
#include "funasr_portable/session_lease.hpp"
#include "../atomic_file.hpp"

#include <fstream>
#include <iostream>

namespace portable {
namespace {

constexpr auto marker_name = "capture-engine.json";

void write_marker(const std::filesystem::path& directory) {
    const auto temporary = directory / "capture-engine.json.tmp";
    {
        std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
        output << R"({"schemaVersion":1,"engine":"cloud","sampleRate":16000})";
        output.close();
        if (!output) throw std::runtime_error("capture_engine_write_failed");
    }
    detail::flush_file(temporary, "capture_engine_open_failed", "capture_engine_flush_failed");
    detail::replace_file(temporary, directory / marker_name, "capture_engine_commit_failed");
    detail::flush_directory(directory, "capture_directory_open_failed", "capture_directory_flush_failed");
}

class CloudCaptureBackend final : public IServeBackend {
public:
    ~CloudCaptureBackend() override {
        sink_ = {};
        preserve_realtime();
    }

    void set_async_event_sink(std::function<void(ServeEvent)> sink) override {
        sink_ = std::move(sink);
    }

    void begin_realtime(const RealtimeStartRequest& request) override {
        validate_request(request);
        if (!std::filesystem::create_directory(request.output_directory)) {
            throw std::runtime_error("capture_directory_already_exists");
        }
        auto store = NanoSessionStore::create(
            request.output_directory, request.session_id,
            request.conference ? NanoSessionSource::online : NanoSessionSource::offline
        );
        auto lease = SessionLease::try_acquire(request.output_directory);
        if (!lease) throw std::runtime_error("live_session_in_use");
        write_marker(request.output_directory);
        store_ = std::make_unique<NanoSessionStore>(std::move(store));
        lease_ = std::move(lease);
        request_ = request;
        active_ = true;
        try {
            m4a_ = LiveM4aWriter::create(
                request.output_directory, request.session_id, store_->snapshot().source
            );
        } catch (const std::exception&) {
            // Canonical PCM is sufficient to rebuild the playback file at seal time.
            std::cerr << "warning: capture M4A unavailable; PCM preserved\n";
        }
    }

    void continue_realtime(const RealtimeStartRequest& request) override {
        validate_request(request);
        auto lease = SessionLease::try_acquire(request.output_directory);
        if (!lease) throw std::runtime_error("live_session_in_use");
        if (!is_cloud_capture_session(request.output_directory)) {
            throw std::runtime_error("capture_engine_mismatch");
        }
        const auto inspection = NanoSessionStore::inspect(request.output_directory);
        if (!inspection.recoverable) throw std::runtime_error(inspection.error_code);
        const auto& snapshot = inspection.snapshot;
        if (snapshot.session_id != request.session_id ||
            snapshot.source != (request.conference ? NanoSessionSource::online : NanoSessionSource::offline)) {
            throw std::runtime_error("live_session_identity_mismatch");
        }
        if (snapshot.state != NanoSessionState::capturing &&
            snapshot.state != NanoSessionState::capture_stopped) {
            throw std::runtime_error("live_session_not_resumable");
        }
        auto store = NanoSessionStore::open(request.output_directory);
        store.transition_to(NanoSessionState::capturing);
        store_ = std::make_unique<NanoSessionStore>(std::move(store));
        lease_ = std::move(lease);
        request_ = request;
        active_ = true;
        // An existing compressed prefix is rebuilt from all PCM during publication.
        m4a_.reset();
    }

    std::vector<StreamEvent> push_realtime(std::span<const std::int16_t> pcm) override {
        require_active(false);
        const auto start = store_->snapshot().captured_end_sample;
        const auto end = store_->append_pcm(pcm);
        append_m4a([&] { m4a_->append_mono(pcm); });
        notify_audio(start, end);
        return {};
    }

    std::vector<StreamEvent> push_realtime_channels(
        std::span<const std::int16_t> microphone,
        std::span<const std::int16_t> system
    ) override {
        require_active(true);
        const auto start = store_->snapshot().captured_end_sample;
        const auto end = store_->append_conference_pcm(microphone, system);
        append_m4a([&] { m4a_->append_conference(microphone, system); });
        notify_audio(start, end);
        return {};
    }

    std::vector<StreamEvent> end_realtime() override {
        if (!active_) throw std::runtime_error("capture_not_active");
        stop();
        emit("capture.closed", {{"endSample", store_->snapshot().captured_end_sample}});
        return {};
    }

    void preserve_realtime() noexcept override {
        if (!active_) return;
        try {
            stop();
            emit("capture.interrupted", {{"preserved", true}});
        } catch (...) {
            // Never remove canonical PCM on teardown; inspect/open repairs its cursor.
        }
    }

    void abort_realtime() noexcept override { preserve_realtime(); }

    FileJobResult transcribe_file(
        const FileStartRequest&, const std::atomic_bool&, const FileProgressSink&,
        const FilePreviewSink&, const std::function<bool()>&
    ) override {
        throw std::logic_error("cloud ASR is owned by the host, not the capture process");
    }

private:
    void validate_request(const RealtimeStartRequest& request) {
        if (active_) throw std::runtime_error("capture_already_active");
        if (request.sample_rate != 16000 || request.channels != 1 || request.session_id.empty()) {
            throw std::invalid_argument("capture_requires_mono_16khz");
        }
    }

    void require_active(bool conference) {
        if (!active_ || request_.conference != conference) {
            throw std::runtime_error("capture_source_mismatch");
        }
    }

    template <typename F> void append_m4a(F operation) {
        if (!m4a_) return;
        try { operation(); }
        catch (...) {
            m4a_->abandon();
            m4a_.reset();
            std::cerr << "warning: capture M4A failed; PCM preserved\n";
        }
    }

    void stop() {
        append_m4a([&] { m4a_->finish(store_->snapshot().captured_end_sample); });
        m4a_.reset();
        store_->transition_to(NanoSessionState::capture_stopped);
        active_ = false;
        lease_.reset();
    }

    void notify_audio(std::uint64_t start, std::uint64_t end) {
        if (start == end) return;
        emit("capture.audio", {{"startSample", start}, {"endSample", end},
            {"conference", request_.conference}});
    }

    void emit(std::string type, nlohmann::json payload) {
        if (sink_) sink_({std::move(type), request_.session_id, std::move(payload)});
    }

    RealtimeStartRequest request_;
    std::unique_ptr<NanoSessionStore> store_;
    std::optional<SessionLease> lease_;
    std::unique_ptr<LiveM4aWriter> m4a_;
    std::function<void(ServeEvent)> sink_;
    bool active_{};
};

}  // namespace

bool is_cloud_capture_session(const std::filesystem::path& directory) {
    const auto path = directory / marker_name;
    if (!std::filesystem::is_regular_file(path) || std::filesystem::is_symlink(path) ||
        std::filesystem::file_size(path) > 1024) return false;
    std::ifstream input(path);
    const auto marker = nlohmann::json::parse(input, nullptr, false);
    return marker.is_object() && marker.value("schemaVersion", 0) == 1 &&
        marker.value("engine", std::string{}) == "cloud" && marker.value("sampleRate", 0) == 16000;
}

std::unique_ptr<IServeBackend> make_cloud_capture_backend() {
    return std::make_unique<CloudCaptureBackend>();
}

}  // namespace portable
