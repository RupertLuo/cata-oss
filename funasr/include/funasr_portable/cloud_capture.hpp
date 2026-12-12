#pragma once

#include "funasr_portable/serve.hpp"
#include "funasr_portable/live_artifacts.hpp"

namespace portable {

// Captures durable PCM without loading an ASR model or starting a sidecar.
// Events describe audio availability, never transcript completion.
std::unique_ptr<IServeBackend> make_cloud_capture_backend();
bool is_cloud_capture_session(const std::filesystem::path& directory);
LiveArtifactPublication publish_cloud_capture_artifacts(
    const std::filesystem::path& directory, LiveArtifactRequest request
);

}  // namespace portable
