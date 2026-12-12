#pragma once

#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

#include "funasr_portable/nano_session.hpp"

namespace portable {

struct LiveArtifact {
    std::string role;
    std::string source;
    std::filesystem::path path;
    std::string container;
    std::string codec;
    int sample_rate{};
    int channels{};
    std::uint64_t duration_samples{};
    std::uint64_t byte_size{};
    std::string sha256;
    bool operator==(const LiveArtifact&) const = default;
};

struct LiveArtifactManifest {
    int schema_version{1};
    std::string session_id;
    std::vector<LiveArtifact> artifacts;
    bool operator==(const LiveArtifactManifest&) const = default;
};

struct LiveArtifactRequest {
    bool mixed_m4a{true};
    bool operator==(const LiveArtifactRequest&) const = default;
};

struct LiveArtifactPublication {
    NanoSessionSnapshot snapshot;
    LiveArtifactManifest manifest;
    std::filesystem::path manifest_path;
};

std::optional<LiveArtifactManifest> load_live_artifact_manifest(
    const std::filesystem::path& session_directory
);
void commit_live_artifact_manifest(
    const std::filesystem::path& session_directory,
    const LiveArtifactManifest& manifest
);
LiveArtifactPublication publish_live_artifacts(
    const std::filesystem::path& session_directory,
    LiveArtifactRequest request
);

}  // namespace portable
