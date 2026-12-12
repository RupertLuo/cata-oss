#pragma once

#include <atomic>
#include <chrono>
#include <memory>
#include <string>

#include "funasr_portable/capture.hpp"
#include "funasr_portable/serve.hpp"

namespace portable {

class RealtimePreserveGuard {
public:
    explicit RealtimePreserveGuard(IServeBackend& backend);
    ~RealtimePreserveGuard();

    RealtimePreserveGuard(const RealtimePreserveGuard&) = delete;
    RealtimePreserveGuard& operator=(const RealtimePreserveGuard&) = delete;

    void release() noexcept;

private:
    IServeBackend* backend_;
};

class ListenStopTimer {
public:
    ListenStopTimer();
    ~ListenStopTimer();

    ListenStopTimer(const ListenStopTimer&) = delete;
    ListenStopTimer& operator=(const ListenStopTimer&) = delete;

    void start(std::chrono::milliseconds duration, std::atomic_bool& stop);
    void cancel() noexcept;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

class ConsoleControlGuard {
public:
    ConsoleControlGuard(std::atomic_bool& stop, std::atomic_bool& interrupted);
    ~ConsoleControlGuard();

    ConsoleControlGuard(const ConsoleControlGuard&) = delete;
    ConsoleControlGuard& operator=(const ConsoleControlGuard&) = delete;

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

std::unique_ptr<IAudioCapture> make_microphone_capture(
    const std::string& device_id
);
std::unique_ptr<IAudioCapture> make_system_audio_capture();

}  // namespace portable
