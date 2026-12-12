#include <doctest/doctest.h>

#include <array>
#include <barrier>
#include <cstdint>
#include <exception>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <locale>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

#include "funasr_portable/aec_diagnostics.hpp"
#include "funasr_portable/capture.hpp"

namespace {

class GroupedCommaPunctuation final : public std::numpunct<char> {
protected:
    char do_decimal_point() const override { return ','; }
    char do_thousands_sep() const override { return '_'; }
    std::string do_grouping() const override { return "\3"; }
};

class ScopedGlobalLocale final {
public:
    explicit ScopedGlobalLocale(std::locale replacement)
        : previous_(std::locale()) {
        std::locale::global(std::move(replacement));
    }

    ~ScopedGlobalLocale() { std::locale::global(previous_); }

private:
    std::locale previous_;
};

std::filesystem::path diagnostic_temp_dir(const std::string& name) {
    const auto path = std::filesystem::temp_directory_path() / name;
    std::error_code error;
    std::filesystem::remove_all(path, error);
    std::filesystem::create_directories(path);
    return path;
}

std::uint32_t little_u32(const std::vector<char>& bytes, std::size_t offset) {
    return static_cast<std::uint8_t>(bytes[offset]) |
        (static_cast<std::uint32_t>(static_cast<std::uint8_t>(bytes[offset + 1])) << 8) |
        (static_cast<std::uint32_t>(static_cast<std::uint8_t>(bytes[offset + 2])) << 16) |
        (static_cast<std::uint32_t>(static_cast<std::uint8_t>(bytes[offset + 3])) << 24);
}

}  // namespace

TEST_CASE("AEC diagnostics finalize four atomic PCM WAV files") {
    const auto root = diagnostic_temp_dir("funasr-aec-diagnostic-wav-test");
    auto sink = portable::make_wav_aec_diagnostics(root, true, 50);
    portable::AecDiagnosticFrame frame;
    frame.system.fill(1000);
    frame.microphone_raw.fill(2000);
    frame.microphone_clean.fill(3000);
    frame.mixed.fill(4000);
    frame.logical_samples = 160;
    sink->record(frame);
    sink->record(frame);

    for (const auto* name : {
             "aec-system.wav", "aec-microphone-raw.wav",
             "aec-microphone-clean.wav", "aec-mixed.wav"}) {
        CHECK_FALSE(std::filesystem::exists(root / name));
    }

    portable::EchoCancellerStats stats;
    stats.processed_blocks = 2;
    sink->finish(stats, {});

    for (const auto* name : {
             "aec-system.wav", "aec-microphone-raw.wav",
             "aec-microphone-clean.wav", "aec-mixed.wav"}) {
        std::ifstream input(root / name, std::ios::binary);
        const std::vector<char> bytes{
            std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()
        };
        REQUIRE(bytes.size() == 44 + 640);
        CHECK(std::string(bytes.data(), 4) == "RIFF");
        CHECK(std::string(bytes.data() + 8, 4) == "WAVE");
        CHECK(little_u32(bytes, 24) == 16000);
        CHECK(static_cast<std::uint8_t>(bytes[22]) == 1);
        CHECK(static_cast<std::uint8_t>(bytes[34]) == 16);
        CHECK(little_u32(bytes, 40) == 640);
    }
}

TEST_CASE("AEC diagnostics write processing statistics log") {
    const auto root = diagnostic_temp_dir("funasr-aec-diagnostic-log-test");
    ScopedGlobalLocale locale(std::locale(
        std::locale::classic(), new GroupedCommaPunctuation
    ));
    auto sink = portable::make_wav_aec_diagnostics(root, true, 50);
    portable::EchoCancellerStats stats;
    stats.processed_blocks = 2;
    stats.render_rms = 10.5;
    stats.capture_input_rms = 20.5;
    stats.capture_output_rms = 5.5;
    portable::ConferenceSynchronizationStats synchronization;
    synchronization.microphone.native_timestamp = true;
    synchronization.system.native_timestamp = true;
    synchronization.microphone.initial_offset_samples = 320;
    synchronization.microphone.estimated_drift_ppm = 200.0;
    synchronization.system.estimated_drift_ppm = -100.0;
    synchronization.microphone.correction_samples = 1440;
    synchronization.system.correction_samples = -80;
    synchronization.system.gap_samples = 640;
    synchronization.system.overlap_samples = 160;
    sink->finish(stats, synchronization);

    std::ifstream input(root / "aec-run.log");
    const std::string log{
        std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()
    };
    CHECK(log.find("enabled=true") != std::string::npos);
    CHECK(log.find("initial_delay_ms=50") != std::string::npos);
    CHECK(log.find("processed_blocks=2") != std::string::npos);
    CHECK(log.find("render_rms=10.5") != std::string::npos);
    CHECK(log.find("capture_input_rms=20.5") != std::string::npos);
    CHECK(log.find("capture_output_rms=5.5") != std::string::npos);
    CHECK(log.find("processing_failures=0") != std::string::npos);
    CHECK(log.find("microphone_native_timestamp=true") != std::string::npos);
    CHECK(log.find("system_native_timestamp=true") != std::string::npos);
    CHECK(log.find("microphone_initial_offset_samples=320") != std::string::npos);
    CHECK(log.find("system_initial_offset_samples=0") != std::string::npos);
    CHECK(log.find("microphone_drift_ppm=200") != std::string::npos);
    CHECK(log.find("system_drift_ppm=-100") != std::string::npos);
    CHECK(log.find("microphone_correction_samples=1440") != std::string::npos);
    CHECK(log.find("system_correction_samples=-80") != std::string::npos);
    CHECK(log.find("microphone_gap_samples=0") != std::string::npos);
    CHECK(log.find("system_gap_samples=640") != std::string::npos);
    CHECK(log.find("microphone_overlap_samples=0") != std::string::npos);
    CHECK(log.find("system_overlap_samples=160") != std::string::npos);
}

std::int16_t first_wav_sample(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    input.seekg(44);
    std::array<unsigned char, 2> bytes{};
    input.read(reinterpret_cast<char*>(bytes.data()), bytes.size());
    return static_cast<std::int16_t>(
        static_cast<std::uint16_t>(bytes[0]) |
        (static_cast<std::uint16_t>(bytes[1]) << 8)
    );
}

TEST_CASE("unfinished AEC diagnostics remove temporary files") {
    const auto root = diagnostic_temp_dir("funasr-aec-diagnostic-cleanup-test");
    {
        auto sink = portable::make_wav_aec_diagnostics(root, true, 50);
        portable::AecDiagnosticFrame frame;
        frame.logical_samples = 160;
        sink->record(frame);
    }

    CHECK(std::filesystem::is_empty(root));
}

TEST_CASE("AEC diagnostics preserve prior artifacts until replacement commits") {
    const auto root = diagnostic_temp_dir("funasr-aec-diagnostic-transaction-test");
    auto sink = portable::make_wav_aec_diagnostics(root, true, 50);
    std::uint64_t session_id = 0;
    for (const auto& entry : std::filesystem::directory_iterator(root)) {
        const auto name = entry.path().filename().string();
        constexpr std::string_view prefix = "aec-system.wav.session-";
        if (name.starts_with(prefix)) {
            session_id = std::stoull(name.substr(
                prefix.size(), name.size() - prefix.size() - 4
            ));
        }
    }
    REQUIRE(session_id != 0);
    portable::AecDiagnosticFrame frame;
    frame.logical_samples = 160;
    sink->record(frame);
    sink->record(frame);
    sink->finish({}, {});
    REQUIRE(std::filesystem::file_size(root / "aec-mixed.wav") == 44 + 640);

    const auto blocked_temporary = root /
        ("aec-system.wav.session-" + std::to_string(session_id + 1) + ".tmp");
    std::filesystem::create_directory(blocked_temporary);
    CHECK_THROWS_AS(sink->reset(), std::runtime_error);
    CHECK(std::filesystem::file_size(root / "aec-mixed.wav") == 44 + 640);
    std::filesystem::remove(blocked_temporary);

    sink->reset();
    CHECK(std::filesystem::file_size(root / "aec-mixed.wav") == 44 + 640);
    sink->abort();
    CHECK(std::filesystem::file_size(root / "aec-mixed.wav") == 44 + 640);
    CHECK(std::distance(
        std::filesystem::directory_iterator(root),
        std::filesystem::directory_iterator{}
    ) == 5);

    sink->reset();
    frame.logical_samples = 80;
    sink->record(frame);
    sink->finish({}, {});
    CHECK(std::filesystem::file_size(root / "aec-mixed.wav") == 44 + 160);
}

TEST_CASE("AEC diagnostics serialize concurrent publication by canonical directory") {
    const auto root = diagnostic_temp_dir(
        "funasr-aec-diagnostic-concurrent-publication-test"
    );
    constexpr std::array<const char*, 4> artifact_names{
        "aec-system.wav", "aec-microphone-raw.wav",
        "aec-microphone-clean.wav", "aec-mixed.wav",
    };

    for (int attempt = 0; attempt < 200; ++attempt) {
        auto short_sink = portable::make_wav_aec_diagnostics(root, true, 10);
        auto long_sink = portable::make_wav_aec_diagnostics(root / ".", true, 20);

        portable::AecDiagnosticFrame short_frame;
        short_frame.logical_samples = 160;
        short_frame.system.fill(1000);
        short_frame.microphone_raw.fill(1001);
        short_frame.microphone_clean.fill(1002);
        short_frame.mixed.fill(1003);
        short_sink->record(short_frame);

        portable::AecDiagnosticFrame long_frame;
        long_frame.logical_samples = 160;
        long_frame.system.fill(2000);
        long_frame.microphone_raw.fill(2001);
        long_frame.microphone_clean.fill(2002);
        long_frame.mixed.fill(2003);
        long_sink->record(long_frame);

        portable::EchoCancellerStats short_stats;
        short_stats.processed_blocks = 1;
        portable::EchoCancellerStats long_stats;
        long_stats.processed_blocks = 2;
        std::barrier start{3};
        std::string short_error;
        std::string long_error;
        std::jthread short_thread([&] {
            start.arrive_and_wait();
            try {
                short_sink->finish(short_stats, {});
            } catch (const std::exception& error) {
                short_error = error.what();
            } catch (...) {
                short_error = "unknown publication failure";
            }
        });
        std::jthread long_thread([&] {
            start.arrive_and_wait();
            try {
                long_sink->finish(long_stats, {});
            } catch (const std::exception& error) {
                long_error = error.what();
            } catch (...) {
                long_error = "unknown publication failure";
            }
        });
        start.arrive_and_wait();
        short_thread.join();
        long_thread.join();
        INFO(short_error);
        REQUIRE(short_error.empty());
        INFO(long_error);
        REQUIRE(long_error.empty());

        std::ifstream input(root / "aec-run.log");
        const std::string log{
            std::istreambuf_iterator<char>(input),
            std::istreambuf_iterator<char>()
        };
        const bool short_generation =
            log.find("initial_delay_ms=10\n") != std::string::npos;
        const bool long_generation =
            log.find("initial_delay_ms=20\n") != std::string::npos;
        REQUIRE(short_generation != long_generation);
        const auto expected_first_sample = short_generation ? 1000 : 2000;
        for (std::size_t index = 0; index < artifact_names.size(); ++index) {
            const auto path = root / artifact_names[index];
            REQUIRE(std::filesystem::file_size(path) == 44 + 160 * 2);
            REQUIRE(first_wav_sample(path) == expected_first_sample + index);
        }
    }
}
