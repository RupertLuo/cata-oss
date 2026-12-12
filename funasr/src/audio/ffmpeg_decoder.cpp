#include "funasr_portable/audio.hpp"

#include <algorithm>
#include <cstdint>
#include <limits>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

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

constexpr int output_sample_rate = 16000;

std::string ffmpeg_error(int code) {
    std::vector<char> buffer(AV_ERROR_MAX_STRING_SIZE);
    av_strerror(code, buffer.data(), buffer.size());
    return std::string(buffer.data());
}

[[noreturn]] void throw_ffmpeg(const char* operation, int code) {
    throw std::runtime_error(
        std::string(operation) + " failed: " + ffmpeg_error(code)
    );
}

std::string path_to_utf8(const std::filesystem::path& path) {
    const auto value = path.u8string();
    return std::string(
        reinterpret_cast<const char*>(value.data()),
        value.size()
    );
}

struct FormatDeleter {
    void operator()(AVFormatContext* value) const {
        avformat_close_input(&value);
    }
};

struct CodecDeleter {
    void operator()(AVCodecContext* value) const {
        avcodec_free_context(&value);
    }
};

struct PacketDeleter {
    void operator()(AVPacket* value) const {
        av_packet_free(&value);
    }
};

struct FrameDeleter {
    void operator()(AVFrame* value) const {
        av_frame_free(&value);
    }
};

struct ResamplerDeleter {
    void operator()(SwrContext* value) const {
        swr_free(&value);
    }
};

using FormatPtr = std::unique_ptr<AVFormatContext, FormatDeleter>;
using CodecPtr = std::unique_ptr<AVCodecContext, CodecDeleter>;
using PacketPtr = std::unique_ptr<AVPacket, PacketDeleter>;
using FramePtr = std::unique_ptr<AVFrame, FrameDeleter>;
using ResamplerPtr = std::unique_ptr<SwrContext, ResamplerDeleter>;

std::optional<std::size_t> sample_limit(std::optional<std::int64_t> limit_ms) {
    if (!limit_ms) {
        return std::nullopt;
    }
    if (*limit_ms < 0) {
        throw std::invalid_argument("audio limit must be non-negative");
    }
    constexpr auto maximum_ms = std::numeric_limits<std::size_t>::max() / 16;
    if (static_cast<std::uint64_t>(*limit_ms) > maximum_ms) {
        throw std::invalid_argument("audio limit is too large");
    }
    return static_cast<std::size_t>(*limit_ms) * 16;
}

struct DecodedOutput {
    const std::function<void(std::span<const std::int16_t>)>& sink;
    std::size_t count{};
};

bool append_samples(
    DecodedOutput& output,
    const std::int16_t* samples,
    std::size_t count,
    std::optional<std::size_t> maximum
) {
    if (maximum && output.count >= *maximum) {
        return true;
    }
    const auto remaining = maximum ? *maximum - output.count : count;
    const auto accepted = std::min(count, remaining);
    if (accepted) output.sink(std::span(samples, accepted));
    output.count += accepted;
    return maximum && output.count >= *maximum;
}

bool convert_frame(
    SwrContext* resampler,
    const AVFrame* frame,
    int source_rate,
    DecodedOutput& output,
    std::optional<std::size_t> maximum
) {
    const auto capacity = av_rescale_rnd(
        swr_get_delay(resampler, source_rate) + frame->nb_samples,
        output_sample_rate,
        source_rate,
        AV_ROUND_UP
    );
    if (capacity < 0 || capacity > std::numeric_limits<int>::max()) {
        throw std::runtime_error("invalid resampler output capacity");
    }

    std::vector<std::int16_t> converted(static_cast<std::size_t>(capacity));
    std::uint8_t* planes[] = {
        reinterpret_cast<std::uint8_t*>(converted.data())
    };
    const auto count = swr_convert(
        resampler,
        planes,
        static_cast<int>(converted.size()),
        const_cast<const std::uint8_t**>(frame->extended_data),
        frame->nb_samples
    );
    if (count < 0) {
        throw_ffmpeg("swr_convert", count);
    }
    return append_samples(
        output,
        converted.data(),
        static_cast<std::size_t>(count),
        maximum
    );
}

bool drain_decoder(
    AVCodecContext* codec,
    SwrContext* resampler,
    AVFrame* frame,
    DecodedOutput& output,
    std::optional<std::size_t> maximum
) {
    while (true) {
        const auto code = avcodec_receive_frame(codec, frame);
        if (code == AVERROR(EAGAIN) || code == AVERROR_EOF) {
            return false;
        }
        if (code < 0) {
            throw_ffmpeg("avcodec_receive_frame", code);
        }
        const auto reached_limit = convert_frame(
            resampler,
            frame,
            codec->sample_rate,
            output,
            maximum
        );
        av_frame_unref(frame);
        if (reached_limit) {
            return true;
        }
    }
}

void flush_resampler(
    SwrContext* resampler,
    int source_rate,
    DecodedOutput& output,
    std::optional<std::size_t> maximum
) {
    while (!maximum || output.count < *maximum) {
        const auto delay = swr_get_delay(resampler, source_rate);
        if (delay <= 0) {
            break;
        }
        const auto capacity = av_rescale_rnd(
            delay,
            output_sample_rate,
            source_rate,
            AV_ROUND_UP
        );
        if (capacity <= 0 || capacity > std::numeric_limits<int>::max()) {
            break;
        }
        std::vector<std::int16_t> converted(static_cast<std::size_t>(capacity));
        std::uint8_t* planes[] = {
            reinterpret_cast<std::uint8_t*>(converted.data())
        };
        const auto count = swr_convert(
            resampler,
            planes,
            static_cast<int>(converted.size()),
            nullptr,
            0
        );
        if (count < 0) {
            throw_ffmpeg("swr_convert flush", count);
        }
        if (count == 0 || append_samples(
                output,
                converted.data(),
                static_cast<std::size_t>(count),
                maximum
            )) {
            break;
        }
    }
}

}  // namespace

std::uint64_t decode_audio_stream(
    const std::filesystem::path& path,
    const std::function<void(std::span<const std::int16_t>)>& sink,
    std::optional<std::int64_t> limit_ms
) {
    if (!std::filesystem::is_regular_file(path)) {
        throw std::runtime_error("audio input is not a file: " + path.string());
    }
    const auto maximum = sample_limit(limit_ms);
    DecodedOutput output{sink};
    if (maximum && *maximum == 0) {
        return output.count;
    }

    AVFormatContext* raw_format = nullptr;
    const auto utf8_path = path_to_utf8(path);
    auto code = avformat_open_input(&raw_format, utf8_path.c_str(), nullptr, nullptr);
    if (code < 0) {
        throw_ffmpeg("avformat_open_input", code);
    }
    FormatPtr format(raw_format);

    code = avformat_find_stream_info(format.get(), nullptr);
    if (code < 0) {
        throw_ffmpeg("avformat_find_stream_info", code);
    }

    const AVCodec* decoder = nullptr;
    const auto stream_index = av_find_best_stream(
        format.get(),
        AVMEDIA_TYPE_AUDIO,
        -1,
        -1,
        &decoder,
        0
    );
    if (stream_index < 0 || decoder == nullptr) {
        throw_ffmpeg("av_find_best_stream", stream_index);
    }

    CodecPtr codec(avcodec_alloc_context3(decoder));
    if (!codec) {
        throw std::runtime_error("avcodec_alloc_context3 failed");
    }
    code = avcodec_parameters_to_context(
        codec.get(),
        format->streams[stream_index]->codecpar
    );
    if (code < 0) {
        throw_ffmpeg("avcodec_parameters_to_context", code);
    }
    code = avcodec_open2(codec.get(), decoder, nullptr);
    if (code < 0) {
        throw_ffmpeg("avcodec_open2", code);
    }
    if (codec->sample_rate <= 0) {
        throw std::runtime_error("decoder returned an invalid sample rate");
    }

    AVChannelLayout mono = AV_CHANNEL_LAYOUT_MONO;
    SwrContext* raw_resampler = nullptr;
    code = swr_alloc_set_opts2(
        &raw_resampler,
        &mono,
        AV_SAMPLE_FMT_S16,
        output_sample_rate,
        &codec->ch_layout,
        codec->sample_fmt,
        codec->sample_rate,
        0,
        nullptr
    );
    if (code < 0 || raw_resampler == nullptr) {
        throw_ffmpeg("swr_alloc_set_opts2", code);
    }
    ResamplerPtr resampler(raw_resampler);
    code = swr_init(resampler.get());
    if (code < 0) {
        throw_ffmpeg("swr_init", code);
    }

    PacketPtr packet(av_packet_alloc());
    FramePtr frame(av_frame_alloc());
    if (!packet || !frame) {
        throw std::runtime_error("failed to allocate FFmpeg packet or frame");
    }

    bool reached_limit = false;
    while (!reached_limit && (code = av_read_frame(format.get(), packet.get())) >= 0) {
        if (packet->stream_index == stream_index) {
            const auto send_code = avcodec_send_packet(codec.get(), packet.get());
            if (send_code < 0) {
                throw_ffmpeg("avcodec_send_packet", send_code);
            }
            reached_limit = drain_decoder(
                codec.get(),
                resampler.get(),
                frame.get(),
                output,
                maximum
            );
        }
        av_packet_unref(packet.get());
    }
    if (!reached_limit && code != AVERROR_EOF) {
        throw_ffmpeg("av_read_frame", code);
    }

    if (!reached_limit) {
        code = avcodec_send_packet(codec.get(), nullptr);
        if (code < 0) {
            throw_ffmpeg("avcodec_send_packet flush", code);
        }
        reached_limit = drain_decoder(
            codec.get(),
            resampler.get(),
            frame.get(),
            output,
            maximum
        );
    }
    if (!reached_limit) {
        flush_resampler(
            resampler.get(),
            codec->sample_rate,
            output,
            maximum
        );
    }

    return output.count;
}

AudioBuffer decode_audio(
    const std::filesystem::path& path, std::optional<std::int64_t> limit_ms
) {
    AudioBuffer output;
    decode_audio_stream(path, [&](std::span<const std::int16_t> samples) {
        output.samples.insert(output.samples.end(), samples.begin(), samples.end());
    }, limit_ms);
    return output;
}

}  // namespace portable
