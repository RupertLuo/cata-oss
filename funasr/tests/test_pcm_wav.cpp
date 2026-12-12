#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <vector>

#include "funasr_portable/pcm_wav.hpp"

namespace {

std::uint16_t read_u16_le(const std::vector<unsigned char>& bytes, std::size_t offset) {
    return static_cast<std::uint16_t>(bytes[offset]) |
        static_cast<std::uint16_t>(bytes[offset + 1] << 8U);
}

std::uint32_t read_u32_le(const std::vector<unsigned char>& bytes, std::size_t offset) {
    return static_cast<std::uint32_t>(bytes[offset]) |
        (static_cast<std::uint32_t>(bytes[offset + 1]) << 8U) |
        (static_cast<std::uint32_t>(bytes[offset + 2]) << 16U) |
        (static_cast<std::uint32_t>(bytes[offset + 3]) << 24U);
}

std::filesystem::path fresh_directory(const std::string& name) {
    const auto directory = std::filesystem::temp_directory_path() / name;
    std::error_code ignored;
    std::filesystem::remove_all(directory, ignored);
    std::filesystem::create_directories(directory);
    return directory;
}

}  // namespace

TEST_CASE("PCM16 archive becomes a standard atomic mono WAV") {
    const auto directory = fresh_directory("funasr-pcm-wav");
    const auto pcm = directory / "recording.pcm";
    const auto wav = directory / "recording.wav";
    {
        std::ofstream output(pcm, std::ios::binary);
        for (int index = 0; index < 32000; ++index) {
            const std::int16_t sample = static_cast<std::int16_t>(index);
            output.put(static_cast<char>(sample & 0xff));
            output.put(static_cast<char>((sample >> 8) & 0xff));
        }
    }

    portable::finalize_pcm16_wav(pcm, wav, 16000, 1);

    std::ifstream input(wav, std::ios::binary);
    const std::vector<unsigned char> bytes{
        std::istreambuf_iterator<char>(input), std::istreambuf_iterator<char>()
    };
    REQUIRE(bytes.size() == 64044);
    CHECK(std::string(bytes.begin(), bytes.begin() + 4) == "RIFF");
    CHECK(std::string(bytes.begin() + 8, bytes.begin() + 12) == "WAVE");
    CHECK(read_u32_le(bytes, 24) == 16000);
    CHECK(read_u16_le(bytes, 22) == 1);
    CHECK(read_u16_le(bytes, 34) == 16);
    CHECK(read_u32_le(bytes, 40) == 64000);
    CHECK(std::filesystem::file_size(wav) == 64044);
    CHECK_FALSE(std::filesystem::exists(wav.string() + ".tmp"));
}

TEST_CASE("invalid PCM never publishes a destination WAV") {
    const auto directory = fresh_directory("funasr-pcm-wav-invalid");
    const auto pcm = directory / "truncated.pcm";
    const auto wav = directory / "recording.wav";
    std::ofstream(pcm, std::ios::binary).put('x');

    CHECK_THROWS(portable::finalize_pcm16_wav(pcm, wav, 16000, 1));
    CHECK_FALSE(std::filesystem::exists(wav));
    CHECK_FALSE(std::filesystem::exists(wav.string() + ".tmp"));
}
