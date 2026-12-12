#include <doctest/doctest.h>

#ifdef _WIN32
#include <Windows.h>
#include <audioclient.h>
#endif

#include <chrono>
#include <cstdint>
#include <deque>
#include <limits>
#include <optional>
#include <string_view>
#include <tuple>
#include <utility>
#include <vector>

#include "funasr_portable/capture.hpp"

#ifdef _WIN32
namespace portable::detail {

using WasapiQueuedPacket = std::pair<CapturePacket, bool>;

enum class WasapiQueueTerminal {
    clean_stop,
    explicit_abort,
    timestamp_error,
};

std::int64_t wasapi_qpc_position_to_ns(std::uint64_t qpc_position) noexcept;
std::string_view wasapi_buffer_error(std::uint32_t buffer_flags) noexcept;
std::optional<WasapiQueuedPacket> make_wasapi_capture_packet(
    std::vector<std::int16_t> samples,
    std::uint64_t qpc_position,
    std::uint32_t buffer_flags
);
CapturePacket drain_wasapi_capture_packets(
    std::deque<WasapiQueuedPacket>& packets
);
bool enqueue_wasapi_capture_packet(
    std::deque<WasapiQueuedPacket>& packets,
    WasapiQueuedPacket packet,
    std::size_t max_queued_packets,
    bool& pending_discontinuity
);
void clear_wasapi_capture_packets(
    std::deque<WasapiQueuedPacket>& packets,
    bool& pending_discontinuity
) noexcept;
void begin_wasapi_capture_session(
    std::deque<WasapiQueuedPacket>& packets,
    bool& pending_discontinuity
) noexcept;
std::uint64_t finish_wasapi_capture_session(
    std::deque<WasapiQueuedPacket>& packets,
    bool& pending_discontinuity,
    WasapiQueueTerminal terminal
) noexcept;

}  // namespace portable::detail
#endif

namespace {

class LegacyCapture final : public portable::IAudioCapture {
public:
    explicit LegacyCapture(std::vector<std::int16_t> samples)
        : samples_(std::move(samples)) {}

    void start() override {}

    portable::CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds
    ) override {
        samples = samples_;
        return portable::CaptureReadState::Data;
    }

    void stop() noexcept override { stopped_ = true; }
    std::string error() const override { return {}; }
    std::uint64_t dropped_frames() const noexcept override { return 0; }
    bool stopped() const noexcept { return stopped_; }

private:
    std::vector<std::int16_t> samples_;
    bool stopped_{};
};

}  // namespace

TEST_CASE("timestamped capture read adapts legacy sequential sources") {
    LegacyCapture capture({1, 2, 3});
    portable::CapturePacket packet{
        .samples = {99},
        .first_sample_time_ns = 123,
        .sample_rate = 48000,
        .native_timestamp = true,
    };

    CHECK(capture.read_packet(packet, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Data);
    CHECK(packet.samples == std::vector<std::int16_t>{1, 2, 3});
    CHECK_FALSE(packet.first_sample_time_ns.has_value());
    CHECK_FALSE(packet.native_timestamp);
    CHECK(packet.sample_rate == 16000);
}

TEST_CASE("capture abort defaults to stopping source-compatible adapters") {
    LegacyCapture capture({1});

    capture.abort();

    CHECK(capture.stopped());
}

#ifdef _WIN32
TEST_CASE("timestamped capture converts WASAPI QPC positions without overflow") {
    CHECK(portable::detail::wasapi_qpc_position_to_ns(12'345'678) ==
          1'234'567'800);
    CHECK(portable::detail::wasapi_qpc_position_to_ns(
              std::numeric_limits<std::uint64_t>::max()
          ) == std::numeric_limits<std::int64_t>::max());
}

TEST_CASE("timestamped capture drains WASAPI packets from the first represented sample") {
    std::deque<portable::detail::WasapiQueuedPacket> packets;
    auto empty = portable::detail::make_wasapi_capture_packet({}, 100, 0);
    auto first = portable::detail::make_wasapi_capture_packet({1, 2}, 200, 0);
    auto second = portable::detail::make_wasapi_capture_packet({3}, 300, 0);
    REQUIRE(empty.has_value());
    REQUIRE(first.has_value());
    REQUIRE(second.has_value());
    packets.push_back(std::move(*empty));
    packets.push_back(std::move(*first));
    packets.push_back(std::move(*second));

    const auto packet = portable::detail::drain_wasapi_capture_packets(packets);

    CHECK(packet.samples == std::vector<std::int16_t>{1, 2, 3});
    REQUIRE(packet.first_sample_time_ns.has_value());
    CHECK(*packet.first_sample_time_ns == 20'000);
    CHECK(packet.sample_rate == 16000);
    CHECK(packet.native_timestamp);
    CHECK(packets.empty());
}

TEST_CASE("timestamped capture rejects WASAPI timestamp errors") {
    const auto timestamp_error = portable::detail::make_wasapi_capture_packet(
        {1, 2}, 200, AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR
    );
    const auto silent_timestamp_error =
        portable::detail::make_wasapi_capture_packet(
            {0, 0}, 300,
            AUDCLNT_BUFFERFLAGS_SILENT | AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR
        );

    CHECK_FALSE(timestamp_error.has_value());
    CHECK_FALSE(silent_timestamp_error.has_value());
    CHECK(portable::detail::wasapi_buffer_error(
              AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR
          ) == "capture_timestamp_unreliable");
    CHECK(portable::detail::wasapi_buffer_error(0).empty());
}

TEST_CASE("timestamped capture preserves WASAPI discontinuity boundaries") {
    std::deque<portable::detail::WasapiQueuedPacket> packets;
    for (auto [samples, qpc, flags] : {
             std::tuple{std::vector<std::int16_t>{1}, std::uint64_t{100}, std::uint32_t{0}},
             std::tuple{std::vector<std::int16_t>{2}, std::uint64_t{200},
                        std::uint32_t{AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY}},
             std::tuple{std::vector<std::int16_t>{3}, std::uint64_t{300}, std::uint32_t{0}},
         }) {
        auto queued = portable::detail::make_wasapi_capture_packet(
            std::move(samples), qpc, flags
        );
        REQUIRE(queued.has_value());
        packets.push_back(std::move(*queued));
    }

    const auto before_boundary =
        portable::detail::drain_wasapi_capture_packets(packets);
    CHECK(before_boundary.samples == std::vector<std::int16_t>{1});
    REQUIRE(before_boundary.first_sample_time_ns.has_value());
    CHECK(*before_boundary.first_sample_time_ns == 10'000);
    CHECK(packets.size() == 2);

    const auto after_boundary =
        portable::detail::drain_wasapi_capture_packets(packets);
    CHECK(after_boundary.samples == std::vector<std::int16_t>{2, 3});
    REQUIRE(after_boundary.first_sample_time_ns.has_value());
    CHECK(*after_boundary.first_sample_time_ns == 20'000);
    CHECK(packets.empty());
}

TEST_CASE("timestamped capture handles leading and consecutive discontinuities") {
    std::deque<portable::detail::WasapiQueuedPacket> packets;
    for (auto [sample, qpc, flags] : {
             std::tuple{std::int16_t{1}, std::uint64_t{100},
                        std::uint32_t{AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY}},
             std::tuple{std::int16_t{2}, std::uint64_t{200},
                        std::uint32_t{AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY}},
             std::tuple{std::int16_t{3}, std::uint64_t{300}, std::uint32_t{0}},
         }) {
        auto queued = portable::detail::make_wasapi_capture_packet(
            {sample}, qpc, flags
        );
        REQUIRE(queued.has_value());
        packets.push_back(std::move(*queued));
    }

    const auto leading = portable::detail::drain_wasapi_capture_packets(packets);
    CHECK(leading.samples == std::vector<std::int16_t>{1});
    REQUIRE(leading.first_sample_time_ns.has_value());
    CHECK(*leading.first_sample_time_ns == 10'000);

    const auto consecutive =
        portable::detail::drain_wasapi_capture_packets(packets);
    CHECK(consecutive.samples == std::vector<std::int16_t>{2, 3});
    REQUIRE(consecutive.first_sample_time_ns.has_value());
    CHECK(*consecutive.first_sample_time_ns == 20'000);
    CHECK(packets.empty());
}

TEST_CASE("timestamped capture clean stop retains packets for read drain") {
    std::deque<portable::detail::WasapiQueuedPacket> packets;
    bool pending_discontinuity = false;
    auto first = portable::detail::make_wasapi_capture_packet({1, 2}, 100, 0);
    auto second = portable::detail::make_wasapi_capture_packet({3}, 200, 0);
    REQUIRE(first.has_value());
    REQUIRE(second.has_value());
    CHECK(portable::detail::enqueue_wasapi_capture_packet(
        packets, std::move(*first), 2, pending_discontinuity
    ));
    CHECK(portable::detail::enqueue_wasapi_capture_packet(
        packets, std::move(*second), 2, pending_discontinuity
    ));

    CHECK(portable::detail::finish_wasapi_capture_session(
        packets,
        pending_discontinuity,
        portable::detail::WasapiQueueTerminal::clean_stop
    ) == 0);
    CHECK(packets.size() == 2);

    const auto drained = portable::detail::drain_wasapi_capture_packets(packets);
    CHECK(drained.samples == std::vector<std::int16_t>{1, 2, 3});
    CHECK(drained.first_sample_time_ns == 10'000);
    CHECK(packets.empty());
}

TEST_CASE("timestamped capture new start clears undrained WASAPI packets") {
    std::deque<portable::detail::WasapiQueuedPacket> packets;
    bool pending_discontinuity = true;
    auto old = portable::detail::make_wasapi_capture_packet({1, 2}, 100, 0);
    REQUIRE(old.has_value());
    packets.push_back(std::move(*old));

    CHECK(portable::detail::finish_wasapi_capture_session(
        packets,
        pending_discontinuity,
        portable::detail::WasapiQueueTerminal::clean_stop
    ) == 0);
    portable::detail::begin_wasapi_capture_session(
        packets, pending_discontinuity
    );

    CHECK(packets.empty());
    CHECK_FALSE(pending_discontinuity);
}

TEST_CASE("timestamped capture terminal discard accounts queued WASAPI samples") {
    std::deque<portable::detail::WasapiQueuedPacket> packets;
    bool pending_discontinuity = true;
    auto first = portable::detail::make_wasapi_capture_packet({1, 2}, 100, 0);
    auto second = portable::detail::make_wasapi_capture_packet({3}, 200, 0);
    REQUIRE(first.has_value());
    REQUIRE(second.has_value());
    packets.push_back(std::move(*first));
    packets.push_back(std::move(*second));

    CHECK(portable::detail::finish_wasapi_capture_session(
        packets,
        pending_discontinuity,
        portable::detail::WasapiQueueTerminal::timestamp_error
    ) == 3);

    CHECK(packets.empty());
    CHECK_FALSE(pending_discontinuity);

    auto aborted = portable::detail::make_wasapi_capture_packet({4, 5}, 300, 0);
    REQUIRE(aborted.has_value());
    packets.push_back(std::move(*aborted));
    CHECK(portable::detail::finish_wasapi_capture_session(
        packets,
        pending_discontinuity,
        portable::detail::WasapiQueueTerminal::explicit_abort
    ) == 2);
    CHECK(packets.empty());
}

TEST_CASE("timestamped capture separates the first packet accepted after queue drops") {
    std::deque<portable::detail::WasapiQueuedPacket> packets;
    bool pending_discontinuity = false;
    constexpr std::size_t capacity = 2;

    for (auto [sample, qpc, flags] : {
             std::tuple{std::int16_t{1}, std::uint64_t{100}, std::uint32_t{0}},
             std::tuple{std::int16_t{2}, std::uint64_t{200},
                        std::uint32_t{AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY}},
         }) {
        auto packet = portable::detail::make_wasapi_capture_packet(
            {sample}, qpc, flags
        );
        REQUIRE(packet.has_value());
        CHECK(portable::detail::enqueue_wasapi_capture_packet(
            packets, std::move(*packet), capacity, pending_discontinuity
        ));
    }

    for (auto [sample, qpc] : {
             std::pair{std::int16_t{3}, std::uint64_t{300}},
             std::pair{std::int16_t{4}, std::uint64_t{400}},
         }) {
        auto dropped = portable::detail::make_wasapi_capture_packet(
            {sample}, qpc, 0
        );
        REQUIRE(dropped.has_value());
        CHECK_FALSE(portable::detail::enqueue_wasapi_capture_packet(
            packets, std::move(*dropped), capacity, pending_discontinuity
        ));
        CHECK(pending_discontinuity);
    }

    const auto before_retained_tail =
        portable::detail::drain_wasapi_capture_packets(packets);
    CHECK(before_retained_tail.samples == std::vector<std::int16_t>{1});
    CHECK(packets.size() == 1);

    auto accepted = portable::detail::make_wasapi_capture_packet({5}, 500, 0);
    REQUIRE(accepted.has_value());
    CHECK(portable::detail::enqueue_wasapi_capture_packet(
        packets, std::move(*accepted), capacity, pending_discontinuity
    ));
    CHECK_FALSE(pending_discontinuity);

    const auto retained_tail =
        portable::detail::drain_wasapi_capture_packets(packets);
    CHECK(retained_tail.samples == std::vector<std::int16_t>{2});
    REQUIRE(retained_tail.first_sample_time_ns.has_value());
    CHECK(*retained_tail.first_sample_time_ns == 20'000);

    const auto after_drops =
        portable::detail::drain_wasapi_capture_packets(packets);
    CHECK(after_drops.samples == std::vector<std::int16_t>{5});
    REQUIRE(after_drops.first_sample_time_ns.has_value());
    CHECK(*after_drops.first_sample_time_ns == 50'000);
    CHECK(packets.empty());
}

TEST_CASE("timestamped capture WASAPI sources opt in to native timestamps") {
    const portable::WasapiCapture microphone(
        "default", portable::WasapiCaptureMode::microphone
    );
    const portable::WasapiCapture loopback(
        "default", portable::WasapiCaptureMode::system_loopback
    );

    CHECK(microphone.provides_native_timestamps());
    CHECK(loopback.provides_native_timestamps());
}
#endif
