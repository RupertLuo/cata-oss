#include "funasr_portable/serve.hpp"

#include <algorithm>
#include <condition_variable>
#include <cctype>
#include <deque>
#include <exception>
#include <istream>
#include <mutex>
#include <ostream>
#include <string>
#include <thread>
#include <utility>

#include <nlohmann/json.hpp>

#include "funasr_portable/serve_protocol.hpp"

namespace portable {
namespace {

std::string stable_error_code(const std::exception& error) {
    if (dynamic_cast<const nlohmann::json::parse_error*>(&error) != nullptr) {
        return "invalid_json";
    }
    const std::string value = error.what();
    if (value.empty() || value.size() > 64 ||
        !std::all_of(value.begin(), value.end(), [](unsigned char character) {
            return std::islower(character) || std::isdigit(character) ||
                character == '_';
        })) {
        return "invalid_request";
    }
    return value;
}

class StdioEventSink final : public IServeEventSink {
public:
    explicit StdioEventSink(std::ostream& output)
        : output_(output), writer_([this] { write_events(); }) {}

    ~StdioEventSink() override {
        close();
    }

    void emit(ServeEvent event) override {
        std::lock_guard lock(mutex_);
        if (closed_) {
            return;
        }
        events_.push_back(std::move(event));
        condition_.notify_one();
    }

    void close() noexcept {
        {
            std::lock_guard lock(mutex_);
            if (closed_) {
                return;
            }
            closed_ = true;
            condition_.notify_all();
        }
        if (writer_.joinable()) {
            writer_.join();
        }
    }

    bool failed() const noexcept {
        return failed_;
    }

private:
    void write_events() noexcept {
        while (true) {
            ServeEvent event;
            {
                std::unique_lock lock(mutex_);
                condition_.wait(lock, [this] {
                    return closed_ || !events_.empty();
                });
                if (events_.empty()) {
                    return;
                }
                event = std::move(events_.front());
                events_.pop_front();
            }

            try {
                output_ << serialize_serve_event(event) << '\n' << std::flush;
                if (!output_) {
                    failed_ = true;
                }
            } catch (...) {
                failed_ = true;
            }
        }
    }

    std::ostream& output_;
    mutable std::mutex mutex_;
    std::condition_variable condition_;
    std::deque<ServeEvent> events_;
    bool closed_{};
    std::atomic_bool failed_{};
    std::thread writer_;
};

}  // namespace

int run_stdio_server(
    IServeBackend& backend,
    std::istream& input,
    std::ostream& output
) {
    StdioEventSink sink(output);
    sink.emit({
        "ready",
        {},
        {
            {"capabilities", {"realtime", "file", "speaker"}},
            {"sampleRate", 16000},
        },
    });

    {
        ServeService service(backend, sink);
        for (std::string line; std::getline(input, line);) {
            try {
                auto request = parse_serve_request(line);
                const auto terminal = std::holds_alternative<ShutdownRequest>(request);
                service.submit(std::move(request));
                if (terminal) {
                    break;
                }
            } catch (const std::exception& error) {
                sink.emit({
                    "error",
                    {},
                    {
                        {"code", stable_error_code(error)},
                        {"recoverable", true},
                    },
                });
            }
        }
        service.shutdown();
    }

    sink.close();
    return sink.failed() ? 5 : 0;
}

int run_stdio_server(
    const AppConfig& config,
    const ModelManifest& manifest,
    const std::filesystem::path& sidecar_executable,
    std::istream& input,
    std::ostream& output
) {
    auto backend = make_native_serve_backend(config, manifest, sidecar_executable);
    return run_stdio_server(*backend, input, output);
}

}  // namespace portable
