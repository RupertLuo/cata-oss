#include "funasr_portable/nano_pipeline.hpp"

#include <condition_variable>
#include <exception>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <utility>

namespace portable {
namespace {

NanoProtocolMessage command(
    const std::string& session_id,
    std::string event_id,
    std::string type,
    nlohmann::json fields
) {
    NanoProtocolMessage result;
    result.session_id = session_id;
    result.event_id = std::move(event_id);
    result.type = std::move(type);
    result.fields = std::move(fields);
    return result;
}

}  // namespace

struct NanoSidecarClient::Impl {
    TransportFactory factory;
    std::filesystem::path session_directory;
    std::string session_id;
    EventSink sink;
    std::mutex mutex;
    std::mutex abort_mutex;
    std::condition_variable changed;
    std::thread supervisor;
    std::shared_ptr<INanoSidecarTransport> active_transport;
    std::uint64_t desired_end{};
    bool started{};
    bool stop_requested{};
    bool aborted{};
    bool drained{};
    std::exception_ptr fatal_error;
    std::uint64_t command_sequence{};

    std::string next_event_id(const std::string& prefix) {
        return prefix + ":" + std::to_string(++command_sequence);
    }

    void send(INanoSidecarTransport& transport, NanoProtocolMessage message) {
        transport.send_line(serialize_nano_protocol(message));
    }

    void clear_active(const std::shared_ptr<INanoSidecarTransport>& transport) {
        std::lock_guard lock(mutex);
        if (active_transport == transport) active_transport.reset();
    }

    void supervise() {
        for (;;) {
            {
                std::lock_guard lock(mutex);
                if (aborted) return;
            }
            std::shared_ptr<INanoSidecarTransport> transport;
            try {
                auto created = factory();
                if (!created) throw std::runtime_error("Nano transport factory returned null");
                transport = std::shared_ptr<INanoSidecarTransport>(std::move(created));
                bool should_abort = false;
                {
                    std::lock_guard lock(mutex);
                    should_abort = aborted;
                    if (!should_abort) active_transport = transport;
                }
                if (should_abort) {
                    transport->terminate();
                    return;
                }
                std::uint64_t sent_end = 0;
                {
                    std::lock_guard lock(mutex);
                    sent_end = desired_end;
                }
                send(*transport, command(
                    session_id,
                    next_event_id("start"),
                    "start",
                    {
                        {"sessionPath", session_directory.string()},
                        {"sampleRate", 16000},
                        {"durableEndSample", sent_end},
                    }
                ));
                bool stop_sent = false;
                for (;;) {
                    std::uint64_t desired = 0;
                    bool should_stop = false;
                    bool should_abort = false;
                    {
                        std::lock_guard lock(mutex);
                        should_abort = aborted;
                        desired = desired_end;
                        should_stop = stop_requested;
                    }
                    if (should_abort) {
                        transport->terminate();
                        clear_active(transport);
                        return;
                    }
                    if (desired > sent_end) {
                        send(*transport, command(
                            session_id,
                            next_event_id("audio"),
                            "audio.appended",
                            {{"endSample", desired}}
                        ));
                        sent_end = desired;
                    }
                    if (should_stop && !stop_sent && sent_end == desired) {
                        send(*transport, command(
                            session_id,
                            next_event_id("stop"),
                            "stop",
                            {{"endSample", desired}}
                        ));
                        stop_sent = true;
                    }
                    if (auto line = transport->receive_line(std::chrono::milliseconds(10))) {
                        auto event = parse_nano_protocol(*line, NanoProtocolRole::event);
                        if (event.session_id != session_id) {
                            throw std::runtime_error("Nano sidecar returned another session");
                        }
                        const bool is_drained = event.type == "drained";
                        sink(std::move(event));
                        if (is_drained) {
                            std::lock_guard lock(mutex);
                            drained = true;
                            changed.notify_all();
                            active_transport.reset();
                            return;
                        }
                    }
                }
            } catch (const NanoFatalTransportError&) {
                if (transport) transport->terminate();
                clear_active(transport);
                std::lock_guard lock(mutex);
                if (aborted) return;
                fatal_error = std::current_exception();
                changed.notify_all();
                return;
            } catch (const std::exception&) {
                if (transport) transport->terminate();
                clear_active(transport);
                {
                    std::lock_guard lock(mutex);
                    if (aborted) return;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(20));
            }
        }
    }
};

NanoSidecarClient::NanoSidecarClient(
    TransportFactory factory,
    std::filesystem::path session_directory,
    std::string session_id,
    EventSink sink
) : impl_(std::make_unique<Impl>()) {
    if (!factory || !sink || session_id.empty()) {
        throw std::runtime_error("Nano sidecar client dependencies are required");
    }
    impl_->factory = std::move(factory);
    impl_->session_directory = std::filesystem::absolute(session_directory).lexically_normal();
    impl_->session_id = std::move(session_id);
    impl_->sink = std::move(sink);
}

NanoSidecarClient::~NanoSidecarClient() { abort(); }

void NanoSidecarClient::start(std::uint64_t durable_end_sample) {
    std::lock_guard lock(impl_->mutex);
    if (impl_->started) throw std::runtime_error("Nano sidecar client already started");
    impl_->started = true;
    impl_->desired_end = durable_end_sample;
    impl_->supervisor = std::thread([this] { impl_->supervise(); });
}

void NanoSidecarClient::notify_audio_appended(std::uint64_t durable_end_sample) {
    std::lock_guard lock(impl_->mutex);
    if (!impl_->started || impl_->stop_requested || impl_->aborted) {
        throw std::runtime_error("Nano sidecar client is not capturing");
    }
    if (durable_end_sample < impl_->desired_end) {
        throw std::runtime_error("durable audio cursor cannot decrease");
    }
    impl_->desired_end = durable_end_sample;
    impl_->changed.notify_all();
}

void NanoSidecarClient::stop(std::uint64_t durable_end_sample) {
    std::lock_guard lock(impl_->mutex);
    if (!impl_->started || impl_->aborted) return;
    if (durable_end_sample < impl_->desired_end) {
        throw std::runtime_error("stop cursor cannot precede durable audio");
    }
    impl_->desired_end = durable_end_sample;
    impl_->stop_requested = true;
    impl_->changed.notify_all();
}

void NanoSidecarClient::abort() {
    if (!impl_) return;
    std::lock_guard abort_lock(impl_->abort_mutex);
    std::shared_ptr<INanoSidecarTransport> active_transport;
    {
        std::lock_guard lock(impl_->mutex);
        impl_->aborted = true;
        active_transport = impl_->active_transport;
        impl_->changed.notify_all();
    }
    if (active_transport) active_transport->terminate();
    if (impl_->supervisor.joinable()) impl_->supervisor.join();
    {
        std::lock_guard lock(impl_->mutex);
        impl_->active_transport.reset();
    }
}

bool NanoSidecarClient::wait_until_drained(std::chrono::milliseconds timeout) {
    std::unique_lock lock(impl_->mutex);
    const auto finished = impl_->changed.wait_for(lock, timeout, [&] {
        return impl_->drained || impl_->fatal_error;
    });
    if (impl_->fatal_error) std::rethrow_exception(impl_->fatal_error);
    return finished && impl_->drained;
}

}  // namespace portable
