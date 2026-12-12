#include "funasr_portable/capture.hpp"

#include <Windows.h>
#include <audioclient.h>
#include <propkey.h>
#include <functiondiscoverykeys_devpkey.h>
#include <mmdeviceapi.h>
#include <propvarutil.h>
#include <wrl/client.h>

#include <algorithm>
#include <atomic>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <format>
#include <iterator>
#include <limits>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string_view>
#include <thread>
#include <utility>

namespace portable {

namespace detail {

using WasapiQueuedPacket = std::pair<CapturePacket, bool>;

enum class WasapiQueueTerminal {
    clean_stop,
    explicit_abort,
    timestamp_error,
};

std::int64_t wasapi_qpc_position_to_ns(std::uint64_t qpc_position) noexcept {
    constexpr auto max_ns = std::numeric_limits<std::int64_t>::max();
    constexpr auto nanoseconds_per_qpc_unit = std::uint64_t{100};
    if (qpc_position > static_cast<std::uint64_t>(max_ns) /
            nanoseconds_per_qpc_unit) {
        return max_ns;
    }
    return static_cast<std::int64_t>(qpc_position * nanoseconds_per_qpc_unit);
}

std::string_view wasapi_buffer_error(std::uint32_t buffer_flags) noexcept {
    if ((buffer_flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR) != 0) {
        return "capture_timestamp_unreliable";
    }
    return {};
}

std::optional<WasapiQueuedPacket> make_wasapi_capture_packet(
    std::vector<std::int16_t> samples,
    std::uint64_t qpc_position,
    std::uint32_t buffer_flags
) {
    if (!wasapi_buffer_error(buffer_flags).empty()) {
        return std::nullopt;
    }
    return WasapiQueuedPacket{
        CapturePacket{
            .samples = std::move(samples),
            .first_sample_time_ns = wasapi_qpc_position_to_ns(qpc_position),
            .sample_rate = 16000,
            .native_timestamp = true,
        },
        (buffer_flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) != 0,
    };
}

CapturePacket drain_wasapi_capture_packets(
    std::deque<WasapiQueuedPacket>& packets
) {
    if (packets.empty()) {
        return {};
    }

    auto drain_end = std::next(packets.begin());
    while (drain_end != packets.end() && !drain_end->second) {
        ++drain_end;
    }

    std::size_t sample_count = 0;
    const CapturePacket* first_represented_packet = nullptr;
    for (auto current = packets.begin(); current != drain_end; ++current) {
        const auto& packet = current->first;
        sample_count += packet.samples.size();
        if (first_represented_packet == nullptr && !packet.samples.empty()) {
            first_represented_packet = &packet;
        }
    }

    CapturePacket result;
    result.samples.reserve(sample_count);
    if (first_represented_packet != nullptr) {
        result.first_sample_time_ns = first_represented_packet->first_sample_time_ns;
        result.sample_rate = first_represented_packet->sample_rate;
        result.native_timestamp = first_represented_packet->native_timestamp;
    }
    const auto drain_count = static_cast<std::size_t>(
        std::distance(packets.begin(), drain_end)
    );
    for (std::size_t index = 0; index < drain_count; ++index) {
        auto& packet = packets.front().first;
        result.samples.insert(
            result.samples.end(), packet.samples.begin(), packet.samples.end()
        );
        packets.pop_front();
    }
    return result;
}

bool enqueue_wasapi_capture_packet(
    std::deque<WasapiQueuedPacket>& packets,
    WasapiQueuedPacket packet,
    std::size_t max_queued_packets,
    bool& pending_discontinuity
) {
    if (packets.size() >= max_queued_packets) {
        pending_discontinuity = true;
        return false;
    }

    packet.second = packet.second || pending_discontinuity;
    packets.push_back(std::move(packet));
    pending_discontinuity = false;
    return true;
}

void clear_wasapi_capture_packets(
    std::deque<WasapiQueuedPacket>& packets,
    bool& pending_discontinuity
) noexcept {
    packets.clear();
    pending_discontinuity = false;
}

void begin_wasapi_capture_session(
    std::deque<WasapiQueuedPacket>& packets,
    bool& pending_discontinuity
) noexcept {
    clear_wasapi_capture_packets(packets, pending_discontinuity);
}

std::uint64_t finish_wasapi_capture_session(
    std::deque<WasapiQueuedPacket>& packets,
    bool& pending_discontinuity,
    WasapiQueueTerminal terminal
) noexcept {
    if (terminal == WasapiQueueTerminal::clean_stop) return 0;

    std::uint64_t discarded_samples = 0;
    for (const auto& packet : packets) {
        discarded_samples += static_cast<std::uint64_t>(
            packet.first.samples.size()
        );
    }
    clear_wasapi_capture_packets(packets, pending_discontinuity);
    return discarded_samples;
}

}  // namespace detail

namespace {

using Microsoft::WRL::ComPtr;

class HResultError final : public std::runtime_error {
public:
    HResultError(HRESULT value, const char* operation)
        : std::runtime_error(std::format("{} failed (HRESULT 0x{:08X})", operation,
                                        static_cast<unsigned long>(value))),
          value(value) {}

    HRESULT value;
};

class CaptureTerminalError final : public std::runtime_error {
public:
    using std::runtime_error::runtime_error;
};

class CaptureBufferLease final {
public:
    CaptureBufferLease(IAudioCaptureClient* client, UINT32 frames) noexcept
        : client_(client), frames_(frames) {}

    CaptureBufferLease(const CaptureBufferLease&) = delete;
    CaptureBufferLease& operator=(const CaptureBufferLease&) = delete;

    ~CaptureBufferLease() {
        if (client_ != nullptr) {
            client_->ReleaseBuffer(frames_);
        }
    }

    HRESULT release() noexcept {
        auto* client = std::exchange(client_, nullptr);
        return client->ReleaseBuffer(frames_);
    }

private:
    IAudioCaptureClient* client_;
    UINT32 frames_;
};

void check_hr(HRESULT value, const char* operation) {
    if (FAILED(value)) {
        throw HResultError(value, operation);
    }
}

class ComApartment {
public:
    ComApartment() {
        const auto value = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        if (value == RPC_E_CHANGED_MODE) {
            return;
        }
        check_hr(value, "CoInitializeEx");
        uninitialize_ = true;
    }

    ~ComApartment() {
        if (uninitialize_) {
            CoUninitialize();
        }
    }

private:
    bool uninitialize_{};
};

std::string utf8_from_wide(const wchar_t* value) {
    if (value == nullptr) {
        return {};
    }
    const auto length = WideCharToMultiByte(
        CP_UTF8, WC_ERR_INVALID_CHARS, value, -1, nullptr, 0, nullptr, nullptr
    );
    if (length <= 0) {
        throw std::runtime_error("failed to convert capture text to UTF-8");
    }
    std::string result(static_cast<std::size_t>(length), '\0');
    if (WideCharToMultiByte(
            CP_UTF8, WC_ERR_INVALID_CHARS, value, -1, result.data(), length,
            nullptr, nullptr
        ) != length) {
        throw std::runtime_error("failed to convert capture text to UTF-8");
    }
    result.resize(static_cast<std::size_t>(length - 1));
    return result;
}

std::wstring wide_from_utf8(const std::string& value) {
    const auto length = MultiByteToWideChar(
        CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
        nullptr, 0
    );
    if (length <= 0) {
        throw std::runtime_error("invalid UTF-8 capture device ID");
    }
    std::wstring result(static_cast<std::size_t>(length), L'\0');
    if (MultiByteToWideChar(
            CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
            result.data(), length
        ) != length) {
        throw std::runtime_error("failed to convert capture device ID");
    }
    return result;
}

ComPtr<IMMDeviceEnumerator> make_enumerator() {
    ComPtr<IMMDeviceEnumerator> enumerator;
    check_hr(
        CoCreateInstance(
            __uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
            IID_PPV_ARGS(&enumerator)
        ),
        "CoCreateInstance(MMDeviceEnumerator)"
    );
    return enumerator;
}

std::string endpoint_id(IMMDevice* device) {
    wchar_t* raw = nullptr;
    check_hr(device->GetId(&raw), "IMMDevice::GetId");
    try {
        auto result = utf8_from_wide(raw);
        CoTaskMemFree(raw);
        return result;
    } catch (...) {
        CoTaskMemFree(raw);
        throw;
    }
}

std::string endpoint_name(IMMDevice* device) {
    ComPtr<IPropertyStore> properties;
    check_hr(device->OpenPropertyStore(STGM_READ, &properties),
             "IMMDevice::OpenPropertyStore");
    PROPVARIANT value;
    PropVariantInit(&value);
    check_hr(properties->GetValue(PKEY_Device_FriendlyName, &value),
             "IPropertyStore::GetValue");
    auto result = value.vt == VT_LPWSTR ? utf8_from_wide(value.pwszVal) : std::string{};
    PropVariantClear(&value);
    return result;
}

std::string capture_error_from(HRESULT value) {
    if (value == AUDCLNT_E_DEVICE_INVALIDATED ||
        value == AUDCLNT_E_RESOURCES_INVALIDATED ||
        value == AUDCLNT_E_SERVICE_NOT_RUNNING) {
        return "capture_device_lost";
    }
    return "capture_failed";
}

}  // namespace

std::vector<CaptureDevice> enumerate_capture_devices() {
    ComApartment apartment;
    const auto enumerator = make_enumerator();

    std::string default_id;
    ComPtr<IMMDevice> default_device;
    if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(
            eCapture, eCommunications, &default_device
        ))) {
        default_id = endpoint_id(default_device.Get());
    }

    ComPtr<IMMDeviceCollection> collection;
    check_hr(
        enumerator->EnumAudioEndpoints(eCapture, DEVICE_STATE_ACTIVE, &collection),
        "IMMDeviceEnumerator::EnumAudioEndpoints"
    );
    UINT count = 0;
    check_hr(collection->GetCount(&count), "IMMDeviceCollection::GetCount");

    std::vector<CaptureDevice> devices;
    devices.reserve(count);
    for (UINT index = 0; index < count; ++index) {
        ComPtr<IMMDevice> device;
        check_hr(collection->Item(index, &device), "IMMDeviceCollection::Item");
        auto id = endpoint_id(device.Get());
        devices.push_back({id, endpoint_name(device.Get()), id == default_id});
    }
    return devices;
}

struct WasapiCapture::Impl {
    Impl(std::string selected_device, WasapiCaptureMode selected_mode)
        : device_id(std::move(selected_device)), mode(selected_mode) {}

    static constexpr std::size_t max_queued_packets = 128;

    std::string device_id;
    WasapiCaptureMode mode;
    std::thread worker;
    mutable std::mutex mutex;
    std::condition_variable condition;
    std::deque<detail::WasapiQueuedPacket> queue;
    bool pending_discontinuity{};
    std::atomic_bool stop_requested{false};
    std::atomic_uint64_t dropped{0};
    bool initialization_finished{};
    bool initialized{};
    bool finished{};
    std::string terminal_error;
    std::string initialization_error;

    void signal_initialization(bool success, std::string message = {}) {
        {
            std::lock_guard lock(mutex);
            initialized = success;
            initialization_finished = true;
            initialization_error = std::move(message);
        }
        condition.notify_all();
    }

    void signal_finished(
        std::string error = {},
        detail::WasapiQueueTerminal terminal =
            detail::WasapiQueueTerminal::clean_stop
    ) {
        std::uint64_t discarded_samples = 0;
        {
            std::lock_guard lock(mutex);
            if (!error.empty()) {
                terminal_error = std::move(error);
            }
            discarded_samples = detail::finish_wasapi_capture_session(
                queue, pending_discontinuity, terminal
            );
            finished = true;
        }
        dropped.fetch_add(discarded_samples, std::memory_order_relaxed);
        condition.notify_all();
    }

    void enqueue(detail::WasapiQueuedPacket packet) {
        const auto packet_frames = packet.first.samples.size();
        bool accepted = false;
        {
            std::lock_guard lock(mutex);
            accepted = detail::enqueue_wasapi_capture_packet(
                queue, std::move(packet), max_queued_packets,
                pending_discontinuity
            );
        }
        if (!accepted) {
            dropped.fetch_add(packet_frames, std::memory_order_relaxed);
            return;
        }
        condition.notify_one();
    }

    void run() noexcept {
        bool init_signaled = false;
        try {
            ComApartment apartment;
            const auto enumerator = make_enumerator();
            ComPtr<IMMDevice> device;
            const auto data_flow = mode == WasapiCaptureMode::system_loopback
                ? eRender
                : eCapture;
            const auto role = mode == WasapiCaptureMode::system_loopback
                ? eConsole
                : eCommunications;
            if (device_id.empty() || device_id == "default") {
                check_hr(
                    enumerator->GetDefaultAudioEndpoint(
                        data_flow, role, &device
                    ),
                    "IMMDeviceEnumerator::GetDefaultAudioEndpoint"
                );
            } else {
                const auto wide_id = wide_from_utf8(device_id);
                check_hr(enumerator->GetDevice(wide_id.c_str(), &device),
                         "IMMDeviceEnumerator::GetDevice");
            }

            ComPtr<IAudioClient3> audio_client;
            check_hr(
                device->Activate(
                    __uuidof(IAudioClient3), CLSCTX_ALL, nullptr,
                    reinterpret_cast<void**>(audio_client.GetAddressOf())
                ),
                "IMMDevice::Activate(IAudioClient3)"
            );

            WAVEFORMATEX desired{};
            desired.wFormatTag = WAVE_FORMAT_PCM;
            desired.nChannels = 1;
            desired.nSamplesPerSec = 16000;
            desired.wBitsPerSample = 16;
            desired.nBlockAlign = desired.nChannels * desired.wBitsPerSample / 8;
            desired.nAvgBytesPerSec = desired.nSamplesPerSec * desired.nBlockAlign;

            UINT32 default_period = 0;
            UINT32 fundamental_period = 0;
            UINT32 min_period = 0;
            UINT32 max_period = 0;
            constexpr DWORD flags =
                AUDCLNT_STREAMFLAGS_EVENTCALLBACK |
                AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
                AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
            const auto stream_flags = flags |
                (mode == WasapiCaptureMode::system_loopback
                    ? AUDCLNT_STREAMFLAGS_LOOPBACK
                    : 0);
            const auto period_result = audio_client->GetSharedModeEnginePeriod(
                &desired, &default_period, &fundamental_period,
                &min_period, &max_period
            );
            if (SUCCEEDED(period_result)) {
                if (fundamental_period == 0) {
                    fundamental_period = 1;
                }
                constexpr UINT32 target_period = 16000 * 20 / 1000;
                const auto rounded =
                    ((target_period + fundamental_period / 2) / fundamental_period) *
                    fundamental_period;
                const auto period = std::clamp(rounded, min_period, max_period);
                check_hr(
                    audio_client->InitializeSharedAudioStream(
                        stream_flags, period, &desired, nullptr
                    ),
                    "IAudioClient3::InitializeSharedAudioStream"
                );
            } else if (period_result == AUDCLNT_E_UNSUPPORTED_FORMAT) {
                constexpr REFERENCE_TIME buffer_duration_100ns = 20 * 10'000;
                check_hr(
                    audio_client->Initialize(
                        AUDCLNT_SHAREMODE_SHARED,
                        stream_flags,
                        buffer_duration_100ns,
                        0,
                        &desired,
                        nullptr
                    ),
                    "IAudioClient::Initialize(auto-convert)"
                );
            } else {
                check_hr(period_result, "IAudioClient3::GetSharedModeEnginePeriod");
            }

            const HANDLE audio_event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
            if (audio_event == nullptr) {
                throw std::runtime_error("CreateEventW failed for WASAPI capture");
            }
            struct EventCloser {
                HANDLE value;
                ~EventCloser() { CloseHandle(value); }
            } close_event{audio_event};
            check_hr(audio_client->SetEventHandle(audio_event),
                     "IAudioClient::SetEventHandle");

            ComPtr<IAudioCaptureClient> capture_client;
            check_hr(audio_client->GetService(IID_PPV_ARGS(&capture_client)),
                     "IAudioClient::GetService(IAudioCaptureClient)");
            check_hr(audio_client->Start(), "IAudioClient::Start");
            signal_initialization(true);
            init_signaled = true;

            while (!stop_requested.load(std::memory_order_relaxed)) {
                const auto wait_result = WaitForSingleObject(audio_event, 100);
                if (wait_result == WAIT_TIMEOUT) {
                    continue;
                }
                if (wait_result != WAIT_OBJECT_0) {
                    throw std::runtime_error("WASAPI capture event wait failed");
                }

                UINT32 packet_frames = 0;
                check_hr(capture_client->GetNextPacketSize(&packet_frames),
                         "IAudioCaptureClient::GetNextPacketSize");
                while (packet_frames != 0) {
                    BYTE* data = nullptr;
                    DWORD buffer_flags = 0;
                    UINT64 device_position = 0;
                    UINT64 qpc_position = 0;
                    check_hr(
                        capture_client->GetBuffer(
                            &data, &packet_frames, &buffer_flags,
                            &device_position, &qpc_position
                        ),
                        "IAudioCaptureClient::GetBuffer"
                    );
                    CaptureBufferLease buffer_lease(capture_client.Get(), packet_frames);

                    const auto buffer_error =
                        detail::wasapi_buffer_error(buffer_flags);
                    if (!buffer_error.empty()) {
                        check_hr(buffer_lease.release(),
                                 "IAudioCaptureClient::ReleaseBuffer");
                        throw CaptureTerminalError(std::string(buffer_error));
                    }

                    std::vector<std::int16_t> samples(packet_frames);
                    if ((buffer_flags & AUDCLNT_BUFFERFLAGS_SILENT) == 0) {
                        std::memcpy(samples.data(), data, samples.size() * sizeof(std::int16_t));
                    }
                    check_hr(buffer_lease.release(),
                             "IAudioCaptureClient::ReleaseBuffer");
                    auto queued_packet = detail::make_wasapi_capture_packet(
                        std::move(samples), qpc_position, buffer_flags
                    );
                    if (!queued_packet.has_value()) {
                        throw CaptureTerminalError(
                            "capture_timestamp_unreliable"
                        );
                    }
                    enqueue(std::move(*queued_packet));
                    check_hr(capture_client->GetNextPacketSize(&packet_frames),
                             "IAudioCaptureClient::GetNextPacketSize");
                }
            }
            audio_client->Stop();
            signal_finished();
        } catch (const CaptureTerminalError& error) {
            if (!init_signaled) {
                signal_initialization(false, error.what());
            }
            signal_finished(
                error.what(), detail::WasapiQueueTerminal::timestamp_error
            );
        } catch (const HResultError& error) {
            if (!init_signaled) {
                signal_initialization(false, error.what());
            }
            signal_finished(capture_error_from(error.value));
        } catch (const std::exception& error) {
            if (!init_signaled) {
                signal_initialization(false, error.what());
            }
            signal_finished("capture_failed");
        } catch (...) {
            if (!init_signaled) {
                signal_initialization(false, "unknown WASAPI initialization failure");
            }
            signal_finished("capture_failed");
        }
    }
};

WasapiCapture::WasapiCapture(std::string device_id, WasapiCaptureMode mode)
    : impl_(std::make_unique<Impl>(std::move(device_id), mode)) {}

WasapiCapture::~WasapiCapture() {
    stop();
}

void WasapiCapture::start() {
    if (impl_->worker.joinable()) {
        throw std::logic_error("WASAPI capture is already started");
    }
    {
        std::lock_guard lock(impl_->mutex);
        detail::begin_wasapi_capture_session(
            impl_->queue, impl_->pending_discontinuity
        );
        impl_->initialization_finished = false;
        impl_->initialized = false;
        impl_->finished = false;
        impl_->terminal_error.clear();
        impl_->initialization_error.clear();
    }
    impl_->stop_requested.store(false, std::memory_order_relaxed);
    impl_->dropped.store(0, std::memory_order_relaxed);
    impl_->worker = std::thread([this] { impl_->run(); });

    std::unique_lock lock(impl_->mutex);
    impl_->condition.wait(lock, [this] { return impl_->initialization_finished; });
    if (!impl_->initialized) {
        const auto error = impl_->initialization_error;
        lock.unlock();
        stop();
        throw std::runtime_error(error);
    }
}

CaptureReadState WasapiCapture::read(
    std::vector<std::int16_t>& samples,
    std::chrono::milliseconds timeout
) {
    CapturePacket packet;
    const auto state = read_packet(packet, timeout);
    samples = std::move(packet.samples);
    return state;
}

CaptureReadState WasapiCapture::read_packet(
    CapturePacket& packet,
    std::chrono::milliseconds timeout
) {
    packet = {};
    std::unique_lock lock(impl_->mutex);
    impl_->condition.wait_for(lock, timeout, [this] {
        return !impl_->queue.empty() || impl_->finished;
    });
    if (!impl_->queue.empty()) {
        packet = detail::drain_wasapi_capture_packets(impl_->queue);
        lock.unlock();
        return CaptureReadState::Data;
    }
    return impl_->finished ? CaptureReadState::Finished : CaptureReadState::Timeout;
}

bool WasapiCapture::provides_native_timestamps() const noexcept {
    return true;
}

void WasapiCapture::stop() noexcept {
    impl_->stop_requested.store(true, std::memory_order_relaxed);
    if (impl_->worker.joinable()) {
        impl_->worker.join();
    }
    std::lock_guard lock(impl_->mutex);
    (void)detail::finish_wasapi_capture_session(
        impl_->queue,
        impl_->pending_discontinuity,
        detail::WasapiQueueTerminal::clean_stop
    );
}

void WasapiCapture::abort() noexcept {
    impl_->stop_requested.store(true, std::memory_order_relaxed);
    if (impl_->worker.joinable()) {
        impl_->worker.join();
    }
    std::uint64_t discarded_samples = 0;
    {
        std::lock_guard lock(impl_->mutex);
        discarded_samples = detail::finish_wasapi_capture_session(
            impl_->queue,
            impl_->pending_discontinuity,
            detail::WasapiQueueTerminal::explicit_abort
        );
    }
    impl_->dropped.fetch_add(discarded_samples, std::memory_order_relaxed);
}

std::string WasapiCapture::error() const {
    std::lock_guard lock(impl_->mutex);
    return impl_->terminal_error;
}

std::uint64_t WasapiCapture::dropped_frames() const noexcept {
    return impl_->dropped.load(std::memory_order_relaxed);
}

}  // namespace portable
