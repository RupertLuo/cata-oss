#pragma once

#include <cstdint>
#include <deque>
#include <vector>

namespace portable::detail {

inline std::vector<std::int16_t> drain_capture_packets(
    std::deque<std::vector<std::int16_t>>& packets
) {
    std::size_t sample_count = 0;
    for (const auto& packet : packets) {
        sample_count += packet.size();
    }

    std::vector<std::int16_t> samples;
    samples.reserve(sample_count);
    while (!packets.empty()) {
        auto& packet = packets.front();
        samples.insert(samples.end(), packet.begin(), packet.end());
        packets.pop_front();
    }
    return samples;
}

}  // namespace portable::detail
