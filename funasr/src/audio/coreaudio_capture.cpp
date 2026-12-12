#ifdef __APPLE__

#include "funasr_portable/capture.hpp"
#include "funasr_portable/apple_capture_clock.hpp"
#include "funasr_portable/capture_normalizer.hpp"

#include <AudioToolbox/AudioToolbox.h>
#include <CoreAudio/CoreAudio.h>
#include <AudioUnit/AudioUnit.h>

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cmath>
#include <cstring>
#include <limits>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace portable {
namespace {

constexpr int target_sample_rate = 16000;
constexpr int target_channels = 1;
constexpr std::size_t ring_buffer_capacity = target_sample_rate * 4;
constexpr std::int64_t timestamp_discontinuity_tolerance_ns = 1'000'000;

bool timestamps_discontinuous(
    std::int64_t expected_ns,
    std::int64_t observed_ns
) noexcept {
    const auto difference = observed_ns >= expected_ns
        ? observed_ns - expected_ns
        : expected_ns - observed_ns;
    return difference > timestamp_discontinuity_tolerance_ns;
}

void check_osstatus(OSStatus status, const char* operation) {
    if (status != noErr) {
        throw std::runtime_error(
            std::string(operation) + " failed (OSStatus " + std::to_string(status) + ")"
        );
    }
}

AudioDeviceID default_input_device() {
    AudioDeviceID device_id = 0;
    UInt32 size = sizeof(device_id);
    AudioObjectPropertyAddress addr{
        kAudioHardwarePropertyDefaultInputDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    check_osstatus(
        AudioObjectGetPropertyData(
            kAudioObjectSystemObject, &addr, 0, nullptr, &size, &device_id
        ),
        "AudioObjectGetPropertyData(default input device)"
    );
    return device_id;
}

int device_sample_rate(AudioDeviceID device_id) {
    Float64 rate{};
    UInt32 size = sizeof(rate);
    AudioObjectPropertyAddress address{
        kAudioDevicePropertyNominalSampleRate,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    check_osstatus(
        AudioObjectGetPropertyData(device_id, &address, 0, nullptr, &size, &rate),
        "AudioObjectGetPropertyData(nominal sample rate)"
    );
    if (!std::isfinite(rate) || rate < 8000.0 || rate > 192000.0 ||
        std::floor(rate) != rate) {
        throw std::runtime_error(
            "unsupported CoreAudio input sample rate: " + std::to_string(rate)
        );
    }
    return static_cast<int>(rate);
}

std::string device_name(AudioDeviceID device_id) {
    AudioObjectPropertyAddress addr{
        kAudioObjectPropertyName,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    CFStringRef name_ref = nullptr;
    UInt32 size = sizeof(name_ref);
    OSStatus status = AudioObjectGetPropertyData(
        device_id, &addr, 0, nullptr, &size, &name_ref
    );
    if (status != noErr || name_ref == nullptr) return "Unknown";
    char buffer[256]{};
    CFStringGetCString(name_ref, buffer, sizeof(buffer), kCFStringEncodingUTF8);
    CFRelease(name_ref);
    return buffer;
}

AudioDeviceID find_device_by_id(const std::string& id) {
    if (id == "default") return default_input_device();

    AudioObjectPropertyAddress addr{
        kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    check_osstatus(
        AudioObjectGetPropertyDataSize(
            kAudioObjectSystemObject, &addr, 0, nullptr, &size
        ),
        "AudioObjectGetPropertyDataSize(devices)"
    );

    UInt32 count = size / static_cast<UInt32>(sizeof(AudioDeviceID));
    std::vector<AudioDeviceID> devices(count);
    check_osstatus(
        AudioObjectGetPropertyData(
            kAudioObjectSystemObject, &addr, 0, nullptr, &size, devices.data()
        ),
        "AudioObjectGetPropertyData(devices)"
    );

    for (auto dev : devices) {
        if (std::to_string(dev) == id) return dev;
        if (device_name(dev) == id) return dev;
    }
    throw std::runtime_error("capture device not found: " + id);
}

}  // namespace

struct CoreAudioCapture::Impl {
    enum class TerminalReason : std::uint8_t {
        none,
        timestamp_unavailable,
        timestamp_invalid,
        render_failed,
        normalization_failed,
    };

    std::string device_id;
    AudioUnit audio_unit{};
    AudioDeviceID input_device{};
    int native_sample_rate{};
    std::unique_ptr<NativeCaptureNormalizer> normalizer;
    AppleCaptureClock output_clock;
    AppleCaptureClock input_clock;
    std::uint64_t input_frames{};
    bool started{false};
    bool audio_unit_initialized{false};

    AppleCapturePacketQueue packet_queue{ring_buffer_capacity};
    mutable std::mutex buffer_mutex;
    std::condition_variable buffer_cv;
    std::atomic<std::uint64_t> dropped{0};
    std::string error_message;
    std::atomic_bool stop_requested{false};
    std::atomic<TerminalReason> terminal_reason{TerminalReason::none};
    std::atomic<OSStatus> terminal_status{noErr};
    std::mutex terminal_mutex;
    std::condition_variable terminal_cv;
    std::thread terminal_worker;
    bool terminal_worker_shutdown{};

    void append_packet(std::vector<std::int16_t> samples) {
        if (samples.empty()) return;
        const auto timestamp = output_clock.timestamp_next_output(samples.size());
        if (!timestamp) {
            throw std::runtime_error("CoreAudio output timestamp overflow");
        }
        const auto result = packet_queue.enqueue_native(std::move(samples), *timestamp);
        dropped.fetch_add(
            static_cast<std::uint64_t>(result.dropped_samples),
            std::memory_order_relaxed
        );
        if (!result.accepted && !stop_requested.load(std::memory_order_relaxed)) {
            throw std::runtime_error("CoreAudio packet queue is already finished");
        }
    }

    void finish_with_tail(
        std::vector<std::int16_t> tail,
        std::string message = {}
    ) noexcept {
        stop_requested.store(true, std::memory_order_relaxed);
        {
            std::lock_guard lock(buffer_mutex);
            if (!message.empty() && error_message.empty()) {
                error_message = std::move(message);
            }
            try {
                const auto result = finish_apple_capture_queue(
                    packet_queue, output_clock, std::move(tail)
                );
                dropped.fetch_add(
                    static_cast<std::uint64_t>(result.dropped_samples),
                    std::memory_order_relaxed
                );
                if (!result.accepted && error_message.empty()) {
                    error_message = "CoreAudio terminal tail timestamp is invalid";
                }
            } catch (const std::exception& error) {
                packet_queue.publish_finished();
                if (error_message.empty()) {
                    error_message = std::string(
                        "CoreAudio terminal tail enqueue failed: "
                    ) + error.what();
                }
            }
        }
        buffer_cv.notify_all();
    }

    void flush_and_publish_terminal(std::string message = {}) noexcept {
        std::vector<std::int16_t> tail;
        if (normalizer) {
            try {
                tail = normalizer->flush();
            } catch (const std::exception& error) {
                if (message.empty()) {
                    message = std::string(
                        "CoreAudio normalization flush failed: "
                    ) + error.what();
                }
            }
        }
        finish_with_tail(std::move(tail), std::move(message));
    }

    static std::string terminal_message(
        TerminalReason reason,
        OSStatus status
    ) {
        switch (reason) {
        case TerminalReason::timestamp_unavailable:
            return "CoreAudio capture timestamp unavailable";
        case TerminalReason::timestamp_invalid:
            return "CoreAudio capture timestamp is invalid";
        case TerminalReason::render_failed:
            return "AudioUnitRender failed (OSStatus " +
                std::to_string(status) + ")";
        case TerminalReason::normalization_failed:
            return "CoreAudio normalization failed";
        case TerminalReason::none:
            break;
        }
        return "CoreAudio capture failed";
    }

    void request_terminal(
        TerminalReason reason,
        OSStatus status = noErr
    ) noexcept {
        stop_requested.store(true, std::memory_order_release);
        terminal_status.store(status, std::memory_order_relaxed);
        auto expected = TerminalReason::none;
        if (terminal_reason.compare_exchange_strong(
                expected, reason,
                std::memory_order_release,
                std::memory_order_relaxed
            )) {
            terminal_cv.notify_one();
        }
    }

    void run_terminal_worker() noexcept {
        std::unique_lock lock(terminal_mutex);
        terminal_cv.wait(lock, [this] {
            return terminal_worker_shutdown ||
                terminal_reason.load(std::memory_order_acquire) !=
                    TerminalReason::none;
        });
        const auto reason = terminal_reason.exchange(
            TerminalReason::none, std::memory_order_acquire
        );
        if (reason == TerminalReason::none) return;
        const auto status = terminal_status.load(std::memory_order_relaxed);
        lock.unlock();
        flush_and_publish_terminal(terminal_message(reason, status));
    }

    void start_terminal_worker() {
        {
            std::lock_guard lock(terminal_mutex);
            terminal_worker_shutdown = false;
        }
        terminal_reason.store(TerminalReason::none, std::memory_order_relaxed);
        terminal_status.store(noErr, std::memory_order_relaxed);
        terminal_worker = std::thread([this] { run_terminal_worker(); });
    }

    void stop_terminal_worker() noexcept {
        {
            std::lock_guard lock(terminal_mutex);
            terminal_worker_shutdown = true;
        }
        terminal_cv.notify_one();
        if (terminal_worker.joinable()) terminal_worker.join();
    }

    void clear_session() noexcept {
        packet_queue.reset();
        output_clock.reset();
        input_clock.reset();
        input_frames = 0;
        terminal_reason.store(TerminalReason::none, std::memory_order_relaxed);
        terminal_status.store(noErr, std::memory_order_relaxed);
    }
};

CoreAudioCapture::CoreAudioCapture(std::string device_id)
    : impl_(std::make_unique<Impl>()) {
    impl_->device_id = std::move(device_id);
}

CoreAudioCapture::~CoreAudioCapture() {
    stop();
}

void CoreAudioCapture::start() {
    if (impl_->started) return;

    impl_->stop_requested.store(false, std::memory_order_relaxed);
    {
        std::lock_guard lock(impl_->buffer_mutex);
        impl_->error_message.clear();
        impl_->clear_session();
    }
    impl_->dropped.store(0, std::memory_order_relaxed);
    impl_->input_device = find_device_by_id(impl_->device_id);
    impl_->native_sample_rate = device_sample_rate(impl_->input_device);
    impl_->normalizer = std::make_unique<NativeCaptureNormalizer>(
        impl_->native_sample_rate,
        target_channels
    );

    // Create HAL AudioUnit for input
    AudioComponentDescription desc{};
    desc.componentType = kAudioUnitType_Output;
    desc.componentSubType = kAudioUnitSubType_HALOutput;
    desc.componentManufacturer = kAudioUnitManufacturer_Apple;

    auto component = AudioComponentFindNext(nullptr, &desc);
    if (!component) {
        throw std::runtime_error("AudioComponentFindNext failed for HAL output");
    }

    check_osstatus(
        AudioComponentInstanceNew(component, &impl_->audio_unit),
        "AudioComponentInstanceNew"
    );

    // Enable input, disable output
    UInt32 enable_io = 1;
    check_osstatus(
        AudioUnitSetProperty(
            impl_->audio_unit,
            kAudioOutputUnitProperty_EnableIO,
            kAudioUnitScope_Input,
            1,  // input element
            &enable_io,
            sizeof(enable_io)
        ),
        "AudioUnitSetProperty(EnableIO:input)"
    );

    enable_io = 0;
    check_osstatus(
        AudioUnitSetProperty(
            impl_->audio_unit,
            kAudioOutputUnitProperty_EnableIO,
            kAudioUnitScope_Output,
            0,  // output element
            &enable_io,
            sizeof(enable_io)
        ),
        "AudioUnitSetProperty(EnableIO:output)"
    );

    // Set the input device
    check_osstatus(
        AudioUnitSetProperty(
            impl_->audio_unit,
            kAudioOutputUnitProperty_CurrentDevice,
            kAudioUnitScope_Global,
            0,
            &impl_->input_device,
            sizeof(impl_->input_device)
        ),
        "AudioUnitSetProperty(current device)"
    );

    // Render at the device's native rate. Resample explicitly after AudioUnitRender.
    AudioStreamBasicDescription desired_format{};
    desired_format.mSampleRate = static_cast<Float64>(impl_->native_sample_rate);
    desired_format.mFormatID = kAudioFormatLinearPCM;
    desired_format.mFormatFlags = kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked;
    desired_format.mBitsPerChannel = 16;
    desired_format.mFramesPerPacket = 1;
    desired_format.mChannelsPerFrame = 1;
    desired_format.mBytesPerFrame = 2;
    desired_format.mBytesPerPacket = 2;

    check_osstatus(
        AudioUnitSetProperty(
            impl_->audio_unit,
            kAudioUnitProperty_StreamFormat,
            kAudioUnitScope_Output,  // output scope of input element
            1,  // input element bus
            &desired_format,
            sizeof(desired_format)
        ),
        "AudioUnitSetProperty(stream format)"
    );

    // Set up the render callback
    AURenderCallbackStruct callback{};
    callback.inputProc = [](
        void* inRefCon,
        AudioUnitRenderActionFlags* ioActionFlags,
        const AudioTimeStamp* inTimeStamp,
        UInt32 inBusNumber,
        UInt32 inNumberFrames,
        AudioBufferList* ioData
    ) -> OSStatus {
        auto* self = static_cast<CoreAudioCapture::Impl*>(inRefCon);
        if (self->stop_requested.load(std::memory_order_relaxed)) return noErr;
        (void)ioData;

        const auto fail_timestamp = [self](CoreAudioCapture::Impl::TerminalReason reason) {
            self->request_terminal(reason);
            return kAudio_ParamError;
        };
        if (inTimeStamp == nullptr ||
            (inTimeStamp->mFlags & kAudioTimeStampHostTimeValid) == 0 ||
            inTimeStamp->mHostTime == 0) {
            return fail_timestamp(
                CoreAudioCapture::Impl::TerminalReason::timestamp_unavailable
            );
        }
        const auto host_time_raw = AudioConvertHostTimeToNanos(inTimeStamp->mHostTime);
        const auto host_time_ns = checked_apple_host_time_ns(host_time_raw);
        if (!host_time_ns) {
            return fail_timestamp(
                CoreAudioCapture::Impl::TerminalReason::timestamp_invalid
            );
        }

        // Allocate buffer and set up AudioBufferList for render
        std::vector<std::int16_t> capture_buf(inNumberFrames);
        AudioBufferList buffer_list{};
        buffer_list.mNumberBuffers = 1;
        buffer_list.mBuffers[0].mNumberChannels = 1;
        buffer_list.mBuffers[0].mDataByteSize = static_cast<UInt32>(inNumberFrames * sizeof(std::int16_t));
        buffer_list.mBuffers[0].mData = capture_buf.data();

        OSStatus status = AudioUnitRender(
            self->audio_unit,
            ioActionFlags,
            inTimeStamp,
            inBusNumber,
            inNumberFrames,
            &buffer_list
        );
        if (status != noErr) {
            self->request_terminal(
                CoreAudioCapture::Impl::TerminalReason::render_failed,
                status
            );
            return status;
        }

        try {
            bool discontinuity = false;
            if (!self->output_clock.anchored()) {
                if (!self->output_clock.anchor_host_time(*host_time_ns) ||
                    !self->input_clock.anchor_stream_time(
                        {0, self->native_sample_rate}, *host_time_ns
                    )) {
                    throw std::runtime_error("cannot anchor CoreAudio capture timestamp");
                }
            } else {
                const auto expected_time = self->input_clock.map_stream_time({
                    static_cast<std::int64_t>(self->input_frames),
                    self->native_sample_rate,
                });
                discontinuity = !expected_time ||
                    timestamps_discontinuous(*expected_time, *host_time_ns);
            }
            if (discontinuity) {
                auto tail = self->normalizer->flush();
                {
                    std::lock_guard lock(self->buffer_mutex);
                    self->append_packet(std::move(tail));
                }
                self->normalizer = std::make_unique<NativeCaptureNormalizer>(
                    self->native_sample_rate, target_channels
                );
                if (!self->output_clock.anchor_host_time(*host_time_ns) ||
                    !self->input_clock.anchor_stream_time(
                        {0, self->native_sample_rate}, *host_time_ns
                    )) {
                    throw std::runtime_error("cannot reset CoreAudio capture timestamp");
                }
                self->input_frames = 0;
            }
            if (inNumberFrames > std::numeric_limits<std::uint64_t>::max() -
                    self->input_frames) {
                throw std::runtime_error("CoreAudio input frame counter overflow");
            }
            auto normalized = self->normalizer->push(capture_buf);
            self->input_frames += inNumberFrames;
            {
                std::lock_guard lock(self->buffer_mutex);
                self->append_packet(std::move(normalized));
            }
        } catch (const std::exception&) {
            self->request_terminal(
                CoreAudioCapture::Impl::TerminalReason::normalization_failed
            );
            return kAudio_ParamError;
        }
        self->buffer_cv.notify_one();
        return noErr;
    };
    callback.inputProcRefCon = impl_.get();

    check_osstatus(
        AudioUnitSetProperty(
            impl_->audio_unit,
            kAudioOutputUnitProperty_SetInputCallback,
            kAudioUnitScope_Global,
            0,
            &callback,
            sizeof(callback)
        ),
        "AudioUnitSetProperty(input callback)"
    );

    check_osstatus(AudioUnitInitialize(impl_->audio_unit), "AudioUnitInitialize");
    impl_->audio_unit_initialized = true;
    impl_->start_terminal_worker();
    try {
        check_osstatus(AudioOutputUnitStart(impl_->audio_unit), "AudioOutputUnitStart");
    } catch (...) {
        impl_->stop_terminal_worker();
        throw;
    }
    impl_->started = true;
}

CaptureReadState CoreAudioCapture::read(
    std::vector<std::int16_t>& samples,
    std::chrono::milliseconds timeout
) {
    CapturePacket packet;
    const auto state = read_packet(packet, timeout);
    samples = std::move(packet.samples);
    return state;
}

CaptureReadState CoreAudioCapture::read_packet(
    CapturePacket& packet,
    std::chrono::milliseconds timeout
) {
    packet = {};
    std::unique_lock lock(impl_->buffer_mutex);

    if (!impl_->packet_queue.has_packets() && !impl_->packet_queue.finished()) {
        impl_->buffer_cv.wait_for(lock, timeout, [&] {
            return impl_->packet_queue.has_packets() || impl_->packet_queue.finished();
        });
    }

    if (auto next = impl_->packet_queue.pop()) {
        packet = std::move(*next);
        return CaptureReadState::Data;
    }

    return impl_->packet_queue.finished()
        ? CaptureReadState::Finished
        : CaptureReadState::Timeout;
}

bool CoreAudioCapture::provides_native_timestamps() const noexcept {
    return true;
}

void CoreAudioCapture::stop() noexcept {
    impl_->stop_requested.store(true, std::memory_order_relaxed);

    const auto teardown = apple_capture_teardown_plan(
        impl_->audio_unit != nullptr,
        impl_->audio_unit_initialized,
        impl_->started
    );
    if (teardown.stop) {
        AudioOutputUnitStop(impl_->audio_unit);
    }
    if (teardown.uninitialize) {
        AudioUnitUninitialize(impl_->audio_unit);
    }
    if (teardown.dispose) {
        AudioComponentInstanceDispose(impl_->audio_unit);
    }
    impl_->audio_unit = nullptr;
    impl_->audio_unit_initialized = false;
    impl_->stop_terminal_worker();
    bool terminal_published = false;
    {
        std::lock_guard lock(impl_->buffer_mutex);
        terminal_published = impl_->packet_queue.finished();
    }
    if (!terminal_published) impl_->flush_and_publish_terminal();
    impl_->output_clock.reset();
    impl_->input_clock.reset();
    impl_->input_frames = 0;
    impl_->started = false;
}

std::string CoreAudioCapture::error() const {
    std::lock_guard lock(impl_->buffer_mutex);
    return impl_->error_message;
}

std::uint64_t CoreAudioCapture::dropped_frames() const noexcept {
    return impl_->dropped.load(std::memory_order_relaxed);
}

std::vector<CaptureDevice> enumerate_capture_devices() {
    std::vector<CaptureDevice> result;

    AudioObjectPropertyAddress addr{
        kAudioHardwarePropertyDevices,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    UInt32 size = 0;
    OSStatus status = AudioObjectGetPropertyDataSize(
        kAudioObjectSystemObject, &addr, 0, nullptr, &size
    );
    if (status != noErr) return result;

    UInt32 count = size / static_cast<UInt32>(sizeof(AudioDeviceID));
    std::vector<AudioDeviceID> devices(count);
    status = AudioObjectGetPropertyData(
        kAudioObjectSystemObject, &addr, 0, nullptr, &size, devices.data()
    );
    if (status != noErr) return result;

    AudioDeviceID default_dev = default_input_device();

    for (auto dev : devices) {
        AudioObjectPropertyAddress input_addr{
            kAudioDevicePropertyStreams,
            kAudioDevicePropertyScopeInput,
            kAudioObjectPropertyElementMain
        };
        UInt32 stream_size = 0;
        status = AudioObjectGetPropertyDataSize(dev, &input_addr, 0, nullptr, &stream_size);
        if (status != noErr || stream_size == 0) continue;

        CaptureDevice info;
        info.id = std::to_string(dev);
        info.name = device_name(dev);
        info.is_default = (dev == default_dev);
        result.push_back(std::move(info));
    }

    return result;
}

}  // namespace portable

#endif // __APPLE__
