#include <doctest/doctest.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <memory>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "funasr_portable/capture.hpp"
#include "funasr_portable/conference_timeline.hpp"
#include "funasr_portable/echo_canceller.hpp"

namespace {

std::filesystem::path capture_diagnostic_temp_dir(const std::string& name) {
    const auto path = std::filesystem::temp_directory_path() / name;
    std::error_code error;
    std::filesystem::remove_all(path, error);
    std::filesystem::create_directories(path);
    return path;
}

class SessionChunkCapture final : public portable::IAudioCapture {
public:
    explicit SessionChunkCapture(std::vector<std::size_t> session_samples)
        : session_samples_(std::move(session_samples)) {}

    void start() override {
        remaining_ = session_samples_.at(session_index_++);
    }

    portable::CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds
    ) override {
        samples.clear();
        if (remaining_ == 0) return portable::CaptureReadState::Finished;
        const auto count = std::min<std::size_t>(remaining_, 160);
        samples.assign(count, 1000);
        remaining_ -= count;
        return portable::CaptureReadState::Data;
    }

    void stop() noexcept override {}
    std::string error() const override { return {}; }
    std::uint64_t dropped_frames() const noexcept override { return 0; }

private:
    std::vector<std::size_t> session_samples_;
    std::size_t session_index_{};
    std::size_t remaining_{};
};

class StartTrackingCapture final : public portable::IAudioCapture {
public:
    explicit StartTrackingCapture(int failing_starts = 0)
        : failing_starts_(failing_starts) {}

    void start() override {
        ++start_count;
        if (failing_starts_ > 0) {
            --failing_starts_;
            throw std::runtime_error("synthetic capture start failure");
        }
    }

    portable::CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds
    ) override {
        samples.clear();
        return portable::CaptureReadState::Finished;
    }

    void stop() noexcept override { ++stop_count; }
    std::string error() const override { return {}; }
    std::uint64_t dropped_frames() const noexcept override { return 0; }

    int start_count{};
    int stop_count{};

private:
    int failing_starts_{};
};

class ThreadedSessionCapture final : public portable::IAudioCapture {
public:
    ThreadedSessionCapture(
        std::string name,
        std::vector<std::string>& events,
        int fail_on_start = 0
    ) : name_(std::move(name)),
        events_(events),
        fail_on_start_(fail_on_start) {}

    ~ThreadedSessionCapture() override { stop(); }

    void start() override {
        if (worker_.joinable()) {
            throw std::logic_error(name_ + " capture is already started");
        }
        ++start_count;
        events_.push_back(name_ + ".start." + std::to_string(start_count));
        stop_requested_.store(false, std::memory_order_release);
        worker_ = std::thread([this] {
            while (!stop_requested_.load(std::memory_order_acquire)) {
                std::this_thread::yield();
            }
        });
        if (start_count == fail_on_start_) {
            throw std::runtime_error(name_ + " restart failure");
        }
    }

    portable::CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds
    ) override {
        samples.clear();
        return portable::CaptureReadState::Timeout;
    }

    void stop() noexcept override {
        if (!worker_.joinable()) return;
        events_.push_back(name_ + ".stop." + std::to_string(start_count));
        stop_requested_.store(true, std::memory_order_release);
        worker_.join();
        events_.push_back(name_ + ".join." + std::to_string(start_count));
    }

    std::string error() const override { return {}; }
    std::uint64_t dropped_frames() const noexcept override { return 0; }
    bool running() const noexcept { return worker_.joinable(); }

    int start_count{};

private:
    std::string name_;
    std::vector<std::string>& events_;
    int fail_on_start_{};
    std::atomic_bool stop_requested_{false};
    std::thread worker_;
};

class ChangingAuthorityCapture final : public portable::IAudioCapture {
public:
    explicit ChangingAuthorityCapture(std::vector<bool> authority)
        : authority_(std::move(authority)) {}

    void start() override { ++start_count_; }
    portable::CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds
    ) override {
        samples.clear();
        return portable::CaptureReadState::Finished;
    }
    bool provides_native_timestamps() const noexcept override {
        return authority_.at(start_count_);
    }
    void stop() noexcept override {}
    std::string error() const override { return {}; }
    std::uint64_t dropped_frames() const noexcept override { return 0; }

private:
    std::vector<bool> authority_;
    mutable std::size_t start_count_{};
};

class RollbackDiagnosticSink final : public portable::IAecDiagnosticSink {
public:
    void reset() override {
        ++reset_count;
        if (fail_reset) throw std::runtime_error("synthetic diagnostic reset failure");
    }

    void abort() noexcept override { ++abort_count; }
    void record(const portable::AecDiagnosticFrame&) override {}
    void finish(const portable::EchoCancellerStats&) override { ++finish_count; }

    bool fail_reset{};
    int reset_count{};
    int abort_count{};
    int finish_count{};
};

class ChunkCapture final : public portable::IAudioCapture {
public:
    ChunkCapture(
        std::size_t total_samples,
        std::size_t chunk_samples,
        int initial_timeouts,
        std::int16_t value = 1000,
        std::uint64_t dropped = 0
    )
        : remaining_(total_samples),
          chunk_samples_(chunk_samples),
          initial_timeouts_(initial_timeouts),
          value_(value),
          dropped_(dropped) {}

    void start() override {}

    portable::CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds
    ) override {
        samples.clear();
        if (initial_timeouts_ > 0) {
            --initial_timeouts_;
            return portable::CaptureReadState::Timeout;
        }
        if (remaining_ == 0) return portable::CaptureReadState::Finished;
        const auto count = std::min(remaining_, chunk_samples_);
        samples.assign(count, value_);
        remaining_ -= count;
        return portable::CaptureReadState::Data;
    }

    void stop() noexcept override {}
    std::string error() const override { return {}; }
    std::uint64_t dropped_frames() const noexcept override { return dropped_; }

private:
    std::size_t remaining_;
    std::size_t chunk_samples_;
    int initial_timeouts_;
    std::int16_t value_;
    std::uint64_t dropped_;
};

class TimestampedCapture final : public portable::IAudioCapture {
public:
    explicit TimestampedCapture(
        std::vector<portable::CapturePacket> packets,
        std::vector<int> timeouts_before_packets = {},
        int final_timeouts = 0
    ) : packets_(std::move(packets)),
        timeouts_before_packets_(std::move(timeouts_before_packets)),
        final_timeouts_(final_timeouts) {
        if (timeouts_before_packets_.empty()) {
            timeouts_before_packets_.resize(packets_.size());
        }
    }

    void start() override {}

    portable::CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds
    ) override {
        portable::CapturePacket packet;
        const auto state = next_packet(packet);
        samples = std::move(packet.samples);
        return state;
    }

    portable::CaptureReadState read_packet(
        portable::CapturePacket& packet,
        std::chrono::milliseconds
    ) override {
        ++read_packet_calls;
        return next_packet(packet);
    }

    bool provides_native_timestamps() const noexcept override { return true; }

    void stop() noexcept override {}
    std::string error() const override { return {}; }
    std::uint64_t dropped_frames() const noexcept override { return 0; }

    int read_packet_calls{};

private:
    portable::CaptureReadState next_packet(portable::CapturePacket& packet) {
        packet = {};
        if (next_ < packets_.size() && timeouts_before_packets_[next_] > 0) {
            --timeouts_before_packets_[next_];
            return portable::CaptureReadState::Timeout;
        }
        if (next_ == packets_.size()) {
            if (final_timeouts_ > 0) {
                --final_timeouts_;
                return portable::CaptureReadState::Timeout;
            }
            return portable::CaptureReadState::Finished;
        }
        packet = packets_[next_++];
        return portable::CaptureReadState::Data;
    }

    std::vector<portable::CapturePacket> packets_;
    std::vector<int> timeouts_before_packets_;
    std::size_t next_{};
    int final_timeouts_{};
};

class SpyEchoCanceller final : public portable::IEchoCanceller {
public:
    portable::AecBlock process(
        const portable::AecBlock& render,
        const portable::AecBlock& capture
    ) override {
        renders.push_back(render);
        captures.push_back(capture);
        ++stats_.processed_blocks;
        portable::AecBlock clean{};
        clean.fill(2000);
        return clean;
    }

    portable::EchoCancellerStats stats() const noexcept override { return stats_; }

    std::vector<portable::AecBlock> renders;
    std::vector<portable::AecBlock> captures;

private:
    portable::EchoCancellerStats stats_;
};

class SessionResetEchoCanceller final : public portable::IEchoCanceller {
public:
    explicit SessionResetEchoCanceller(
        std::vector<std::string>* events = nullptr
    ) : events_(events) {}

    void reset() override {
        ++reset_count;
        stats_ = {};
        if (events_ != nullptr) {
            events_->push_back("aec.reset." + std::to_string(reset_count));
        }
    }

    portable::AecBlock process(
        const portable::AecBlock&,
        const portable::AecBlock& capture
    ) override {
        ++stats_.processed_blocks;
        return capture;
    }

    portable::EchoCancellerStats stats() const noexcept override { return stats_; }

    int reset_count{};

private:
    std::vector<std::string>* events_{};
    portable::EchoCancellerStats stats_;
};

class RecordingDiagnosticSink final : public portable::IAecDiagnosticSink {
public:
    void reset() override {}

    void record(const portable::AecDiagnosticFrame& frame) override {
        ++record_count;
        logical_samples.push_back(frame.logical_samples);
    }

    void finish(
        const portable::EchoCancellerStats&,
        const portable::ConferenceSynchronizationStats& synchronization
    ) override {
        ++finish_count;
        final_synchronization = synchronization;
    }

    void finish(const portable::EchoCancellerStats&) override {
        ++finish_count;
    }

    int record_count{};
    int finish_count{};
    std::vector<std::size_t> logical_samples;
    portable::ConferenceSynchronizationStats final_synchronization;
};

class LegacyDiagnosticSink final : public portable::IAecDiagnosticSink {
public:
    void record(const portable::AecDiagnosticFrame&) override {}

    void finish(const portable::EchoCancellerStats&) override {
        ++finish_count;
    }

    int finish_count{};
};

class ReentrantDiagnosticSink final : public portable::IAecDiagnosticSink {
public:
    void reset() override {
        observe_stats();
        try {
            capture->start();
        } catch (const std::logic_error& error) {
            start_error = error.what();
        }
        try {
            portable::ConferenceAudioFrame frame;
            capture->read_channels(frame, std::chrono::milliseconds(0));
        } catch (const std::logic_error& error) {
            read_error = error.what();
        }
    }

    void record(const portable::AecDiagnosticFrame&) override {
        observe_stats();
    }

    void finish(const portable::EchoCancellerStats&) override {
        ++finish_count;
    }

    void finish(
        const portable::EchoCancellerStats&,
        const portable::ConferenceSynchronizationStats&
    ) override {
        observe_stats();
        ++finish_count;
    }

    portable::ConferenceCapture* capture{};
    int stats_count{};
    int finish_count{};
    std::string start_error;
    std::string read_error;

private:
    void observe_stats() {
        (void)capture->synchronization_stats();
        ++stats_count;
    }
};

class ThrowingFinishDiagnosticSink final : public portable::IAecDiagnosticSink {
public:
    void record(const portable::AecDiagnosticFrame&) override {}
    void finish(const portable::EchoCancellerStats&) override {}

    void finish(
        const portable::EchoCancellerStats&,
        const portable::ConferenceSynchronizationStats&
    ) override {
        ++finish_count;
        throw std::runtime_error("synthetic diagnostic finish failure");
    }

    int finish_count{};
};

class ThrowingEchoCanceller final : public portable::IEchoCanceller {
public:
    portable::AecBlock process(
        const portable::AecBlock&,
        const portable::AecBlock&
    ) override {
        throw std::runtime_error("aec_process_failed: synthetic");
    }

    portable::EchoCancellerStats stats() const noexcept override { return {}; }
};

class ThrowOnSecondEchoCanceller final : public portable::IEchoCanceller {
public:
    portable::AecBlock process(
        const portable::AecBlock&,
        const portable::AecBlock& capture
    ) override {
        ++process_count;
        if (process_count == 2) {
            throw std::runtime_error("aec_process_failed: tail synthetic");
        }
        return capture;
    }

    portable::EchoCancellerStats stats() const noexcept override { return {}; }

    int process_count{};
};

class TimeoutRecordingCapture final : public portable::IAudioCapture {
public:
    void start() override {}

    portable::CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds timeout
    ) override {
        samples.clear();
        observed_timeouts.push_back(timeout);
        return portable::CaptureReadState::Timeout;
    }

    void stop() noexcept override {}
    std::string error() const override { return {}; }
    std::uint64_t dropped_frames() const noexcept override { return 0; }

    std::vector<std::chrono::milliseconds> observed_timeouts;
};

class TerminalErrorCapture final : public portable::IAudioCapture {
public:
    void start() override {}

    portable::CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds timeout
    ) override {
        portable::CapturePacket packet;
        const auto state = read_packet(packet, timeout);
        samples = std::move(packet.samples);
        return state;
    }

    portable::CaptureReadState read_packet(
        portable::CapturePacket& packet,
        std::chrono::milliseconds
    ) override {
        ++read_count;
        packet = {};
        if (read_count == 1) {
            packet = portable::CapturePacket{
                .samples = std::vector<std::int16_t>(160, 3),
                .first_sample_time_ns = 0,
                .sample_rate = 16000,
                .native_timestamp = true,
            };
            return portable::CaptureReadState::Data;
        }
        last_error = "microphone_device_failed";
        return portable::CaptureReadState::Finished;
    }

    bool provides_native_timestamps() const noexcept override { return true; }
    void stop() noexcept override { ++stop_count; }
    std::string error() const override { return last_error; }
    std::uint64_t dropped_frames() const noexcept override { return 0; }

    int read_count{};
    int stop_count{};
    std::string last_error;
};

class BufferedTerminalErrorCapture final : public portable::IAudioCapture {
public:
    void start() override {}

    portable::CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds timeout
    ) override {
        portable::CapturePacket packet;
        const auto state = read_packet(packet, timeout);
        samples = std::move(packet.samples);
        return state;
    }

    portable::CaptureReadState read_packet(
        portable::CapturePacket& packet,
        std::chrono::milliseconds
    ) override {
        ++read_count;
        packet = {};
        if (read_count <= 2) {
            packet = portable::CapturePacket{
                .samples = std::vector<std::int16_t>(
                    160, static_cast<std::int16_t>(read_count == 1 ? 3 : 99)
                ),
                .first_sample_time_ns =
                    static_cast<std::int64_t>(read_count - 1) * 10'000'000,
                .sample_rate = 16000,
                .native_timestamp = true,
            };
            if (read_count == 2) {
                last_error = "microphone_buffered_device_failed";
            }
            return portable::CaptureReadState::Data;
        }
        return portable::CaptureReadState::Finished;
    }

    bool provides_native_timestamps() const noexcept override { return true; }
    void stop() noexcept override { ++stop_count; }
    std::string error() const override { return last_error; }
    std::uint64_t dropped_frames() const noexcept override { return 0; }

    int read_count{};
    int stop_count{};
    std::string last_error;
};

class LiveNativeCapture final : public portable::IAudioCapture {
public:
    void start() override {}

    portable::CaptureReadState read(
        std::vector<std::int16_t>& samples,
        std::chrono::milliseconds timeout
    ) override {
        portable::CapturePacket packet;
        const auto state = read_packet(packet, timeout);
        samples = std::move(packet.samples);
        return state;
    }

    portable::CaptureReadState read_packet(
        portable::CapturePacket& packet,
        std::chrono::milliseconds
    ) override {
        ++read_count;
        packet = {};
        if (read_count == 1) {
            packet = portable::CapturePacket{
                .samples = std::vector<std::int16_t>(480, 10),
                .first_sample_time_ns = 0,
                .sample_rate = 16000,
                .native_timestamp = true,
            };
            return portable::CaptureReadState::Data;
        }
        return portable::CaptureReadState::Timeout;
    }

    bool provides_native_timestamps() const noexcept override { return true; }
    void stop() noexcept override { ++stop_count; }
    std::string error() const override { return {}; }
    std::uint64_t dropped_frames() const noexcept override { return 0; }

    int read_count{};
    int stop_count{};
};

}  // namespace

TEST_CASE("conference capture preserves duration across unequal chunks and startup delay") {
    constexpr std::size_t duration_samples = 16000 * 12;
    auto mic = std::make_unique<ChunkCapture>(duration_samples, 1600, 0);
    auto system = std::make_unique<ChunkCapture>(duration_samples, 512, 3);
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    capture.start();

    std::size_t output_samples{};
    std::vector<std::int16_t> samples;
    while (true) {
        const auto state = capture.read(samples, std::chrono::milliseconds(0));
        if (state == portable::CaptureReadState::Data) {
            output_samples += samples.size();
        } else if (state == portable::CaptureReadState::Finished) {
            break;
        }
    }

    CHECK(output_samples == duration_samples);
}

TEST_CASE("conference capture sends system audio to AEC render before mixing") {
    auto mic = std::make_unique<ChunkCapture>(320, 91, 0, 3000);
    auto system = std::make_unique<ChunkCapture>(320, 73, 0, 1000);
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    std::vector<std::int16_t> output;
    REQUIRE(capture.read(output, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(output == std::vector<std::int16_t>(160, 3000));
    REQUIRE(observed->renders.size() == 1);
    portable::AecBlock expected_render{};
    expected_render.fill(1000);
    CHECK(observed->renders.front() == expected_render);
    CHECK(observed->captures.front().front() == 3000);
}

TEST_CASE("conference capture aligns timestamped microphone and system blocks before AEC") {
    auto packets = [](std::int64_t first_block, std::int64_t block_count,
                      std::int16_t value_offset) {
        std::vector<portable::CapturePacket> result;
        for (std::int64_t block = first_block;
             block < first_block + block_count; ++block) {
            result.push_back({
                .samples = std::vector<std::int16_t>(
                    160, static_cast<std::int16_t>(value_offset + block)
                ),
                .first_sample_time_ns = block * 10'000'000,
                .sample_rate = 16000,
                .native_timestamp = true,
            });
        }
        return result;
    };

    auto mic = std::make_unique<TimestampedCapture>(packets(3, 5, 100));
    auto system = std::make_unique<TimestampedCapture>(packets(0, 8, 0));
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    portable::ConferenceAudioFrame frame;
    while (capture.read_channels(frame, std::chrono::milliseconds(0)) !=
           portable::CaptureReadState::Finished) {}

    REQUIRE(observed->renders.size() == 8);
    REQUIRE(observed->captures.size() == observed->renders.size());
    for (std::size_t block = 0; block < 3; ++block) {
        CHECK(observed->renders[block].front() == static_cast<std::int16_t>(block));
        CHECK(observed->captures[block] == portable::AecBlock{});
    }
    for (std::size_t block = 3; block < 8; ++block) {
        CHECK(observed->renders[block].front() == static_cast<std::int16_t>(block));
        CHECK(observed->captures[block].front() ==
              static_cast<std::int16_t>(100 + block));
    }
    const auto stats = capture.synchronization_stats();
    CHECK(stats.microphone.buffered_segments == 0);
    CHECK(stats.system.buffered_segments == 0);
}

TEST_CASE("conference capture pads a timed out source while draining aligned audio") {
    auto packet = [](std::int64_t block, std::int16_t value) {
        return portable::CapturePacket{
            .samples = std::vector<std::int16_t>(160, value),
            .first_sample_time_ns = block * 10'000'000,
            .sample_rate = 16000,
            .native_timestamp = true,
        };
    };

    auto mic = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{packet(3, 103)}
    );
    auto system = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{
            packet(0, 10), packet(1, 11), packet(2, 12),
        },
        std::vector<int>{},
        1
    );
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    portable::ConferenceAudioFrame frame;
    for (int block = 0; block < 3; ++block) {
        REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
                portable::CaptureReadState::Data);
    }
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Timeout);
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    REQUIRE(observed->captures.size() == 4);
    CHECK(observed->captures.back().front() == 103);
    CHECK(observed->renders.back() == portable::AecBlock{});
}

TEST_CASE("conference capture waits for native timestamps before fixing the origin") {
    auto packets = [](std::int64_t first_block, std::int64_t block_count,
                      std::int16_t value_offset) {
        std::vector<portable::CapturePacket> result;
        for (std::int64_t block = first_block;
             block < first_block + block_count; ++block) {
            result.push_back({
                .samples = std::vector<std::int16_t>(
                    160, static_cast<std::int16_t>(value_offset + block)
                ),
                .first_sample_time_ns = block * 10'000'000,
                .sample_rate = 16000,
                .native_timestamp = true,
            });
        }
        return result;
    };

    auto mic = std::make_unique<TimestampedCapture>(packets(3, 5, 100));
    auto system = std::make_unique<TimestampedCapture>(
        packets(0, 8, 0), std::vector<int>{1, 0, 0, 0, 0, 0, 0, 0}
    );
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    portable::ConferenceAudioFrame frame;
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Timeout);
    CHECK(observed->captures.empty());
    bool finished = false;
    for (int attempt = 0; attempt < 32 && !finished; ++attempt) {
        finished = capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Finished;
    }

    REQUIRE(finished);
    REQUIRE(observed->captures.size() == 8);
    for (std::size_t block = 0; block < 3; ++block) {
        CHECK(observed->captures[block] == portable::AecBlock{});
        CHECK(observed->renders[block].front() == static_cast<std::int16_t>(block));
    }
    for (std::size_t block = 3; block < 8; ++block) {
        CHECK(observed->captures[block].front() ==
              static_cast<std::int16_t>(100 + block));
        CHECK(observed->renders[block].front() == static_cast<std::int16_t>(block));
    }
}

TEST_CASE("conference capture fairly buffers two seconds before origin backpressure") {
    auto packet = [](std::size_t samples, std::int16_t value) {
        return portable::CapturePacket{
            .samples = std::vector<std::int16_t>(samples, value),
            .first_sample_time_ns = 0,
            .sample_rate = 16000,
            .native_timestamp = true,
        };
    };
    std::vector<portable::CapturePacket> microphone_packets;
    microphone_packets.reserve(200);
    for (int block = 0; block < 200; ++block) {
        microphone_packets.push_back(packet(160, 1));
    }
    auto mic = std::make_unique<TimestampedCapture>(
        std::move(microphone_packets)
    );
    auto* observed_mic = mic.get();
    auto system = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{packet(160, 10)},
        std::vector<int>{201}
    );
    auto* observed_system = system.get();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    capture.start();

    portable::ConferenceAudioFrame frame;
    for (int attempt = 0; attempt < 200; ++attempt) {
        CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
              portable::CaptureReadState::Timeout);
    }

    const auto stats = capture.synchronization_stats();
    CHECK(stats.pre_origin_horizon_samples == 32'000);
    CHECK(stats.microphone.pre_origin_queued_samples == 32'000);
    CHECK(stats.microphone.pre_origin_staged_samples == 0);
    CHECK(observed_mic->read_packet_calls == 200);
    CHECK(observed_system->read_packet_calls == 200);

    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Timeout);
    CHECK(observed_mic->read_packet_calls == 200);
    CHECK(observed_system->read_packet_calls == 201);
}

TEST_CASE("conference capture stages one whole packet that crosses the origin horizon") {
    auto packet = [](std::size_t samples, std::int16_t value) {
        return portable::CapturePacket{
            .samples = std::vector<std::int16_t>(samples, value),
            .first_sample_time_ns = 0,
            .sample_rate = 16000,
            .native_timestamp = true,
        };
    };
    std::vector<portable::CapturePacket> microphone_packets;
    microphone_packets.reserve(200);
    for (int block = 0; block < 199; ++block) {
        microphone_packets.push_back(packet(160, 1));
    }
    microphone_packets.push_back(packet(320, 2));
    auto mic = std::make_unique<TimestampedCapture>(
        std::move(microphone_packets)
    );
    auto* observed_mic = mic.get();
    auto system = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{packet(160, 10)},
        std::vector<int>{201}
    );
    auto* observed_system = system.get();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    capture.start();

    portable::ConferenceAudioFrame frame;
    for (int attempt = 0; attempt < 200; ++attempt) {
        CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
              portable::CaptureReadState::Timeout);
    }
    auto stats = capture.synchronization_stats();
    CHECK(stats.microphone.pre_origin_queued_samples == 31'840);
    CHECK(stats.microphone.pre_origin_staged_samples == 320);

    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Timeout);
    CHECK(observed_mic->read_packet_calls == 200);
    CHECK(observed_system->read_packet_calls == 201);

    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    stats = capture.synchronization_stats();
    CHECK(stats.microphone.pre_origin_staged_samples == 0);
    CHECK(observed_mic->read_packet_calls == 200);
    CHECK(observed_system->read_packet_calls == 202);
}

TEST_CASE("conference capture preserves an oversized first packet while establishing origin") {
    auto packet = [](std::size_t samples, std::int16_t value) {
        return portable::CapturePacket{
            .samples = std::vector<std::int16_t>(samples, value),
            .first_sample_time_ns = 0,
            .sample_rate = 16000,
            .native_timestamp = true,
        };
    };
    auto mic = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{packet(48'000, 7)}
    );
    auto* observed_mic = mic.get();
    auto system = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{packet(160, 10)}
    );
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(frame.microphone == std::vector<std::int16_t>(160, 7));
    CHECK(frame.system == std::vector<std::int16_t>(160, 10));
    CHECK(observed_mic->read_packet_calls == 1);

    const auto stats = capture.synchronization_stats();
    CHECK(stats.initialized);
    CHECK(stats.microphone.pre_origin_queued_samples == 0);
    CHECK(stats.microphone.pre_origin_staged_samples == 0);
    CHECK(stats.microphone.queued_samples == 47'840);
}

TEST_CASE("conference capture does not pad a declared native microphone before data") {
    auto mic = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{portable::CapturePacket{
            .samples = std::vector<std::int16_t>(160, 3000),
            .first_sample_time_ns = 0,
            .sample_rate = 16000,
            .native_timestamp = true,
        }},
        std::vector<int>{1}
    );
    auto system = std::make_unique<ChunkCapture>(160, 160, 0, 1000);
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    portable::ConferenceAudioFrame frame;
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Timeout);
    CHECK(observed->captures.empty());
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(observed->captures.back().front() == 3000);
    CHECK(observed->renders.back().front() == 1000);
}

TEST_CASE("conference capture does not pad a declared native system before data") {
    auto mic = std::make_unique<ChunkCapture>(160, 160, 0, 3000);
    auto system = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{portable::CapturePacket{
            .samples = std::vector<std::int16_t>(160, 1000),
            .first_sample_time_ns = 0,
            .sample_rate = 16000,
            .native_timestamp = true,
        }},
        std::vector<int>{1}
    );
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    portable::ConferenceAudioFrame frame;
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Timeout);
    CHECK(observed->captures.empty());
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(observed->captures.back().front() == 3000);
    CHECK(observed->renders.back().front() == 1000);
}

TEST_CASE("conference capture pads a declared fallback microphone beside native data") {
    auto mic = std::make_unique<ChunkCapture>(160, 160, 1, 3000);
    auto system = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{portable::CapturePacket{
            .samples = std::vector<std::int16_t>(160, 1000),
            .first_sample_time_ns = 0,
            .sample_rate = 16000,
            .native_timestamp = true,
        }}
    );
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    REQUIRE(observed->captures.size() == 1);
    CHECK(observed->captures.front() == portable::AecBlock{});
    CHECK(observed->renders.front().front() == 1000);
}

TEST_CASE("conference capture pads a declared fallback system beside native data") {
    auto mic = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{portable::CapturePacket{
            .samples = std::vector<std::int16_t>(160, 3000),
            .first_sample_time_ns = 0,
            .sample_rate = 16000,
            .native_timestamp = true,
        }}
    );
    auto system = std::make_unique<ChunkCapture>(160, 160, 1, 1000);
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    REQUIRE(observed->renders.size() == 1);
    CHECK(observed->captures.front().front() == 3000);
    CHECK(observed->renders.front() == portable::AecBlock{});
}

TEST_CASE("conference capture fails closed when a native source omits its timestamp") {
    auto mic = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{portable::CapturePacket{
            .samples = std::vector<std::int16_t>(160, 3000),
            .sample_rate = 16000,
            .native_timestamp = false,
        }}
    );
    auto system = std::make_unique<ChunkCapture>(160, 160, 0, 1000);
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Finished);
    CHECK(frame.microphone.empty());
    CHECK(frame.system.empty());
    CHECK(capture.error().find("capture_timestamp_missing") != std::string::npos);
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);
}

TEST_CASE("conference capture drains peer audio and finalizes diagnostics after timestamp failure") {
    auto valid_packet = [](std::size_t samples, std::int16_t value) {
        return portable::CapturePacket{
            .samples = std::vector<std::int16_t>(samples, value),
            .first_sample_time_ns = 0,
            .sample_rate = 16000,
            .native_timestamp = true,
        };
    };
    auto malformed_packet = valid_packet(160, 99);
    malformed_packet.first_sample_time_ns.reset();
    malformed_packet.native_timestamp = false;

    auto mic = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{
            valid_packet(160, 1), std::move(malformed_packet),
        }
    );
    auto* observed_mic = mic.get();
    auto system = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{valid_packet(480, 10)}
    );
    auto diagnostics = std::make_unique<RecordingDiagnosticSink>();
    auto* observed_diagnostics = diagnostics.get();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller(),
        std::move(diagnostics)
    );
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(capture.error().find("capture_timestamp_missing") != std::string::npos);
    CHECK(observed_mic->read_packet_calls == 2);
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(observed_mic->read_packet_calls == 2);
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);

    CHECK(observed_mic->read_packet_calls == 2);
    CHECK(observed_diagnostics->record_count == 3);
    CHECK(observed_diagnostics->logical_samples ==
          std::vector<std::size_t>{160, 160, 160});
    CHECK(observed_diagnostics->finish_count == 1);
    CHECK(observed_diagnostics->final_synchronization.microphone.native_timestamp);
    CHECK(observed_diagnostics->final_synchronization.system.native_timestamp);
    CHECK(observed_diagnostics->final_synchronization.drained);
}

TEST_CASE("conference capture stops a live peer and drains accepted audio on source error") {
    auto mic = std::make_unique<TerminalErrorCapture>();
    auto* observed_mic = mic.get();
    auto system = std::make_unique<LiveNativeCapture>();
    auto* observed_system = system.get();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(capture.error() == "microphone_device_failed");
    CHECK(observed_mic->stop_count == 1);
    CHECK(observed_system->stop_count == 1);

    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);
    CHECK(observed_mic->read_count == 2);
    CHECK(observed_system->read_count == 1);
    CHECK(capture.error() == "microphone_device_failed");
}

TEST_CASE("conference capture rejects buffered data returned with a terminal source error") {
    auto mic = std::make_unique<BufferedTerminalErrorCapture>();
    auto* observed_mic = mic.get();
    auto system = std::make_unique<LiveNativeCapture>();
    auto* observed_system = system.get();
    auto aec = std::make_unique<SpyEchoCanceller>();
    auto* observed_aec = aec.get();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), std::move(aec)
    );
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);

    REQUIRE(observed_aec->captures.size() == 2);
    CHECK(observed_aec->captures.front().front() == 3);
    CHECK(observed_aec->captures.back() == portable::AecBlock{});
    CHECK(capture.error() == "microphone_buffered_device_failed");
    CHECK(observed_mic->stop_count == 1);
    CHECK(observed_system->stop_count == 1);
    CHECK(observed_mic->read_count == 2);
    CHECK(observed_system->read_count == 1);

    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);
    CHECK(observed_aec->captures.size() == 3);
    CHECK(observed_aec->captures.back() == portable::AecBlock{});
}

TEST_CASE("conference capture preserves source error when AEC fails on accepted tail") {
    auto mic = std::make_unique<TerminalErrorCapture>();
    auto* observed_mic = mic.get();
    auto system = std::make_unique<LiveNativeCapture>();
    auto* observed_system = system.get();
    auto aec = std::make_unique<ThrowOnSecondEchoCanceller>();
    auto* observed_aec = aec.get();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), std::move(aec)
    );
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);

    CHECK(frame.microphone.empty());
    CHECK(frame.system.empty());
    CHECK(observed_aec->process_count == 2);
    CHECK(observed_mic->stop_count == 1);
    CHECK(observed_system->stop_count == 1);
    CHECK(capture.error() == "microphone_device_failed");
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);
    CHECK(capture.error() == "microphone_device_failed");
}

TEST_CASE("conference capture adapts legacy diagnostic finish implementations") {
    auto diagnostics = std::make_unique<LegacyDiagnosticSink>();
    auto* observed = diagnostics.get();
    portable::ConferenceCapture capture(
        std::make_unique<ChunkCapture>(160, 160, 0),
        std::make_unique<ChunkCapture>(160, 160, 0),
        portable::make_bypass_echo_canceller(),
        std::move(diagnostics)
    );
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);
    CHECK(observed->finish_count == 1);
}

TEST_CASE("conference diagnostics allow stats but reject mutating reentry") {
    auto diagnostics = std::make_unique<ReentrantDiagnosticSink>();
    auto* observed = diagnostics.get();
    portable::ConferenceCapture capture(
        std::make_unique<ChunkCapture>(160, 160, 0),
        std::make_unique<ChunkCapture>(160, 160, 0),
        portable::make_bypass_echo_canceller(),
        std::move(diagnostics)
    );
    observed->capture = &capture;
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);
    CHECK(observed->stats_count == 3);
    CHECK(observed->finish_count == 1);
    CHECK(observed->start_error ==
          "conference capture mutation from diagnostic callback");
    CHECK(observed->read_error ==
          "conference capture mutation from diagnostic callback");
}

TEST_CASE("conference diagnostic finish is not retried after throwing") {
    auto diagnostics = std::make_unique<ThrowingFinishDiagnosticSink>();
    auto* observed = diagnostics.get();
    portable::ConferenceCapture capture(
        std::make_unique<ChunkCapture>(160, 160, 0),
        std::make_unique<ChunkCapture>(160, 160, 0),
        portable::make_bypass_echo_canceller(),
        std::move(diagnostics)
    );
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK_THROWS_AS(
        capture.read_channels(frame, std::chrono::milliseconds(0)),
        std::runtime_error
    );
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);
    CHECK(observed->finish_count == 1);
}

TEST_CASE("conference capture continues reading after a fully overlapped packet") {
    auto packet = [](std::int64_t time_ns, std::int16_t value) {
        return portable::CapturePacket{
            .samples = std::vector<std::int16_t>(160, value),
            .first_sample_time_ns = time_ns,
            .sample_rate = 16000,
            .native_timestamp = true,
        };
    };

    auto mic = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{
            packet(100'000'000, 1),
            packet(80'000'000, 99),
            packet(110'000'000, 2),
        }
    );
    auto system = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{
            packet(100'000'000, 10),
            packet(110'000'000, 11),
        }
    );
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    bool received_valid_followup = false;
    for (int attempt = 0; attempt < 3 && !received_valid_followup; ++attempt) {
        received_valid_followup = capture.read_channels(
            frame, std::chrono::milliseconds(0)
        ) == portable::CaptureReadState::Data;
    }

    REQUIRE(received_valid_followup);
    REQUIRE(observed->captures.size() == 2);
    CHECK(observed->captures.back().front() == 2);
    CHECK(observed->renders.back().front() == 11);
}

TEST_CASE("conference capture drains native audio queued as the other source finishes") {
    auto packet = [](std::int64_t block, std::int16_t value) {
        return portable::CapturePacket{
            .samples = std::vector<std::int16_t>(160, value),
            .first_sample_time_ns = block * 10'000'000,
            .sample_rate = 16000,
            .native_timestamp = true,
        };
    };

    auto mic = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{packet(0, 1), packet(1, 2)}
    );
    auto system = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{packet(0, 10), packet(3, 13)},
        std::vector<int>{0, 1}
    );
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Timeout);
    for (int block = 0; block < 3; ++block) {
        REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
                portable::CaptureReadState::Data);
    }
    REQUIRE(observed->renders.size() == 4);
    CHECK(observed->captures.back() == portable::AecBlock{});
    CHECK(observed->renders.back().front() == 13);
}

TEST_CASE("conference capture does not publish silence for a delayed native packet") {
    auto packet = [](std::int64_t block, std::int16_t value) {
        return portable::CapturePacket{
            .samples = std::vector<std::int16_t>(160, value),
            .first_sample_time_ns = block * 10'000'000,
            .sample_rate = 16000,
            .native_timestamp = true,
        };
    };

    auto mic = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{packet(0, 1), packet(1, 2)}
    );
    auto system = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{packet(0, 10), packet(1, 11)},
        std::vector<int>{0, 1}
    );
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Timeout);
    REQUIRE(observed->captures.size() == 1);
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    REQUIRE(observed->captures.size() == 2);
    CHECK(observed->captures.back().front() == 2);
    CHECK(observed->renders.back().front() == 11);
}

TEST_CASE("conference capture synchronization stats track lifecycle and restart") {
    auto packet = [](std::size_t samples, std::int16_t value,
                     std::int64_t first_sample_time_ns) {
        return portable::CapturePacket{
            .samples = std::vector<std::int16_t>(samples, value),
            .first_sample_time_ns = first_sample_time_ns,
            .sample_rate = 16000,
            .native_timestamp = true,
        };
    };
    auto mic = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{
            packet(160, 3, 0), packet(160, 5, 30'000'000),
        }
    );
    auto system = std::make_unique<TimestampedCapture>(
        std::vector<portable::CapturePacket>{packet(640, 4, 0)}
    );
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    auto stats = capture.synchronization_stats();
    CHECK_FALSE(stats.microphone.native_timestamp);
    CHECK_FALSE(stats.system.native_timestamp);
    capture.start();

    stats = capture.synchronization_stats();
    CHECK_FALSE(stats.initialized);
    CHECK_FALSE(stats.drained);
    CHECK(stats.microphone.native_timestamp);
    CHECK(stats.system.native_timestamp);
    CHECK(stats.microphone.queued_samples == 0);
    CHECK(stats.system.queued_samples == 0);

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    stats = capture.synchronization_stats();
    CHECK(stats.initialized);
    CHECK_FALSE(stats.drained);
    CHECK(stats.microphone.queued_samples == 0);
    CHECK(stats.system.queued_samples == 480);

    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    stats = capture.synchronization_stats();
    CHECK(stats.microphone.gap_samples == 320);
    CHECK(stats.microphone.queued_samples == 320);
    CHECK(stats.system.queued_samples == 320);

    bool finished = false;
    for (int attempt = 0; attempt < 8 && !finished; ++attempt) {
        finished = capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Finished;
    }
    REQUIRE(finished);
    stats = capture.synchronization_stats();
    CHECK(stats.initialized);
    CHECK(stats.drained);
    CHECK(stats.microphone.native_timestamp);
    CHECK(stats.system.native_timestamp);
    CHECK(stats.microphone.gap_samples == 320);
    CHECK(stats.microphone.queued_samples == 0);
    CHECK(stats.system.queued_samples == 0);

    capture.start();
    stats = capture.synchronization_stats();
    CHECK_FALSE(stats.initialized);
    CHECK_FALSE(stats.drained);
    CHECK(stats.microphone.native_timestamp);
    CHECK(stats.system.native_timestamp);
    auto check_source_reset = [](const auto& source) {
        CHECK(source.gap_samples == 0);
        CHECK(source.overlap_samples == 0);
        CHECK(source.correction_samples == 0);
        CHECK(source.timeline_error_samples == 0);
        CHECK(source.estimated_drift_ppm == doctest::Approx(0.0));
        CHECK(source.buffered_segments == 0);
        CHECK(source.queued_samples == 0);
    };
    check_source_reset(stats.microphone);
    check_source_reset(stats.system);
}

TEST_CASE("conference capture reports mixed and legacy timestamp authority") {
    auto native_packet = portable::CapturePacket{
        .samples = std::vector<std::int16_t>(160, 1),
        .first_sample_time_ns = 0,
        .sample_rate = 16000,
        .native_timestamp = true,
    };
    portable::ConferenceCapture mixed(
        std::make_unique<TimestampedCapture>(
            std::vector<portable::CapturePacket>{native_packet}
        ),
        std::make_unique<ChunkCapture>(160, 160, 0),
        portable::make_bypass_echo_canceller()
    );
    mixed.start();
    auto stats = mixed.synchronization_stats();
    CHECK(stats.microphone.native_timestamp);
    CHECK_FALSE(stats.system.native_timestamp);

    portable::ConferenceCapture legacy(
        std::make_unique<ChunkCapture>(160, 160, 0),
        std::make_unique<ChunkCapture>(160, 160, 0),
        portable::make_bypass_echo_canceller()
    );
    legacy.start();
    stats = legacy.synchronization_stats();
    CHECK_FALSE(stats.microphone.native_timestamp);
    CHECK_FALSE(stats.system.native_timestamp);
}

TEST_CASE("conference capture refreshes timestamp authority on restart") {
    portable::ConferenceCapture capture(
        std::make_unique<ChangingAuthorityCapture>(
            std::vector<bool>{true, false}
        ),
        std::make_unique<ChangingAuthorityCapture>(
            std::vector<bool>{false, true}
        ),
        portable::make_bypass_echo_canceller()
    );

    capture.start();
    auto stats = capture.synchronization_stats();
    CHECK(stats.microphone.native_timestamp);
    CHECK_FALSE(stats.system.native_timestamp);

    capture.start();
    stats = capture.synchronization_stats();
    CHECK_FALSE(stats.microphone.native_timestamp);
    CHECK(stats.system.native_timestamp);
}

TEST_CASE("conference capture joins old producer sessions before explicit restart") {
    std::vector<std::string> events;
    auto mic = std::make_unique<ThreadedSessionCapture>("mic", events);
    auto* observed_mic = mic.get();
    auto system = std::make_unique<ThreadedSessionCapture>("system", events);
    auto* observed_system = system.get();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );

    capture.start();
    CHECK_NOTHROW(capture.start());

    const auto event_position = [&](const std::string& event) {
        return std::find(events.begin(), events.end(), event);
    };
    REQUIRE(event_position("mic.join.1") != events.end());
    REQUIRE(event_position("system.join.1") != events.end());
    REQUIRE(event_position("mic.start.2") != events.end());
    REQUIRE(event_position("system.start.2") != events.end());
    CHECK(event_position("mic.join.1") < event_position("mic.start.2"));
    CHECK(event_position("system.join.1") < event_position("mic.start.2"));
    CHECK(event_position("mic.join.1") < event_position("system.start.2"));
    CHECK(event_position("system.join.1") < event_position("system.start.2"));
    CHECK(observed_mic->running());
    CHECK(observed_system->running());
}

TEST_CASE("conference capture rolls back a partially failed explicit restart") {
    std::vector<std::string> events;
    auto mic = std::make_unique<ThreadedSessionCapture>("mic", events);
    auto* observed_mic = mic.get();
    auto system = std::make_unique<ThreadedSessionCapture>("system", events, 2);
    auto* observed_system = system.get();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );

    capture.start();
    CHECK_THROWS_WITH_AS(
        capture.start(), "system restart failure", std::runtime_error
    );
    CHECK_FALSE(observed_mic->running());
    CHECK_FALSE(observed_system->running());

    CHECK_NOTHROW(capture.start());
    CHECK(observed_mic->start_count == 3);
    CHECK(observed_system->start_count == 3);
    CHECK(observed_mic->running());
    CHECK(observed_system->running());
}

TEST_CASE("conference capture resets AEC after joining old producers each session") {
    std::vector<std::string> events;
    auto mic = std::make_unique<ThreadedSessionCapture>("mic", events);
    auto system = std::make_unique<ThreadedSessionCapture>("system", events);
    auto aec = std::make_unique<SessionResetEchoCanceller>(&events);
    auto* observed_aec = aec.get();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), std::move(aec)
    );

    capture.start();
    capture.start();

    const auto event_position = [&](const std::string& event) {
        return std::find(events.begin(), events.end(), event);
    };
    REQUIRE(event_position("mic.join.1") != events.end());
    REQUIRE(event_position("system.join.1") != events.end());
    REQUIRE(event_position("aec.reset.2") != events.end());
    REQUIRE(event_position("mic.start.2") != events.end());
    REQUIRE(event_position("system.start.2") != events.end());
    CHECK(event_position("mic.join.1") < event_position("aec.reset.2"));
    CHECK(event_position("system.join.1") < event_position("aec.reset.2"));
    CHECK(event_position("aec.reset.2") < event_position("mic.start.2"));
    CHECK(event_position("aec.reset.2") < event_position("system.start.2"));
    CHECK(observed_aec->reset_count == 2);
}

TEST_CASE("conference capture replaces diagnostic artifacts on restart") {
    const auto root = capture_diagnostic_temp_dir(
        "funasr-conference-diagnostic-restart-test"
    );
    {
        auto mic = std::make_unique<SessionChunkCapture>(
            std::vector<std::size_t>{320, 160}
        );
        auto system = std::make_unique<SessionChunkCapture>(
            std::vector<std::size_t>{320, 160}
        );
        portable::ConferenceCapture capture(
            std::move(mic), std::move(system),
            portable::make_bypass_echo_canceller(),
            portable::make_wav_aec_diagnostics(root, true, 50)
        );

        auto run_to_finish = [&] {
            capture.start();
            portable::ConferenceAudioFrame frame;
            for (int attempt = 0; attempt < 8; ++attempt) {
                if (capture.read_channels(frame, std::chrono::milliseconds(0)) ==
                    portable::CaptureReadState::Finished) {
                    return;
                }
            }
            FAIL("conference capture did not finish");
        };

        run_to_finish();
        CHECK(std::filesystem::file_size(root / "aec-mixed.wav") == 44 + 640);
        run_to_finish();
        CHECK(capture.error().empty());
        CHECK(std::filesystem::file_size(root / "aec-mixed.wav") == 44 + 320);
        std::ifstream input(root / "aec-run.log");
        const std::string log{
            std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()
        };
        CHECK(log.find("microphone_initial_offset_samples=0") != std::string::npos);
        CHECK(log.find("system_initial_offset_samples=0") != std::string::npos);
    }
    std::error_code error;
    std::filesystem::remove_all(root, error);
}

TEST_CASE("conference capture rolls back partial backend start and can restart") {
    auto mic = std::make_unique<StartTrackingCapture>();
    auto* observed_mic = mic.get();
    auto system = std::make_unique<StartTrackingCapture>(1);
    auto* observed_system = system.get();
    auto diagnostics = std::make_unique<RollbackDiagnosticSink>();
    auto* observed_diagnostics = diagnostics.get();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller(),
        std::move(diagnostics)
    );

    CHECK_THROWS_WITH_AS(
        capture.start(), "synthetic capture start failure", std::runtime_error
    );
    CHECK(observed_mic->stop_count == 1);
    CHECK(observed_system->stop_count == 1);
    CHECK(observed_diagnostics->abort_count == 1);

    CHECK_NOTHROW(capture.start());
    portable::ConferenceAudioFrame frame;
    CHECK(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);
    CHECK(observed_mic->start_count == 2);
    CHECK(observed_system->start_count == 2);
    CHECK(observed_diagnostics->finish_count == 1);
}

TEST_CASE("conference capture aborts a failed diagnostic reset before retry") {
    auto mic = std::make_unique<StartTrackingCapture>();
    auto* observed_mic = mic.get();
    auto system = std::make_unique<StartTrackingCapture>();
    auto* observed_system = system.get();
    auto diagnostics = std::make_unique<RollbackDiagnosticSink>();
    auto* observed_diagnostics = diagnostics.get();
    observed_diagnostics->fail_reset = true;
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller(),
        std::move(diagnostics)
    );

    CHECK_THROWS_WITH_AS(
        capture.start(), "synthetic diagnostic reset failure", std::runtime_error
    );
    CHECK(observed_mic->start_count == 0);
    CHECK(observed_system->start_count == 0);
    CHECK(observed_diagnostics->abort_count == 1);

    observed_diagnostics->fail_reset = false;
    CHECK_NOTHROW(capture.start());
}

TEST_CASE("conference capture exposes original system and AEC-clean microphone tracks") {
    auto mic = std::make_unique<ChunkCapture>(160, 160, 0, 3000);
    auto system = std::make_unique<ChunkCapture>(160, 160, 0, 1000);
    auto spy = std::make_unique<SpyEchoCanceller>();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), std::move(spy)
    );
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(frame.microphone == std::vector<std::int16_t>(160, 2000));
    CHECK(frame.system == std::vector<std::int16_t>(160, 1000));
}

TEST_CASE("conference audio batcher emits feed-sized frames and flushes its tail") {
    portable::ConferenceAudioBatcher batcher(480);
    portable::ConferenceAudioFrame frame{
        .microphone = std::vector<std::int16_t>(160, 2000),
        .system = std::vector<std::int16_t>(160, 1000),
    };

    CHECK_FALSE(batcher.push(frame).has_value());
    CHECK_FALSE(batcher.push(frame).has_value());
    const auto full = batcher.push(frame);
    REQUIRE(full.has_value());
    CHECK(full->microphone == std::vector<std::int16_t>(480, 2000));
    CHECK(full->system == std::vector<std::int16_t>(480, 1000));

    CHECK_FALSE(batcher.push(frame).has_value());
    const auto tail = batcher.flush();
    REQUIRE(tail.has_value());
    CHECK(tail->microphone == std::vector<std::int16_t>(160, 2000));
    CHECK(tail->system == std::vector<std::int16_t>(160, 1000));
    CHECK_FALSE(batcher.flush().has_value());
}

TEST_CASE("realtime audio batcher emits exact bounded chunks without dropping a tail") {
    portable::RealtimeAudioBatcher batcher(5);
    CHECK(batcher.push(std::vector<std::int16_t>{1, 2, 3}).empty());
    const auto chunks = batcher.push(std::vector<std::int16_t>{4, 5, 6, 7, 8, 9, 10, 11});
    REQUIRE(chunks.size() == 2);
    CHECK(chunks[0] == std::vector<std::int16_t>{1, 2, 3, 4, 5});
    CHECK(chunks[1] == std::vector<std::int16_t>{6, 7, 8, 9, 10});
    const auto tail = batcher.flush();
    REQUIRE(tail.has_value());
    CHECK(*tail == std::vector<std::int16_t>{11});
    CHECK_FALSE(batcher.flush().has_value());
}

TEST_CASE("mono and conference realtime paths share the 100 ms backend batch policy") {
    CHECK(portable::realtime_backend_batch_samples(16000) == 1600);
}

TEST_CASE("conference capture excludes low microphone noise while system is quiet") {
    auto mic = std::make_unique<ChunkCapture>(160, 160, 0, 200);
    auto system = std::make_unique<ChunkCapture>(160, 160, 0, 100);
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    capture.start();

    std::vector<std::int16_t> output;
    REQUIRE(capture.read(output, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    REQUIRE(output.size() == 160);
    CHECK(output == std::vector<std::int16_t>(160, 100));
}

TEST_CASE("conference capture keeps system audio at native level when mic is silent") {
    auto mic = std::make_unique<ChunkCapture>(160, 160, 0, 0);
    auto system = std::make_unique<ChunkCapture>(160, 160, 0, 1000);
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    capture.start();

    std::vector<std::int16_t> output;
    REQUIRE(capture.read(output, std::chrono::milliseconds(0)) ==
            portable::CaptureReadState::Data);
    CHECK(output == std::vector<std::int16_t>(160, 1000));
}

TEST_CASE("conference capture excludes low AEC residual during system playback") {
    auto mic = std::make_unique<ChunkCapture>(480, 160, 0, 200);
    auto system = std::make_unique<ChunkCapture>(480, 160, 0, 1000);
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    capture.start();

    std::vector<std::int16_t> output;
    for (int block = 0; block < 3; ++block) {
        REQUIRE(capture.read(output, std::chrono::milliseconds(0)) ==
                portable::CaptureReadState::Data);
        CHECK(output == std::vector<std::int16_t>(160, 1000));
    }
}

TEST_CASE("conference capture admits sustained near-end speech during system playback") {
    auto mic = std::make_unique<ChunkCapture>(480, 160, 0, 2000);
    auto system = std::make_unique<ChunkCapture>(480, 160, 0, 1000);
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    capture.start();

    std::vector<std::int16_t> output;
    for (int block = 0; block < 3; ++block) {
        REQUIRE(capture.read(output, std::chrono::milliseconds(0)) ==
                portable::CaptureReadState::Data);
    }
    CHECK(output == std::vector<std::int16_t>(160, 3000));
}

TEST_CASE("conference capture uses silent render during startup timeouts") {
    auto mic = std::make_unique<ChunkCapture>(480, 160, 0, 3000);
    auto system = std::make_unique<ChunkCapture>(0, 160, 3, 1000);
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    std::size_t samples_seen = 0;
    std::vector<std::int16_t> output;
    while (capture.read(output, std::chrono::milliseconds(0)) !=
           portable::CaptureReadState::Finished) {
        samples_seen += output.size();
    }

    CHECK(samples_seen == 480);
    REQUIRE(observed->renders.size() == 3);
    for (const auto& render : observed->renders) CHECK(render == portable::AecBlock{});
}

TEST_CASE("conference capture does not wait for silent system audio when microphone is ready") {
    auto mic = std::make_unique<ChunkCapture>(160, 160, 0, 3000);
    auto system = std::make_unique<TimeoutRecordingCapture>();
    auto* observed = system.get();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    capture.start();

    portable::ConferenceAudioFrame frame;
    REQUIRE(capture.read_channels(frame, std::chrono::milliseconds(100)) ==
            portable::CaptureReadState::Data);
    REQUIRE(observed->observed_timeouts.size() == 1);
    CHECK(observed->observed_timeouts.front() == std::chrono::milliseconds(0));
    CHECK(frame.microphone == std::vector<std::int16_t>(160, 3000));
    CHECK(frame.system == std::vector<std::int16_t>(160, 0));
}

TEST_CASE("conference capture pads an early finished source with silence") {
    auto mic = std::make_unique<ChunkCapture>(320, 160, 0, 3000);
    auto system = std::make_unique<ChunkCapture>(160, 160, 0, 1000);
    auto spy = std::make_unique<SpyEchoCanceller>();
    auto* observed = spy.get();
    portable::ConferenceCapture capture(std::move(mic), std::move(system), std::move(spy));
    capture.start();

    std::vector<std::int16_t> output;
    while (capture.read(output, std::chrono::milliseconds(0)) !=
           portable::CaptureReadState::Finished) {}

    REQUIRE(observed->renders.size() == 2);
    CHECK(observed->renders[1] == portable::AecBlock{});
}

TEST_CASE("conference capture preserves a partial 173 sample tail") {
    auto mic = std::make_unique<ChunkCapture>(173, 173, 0, 3000);
    auto system = std::make_unique<ChunkCapture>(173, 173, 0, 1000);
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );
    capture.start();

    std::size_t samples_seen = 0;
    std::vector<std::int16_t> output;
    while (true) {
        const auto state = capture.read(output, std::chrono::milliseconds(0));
        if (state == portable::CaptureReadState::Data) samples_seen += output.size();
        if (state == portable::CaptureReadState::Finished) break;
    }

    CHECK(samples_seen == 173);
}

TEST_CASE("conference capture stops when echo cancellation fails") {
    auto mic = std::make_unique<ChunkCapture>(160, 160, 0, 3000);
    auto system = std::make_unique<ChunkCapture>(160, 160, 0, 1000);
    auto diagnostics = std::make_unique<RecordingDiagnosticSink>();
    auto* observed_diagnostics = diagnostics.get();
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), std::make_unique<ThrowingEchoCanceller>(),
        std::move(diagnostics)
    );
    capture.start();

    std::vector<std::int16_t> output;
    CHECK(capture.read(output, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);
    CHECK(capture.read(output, std::chrono::milliseconds(0)) ==
          portable::CaptureReadState::Finished);
    CHECK(capture.error().find("aec_process_failed") != std::string::npos);
    CHECK(observed_diagnostics->finish_count == 1);
    CHECK_FALSE(
        observed_diagnostics->final_synchronization.microphone.native_timestamp
    );
    CHECK_FALSE(observed_diagnostics->final_synchronization.system.native_timestamp);
}

TEST_CASE("conference capture sums dropped frames from both sources") {
    auto mic = std::make_unique<ChunkCapture>(0, 160, 0, 0, 7);
    auto system = std::make_unique<ChunkCapture>(0, 160, 0, 0, 11);
    portable::ConferenceCapture capture(
        std::move(mic), std::move(system), portable::make_bypass_echo_canceller()
    );

    CHECK(capture.dropped_frames() == 18);
}
