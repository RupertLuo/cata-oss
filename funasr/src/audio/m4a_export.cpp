#include "funasr_portable/m4a_export.hpp"
#include "funasr_portable/hash.hpp"

#include <algorithm>
#include <array>
#include <cstdint>
#include <fstream>
#include <limits>
#include <memory>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#include "../atomic_file.hpp"

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/channel_layout.h>
#include <libavutil/error.h>
#include <libavutil/mathematics.h>
#include <libswresample/swresample.h>
}

namespace portable {
namespace {

constexpr int sample_rate = 16000;
constexpr int bit_rate = 48000;
constexpr std::size_t maximum_read_samples = 4096;

std::string ffmpeg_error(int code) {
    std::array<char, AV_ERROR_MAX_STRING_SIZE> buffer{};
    const auto result = av_strerror(code, buffer.data(), buffer.size());
    if (result < 0) return "unknown FFmpeg error " + std::to_string(code);
    return std::string(buffer.data());
}

[[noreturn]] void throw_ffmpeg(const char* operation, int code) {
    throw std::runtime_error(
        std::string(operation) + " failed: " + ffmpeg_error(code)
    );
}

std::string path_to_utf8(const std::filesystem::path& path) {
    const auto value = path.u8string();
    return std::string(reinterpret_cast<const char*>(value.data()), value.size());
}

struct InputFormatDeleter {
    void operator()(AVFormatContext* value) const { avformat_close_input(&value); }
};

struct OutputFormatDeleter {
    void operator()(AVFormatContext* value) const {
        if (!value) return;
        if (value->pb) avio_closep(&value->pb);
        avformat_free_context(value);
    }
};

struct CodecDeleter {
    void operator()(AVCodecContext* value) const { avcodec_free_context(&value); }
};

struct PacketDeleter {
    void operator()(AVPacket* value) const { av_packet_free(&value); }
};

struct FrameDeleter {
    void operator()(AVFrame* value) const { av_frame_free(&value); }
};

struct ResamplerDeleter {
    void operator()(SwrContext* value) const { swr_free(&value); }
};

using InputFormatPtr = std::unique_ptr<AVFormatContext, InputFormatDeleter>;
using OutputFormatPtr = std::unique_ptr<AVFormatContext, OutputFormatDeleter>;
using CodecPtr = std::unique_ptr<AVCodecContext, CodecDeleter>;
using PacketPtr = std::unique_ptr<AVPacket, PacketDeleter>;
using FramePtr = std::unique_ptr<AVFrame, FrameDeleter>;
using ResamplerPtr = std::unique_ptr<SwrContext, ResamplerDeleter>;

void validate_pcm(const std::filesystem::path& path, std::uint64_t expected_bytes) {
    if (!std::filesystem::is_regular_file(path)) {
        throw std::runtime_error("PCM source does not exist: " + path.string());
    }
    const auto bytes = std::filesystem::file_size(path);
    if ((bytes & 1ULL) != 0) {
        throw std::runtime_error("PCM source ends with an incomplete sample: " + path.string());
    }
    if (bytes != expected_bytes) {
        throw std::runtime_error("PCM source length does not match duration: " + path.string());
    }
}

void validate_request(const M4aExportRequest& request) {
    if (request.duration_samples == 0) {
        throw std::invalid_argument("M4A export duration must be positive");
    }
    if (request.microphone_pcm.empty() || request.output.empty()) {
        throw std::invalid_argument("M4A export paths must not be empty");
    }
    if (request.duration_samples > std::numeric_limits<std::uint64_t>::max() / 2ULL) {
        throw std::invalid_argument("M4A export duration is too large");
    }
    const auto expected_bytes = request.duration_samples * 2ULL;
    validate_pcm(request.microphone_pcm, expected_bytes);
    if (request.system_pcm) validate_pcm(*request.system_pcm, expected_bytes);
}

AVSampleFormat encoder_sample_format(const AVCodec* encoder) {
    const void* raw_formats = nullptr;
    int format_count = 0;
    const auto code = avcodec_get_supported_config(
        nullptr,
        encoder,
        AV_CODEC_CONFIG_SAMPLE_FORMAT,
        0,
        &raw_formats,
        &format_count
    );
    if (code < 0) throw_ffmpeg("avcodec_get_supported_config", code);
    if (!raw_formats) return AV_SAMPLE_FMT_FLTP;
    const auto* formats = static_cast<const AVSampleFormat*>(raw_formats);
    for (int index = 0; index < format_count; ++index) {
        if (formats[index] == AV_SAMPLE_FMT_FLTP) return AV_SAMPLE_FMT_FLTP;
    }
    if (format_count <= 0 || formats[0] == AV_SAMPLE_FMT_NONE) {
        throw std::runtime_error("AAC encoder reports no usable sample format");
    }
    return formats[0];
}

void read_samples(
    std::ifstream& input,
    std::vector<unsigned char>& bytes,
    std::vector<std::int16_t>& samples,
    std::size_t count
) {
    if (count > maximum_read_samples) {
        throw std::logic_error("PCM read exceeds the streaming bound");
    }
    bytes.resize(count * 2);
    samples.resize(count);
    input.read(reinterpret_cast<char*>(bytes.data()), static_cast<std::streamsize>(bytes.size()));
    if (input.gcount() != static_cast<std::streamsize>(bytes.size())) {
        throw std::runtime_error("PCM source changed while exporting");
    }
    for (std::size_t index = 0; index < count; ++index) {
        const auto bits = static_cast<std::uint16_t>(bytes[index * 2]) |
            (static_cast<std::uint16_t>(bytes[index * 2 + 1]) << 8U);
        samples[index] = static_cast<std::int16_t>(bits);
    }
}

void write_encoded_packets(
    AVCodecContext* codec,
    AVFormatContext* format,
    AVStream* stream,
    AVPacket* packet,
    std::uint64_t duration_samples
) {
    while (true) {
        const auto code = avcodec_receive_packet(codec, packet);
        if (code == AVERROR(EAGAIN) || code == AVERROR_EOF) return;
        if (code < 0) throw_ffmpeg("avcodec_receive_packet", code);
        if (packet->pts == AV_NOPTS_VALUE) {
            throw std::runtime_error("AAC encoder returned a packet without a timestamp");
        }

        if (packet->pts >= 0) {
            const auto start = static_cast<std::uint64_t>(packet->pts);
            packet->duration = start < duration_samples
                ? static_cast<std::int64_t>(std::min<std::uint64_t>(
                    static_cast<std::uint64_t>(codec->frame_size),
                    duration_samples - start
                ))
                : 0;
        }
        packet->stream_index = stream->index;
        av_packet_rescale_ts(packet, codec->time_base, stream->time_base);
        const auto write_code = av_interleaved_write_frame(format, packet);
        if (write_code < 0) throw_ffmpeg("av_interleaved_write_frame", write_code);
        av_packet_unref(packet);
    }
}

void submit_frame(
    AVCodecContext* codec,
    SwrContext* resampler,
    AVFormatContext* format,
    AVStream* stream,
    AVFrame* frame,
    AVPacket* packet,
    const std::int16_t* samples,
    std::int64_t pts,
    std::uint64_t duration_samples
) {
    av_frame_unref(frame);
    frame->format = codec->sample_fmt;
    frame->sample_rate = codec->sample_rate;
    const auto layout_code = av_channel_layout_copy(&frame->ch_layout, &codec->ch_layout);
    if (layout_code < 0) throw_ffmpeg("av_channel_layout_copy", layout_code);
    frame->nb_samples = codec->frame_size;
    frame->pts = pts;
    const auto buffer_code = av_frame_get_buffer(frame, 0);
    if (buffer_code < 0) throw_ffmpeg("av_frame_get_buffer", buffer_code);
    const std::uint8_t* input_planes[] = {
        reinterpret_cast<const std::uint8_t*>(samples)
    };
    const auto converted = swr_convert(
        resampler,
        frame->data,
        frame->nb_samples,
        input_planes,
        frame->nb_samples
    );
    if (converted < 0) throw_ffmpeg("swr_convert", converted);
    if (converted != frame->nb_samples) {
        throw std::runtime_error("AAC resampler did not produce a complete frame");
    }
    const auto send_code = avcodec_send_frame(codec, frame);
    if (send_code < 0) throw_ffmpeg("avcodec_send_frame", send_code);
    write_encoded_packets(codec, format, stream, packet, duration_samples);
}

void encode_file(const M4aExportRequest& request, const std::filesystem::path& temporary) {
    const auto temporary_utf8 = path_to_utf8(temporary);
    AVFormatContext* raw_format = nullptr;
    auto code = avformat_alloc_output_context2(
        &raw_format, nullptr, "mp4", temporary_utf8.c_str()
    );
    if (code < 0) throw_ffmpeg("avformat_alloc_output_context2", code);
    if (!raw_format) throw std::runtime_error("avformat_alloc_output_context2 failed");
    OutputFormatPtr format(raw_format);

    const AVCodec* encoder = avcodec_find_encoder_by_name("aac");
    if (!encoder || encoder->id != AV_CODEC_ID_AAC) {
        throw std::runtime_error("native AAC encoder is unavailable");
    }
    CodecPtr codec(avcodec_alloc_context3(encoder));
    if (!codec) throw std::runtime_error("avcodec_alloc_context3 failed");
    codec->bit_rate = bit_rate;
    codec->sample_rate = sample_rate;
    codec->sample_fmt = encoder_sample_format(encoder);
    codec->time_base = AVRational{1, sample_rate};
    codec->profile = AV_PROFILE_AAC_LOW;
    AVChannelLayout mono = AV_CHANNEL_LAYOUT_MONO;
    code = av_channel_layout_copy(&codec->ch_layout, &mono);
    if (code < 0) throw_ffmpeg("av_channel_layout_copy", code);
    if (format->oformat->flags & AVFMT_GLOBALHEADER) {
        codec->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
    }
    code = avcodec_open2(codec.get(), encoder, nullptr);
    if (code < 0) throw_ffmpeg("avcodec_open2", code);
    if (codec->frame_size <= 0) {
        throw std::runtime_error("AAC encoder has an invalid frame size");
    }
    const auto padded_samples = static_cast<int>(
        (static_cast<std::uint64_t>(codec->frame_size) -
         request.duration_samples % static_cast<std::uint64_t>(codec->frame_size)) %
        static_cast<std::uint64_t>(codec->frame_size)
    );
    codec->trailing_padding = padded_samples;

    AVStream* stream = avformat_new_stream(format.get(), nullptr);
    if (!stream) throw std::runtime_error("avformat_new_stream failed");
    stream->time_base = codec->time_base;
    stream->duration = static_cast<std::int64_t>(request.duration_samples);
    code = avcodec_parameters_from_context(stream->codecpar, codec.get());
    if (code < 0) throw_ffmpeg("avcodec_parameters_from_context", code);

    SwrContext* raw_resampler = nullptr;
    code = swr_alloc_set_opts2(
        &raw_resampler,
        &codec->ch_layout,
        codec->sample_fmt,
        codec->sample_rate,
        &mono,
        AV_SAMPLE_FMT_S16,
        sample_rate,
        0,
        nullptr
    );
    if (code < 0) throw_ffmpeg("swr_alloc_set_opts2", code);
    if (!raw_resampler) throw std::runtime_error("swr_alloc_set_opts2 failed");
    ResamplerPtr resampler(raw_resampler);
    code = swr_init(resampler.get());
    if (code < 0) throw_ffmpeg("swr_init", code);

    code = avio_open(&format->pb, temporary_utf8.c_str(), AVIO_FLAG_WRITE);
    if (code < 0) throw_ffmpeg("avio_open", code);
    code = avformat_write_header(format.get(), nullptr);
    if (code < 0) throw_ffmpeg("avformat_write_header", code);

    PacketPtr packet(av_packet_alloc());
    FramePtr frame(av_frame_alloc());
    if (!packet || !frame) {
        throw std::runtime_error("failed to allocate AAC packet or frame");
    }
    std::ifstream microphone(request.microphone_pcm, std::ios::binary);
    std::ifstream system;
    if (request.system_pcm) system.open(*request.system_pcm, std::ios::binary);
    if (!microphone || (request.system_pcm && !system)) {
        throw std::runtime_error("cannot open PCM sources");
    }

    std::vector<unsigned char> microphone_bytes;
    std::vector<unsigned char> system_bytes;
    std::vector<std::int16_t> microphone_samples;
    std::vector<std::int16_t> system_samples;
    std::vector<std::int16_t> pending;
    pending.reserve(static_cast<std::size_t>(codec->frame_size) + maximum_read_samples);
    std::uint64_t consumed = 0;
    std::int64_t submitted = 0;
    while (consumed < request.duration_samples) {
        const auto count = static_cast<std::size_t>(std::min<std::uint64_t>(
            maximum_read_samples, request.duration_samples - consumed
        ));
        read_samples(
            microphone, microphone_bytes, microphone_samples, count
        );
        if (request.system_pcm) {
            read_samples(system, system_bytes, system_samples, count);
            for (std::size_t index = 0; index < count; ++index) {
                const auto mixed = static_cast<std::int32_t>(microphone_samples[index]) / 2 +
                    static_cast<std::int32_t>(system_samples[index]) / 2;
                pending.push_back(static_cast<std::int16_t>(mixed));
            }
        } else {
            pending.insert(pending.end(), microphone_samples.begin(), microphone_samples.end());
        }
        consumed += count;

        while (pending.size() >= static_cast<std::size_t>(codec->frame_size)) {
            submit_frame(
                codec.get(), resampler.get(), format.get(), stream, frame.get(), packet.get(),
                pending.data(), submitted, request.duration_samples
            );
            submitted += codec->frame_size;
            pending.erase(pending.begin(), pending.begin() + codec->frame_size);
        }
    }
    if (!pending.empty()) {
        pending.resize(static_cast<std::size_t>(codec->frame_size), 0);
        submit_frame(
            codec.get(), resampler.get(), format.get(), stream, frame.get(), packet.get(),
            pending.data(), submitted, request.duration_samples
        );
    }

    code = avcodec_send_frame(codec.get(), nullptr);
    if (code < 0) throw_ffmpeg("avcodec_send_frame flush", code);
    write_encoded_packets(
        codec.get(), format.get(), stream, packet.get(), request.duration_samples
    );
    code = av_write_trailer(format.get());
    if (code < 0) throw_ffmpeg("av_write_trailer", code);
    code = avio_closep(&format->pb);
    if (code < 0) throw_ffmpeg("avio_closep", code);
}

enum class DecoderDrainResult {
    needs_input,
    finished,
};

DecoderDrainResult drain_verifier_decoder(
    AVCodecContext* codec,
    AVFrame* frame,
    bool& decoded
) {
    while (true) {
        const auto code = avcodec_receive_frame(codec, frame);
        if (code == AVERROR(EAGAIN)) return DecoderDrainResult::needs_input;
        if (code == AVERROR_EOF) return DecoderDrainResult::finished;
        if (code < 0) throw_ffmpeg("avcodec_receive_frame", code);
        decoded = decoded || frame->nb_samples > 0;
        av_frame_unref(frame);
    }
}

void send_verifier_packet(
    AVCodecContext* codec,
    AVFrame* frame,
    AVPacket* packet,
    bool& decoded
) {
    while (true) {
        const auto code = avcodec_send_packet(codec, packet);
        if (code == AVERROR(EAGAIN)) {
            if (drain_verifier_decoder(codec, frame, decoded) !=
                DecoderDrainResult::needs_input) {
                throw std::runtime_error("AAC decoder ended before consuming all packets");
            }
            continue;
        }
        if (code < 0) throw_ffmpeg("avcodec_send_packet", code);
        break;
    }
    drain_verifier_decoder(codec, frame, decoded);
}

void flush_verifier_decoder(AVCodecContext* codec, AVFrame* frame, bool& decoded) {
    while (true) {
        const auto code = avcodec_send_packet(codec, nullptr);
        if (code == AVERROR(EAGAIN)) {
            drain_verifier_decoder(codec, frame, decoded);
            continue;
        }
        if (code == AVERROR_EOF) return;
        if (code < 0) throw_ffmpeg("avcodec_send_packet flush", code);
        break;
    }
    if (drain_verifier_decoder(codec, frame, decoded) != DecoderDrainResult::finished) {
        throw std::runtime_error("AAC decoder did not reach EOF while flushing");
    }
}

bool input_format_has_name(const AVInputFormat* format, std::string_view name) {
    if (!format || !format->name) return false;
    std::string_view names{format->name};
    while (!names.empty()) {
        const auto separator = names.find(',');
        const auto current = names.substr(0, separator);
        if (current == name) return true;
        if (separator == std::string_view::npos) break;
        names.remove_prefix(separator + 1);
    }
    return false;
}

}  // namespace

M4aExportResult verify_m4a_export(
    const std::filesystem::path& path,
    std::uint64_t expected_duration_samples
) {
    if (expected_duration_samples == 0) {
        throw std::invalid_argument("expected M4A duration must be positive");
    }
    if (expected_duration_samples > static_cast<std::uint64_t>(
            std::numeric_limits<std::int64_t>::max()
        )) {
        throw std::invalid_argument("expected M4A duration exceeds FFmpeg timestamp range");
    }
    if (!std::filesystem::is_regular_file(path)) {
        throw std::runtime_error("M4A export is not a file: " + path.string());
    }
    const auto utf8_path = path_to_utf8(path);
    AVFormatContext* raw_format = nullptr;
    auto code = avformat_open_input(&raw_format, utf8_path.c_str(), nullptr, nullptr);
    if (code < 0) throw_ffmpeg("avformat_open_input", code);
    InputFormatPtr format(raw_format);
    code = avformat_find_stream_info(format.get(), nullptr);
    if (code < 0) throw_ffmpeg("avformat_find_stream_info", code);
    if (!input_format_has_name(format->iformat, "mov")) {
        throw std::runtime_error("M4A export is not an ISO base media file");
    }

    AVStream* audio_stream = nullptr;
    int audio_stream_index = -1;
    for (unsigned index = 0; index < format->nb_streams; ++index) {
        if (format->streams[index]->codecpar->codec_type != AVMEDIA_TYPE_AUDIO) continue;
        if (audio_stream) throw std::runtime_error("M4A export has multiple audio streams");
        audio_stream = format->streams[index];
        audio_stream_index = static_cast<int>(index);
    }
    if (!audio_stream) throw std::runtime_error("M4A export has no audio stream");
    if (audio_stream->codecpar->codec_id != AV_CODEC_ID_AAC ||
        audio_stream->codecpar->profile != AV_PROFILE_AAC_LOW) {
        throw std::runtime_error("M4A export is not AAC-LC");
    }
    if (audio_stream->codecpar->sample_rate != sample_rate ||
        audio_stream->codecpar->ch_layout.nb_channels != 1) {
        throw std::runtime_error("M4A export has invalid audio geometry");
    }

    const AVCodec* decoder = avcodec_find_decoder(audio_stream->codecpar->codec_id);
    if (!decoder) throw std::runtime_error("AAC decoder is unavailable");
    CodecPtr codec(avcodec_alloc_context3(decoder));
    if (!codec) throw std::runtime_error("avcodec_alloc_context3 failed");
    code = avcodec_parameters_to_context(codec.get(), audio_stream->codecpar);
    if (code < 0) throw_ffmpeg("avcodec_parameters_to_context", code);
    code = avcodec_open2(codec.get(), decoder, nullptr);
    if (code < 0) throw_ffmpeg("avcodec_open2", code);

    PacketPtr packet(av_packet_alloc());
    FramePtr frame(av_frame_alloc());
    if (!packet || !frame) throw std::runtime_error("failed to allocate verifier packet or frame");
    bool decoded = false;
    while ((code = av_read_frame(format.get(), packet.get())) >= 0) {
        if (packet->stream_index == audio_stream_index) {
            send_verifier_packet(codec.get(), frame.get(), packet.get(), decoded);
        }
        av_packet_unref(packet.get());
    }
    if (code != AVERROR_EOF) throw_ffmpeg("av_read_frame", code);
    flush_verifier_decoder(codec.get(), frame.get(), decoded);
    if (!decoded) throw std::runtime_error("M4A export contains no decodable AAC frame");

    if (audio_stream->duration <= 0) {
        throw std::runtime_error("M4A export has no authoritative stream duration");
    }
    const auto signed_duration = av_rescale_q(
        audio_stream->duration,
        audio_stream->time_base,
        AVRational{1, sample_rate}
    );
    if (signed_duration <= 0) throw std::runtime_error("M4A export has an invalid duration");
    const auto duration = static_cast<std::uint64_t>(signed_duration);
    const auto difference = duration > expected_duration_samples
        ? duration - expected_duration_samples
        : expected_duration_samples - duration;
    const auto tolerance = static_cast<std::uint64_t>(std::max(codec->frame_size, 1024));
    if (difference > tolerance) {
        throw std::runtime_error("M4A export duration does not match expected samples");
    }

    return M4aExportResult{
        .duration_samples = expected_duration_samples,
        .byte_size = std::filesystem::file_size(path),
    };
}

M4aExportResult export_mixed_m4a(const M4aExportRequest& request) {
    validate_request(request);
    if (request.duration_samples > static_cast<std::uint64_t>(
            std::numeric_limits<std::int64_t>::max()
        )) {
        throw std::invalid_argument("M4A export duration exceeds FFmpeg timestamp range");
    }

    const auto parent = request.output.parent_path().empty()
        ? std::filesystem::path{"."}
        : request.output.parent_path();
    std::filesystem::create_directories(parent);
    auto temporary = request.output;
    temporary += L".tmp";
    std::error_code ignored;
    std::filesystem::remove(temporary, ignored);
    try {
        encode_file(request, temporary);
        detail::flush_file(
            temporary, "cannot open temporary M4A for flush", "cannot flush temporary M4A"
        );
        const auto staged_result = verify_m4a_export(
            temporary, request.duration_samples
        );
        const auto staged_sha256 = sha256_file(temporary);
        detail::flush_directory(
            parent, "cannot open M4A directory for flush", "cannot flush M4A directory"
        );
        detail::replace_file(temporary, request.output, "cannot publish M4A export");
        detail::flush_directory(
            parent, "cannot open M4A directory for flush", "cannot flush M4A directory"
        );
        if (std::filesystem::file_size(request.output) != staged_result.byte_size ||
            sha256_file(request.output) != staged_sha256) {
            throw std::runtime_error("published M4A changed after verification");
        }
        return staged_result;
    } catch (...) {
        std::filesystem::remove(temporary, ignored);
        throw;
    }
}

}  // namespace portable
