#pragma once

#include <atomic>
#include <chrono>
#include <cstdint>
#include <functional>
#include <iosfwd>
#include <memory>
#include <optional>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#include "funasr_portable/serve_protocol.hpp"
#include "funasr_portable/streaming.hpp"
#include "funasr_portable/types.hpp"

namespace portable {

struct FileJobResult {
    Transcript transcript;
    std::filesystem::path output_directory;
    bool committed{};
};

enum class FileStage {
    Validating,
    Decoding,
    Segmenting,
    Transcribing,
    Diarizing,
    Merging,
    Writing,
};

inline std::string_view file_stage_name(FileStage stage) {
    switch (stage) {
        case FileStage::Validating: return "validating";
        case FileStage::Decoding: return "decoding";
        case FileStage::Segmenting: return "segmenting";
        case FileStage::Transcribing: return "transcribing";
        case FileStage::Diarizing: return "diarizing";
        case FileStage::Merging: return "merging";
        case FileStage::Writing: return "writing";
    }
    throw std::logic_error("unknown file transcription stage");
}

struct FileProgress {
    FileStage stage{FileStage::Validating};
    std::uint64_t processed_ms{};
    std::optional<std::uint64_t> total_ms;
    std::uint64_t completed_segments{};
    std::optional<std::uint64_t> total_segments;
};

struct FilePreviewSegment {
    std::string segment_id;
    std::uint64_t start_ms{};
    std::uint64_t end_ms{};
    std::string text;
    std::string speaker;
    std::string source;
};

using FileProgressSink = std::function<void(const FileProgress&)>;
using FilePreviewSink = std::function<void(const FilePreviewSegment&)>;

Transcript merge_conference_transcripts(Transcript microphone, Transcript system);

class IServeBackend {
public:
    virtual ~IServeBackend() = default;

    virtual void begin_realtime(const RealtimeStartRequest& request) = 0;
    virtual void continue_realtime(const RealtimeStartRequest& request) {
        (void)request;
        throw std::logic_error("live capture continuation is not supported by this backend");
    }
    virtual std::vector<StreamEvent> push_realtime(
        std::span<const std::int16_t> pcm
    ) = 0;
    virtual std::vector<StreamEvent> push_realtime_channels(
        std::span<const std::int16_t> microphone,
        std::span<const std::int16_t> system
    ) {
        (void)microphone;
        (void)system;
        throw std::logic_error("conference audio is not supported by this backend");
    }
    virtual std::vector<StreamEvent> end_realtime() = 0;
    virtual void preserve_realtime() noexcept = 0;
    virtual void abort_realtime() noexcept = 0;
    virtual bool realtime_finalizes_async() const noexcept { return false; }
    virtual void set_async_event_sink(std::function<void(ServeEvent)> sink) {
        (void)sink;
    }
    virtual FileJobResult transcribe_file(
        const FileStartRequest& request,
        const std::atomic_bool& cancel_requested,
        const FileProgressSink& progress,
        const FilePreviewSink& preview,
        const std::function<bool()>& begin_commit
    ) = 0;
};

class IServeEventSink {
public:
    virtual ~IServeEventSink() = default;
    virtual void emit(ServeEvent event) = 0;
};

class ServeService {
public:
    ServeService(IServeBackend& backend, IServeEventSink& sink);
    ~ServeService();

    ServeService(const ServeService&) = delete;
    ServeService& operator=(const ServeService&) = delete;

    void submit(ServeRequest request);
    void shutdown() noexcept;
    bool wait_idle(std::chrono::milliseconds timeout);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

std::unique_ptr<IServeBackend> make_native_serve_backend(
    const AppConfig& config,
    const ModelManifest& manifest,
    const std::filesystem::path& sidecar_executable
);

int run_stdio_server(
    IServeBackend& backend,
    std::istream& input,
    std::ostream& output
);

int run_stdio_server(
    const AppConfig& config,
    const ModelManifest& manifest,
    const std::filesystem::path& sidecar_executable,
    std::istream& input,
    std::ostream& output
);

}  // namespace portable
