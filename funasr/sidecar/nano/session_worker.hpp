#pragma once

#include <chrono>
#include <cstdint>
#include <filesystem>
#include <functional>
#include <memory>
#include <string>
#include <vector>

#include "funasr_portable/nano_protocol.hpp"
#include "nano_recognizer.hpp"
#include "vad_segmenter.hpp"

namespace nano_sidecar {

struct SessionAudioInput {
    std::string source;
    std::filesystem::path audio_path;
    std::unique_ptr<IVadSegmenter> vad;
};

class SessionWorker {
public:
    using EventSink = std::function<void(portable::NanoProtocolMessage)>;

    SessionWorker(
        std::filesystem::path session_directory,
        std::string session_id,
        std::unique_ptr<IVadSegmenter> vad,
        std::unique_ptr<INanoRecognizer> recognizer,
        EventSink sink
    );
    SessionWorker(
        std::filesystem::path session_directory,
        std::string session_id,
        std::vector<SessionAudioInput> inputs,
        std::unique_ptr<INanoRecognizer> recognizer,
        EventSink sink
    );
    ~SessionWorker();
    SessionWorker(const SessionWorker&) = delete;
    SessionWorker& operator=(const SessionWorker&) = delete;

    void audio_appended(std::uint64_t durable_end_sample);
    void stop(std::uint64_t durable_end_sample);
    void abort();
    bool wait_until_drained(std::chrono::milliseconds timeout);

private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace nano_sidecar
