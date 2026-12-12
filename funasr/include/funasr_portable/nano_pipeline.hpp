#pragma once

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <functional>
#include <memory>
#include <optional>
#include <span>
#include <stdexcept>
#include <string>

#include "funasr_portable/nano_protocol.hpp"
#include "funasr_portable/nano_session.hpp"

namespace portable {

class NanoFatalTransportError : public std::runtime_error {
public:
    using std::runtime_error::runtime_error;
};

enum class NanoResumeMode {
    capture,
    finalize,
};

struct NanoLiveRecoveryResult {
    NanoSessionSnapshot snapshot;
    std::size_t stable_segment_count{};
};

class INanoSidecarTransport {
public:
    virtual ~INanoSidecarTransport() = default;
    virtual void send_line(const std::string& line) = 0;
    virtual std::optional<std::string> receive_line(std::chrono::milliseconds timeout) = 0;
    virtual void terminate() noexcept = 0;
};

std::unique_ptr<INanoSidecarTransport> spawn_nano_sidecar_transport(
    const std::filesystem::path& executable,
    const std::filesystem::path& model_root
);

class NanoSidecarClient {
public:
    using TransportFactory = std::function<std::unique_ptr<INanoSidecarTransport>()>;
    using EventSink = std::function<void(NanoProtocolMessage)>;

    NanoSidecarClient(
        TransportFactory factory,
        std::filesystem::path session_directory,
        std::string session_id,
        EventSink sink
    );
    ~NanoSidecarClient();
    NanoSidecarClient(const NanoSidecarClient&) = delete;
    NanoSidecarClient& operator=(const NanoSidecarClient&) = delete;

    void start(std::uint64_t durable_end_sample);
    void notify_audio_appended(std::uint64_t durable_end_sample);
    void stop(std::uint64_t durable_end_sample);
    void abort();
    bool wait_until_drained(std::chrono::milliseconds timeout);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

class NanoMeetingPipeline {
public:
    static std::unique_ptr<NanoMeetingPipeline> create(
        const std::filesystem::path& session_directory,
        std::string session_id,
        NanoSessionSource source,
        NanoSidecarClient::TransportFactory transport_factory,
        NanoSidecarClient::EventSink observer = {}
    );
    static std::unique_ptr<NanoMeetingPipeline> resume(
        const std::filesystem::path& session_directory,
        NanoSidecarClient::TransportFactory transport_factory,
        NanoSidecarClient::EventSink observer = {},
        NanoResumeMode mode = NanoResumeMode::capture
    );
    static std::unique_ptr<NanoMeetingPipeline> continue_capture(
        const std::filesystem::path& session_directory,
        NanoSidecarClient::TransportFactory transport_factory,
        NanoSidecarClient::EventSink observer = {}
    );
    ~NanoMeetingPipeline();
    NanoMeetingPipeline(const NanoMeetingPipeline&) = delete;
    NanoMeetingPipeline& operator=(const NanoMeetingPipeline&) = delete;

    std::uint64_t append_audio(std::span<const std::int16_t> samples);
    std::uint64_t append_conference_audio(
        std::span<const std::int16_t> microphone,
        std::span<const std::int16_t> system
    );
    bool commit_speaker_window(const NanoSpeakerWindowCommit& commit);
    void interrupt_capture();
    void stop_capture();
    void abort(bool discard_artifacts = false);
    bool wait_until_completed(std::chrono::milliseconds timeout);
    NanoSessionSnapshot snapshot() const;

private:
    struct Impl;
    explicit NanoMeetingPipeline(std::unique_ptr<Impl> impl);
    std::unique_ptr<Impl> impl_;
};

NanoLiveRecoveryResult recover_live_session(
    const std::filesystem::path& session_directory,
    NanoSidecarClient::TransportFactory transport_factory,
    std::chrono::milliseconds timeout,
    NanoSidecarClient::EventSink observer = {}
);

}  // namespace portable
