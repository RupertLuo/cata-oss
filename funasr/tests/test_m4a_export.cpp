#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <algorithm>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <limits>
#include <numeric>
#include <string>
#include <vector>

extern "C" {
#include <libavformat/avformat.h>
}

#include "funasr_portable/audio.hpp"
#include "funasr_portable/m4a_export.hpp"

namespace {

std::filesystem::path fresh_directory(const std::string& name) {
    const auto directory = std::filesystem::temp_directory_path() / name;
    std::error_code ignored;
    std::filesystem::remove_all(directory, ignored);
    std::filesystem::create_directories(directory);
    return directory;
}

class ScopedCurrentPath {
public:
    explicit ScopedCurrentPath(const std::filesystem::path& path)
        : previous_(std::filesystem::current_path()) {
        std::filesystem::current_path(path);
    }

    ~ScopedCurrentPath() {
        std::error_code ignored;
        std::filesystem::current_path(previous_, ignored);
    }

    ScopedCurrentPath(const ScopedCurrentPath&) = delete;
    ScopedCurrentPath& operator=(const ScopedCurrentPath&) = delete;

private:
    std::filesystem::path previous_;
};

void write_constant_pcm(
    const std::filesystem::path& path,
    std::uint64_t samples,
    std::int16_t value
) {
    std::ofstream output(path, std::ios::binary | std::ios::trunc);
    REQUIRE(output.good());
    for (std::uint64_t index = 0; index < samples; ++index) {
        const auto bits = static_cast<std::uint16_t>(value);
        output.put(static_cast<char>(bits & 0xffU));
        output.put(static_cast<char>((bits >> 8U) & 0xffU));
    }
    REQUIRE(output.good());
}

double steady_average(const portable::AudioBuffer& audio) {
    REQUIRE(audio.sample_rate == 16000);
    REQUIRE(audio.samples.size() > 4096);
    const auto begin = audio.samples.begin() + 2048;
    const auto end = audio.samples.end() - 1024;
    const auto sum = std::accumulate(begin, end, std::int64_t{});
    return static_cast<double>(sum) / static_cast<double>(end - begin);
}

std::vector<unsigned char> read_bytes(const std::filesystem::path& path) {
    std::ifstream input(path, std::ios::binary);
    REQUIRE(input.good());
    return {
        std::istreambuf_iterator<char>(input),
        std::istreambuf_iterator<char>()
    };
}

std::uint32_t read_u32_be(const std::vector<unsigned char>& bytes, std::size_t offset) {
    return (static_cast<std::uint32_t>(bytes[offset]) << 24U) |
        (static_cast<std::uint32_t>(bytes[offset + 1]) << 16U) |
        (static_cast<std::uint32_t>(bytes[offset + 2]) << 8U) |
        static_cast<std::uint32_t>(bytes[offset + 3]);
}

std::uint64_t read_u64_be(const std::vector<unsigned char>& bytes, std::size_t offset) {
    std::uint64_t value = 0;
    for (int index = 0; index < 8; ++index) {
        value = (value << 8U) | bytes[offset + static_cast<std::size_t>(index)];
    }
    return value;
}

std::pair<std::size_t, std::size_t> mdat_payload_range(
    const std::vector<unsigned char>& bytes
) {
    std::size_t offset = 0;
    while (offset + 8 <= bytes.size()) {
        std::uint64_t box_size = read_u32_be(bytes, offset);
        std::size_t header_size = 8;
        if (box_size == 1) {
            REQUIRE(offset + 16 <= bytes.size());
            box_size = read_u64_be(bytes, offset + 8);
            header_size = 16;
        } else if (box_size == 0) {
            box_size = bytes.size() - offset;
        }
        REQUIRE(box_size >= header_size);
        REQUIRE(box_size <= bytes.size() - offset);
        if (bytes[offset + 4] == 'm' && bytes[offset + 5] == 'd' &&
            bytes[offset + 6] == 'a' && bytes[offset + 7] == 't') {
            return {
                offset + header_size,
                offset + static_cast<std::size_t>(box_size)
            };
        }
        offset += static_cast<std::size_t>(box_size);
    }
    FAIL("M4A has no top-level mdat box");
    return {};
}

void check_contract(
    const portable::M4aExportResult& result,
    const std::filesystem::path& output,
    std::uint64_t samples
) {
    CHECK(result.codec == "aac-lc");
    CHECK(result.sample_rate == 16000);
    CHECK(result.channels == 1);
    CHECK(result.duration_samples == samples);
    CHECK(result.byte_size == std::filesystem::file_size(output));
}

void remux_aac_as_adts(
    const std::filesystem::path& m4a,
    const std::filesystem::path& adts
) {
    AVFormatContext* input = nullptr;
    REQUIRE(avformat_open_input(&input, m4a.string().c_str(), nullptr, nullptr) == 0);
    REQUIRE(avformat_find_stream_info(input, nullptr) == 0);
    int audio_stream = -1;
    for (unsigned index = 0; index < input->nb_streams; ++index) {
        if (input->streams[index]->codecpar->codec_type == AVMEDIA_TYPE_AUDIO) {
            audio_stream = static_cast<int>(index);
            break;
        }
    }
    REQUIRE(audio_stream >= 0);
    const auto* parameters = input->streams[audio_stream]->codecpar;
    REQUIRE(parameters->codec_id == AV_CODEC_ID_AAC);
    REQUIRE(parameters->profile == AV_PROFILE_AAC_LOW);
    REQUIRE(parameters->sample_rate == 16000);
    REQUIRE(parameters->ch_layout.nb_channels == 1);

    std::ofstream output(adts, std::ios::binary | std::ios::trunc);
    REQUIRE(output.good());
    AVPacket* packet = av_packet_alloc();
    REQUIRE(packet != nullptr);
    while (av_read_frame(input, packet) >= 0) {
        if (packet->stream_index == audio_stream) {
            const auto frame_length = packet->size + 7;
            REQUIRE(frame_length <= 0x1fff);
            const unsigned char header[7]{
                0xff,
                0xf1,
                static_cast<unsigned char>((1U << 6U) | (8U << 2U)),
                static_cast<unsigned char>((1U << 6U) | ((frame_length >> 11U) & 0x03U)),
                static_cast<unsigned char>((frame_length >> 3U) & 0xffU),
                static_cast<unsigned char>(((frame_length & 0x07U) << 5U) | 0x1fU),
                0xfc,
            };
            output.write(reinterpret_cast<const char*>(header), sizeof(header));
            output.write(
                reinterpret_cast<const char*>(packet->data),
                static_cast<std::streamsize>(packet->size)
            );
        }
        av_packet_unref(packet);
    }
    av_packet_free(&packet);
    avformat_close_input(&input);
    REQUIRE(output.good());
}

}  // namespace

TEST_CASE("streaming export mixes two PCM sources at half gain each") {
    const auto directory = fresh_directory("funasr-m4a-mixed");
    const auto microphone = directory / "audio-microphone.pcm";
    const auto system = directory / "audio-system.pcm";
    const auto output = directory / "recording.m4a";
    write_constant_pcm(microphone, 32000, 12000);
    write_constant_pcm(system, 32000, 12000);

    const portable::M4aExportRequest request{
        .microphone_pcm = microphone,
        .system_pcm = system,
        .output = output,
        .duration_samples = 32000,
    };
    const auto result = portable::export_mixed_m4a(request);

    check_contract(result, output, 32000);
    CHECK(portable::verify_m4a_export(output, 32000) == result);
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.tmp"));
    const auto decoded = portable::decode_audio(output);
    CHECK(decoded.samples.size() >= 31000);
    CHECK(decoded.samples.size() <= 33024);
    const auto average = steady_average(decoded);
    CHECK(average > 9500.0);
    CHECK(average < 14000.0);
}

TEST_CASE("one-source export preserves unity gain") {
    const auto directory = fresh_directory("funasr-m4a-single");
    const auto microphone = directory / "audio-microphone.pcm";
    const auto output = directory / "recording.m4a";
    write_constant_pcm(microphone, 16000, -10000);

    const auto result = portable::export_mixed_m4a({
        .microphone_pcm = microphone,
        .system_pcm = std::nullopt,
        .output = output,
        .duration_samples = 16000,
    });

    check_contract(result, output, 16000);
    const auto average = steady_average(portable::decode_audio(output));
    CHECK(average < -8000.0);
    CHECK(average > -12000.0);
}

TEST_CASE("PCM lengths are exact and validated before temporary creation") {
    const auto directory = fresh_directory("funasr-m4a-lengths");
    const auto microphone = directory / "audio-microphone.pcm";
    const auto system = directory / "audio-system.pcm";
    const auto output = directory / "recording.m4a";
    write_constant_pcm(microphone, 4097, 1000);
    write_constant_pcm(system, 4096, 1000);

    CHECK_THROWS_WITH_AS(
        portable::export_mixed_m4a({microphone, system, output, 4096}),
        doctest::Contains("length"),
        std::runtime_error
    );
    CHECK_FALSE(std::filesystem::exists(output));
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.tmp"));

    write_constant_pcm(microphone, 4096, 1000);
    std::ofstream(system, std::ios::binary | std::ios::app).put('x');
    CHECK_THROWS_WITH_AS(
        portable::export_mixed_m4a({microphone, system, output, 4096}),
        doctest::Contains("incomplete"),
        std::runtime_error
    );
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.tmp"));
}

TEST_CASE("zero samples are rejected without damaging an old output") {
    const auto directory = fresh_directory("funasr-m4a-zero");
    const auto microphone = directory / "audio-microphone.pcm";
    const auto output = directory / "recording.m4a";
    std::ofstream(microphone, std::ios::binary);
    {
        std::ofstream old(output, std::ios::binary);
        old << "old-output";
    }

    CHECK_THROWS_AS(
        portable::export_mixed_m4a({microphone, std::nullopt, output, 0}),
        std::invalid_argument
    );
    std::ifstream preserved(output, std::ios::binary);
    CHECK(std::string(std::istreambuf_iterator<char>(preserved), {}) == "old-output");
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.tmp"));
}

TEST_CASE("corrupt old output is replaced by a verified export") {
    const auto directory = fresh_directory("funasr-m4a-replace-corrupt");
    const auto microphone = directory / "audio-microphone.pcm";
    const auto output = directory / "recording.m4a";
    write_constant_pcm(microphone, 8192, 4000);
    {
        std::ofstream old(output, std::ios::binary);
        old << "not-an-m4a";
    }

    const auto result = portable::export_mixed_m4a({
        microphone, std::nullopt, output, 8192
    });

    check_contract(result, output, 8192);
    CHECK(portable::verify_m4a_export(output, 8192) == result);
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.tmp"));
}

TEST_CASE("publication failure cleans temporary and a retry succeeds") {
    const auto directory = fresh_directory("funasr-m4a-retry");
    const auto microphone = directory / "audio-microphone.pcm";
    const auto output = directory / "recording.m4a";
    write_constant_pcm(microphone, 8192, 4000);
    std::filesystem::create_directory(output);

    CHECK_THROWS(portable::export_mixed_m4a({
        microphone, std::nullopt, output, 8192
    }));
    CHECK(std::filesystem::is_directory(output));
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.tmp"));

    std::filesystem::remove(output);
    const auto result = portable::export_mixed_m4a({
        microphone, std::nullopt, output, 8192
    });
    check_contract(result, output, 8192);
    CHECK_FALSE(std::filesystem::exists(directory / "recording.m4a.tmp"));
}

TEST_CASE("relative output flushes the current directory and publishes") {
    const auto directory = fresh_directory("funasr-m4a-relative-output");
    portable::M4aExportResult result;
    {
        const ScopedCurrentPath current_path(directory);
        write_constant_pcm("audio-microphone.pcm", 8192, 4000);
        result = portable::export_mixed_m4a({
            .microphone_pcm = "audio-microphone.pcm",
            .system_pcm = std::nullopt,
            .output = "recording.m4a",
            .duration_samples = 8192,
        });
        CHECK_FALSE(std::filesystem::exists("recording.m4a.tmp"));
    }

    check_contract(result, directory / "recording.m4a", 8192);
    CHECK(portable::verify_m4a_export(directory / "recording.m4a", 8192) == result);
}

TEST_CASE("verifier rejects corruption after early decodable AAC packets") {
    const auto directory = fresh_directory("funasr-m4a-late-corruption");
    const auto microphone = directory / "audio-microphone.pcm";
    const auto output = directory / "recording.m4a";
    constexpr std::uint64_t duration_samples = 160000;
    write_constant_pcm(microphone, duration_samples, 4000);
    portable::export_mixed_m4a({
        microphone, std::nullopt, output, duration_samples
    });

    auto bytes = read_bytes(output);
    const auto original = bytes;
    const auto [payload_begin, payload_end] = mdat_payload_range(bytes);
    REQUIRE(payload_end - payload_begin > 4096);
    const auto corrupt_begin = payload_begin + (payload_end - payload_begin) * 2 / 3;
    std::fill(bytes.begin() + corrupt_begin, bytes.begin() + payload_end, 0xffU);
    {
        std::ofstream damaged(output, std::ios::binary | std::ios::trunc);
        damaged.write(
            reinterpret_cast<const char*>(bytes.data()),
            static_cast<std::streamsize>(bytes.size())
        );
        REQUIRE(damaged.good());
    }

    const auto persisted = read_bytes(output);
    REQUIRE(persisted.size() == original.size());
    CHECK(std::equal(original.begin(), original.begin() + corrupt_begin, persisted.begin()));
    CHECK_FALSE(std::equal(
        original.begin() + corrupt_begin,
        original.begin() + payload_end,
        persisted.begin() + corrupt_begin
    ));
    CHECK(std::equal(
        original.begin() + payload_end,
        original.end(),
        persisted.begin() + payload_end
    ));
    CHECK_THROWS_WITH_AS(
        portable::verify_m4a_export(output, duration_samples),
        doctest::Contains("Invalid data found when processing input"),
        std::runtime_error
    );
}

TEST_CASE("verifier rejects decodable AAC-LC in an ADTS container") {
    const auto directory = fresh_directory("funasr-m4a-reject-adts");
    const auto microphone = directory / "audio-microphone.pcm";
    const auto m4a = directory / "recording.m4a";
    const auto adts = directory / "recording.aac";
    constexpr std::uint64_t duration_samples = 16000;
    write_constant_pcm(microphone, duration_samples, 4000);
    portable::export_mixed_m4a({
        microphone, std::nullopt, m4a, duration_samples
    });
    remux_aac_as_adts(m4a, adts);

    CHECK_FALSE(portable::decode_audio(adts).samples.empty());
    CHECK_THROWS_WITH(
        portable::verify_m4a_export(adts, duration_samples),
        "M4A export is not an ISO base media file"
    );
}

TEST_CASE("verifier rejects unrepresentable duration before opening the path") {
    const auto directory = fresh_directory("funasr-m4a-duration-overflow");
    const auto missing = directory / "missing.m4a";
    const auto beyond_int64 = static_cast<std::uint64_t>(
        std::numeric_limits<std::int64_t>::max()
    ) + 1ULL;

    CHECK_THROWS_AS(
        portable::verify_m4a_export(missing, beyond_int64),
        std::invalid_argument
    );
    CHECK_THROWS_AS(
        portable::verify_m4a_export(missing, std::numeric_limits<std::uint64_t>::max()),
        std::invalid_argument
    );
}
