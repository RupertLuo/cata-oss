#include "funasr_portable/pcm_wav.hpp"

#include <array>
#include <algorithm>
#include <cstdint>
#include <fstream>
#include <limits>
#include <stdexcept>

#include "../atomic_file.hpp"

namespace portable {
namespace {

void write_u16_le(std::ostream& output, std::uint16_t value) {
    output.put(static_cast<char>(value & 0xffU));
    output.put(static_cast<char>((value >> 8U) & 0xffU));
}

void write_u32_le(std::ostream& output, std::uint32_t value) {
    for (int shift = 0; shift < 32; shift += 8) {
        output.put(static_cast<char>((value >> shift) & 0xffU));
    }
}

std::uint16_t read_u16_le(const std::array<unsigned char, 44>& bytes, std::size_t offset) {
    return static_cast<std::uint16_t>(bytes[offset]) |
        (static_cast<std::uint16_t>(bytes[offset + 1]) << 8U);
}

std::uint32_t read_u32_le(const std::array<unsigned char, 44>& bytes, std::size_t offset) {
    return static_cast<std::uint32_t>(bytes[offset]) |
        (static_cast<std::uint32_t>(bytes[offset + 1]) << 8U) |
        (static_cast<std::uint32_t>(bytes[offset + 2]) << 16U) |
        (static_cast<std::uint32_t>(bytes[offset + 3]) << 24U);
}

bool wav_matches_pcm(
    const std::filesystem::path& pcm_path,
    const std::filesystem::path& wav_path,
    std::uint64_t pcm_bytes,
    int sample_rate,
    int channels
) {
    if (!std::filesystem::is_regular_file(wav_path) ||
        std::filesystem::file_size(wav_path) != pcm_bytes + 44ULL) {
        return false;
    }
    std::ifstream pcm(pcm_path, std::ios::binary);
    std::ifstream wav(wav_path, std::ios::binary);
    std::array<unsigned char, 44> header{};
    wav.read(reinterpret_cast<char*>(header.data()), header.size());
    if (wav.gcount() != static_cast<std::streamsize>(header.size()) ||
        !std::equal(header.begin(), header.begin() + 4, "RIFF") ||
        !std::equal(header.begin() + 8, header.begin() + 12, "WAVE") ||
        !std::equal(header.begin() + 12, header.begin() + 16, "fmt ") ||
        !std::equal(header.begin() + 36, header.begin() + 40, "data") ||
        read_u16_le(header, 20) != 1 ||
        read_u16_le(header, 22) != channels ||
        read_u32_le(header, 24) != static_cast<std::uint32_t>(sample_rate) ||
        read_u16_le(header, 34) != 16 ||
        read_u32_le(header, 40) != pcm_bytes) {
        return false;
    }
    std::array<char, 64 * 1024> pcm_buffer{};
    std::array<char, 64 * 1024> wav_buffer{};
    while (pcm) {
        pcm.read(pcm_buffer.data(), static_cast<std::streamsize>(pcm_buffer.size()));
        const auto count = pcm.gcount();
        wav.read(wav_buffer.data(), count);
        if (wav.gcount() != count ||
            !std::equal(pcm_buffer.begin(), pcm_buffer.begin() + count, wav_buffer.begin())) {
            return false;
        }
    }
    return pcm.eof() && wav.peek() == std::char_traits<char>::eof();
}

}  // namespace

void finalize_pcm16_wav(
    const std::filesystem::path& pcm_path,
    const std::filesystem::path& wav_path,
    int sample_rate,
    int channels
) {
    if (sample_rate <= 0 || channels <= 0 || channels > 8) {
        throw std::invalid_argument("invalid PCM geometry");
    }
    if (!std::filesystem::is_regular_file(pcm_path)) {
        throw std::runtime_error("PCM recording does not exist");
    }
    const auto pcm_bytes = std::filesystem::file_size(pcm_path);
    const auto frame_bytes = static_cast<std::uint64_t>(channels) * 2ULL;
    if (pcm_bytes % frame_bytes != 0) {
        throw std::runtime_error("PCM recording ends with an incomplete frame");
    }
    if (pcm_bytes > std::numeric_limits<std::uint32_t>::max() - 36ULL) {
        throw std::runtime_error("PCM recording is too large for a RIFF WAV archive");
    }

    if (wav_matches_pcm(pcm_path, wav_path, pcm_bytes, sample_rate, channels)) return;

    std::filesystem::create_directories(wav_path.parent_path());
    auto temporary = wav_path;
    temporary += L".tmp";
    std::error_code ignored;
    std::filesystem::remove(temporary, ignored);

    try {
        std::ifstream input(pcm_path, std::ios::binary);
        std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
        if (!input || !output) throw std::runtime_error("cannot open PCM WAV archive files");

        output.write("RIFF", 4);
        write_u32_le(output, static_cast<std::uint32_t>(36ULL + pcm_bytes));
        output.write("WAVEfmt ", 8);
        write_u32_le(output, 16);
        write_u16_le(output, 1);
        write_u16_le(output, static_cast<std::uint16_t>(channels));
        write_u32_le(output, static_cast<std::uint32_t>(sample_rate));
        write_u32_le(output, static_cast<std::uint32_t>(sample_rate * channels * 2));
        write_u16_le(output, static_cast<std::uint16_t>(channels * 2));
        write_u16_le(output, 16);
        output.write("data", 4);
        write_u32_le(output, static_cast<std::uint32_t>(pcm_bytes));

        std::array<char, 64 * 1024> buffer{};
        while (input) {
            input.read(buffer.data(), static_cast<std::streamsize>(buffer.size()));
            output.write(buffer.data(), input.gcount());
        }
        output.flush();
        if (!input.eof() || !output) throw std::runtime_error("cannot write WAV archive");
        output.close();
        detail::flush_file(
            temporary, "cannot open WAV for flush", "cannot flush WAV archive"
        );
        detail::flush_directory(
            wav_path.parent_path(),
            "cannot open WAV directory for flush", "cannot flush WAV directory"
        );
        detail::replace_file(temporary, wav_path, "cannot publish WAV archive");
        detail::flush_directory(
            wav_path.parent_path(),
            "cannot open WAV directory for flush", "cannot flush WAV directory"
        );
    } catch (...) {
        std::filesystem::remove(temporary, ignored);
        throw;
    }
}

}  // namespace portable
