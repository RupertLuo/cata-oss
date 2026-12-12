#include <doctest/doctest.h>

#include <stdexcept>

#include "funasr_portable/echo_canceller.hpp"

TEST_CASE("bypass echo canceller preserves capture") {
    portable::AecBlock render{};
    portable::AecBlock capture{};
    capture.fill(1234);

    auto bypass = portable::make_bypass_echo_canceller();

    CHECK(bypass->process(render, capture) == capture);
    CHECK(bypass->stats().processed_blocks == 1);
}

TEST_CASE("WebRTC echo canceller accepts one silent block") {
#if defined(__APPLE__) || defined(_WIN32)
    auto aec = portable::make_webrtc_echo_canceller(50);

    CHECK(aec->process({}, {}) == portable::AecBlock{});
    CHECK(aec->stats().processed_blocks == 1);
#else
    CHECK_THROWS_WITH(
        portable::make_webrtc_echo_canceller(50),
        "WebRTC AEC is unavailable on this platform"
    );
#endif
}

TEST_CASE("WebRTC echo canceller reset clears adaptive session statistics") {
#if defined(__APPLE__) || defined(_WIN32)
    auto aec = portable::make_webrtc_echo_canceller(50);
    portable::AecBlock render{};
    portable::AecBlock capture{};
    render.fill(1000);
    capture.fill(2000);
    (void)aec->process(render, capture);
    REQUIRE(aec->stats().processed_blocks == 1);
    REQUIRE(aec->stats().render_rms > 0.0);

    aec->reset();

    const auto stats = aec->stats();
    CHECK(stats.processed_blocks == 0);
    CHECK(stats.processing_failures == 0);
    CHECK(stats.render_rms == doctest::Approx(0.0));
    CHECK(stats.capture_input_rms == doctest::Approx(0.0));
    CHECK(stats.capture_output_rms == doctest::Approx(0.0));
#else
    CHECK_THROWS_WITH(
        portable::make_webrtc_echo_canceller(50),
        "WebRTC AEC is unavailable on this platform"
    );
#endif
}

TEST_CASE("WebRTC echo canceller rejects unsupported delay") {
    CHECK_THROWS_AS(portable::make_webrtc_echo_canceller(-1), std::invalid_argument);
    CHECK_THROWS_AS(portable::make_webrtc_echo_canceller(501), std::invalid_argument);
}
