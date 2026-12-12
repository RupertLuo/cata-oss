#pragma once

#include <atomic>
#include <chrono>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "funasr_portable/streaming.hpp"
#include "funasr_portable/types.hpp"
#include "funasr_portable/echo_canceller.hpp"
#include "funasr_portable/aec_diagnostics.hpp"

namespace portable {

struct CaptureDevice {
    std::string id;
    std::string name;
    bool is_default{};
};

enum class CaptureReadState { Data, Timeout, Finished };

struct CapturePacket {
    std::vector<std::int16_t> samples;
    std::optional<std::int64_t> first_sample_time_ns;
    int sample_rate{16000};
    bool native_timestamp{};
};

struct ConferenceAudioFrame {
    std::vector<std::int16_t> microphone;
    std::vector<std::int16_t> system;
    std::vector<std::int16_t> legacy_mixed;
};

// ConferenceCapture pulls up to two seconds of normalized audio per source
// while waiting for the peer's first packet. A packet that would cross this
// horizon is kept whole in one bounded staging slot; accepted samples are
// never split, discarded, or rewritten.
inline constexpr std::size_t conference_pre_origin_horizon_samples = 32'000;

struct ConferenceSourceSynchronizationStats {
    bool native_timestamp{};
    std::int64_t initial_offset_samples{};
    std::int64_t gap_samples{};
    std::int64_t overlap_samples{};
    std::int64_t correction_samples{};
    std::int64_t timeline_error_samples{};
    double estimated_drift_ppm{};
    std::size_t buffered_segments{};
    std::int64_t queued_samples{};
    std::size_t pre_origin_queued_samples{};
    std::size_t pre_origin_staged_samples{};
};

struct ConferenceSynchronizationStats {
    ConferenceSourceSynchronizationStats microphone;
    ConferenceSourceSynchronizationStats system;
    std::size_t pre_origin_horizon_samples{
        conference_pre_origin_horizon_samples
    };
    bool initialized{};
    bool drained{};
};

class ConferenceTimelineSynchronizer;

std::size_t realtime_backend_batch_samples(int sample_rate);

class RealtimeAudioBatcher {
public:
    explicit RealtimeAudioBatcher(std::size_t target_samples);
    std::vector<std::vector<std::int16_t>> push(std::span<const std::int16_t> samples);
    std::optional<std::vector<std::int16_t>> flush();

private:
    std::size_t target_samples_{};
    std::vector<std::int16_t> pending_;
};

class ConferenceAudioBatcher {
public:
    explicit ConferenceAudioBatcher(std::size_t target_samples);
    std::optional<ConferenceAudioFrame> push(const ConferenceAudioFrame& frame);
    std::optional<ConferenceAudioFrame> flush();

private:
    std::size_t target_samples_{};
    ConferenceAudioFrame pending_;
};

class IAudioCapture {
public:
    virtual ~IAudioCapture() = default;
    virtual void start() = 0;
    virtual CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds timeout
    ) = 0;
    virtual CaptureReadState read_packet(
        CapturePacket& packet,
        std::chrono::milliseconds timeout
    );
    virtual bool provides_native_timestamps() const noexcept;
    virtual void stop() noexcept = 0;
    virtual void abort() noexcept { stop(); }
    virtual std::string error() const = 0;
    virtual std::uint64_t dropped_frames() const noexcept = 0;
};

void initialize_listen_capture(
    IAudioCapture& capture,
    const std::function<void()>& initialize_backend,
    const std::function<void()>& report_ready
);

enum class WasapiCaptureMode { microphone, system_loopback };

class WasapiCapture final : public IAudioCapture {
public:
    explicit WasapiCapture(
        std::string device_id = "default",
        WasapiCaptureMode mode = WasapiCaptureMode::microphone
    );
    ~WasapiCapture() override;

    WasapiCapture(const WasapiCapture&) = delete;
    WasapiCapture& operator=(const WasapiCapture&) = delete;

    void start() override;
    CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds timeout
    ) override;
    CaptureReadState read_packet(
        CapturePacket& packet,
        std::chrono::milliseconds timeout
    ) override;
    bool provides_native_timestamps() const noexcept override;
    void stop() noexcept override;
    void abort() noexcept override;
    std::string error() const override;
    std::uint64_t dropped_frames() const noexcept override;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

#ifdef __APPLE__
class CoreAudioCapture final : public IAudioCapture {
public:
    explicit CoreAudioCapture(std::string device_id = "default");
    ~CoreAudioCapture() override;

    CoreAudioCapture(const CoreAudioCapture&) = delete;
    CoreAudioCapture& operator=(const CoreAudioCapture&) = delete;

    void start() override;
    CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds timeout
    ) override;
    CaptureReadState read_packet(
        CapturePacket& packet,
        std::chrono::milliseconds timeout
    ) override;
    bool provides_native_timestamps() const noexcept override;
    void stop() noexcept override;
    std::string error() const override;
    std::uint64_t dropped_frames() const noexcept override;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

class SckitCapture final : public IAudioCapture {
public:
    explicit SckitCapture(std::string device_id = "default");
    ~SckitCapture() override;

    SckitCapture(const SckitCapture&) = delete;
    SckitCapture& operator=(const SckitCapture&) = delete;

    void start() override;
    CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds timeout
    ) override;
    CaptureReadState read_packet(
        CapturePacket& packet,
        std::chrono::milliseconds timeout
    ) override;
    bool provides_native_timestamps() const noexcept override;
    void stop() noexcept override;
    std::string error() const override;
    std::uint64_t dropped_frames() const noexcept override;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

#endif

class ConferenceCapture final : public IAudioCapture {
public:
    ConferenceCapture(
        std::unique_ptr<IAudioCapture> mic,
        std::unique_ptr<IAudioCapture> system
    );
    ConferenceCapture(
        std::unique_ptr<IAudioCapture> mic,
        std::unique_ptr<IAudioCapture> system,
        std::unique_ptr<IEchoCanceller> echo_canceller,
        std::unique_ptr<IAecDiagnosticSink> diagnostics = nullptr
    );
    ~ConferenceCapture() override;

    ConferenceCapture(const ConferenceCapture&) = delete;
    ConferenceCapture& operator=(const ConferenceCapture&) = delete;

    void start() override;
    CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds timeout
    ) override;
    CaptureReadState read_channels(
        ConferenceAudioFrame& frame,
        std::chrono::milliseconds timeout
    );
    void stop() noexcept override;
    std::string error() const override;
    std::uint64_t dropped_frames() const noexcept override;
    EchoCancellerStats aec_stats() const noexcept;
    ConferenceSynchronizationStats synchronization_stats() const;

private:
    void finish_diagnostics();
    void stop_backends_locked(bool abort) noexcept;
    ConferenceSynchronizationStats synchronization_stats_locked() const;

    std::unique_ptr<IAudioCapture> mic_;
    std::unique_ptr<IAudioCapture> system_;
    std::unique_ptr<IEchoCanceller> echo_canceller_;
    std::unique_ptr<IAecDiagnosticSink> diagnostics_;
    std::unique_ptr<ConferenceTimelineSynchronizer> synchronizer_;
    bool mic_finished_{false};
    bool system_finished_{false};
    bool backends_started_{false};
    bool failed_{false};
    std::atomic_bool diagnostics_finished_{false};
    mutable std::recursive_mutex capture_mutex_;
    bool diagnostic_callback_active_{};
    std::size_t mic_timeout_padding_{};
    std::size_t system_timeout_padding_{};
    std::size_t mic_samples_read_{};
    std::size_t system_samples_read_{};
    bool mic_has_packet_{};
    bool system_has_packet_{};
    std::optional<CapturePacket> mic_pre_origin_staged_packet_;
    std::optional<CapturePacket> system_pre_origin_staged_packet_;
    bool mic_native_timeline_{};
    bool system_native_timeline_{};
    std::size_t output_samples_{};
    int near_end_attack_blocks_{};
    int near_end_hold_blocks_{};
    std::string capture_error_;
};

struct ListenResult {
    bool complete{true};
    std::string error;
    std::uint64_t dropped_frames{};
    std::int64_t audio_ms{};
    std::int64_t inference_ms{};
    std::vector<std::int16_t> audio;
    std::vector<StreamEvent> events;
};

using StreamEventCallback = std::function<void(const StreamEvent&)>;
using RealtimeSpeakerCallback = std::function<std::string(
    std::span<const std::int16_t>,
    const StreamEvent&
)>;

std::vector<CaptureDevice> enumerate_capture_devices();

ListenResult run_listen(
    IAudioCapture& capture,
    IStreamingAsr& engine,
    StreamEventCallback on_event,
    std::atomic_bool& stop_requested,
    RealtimeSpeakerCallback speaker_for_final = {}
);

Transcript listen_transcript(const ListenResult& result);
std::string serialize_listen_ready_json();
std::string serialize_listen_event_json(const StreamEvent& event);
bool apply_listen_control_json(
    std::string_view line,
    std::atomic_bool& stop_requested,
    std::atomic_bool& paused
);
bool apply_listen_control_json(
    std::string_view line,
    std::atomic_bool& stop_requested,
    std::atomic_bool& paused,
    std::atomic_bool& interrupted
);
bool is_listen_final_event_type(std::string_view type) noexcept;

}  // namespace portable
