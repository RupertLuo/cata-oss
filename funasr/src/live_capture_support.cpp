#include "live_capture_support.hpp"

#include <condition_variable>
#include <mutex>
#include <stdexcept>
#include <thread>

#ifdef _WIN32
#include <Windows.h>
#else
#include <signal.h>
#endif

namespace portable {

RealtimePreserveGuard::RealtimePreserveGuard(IServeBackend& backend)
    : backend_(&backend) {}

RealtimePreserveGuard::~RealtimePreserveGuard() {
    if (backend_) backend_->preserve_realtime();
}

void RealtimePreserveGuard::release() noexcept {
    backend_ = nullptr;
}

struct ListenStopTimer::Impl {
    std::condition_variable condition;
    std::mutex mutex;
    bool cancelled{};
    std::thread worker;
};

ListenStopTimer::ListenStopTimer() : impl_(std::make_unique<Impl>()) {}
ListenStopTimer::~ListenStopTimer() {
    cancel();
}

void ListenStopTimer::start(
    std::chrono::milliseconds duration,
    std::atomic_bool& stop
) {
    impl_->worker = std::thread([this, duration, &stop] {
        std::unique_lock lock(impl_->mutex);
        if (!impl_->condition.wait_for(
                lock, duration, [this] { return impl_->cancelled; }
            )) {
            stop.store(true, std::memory_order_relaxed);
        }
    });
}

void ListenStopTimer::cancel() noexcept {
    {
        std::lock_guard lock(impl_->mutex);
        impl_->cancelled = true;
    }
    impl_->condition.notify_all();
    if (impl_->worker.joinable()) impl_->worker.join();
}

struct ConsoleControlGuard::Impl {
#ifndef _WIN32
    struct sigaction previous_sigint {};
#endif
};

#ifdef _WIN32

namespace {
std::atomic<std::atomic_bool*> console_stop_flag{nullptr};
std::atomic<std::atomic_bool*> console_interrupt_flag{nullptr};

BOOL WINAPI console_control_handler(DWORD control_type) {
    if (control_type != CTRL_C_EVENT && control_type != CTRL_BREAK_EVENT) {
        return FALSE;
    }
    if (auto* flag = console_stop_flag.load(std::memory_order_acquire); flag) {
        if (auto* interrupt =
                console_interrupt_flag.load(std::memory_order_acquire)) {
            interrupt->store(true, std::memory_order_relaxed);
        }
        flag->store(true, std::memory_order_relaxed);
        return TRUE;
    }
    return FALSE;
}
}  // namespace

ConsoleControlGuard::ConsoleControlGuard(
    std::atomic_bool& stop,
    std::atomic_bool& interrupted
) : impl_(std::make_unique<Impl>()) {
    console_stop_flag.store(&stop, std::memory_order_release);
    console_interrupt_flag.store(&interrupted, std::memory_order_release);
    if (!SetConsoleCtrlHandler(console_control_handler, TRUE)) {
        console_stop_flag.store(nullptr, std::memory_order_release);
        console_interrupt_flag.store(nullptr, std::memory_order_release);
        throw std::runtime_error("failed to install console control handler");
    }
}

ConsoleControlGuard::~ConsoleControlGuard() {
    SetConsoleCtrlHandler(console_control_handler, FALSE);
    console_stop_flag.store(nullptr, std::memory_order_release);
    console_interrupt_flag.store(nullptr, std::memory_order_release);
}

#else

namespace {
std::atomic_bool* posix_stop_flag{};
std::atomic_bool* posix_interrupt_flag{};

void posix_signal_handler(int) {
    if (posix_stop_flag) {
        if (posix_interrupt_flag) {
            posix_interrupt_flag->store(true, std::memory_order_relaxed);
        }
        posix_stop_flag->store(true, std::memory_order_relaxed);
    }
}
}  // namespace

ConsoleControlGuard::ConsoleControlGuard(
    std::atomic_bool& stop,
    std::atomic_bool& interrupted
) : impl_(std::make_unique<Impl>()) {
    posix_stop_flag = &stop;
    posix_interrupt_flag = &interrupted;
    struct sigaction action {};
    action.sa_handler = posix_signal_handler;
    action.sa_flags = 0;
    sigemptyset(&action.sa_mask);
    if (sigaction(SIGINT, &action, &impl_->previous_sigint) != 0) {
        posix_stop_flag = nullptr;
        posix_interrupt_flag = nullptr;
        throw std::runtime_error("failed to install SIGINT handler");
    }
}

ConsoleControlGuard::~ConsoleControlGuard() {
    sigaction(SIGINT, &impl_->previous_sigint, nullptr);
    posix_stop_flag = nullptr;
    posix_interrupt_flag = nullptr;
}

#endif

std::unique_ptr<IAudioCapture> make_microphone_capture(
    const std::string& device_id
) {
#ifdef _WIN32
    return std::make_unique<WasapiCapture>(
        device_id, WasapiCaptureMode::microphone
    );
#else
    return std::make_unique<CoreAudioCapture>(device_id);
#endif
}

std::unique_ptr<IAudioCapture> make_system_audio_capture() {
#ifdef _WIN32
    return std::make_unique<WasapiCapture>(
        "default", WasapiCaptureMode::system_loopback
    );
#else
    return std::make_unique<SckitCapture>();
#endif
}

}  // namespace portable
