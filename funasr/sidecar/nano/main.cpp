#include <cstring>
#include <chrono>
#include <filesystem>
#include <iostream>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>
#include <fstream>

#include <nlohmann/json.hpp>

#include "sherpa-onnx/c-api/c-api.h"
#include "nano_recognizer.hpp"
#include "protocol.hpp"
#include "session_worker.hpp"
#include "vad_segmenter.hpp"

namespace {

constexpr std::string_view kSidecarVersion = "1";
constexpr std::string_view kProtocolVersion = "1";

void print_version() {
    std::cout << "{\"executable\":\"funasr-nano-sidecar\","
              << "\"sidecarVersion\":\"" << kSidecarVersion << "\","
              << "\"protocolSchemaVersion\":" << kProtocolVersion << ","
              << "\"sherpaOnnxVersion\":\"" << SherpaOnnxGetVersionStr() << "\","
              << "\"onnxRuntimeVersion\":\"1.27.0\"}"
              << std::endl;
}

}  // namespace

int main(int argc, char** argv) {
    if (argc == 2 && std::strcmp(argv[1], "--version") == 0) {
        print_version();
        return 0;
    }
    std::filesystem::path model_root;
    if (argc == 3 && std::strcmp(argv[1], "--model-root") == 0) {
        model_root = std::filesystem::absolute(argv[2]).lexically_normal();
    } else {
        const auto executable = std::filesystem::absolute(argv[0]).lexically_normal();
        model_root = executable.parent_path() / "models/nano";
    }

    try {
        portable::NanoProtocolStreamValidator validator(portable::NanoProtocolRole::command);
        std::unique_ptr<nano_sidecar::SessionWorker> worker;
        std::mutex output_mutex;
        bool stop_requested = false;
        const auto emit = [&](portable::NanoProtocolMessage event) {
            std::lock_guard lock(output_mutex);
            std::cout << nano_sidecar::serialize(event) << std::endl;
        };

        std::string line;
        while (std::getline(std::cin, line)) {
            if (line.empty()) continue;
            const auto command = nano_sidecar::parse_command(line);
            validator.accept(command);
            if (command.type == "start") {
                if (worker) throw std::runtime_error("Nano sidecar session already started");
                const auto session_path = command.fields.at("sessionPath").get<std::string>();
                std::uint64_t resume_sample = 0;
                nlohmann::json checkpoint_value = nlohmann::json::object();
                const auto checkpoint = std::filesystem::path(session_path) / "nano-sidecar.json";
                if (std::filesystem::is_regular_file(checkpoint)) {
                    std::ifstream input(checkpoint);
                    checkpoint_value = nlohmann::json::parse(input);
                    if (checkpoint_value.value("schema", 0) == 1 &&
                        checkpoint_value.value("sessionId", std::string{}) == command.session_id) {
                        resume_sample = checkpoint_value.value("vadResumeSample", 0ULL);
                    }
                }
                auto recognizer = std::make_unique<nano_sidecar::SherpaNanoRecognizer>(
                    model_root / "sherpa-onnx-funasr-nano-int8-2025-12-30"
                );
                const auto directory = std::filesystem::path(session_path);
                const auto microphone_path = directory / "audio-microphone.pcm";
                const auto system_path = directory / "audio-system.pcm";
                if (std::filesystem::is_regular_file(microphone_path) &&
                    std::filesystem::is_regular_file(system_path)) {
                    const auto states = checkpoint_value.value(
                        "sources", nlohmann::json::object()
                    );
                    const auto resume_for = [&](const std::string& source) {
                        return states.value(source, nlohmann::json::object())
                            .value("vadResumeSample", resume_sample);
                    };
                    std::vector<nano_sidecar::SessionAudioInput> inputs;
                    inputs.push_back({
                        "microphone",
                        microphone_path,
                        std::make_unique<nano_sidecar::SileroVadSegmenter>(
                            model_root / "silero_vad.onnx", resume_for("microphone")
                        ),
                    });
                    inputs.push_back({
                        "system",
                        system_path,
                        std::make_unique<nano_sidecar::SileroVadSegmenter>(
                            model_root / "silero_vad.onnx", resume_for("system")
                        ),
                    });
                    worker = std::make_unique<nano_sidecar::SessionWorker>(
                        directory, command.session_id, std::move(inputs),
                        std::move(recognizer), emit
                    );
                } else {
                    auto vad = std::make_unique<nano_sidecar::SileroVadSegmenter>(
                        model_root / "silero_vad.onnx", resume_sample
                    );
                    worker = std::make_unique<nano_sidecar::SessionWorker>(
                        directory, command.session_id, std::move(vad),
                        std::move(recognizer), emit
                    );
                }
                portable::NanoProtocolMessage ready;
                ready.session_id = command.session_id;
                ready.event_id = "ready:0";
                ready.type = "ready";
                ready.fields["ackedSample"] = 0;
                ready.fields["vadConsumedSample"] = 0;
                ready.fields["completedSequence"] = 0;
                emit(std::move(ready));
                const auto durable_end =
                    command.fields.at("durableEndSample").get<std::uint64_t>();
                if (durable_end != 0) worker->audio_appended(durable_end);
            } else {
                if (!worker) throw std::runtime_error("Nano sidecar session has not started");
                if (command.type == "audio.appended") {
                    worker->audio_appended(command.fields.at("endSample").get<std::uint64_t>());
                } else if (command.type == "stop") {
                    stop_requested = true;
                    worker->stop(command.fields.at("endSample").get<std::uint64_t>());
                } else if (command.type == "abort") {
                    worker->abort();
                    return 0;
                }
            }
        }
        if (worker && stop_requested) {
            while (!worker->wait_until_drained(std::chrono::seconds(1))) {
            }
        } else if (worker) {
            worker->abort();
        }
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "funasr-nano-sidecar: " << error.what() << std::endl;
        return 65;
    }
}
