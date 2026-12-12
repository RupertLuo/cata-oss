#pragma once

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <memory>

#include "funasr_portable/echo_canceller.hpp"

namespace portable {

struct ConferenceSynchronizationStats;
using AecDiagnosticStats = EchoCancellerStats;

struct AecDiagnosticFrame {
    AecBlock system{};
    AecBlock microphone_raw{};
    AecBlock microphone_clean{};
    AecBlock mixed{};
    std::size_t logical_samples{};
};

class IAecDiagnosticSink {
public:
    virtual ~IAecDiagnosticSink() = default;
    // Optional session lifecycle hooks preserve source compatibility for legacy sinks.
    virtual void reset() {}
    virtual void abort() noexcept {}
    virtual void record(const AecDiagnosticFrame& frame) = 0;
    // Existing implementations need only provide this overload.
    virtual void finish(const AecDiagnosticStats& stats) = 0;
    virtual void finish(
        const AecDiagnosticStats& stats,
        const ConferenceSynchronizationStats& synchronization
    ) {
        (void)synchronization;
        finish(stats);
    }
};

std::unique_ptr<IAecDiagnosticSink> make_wav_aec_diagnostics(
    const std::filesystem::path& output_directory,
    bool enabled,
    int initial_delay_ms
);

}  // namespace portable
