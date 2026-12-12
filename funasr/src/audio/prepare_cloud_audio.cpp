#include "funasr_portable/audio.hpp"
#include "funasr_portable/pcm_wav.hpp"

#include <fstream>
#include <stdexcept>

namespace portable {

PreparedAudio prepare_cloud_audio(
    const std::filesystem::path& input,
    const std::filesystem::path& output_directory,
    std::int64_t maximum_duration_ms
) {
    if (maximum_duration_ms < 1 || maximum_duration_ms > 43'200'000) {
        throw std::invalid_argument("invalid cloud audio duration limit");
    }
    // The caller owns the parent; exclusive creation prevents overwriting any source audio.
    if (!std::filesystem::create_directory(output_directory)) {
        throw std::runtime_error("prepared audio directory already exists");
    }
    const auto pcm = output_directory / "audio.pcm";
    const auto wav = output_directory / "audio.wav";
    try {
        std::ofstream output(pcm, std::ios::binary | std::ios::trunc);
        if (!output) throw std::runtime_error("cannot create prepared audio");
        const auto samples = decode_audio_stream(input, [&](std::span<const std::int16_t> chunk) {
            output.write(reinterpret_cast<const char*>(chunk.data()),
                static_cast<std::streamsize>(chunk.size_bytes()));
            if (!output) throw std::runtime_error("cannot write prepared audio");
        }, maximum_duration_ms + 1);
        output.close();
        if (!output) throw std::runtime_error("cannot finish prepared audio");
        if (!samples || samples > static_cast<std::uint64_t>(maximum_duration_ms) * 16) {
            throw std::runtime_error("cloud audio duration outside allowed range");
        }
        finalize_pcm16_wav(pcm, wav, 16000, 1);
        const auto size = std::filesystem::file_size(wav);
        std::filesystem::remove(pcm);
        return {wav, samples, size};
    } catch (...) {
        // Only generated derivatives in the exclusively created directory are removed.
        std::error_code ignored;
        std::filesystem::remove(pcm, ignored);
        std::filesystem::remove(wav, ignored);
        std::filesystem::remove(output_directory, ignored);
        throw;
    }
}

}  // namespace portable
