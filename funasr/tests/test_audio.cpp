#include <doctest/doctest.h>

#include <cmath>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <string>

#include "funasr_portable/audio.hpp"

namespace {

void write_u16(std::ofstream& output, std::uint16_t value) {
    output.put(static_cast<char>(value & 0xff));
    output.put(static_cast<char>((value >> 8) & 0xff));
}

void write_u32(std::ofstream& output, std::uint32_t value) {
    for (int shift = 0; shift < 32; shift += 8) {
        output.put(static_cast<char>((value >> shift) & 0xff));
    }
}

std::filesystem::path write_pcm16_wav(
    const std::filesystem::path& filename,
    int sample_rate,
    int channels,
    int frames
) {
    const auto root = std::filesystem::temp_directory_path() / "funasr-portable-audio-test";
    std::filesystem::create_directories(root);
    const auto path = root / filename;
    const auto sample_count = static_cast<std::uint32_t>(frames * channels);
    const auto data_bytes = sample_count * sizeof(std::int16_t);

    std::ofstream output(path, std::ios::binary | std::ios::trunc);
    output.write("RIFF", 4);
    write_u32(output, 36 + data_bytes);
    output.write("WAVE", 4);
    output.write("fmt ", 4);
    write_u32(output, 16);
    write_u16(output, 1);
    write_u16(output, static_cast<std::uint16_t>(channels));
    write_u32(output, static_cast<std::uint32_t>(sample_rate));
    write_u32(output, static_cast<std::uint32_t>(sample_rate * channels * 2));
    write_u16(output, static_cast<std::uint16_t>(channels * 2));
    write_u16(output, 16);
    output.write("data", 4);
    write_u32(output, data_bytes);

    constexpr double pi = 3.14159265358979323846;
    for (int frame = 0; frame < frames; ++frame) {
        const auto value = static_cast<std::int16_t>(
            std::sin(2.0 * pi * 440.0 * frame / sample_rate) * 12000.0
        );
        for (int channel = 0; channel < channels; ++channel) {
            write_u16(output, static_cast<std::uint16_t>(value));
        }
    }
    return path;
}

}  // namespace

TEST_CASE("decoder normalizes stereo 8 kHz WAV to mono 16 kHz") {
    const auto path = write_pcm16_wav(L"东方 空格.wav", 8000, 2, 8000);

    const auto audio = portable::decode_audio(path);

    CHECK(audio.sample_rate == 16000);
    CHECK(audio.duration_ms() == doctest::Approx(1000).epsilon(0.02));
    CHECK(audio.samples.size() == doctest::Approx(16000).epsilon(0.02));
}

TEST_CASE("decode limit truncates without changing sample rate") {
    const auto path = write_pcm16_wav(L"limit.wav", 16000, 1, 32000);

    const auto audio = portable::decode_audio(path, 250);

    CHECK(audio.sample_rate == 16000);
    CHECK(audio.samples.size() == 4000);
    CHECK(audio.duration_ms() == 250);
}

TEST_CASE("decoder rejects a missing input") {
    const auto path = std::filesystem::temp_directory_path() / "funasr-portable-missing.wav";
    std::error_code error;
    std::filesystem::remove(path, error);

    CHECK_THROWS_AS(portable::decode_audio(path), std::runtime_error);
}
