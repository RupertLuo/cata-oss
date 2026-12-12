#pragma once

#include <array>
#include <cstdint>
#include <memory>

namespace portable {

using AecBlock = std::array<std::int16_t, 160>;

struct EchoCancellerStats {
    std::uint64_t processed_blocks{};
    std::uint64_t processing_failures{};
    double render_rms{};
    double capture_input_rms{};
    double capture_output_rms{};
};

class IEchoCanceller {
public:
    virtual ~IEchoCanceller() = default;
    virtual void reset() {}
    virtual AecBlock process(const AecBlock& render, const AecBlock& capture) = 0;
    virtual EchoCancellerStats stats() const noexcept = 0;
};

std::unique_ptr<IEchoCanceller> make_webrtc_echo_canceller(int delay_ms);
std::unique_ptr<IEchoCanceller> make_bypass_echo_canceller();

}  // namespace portable
