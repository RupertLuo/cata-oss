#include <doctest/doctest.h>

#include <cstdint>
#include <deque>
#include <vector>

#include "../src/audio/capture_packet_queue.hpp"

TEST_CASE("draining capture packets coalesces the complete backlog") {
    std::deque<std::vector<std::int16_t>> packets{
        {1, 2},
        {3},
        {4, 5, 6},
    };

    const auto samples = portable::detail::drain_capture_packets(packets);

    CHECK(samples == std::vector<std::int16_t>{1, 2, 3, 4, 5, 6});
    CHECK(packets.empty());
}
