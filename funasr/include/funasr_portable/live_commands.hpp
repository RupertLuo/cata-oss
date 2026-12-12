#pragma once

#include <chrono>
#include <filesystem>
#include <cstdint>
#include <string>
#include <vector>

#include "funasr_portable/live_artifacts.hpp"
#include "funasr_portable/nano_pipeline.hpp"
#include "funasr_portable/types.hpp"
#include "funasr_portable/nano_session.hpp"

namespace portable {

struct LiveSealedTrack {
    std::string source;
    std::uint64_t pcm_samples{};
    std::filesystem::path wav_path;
};

struct LiveSealingResult {
    NanoSessionSnapshot snapshot;
    std::vector<LiveSealedTrack> tracks;
};

struct LiveFinishResult {
    NanoSessionSnapshot snapshot;
    LiveArtifactManifest manifest;
    std::filesystem::path manifest_path;
};

LiveFinishResult finish_live_session(
    const std::filesystem::path& session_directory,
    LiveArtifactRequest request,
    NanoSidecarClient::TransportFactory transport_factory,
    std::chrono::milliseconds timeout,
    NanoSidecarClient::EventSink observer = {}
);

LiveSealingResult seal_live_session(const std::filesystem::path& output_directory);

int run_finish_live_command(
    const std::filesystem::path& output_directory,
    LiveArtifactRequest request,
    NanoSidecarClient::TransportFactory transport_factory,
    bool jsonl_events,
    std::chrono::milliseconds timeout = std::chrono::minutes(30)
);

int run_inspect_live_command(
    const std::filesystem::path& output_directory,
    bool jsonl_events
);

int run_seal_live_command(
    const std::filesystem::path& output_directory,
    bool jsonl_events
);

int run_recover_live_command(
    const AppConfig& config,
    const std::filesystem::path& output_directory,
    const std::filesystem::path& sidecar_executable,
    bool jsonl_events
);

}  // namespace portable
