#include "funasr_portable/live_m4a_writer.hpp"

#include <algorithm>
#include <array>
#include <fstream>
#include <limits>
#include <stdexcept>
#include <vector>

#include <nlohmann/json.hpp>

#include "funasr_portable/hash.hpp"
#include "funasr_portable/m4a_export.hpp"
#include "../atomic_file.hpp"

extern "C" {
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/channel_layout.h>
#include <libavutil/error.h>
#include <libswresample/swresample.h>
}

namespace portable {
namespace {

constexpr int sample_rate = 16000;
constexpr int bit_rate = 48000;

std::string ffmpeg_error(int code) {
    std::array<char, AV_ERROR_MAX_STRING_SIZE> buffer{};
    if (av_strerror(code, buffer.data(), buffer.size()) < 0) {
        return "unknown FFmpeg error " + std::to_string(code);
    }
    return std::string(buffer.data());
}

[[noreturn]] void throw_ffmpeg(const char* operation, int code) {
    throw std::runtime_error(std::string(operation) + " failed: " + ffmpeg_error(code));
}

std::string path_to_utf8(const std::filesystem::path& path) {
    const auto value = path.u8string();
    return std::string(reinterpret_cast<const char*>(value.data()), value.size());
}

AVSampleFormat encoder_sample_format(const AVCodec* encoder) {
    const void* raw_formats = nullptr;
    int count = 0;
    const auto code = avcodec_get_supported_config(
        nullptr, encoder, AV_CODEC_CONFIG_SAMPLE_FORMAT, 0, &raw_formats, &count
    );
    if (code < 0) throw_ffmpeg("avcodec_get_supported_config", code);
    if (!raw_formats) return AV_SAMPLE_FMT_FLTP;
    const auto* formats = static_cast<const AVSampleFormat*>(raw_formats);
    for (int index = 0; index < count; ++index) {
        if (formats[index] == AV_SAMPLE_FMT_FLTP) return AV_SAMPLE_FMT_FLTP;
    }
    if (count <= 0 || formats[0] == AV_SAMPLE_FMT_NONE) {
        throw std::runtime_error("AAC encoder reports no usable sample format");
    }
    return formats[0];
}

std::string source_name(NanoSessionSource source) {
    switch (source) {
        case NanoSessionSource::offline: return "offline";
        case NanoSessionSource::online: return "online";
        case NanoSessionSource::file: break;
    }
    throw std::invalid_argument("file sessions cannot create a live M4A writer");
}

std::optional<NanoSessionSource> parse_source(const std::string& source) {
    if (source == "offline") return NanoSessionSource::offline;
    if (source == "online") return NanoSessionSource::online;
    return std::nullopt;
}

std::optional<std::string> parse_optional_string(const nlohmann::json& value) {
    if (value.is_null()) return std::nullopt;
    return value.get<std::string>();
}

struct FormatDeleter {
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

using FormatPtr = std::unique_ptr<AVFormatContext, FormatDeleter>;
using CodecPtr = std::unique_ptr<AVCodecContext, CodecDeleter>;
using PacketPtr = std::unique_ptr<AVPacket, PacketDeleter>;
using FramePtr = std::unique_ptr<AVFrame, FrameDeleter>;
using ResamplerPtr = std::unique_ptr<SwrContext, ResamplerDeleter>;

void write_checkpoint(
    const std::filesystem::path& directory,
    const LiveM4aCheckpoint& checkpoint
) {
    const auto destination = directory / "recording.m4a.capture.json";
    const auto temporary = directory / "recording.m4a.capture.json.tmp";
    auto json = nlohmann::json{
        {"schemaVersion", checkpoint.schema_version},
        {"sessionId", checkpoint.session_id},
        {"source", source_name(checkpoint.source)},
        {"durationSamples", checkpoint.duration_samples},
        {"monoPcmSha256", checkpoint.mono_pcm_sha256},
        {"microphonePcmSha256", checkpoint.microphone_pcm_sha256},
        {"systemPcmSha256", checkpoint.system_pcm_sha256},
        {"m4aSha256", checkpoint.m4a_sha256},
        {"m4aByteSize", checkpoint.m4a_byte_size},
    }.dump(2) + "\n";
    std::error_code ignored;
    std::filesystem::remove(temporary, ignored);
    try {
        std::ofstream output(temporary, std::ios::binary | std::ios::trunc);
        if (!output) throw std::runtime_error("cannot open live M4A checkpoint");
        output.write(json.data(), static_cast<std::streamsize>(json.size()));
        output.close();
        detail::flush_file(temporary, "cannot open live M4A checkpoint", "cannot flush live M4A checkpoint");
        detail::replace_file(temporary, destination, "cannot publish live M4A checkpoint");
        detail::flush_directory(directory, "cannot open live M4A directory", "cannot flush live M4A directory");
    } catch (...) {
        std::filesystem::remove(temporary, ignored);
        throw;
    }
}

}  // namespace

std::optional<LiveM4aCheckpoint> load_live_m4a_checkpoint(
    const std::filesystem::path& directory
) {
    try {
        const auto path = directory / "recording.m4a.capture.json";
        if (!std::filesystem::is_regular_file(path) ||
            std::filesystem::file_size(path) > 64 * 1024) {
            return std::nullopt;
        }
        std::ifstream input(path, std::ios::binary);
        const auto value = nlohmann::json::parse(input);
        const auto source = parse_source(value.at("source").get<std::string>());
        if (!source || value.at("schemaVersion").get<int>() != 1) return std::nullopt;
        LiveM4aCheckpoint checkpoint{
            .session_id = value.at("sessionId").get<std::string>(),
            .source = *source,
            .duration_samples = value.at("durationSamples").get<std::uint64_t>(),
            .mono_pcm_sha256 = parse_optional_string(value.at("monoPcmSha256")),
            .microphone_pcm_sha256 = parse_optional_string(value.at("microphonePcmSha256")),
            .system_pcm_sha256 = parse_optional_string(value.at("systemPcmSha256")),
            .m4a_sha256 = value.at("m4aSha256").get<std::string>(),
            .m4a_byte_size = value.at("m4aByteSize").get<std::uint64_t>(),
        };
        if (checkpoint.session_id.empty() || checkpoint.m4a_sha256.size() != 64 ||
            checkpoint.duration_samples == 0) {
            return std::nullopt;
        }
        return checkpoint;
    } catch (const std::exception&) {
        return std::nullopt;
    }
}

struct LiveM4aWriter::Impl {
    std::filesystem::path directory;
    std::filesystem::path staging;
    std::filesystem::path destination;
    std::string session_id;
    NanoSessionSource source;
    FormatPtr format;
    CodecPtr codec;
    ResamplerPtr resampler;
    PacketPtr packet;
    FramePtr frame;
    AVStream* stream{};
    std::vector<std::int16_t> pending;
    std::uint64_t appended_samples{};
    std::int64_t submitted_samples{};
    bool committed{};

    Impl(std::filesystem::path directory, std::string session_id, NanoSessionSource source)
        : directory(std::filesystem::absolute(std::move(directory)).lexically_normal()),
          staging(this->directory / "recording.m4a.staging"),
          destination(this->directory / "recording.m4a"),
          session_id(std::move(session_id)),
          source(source) {
        if (this->session_id.empty() || source == NanoSessionSource::file) {
            throw std::invalid_argument("live M4A writer requires a live session");
        }
        std::filesystem::create_directories(this->directory);
        std::error_code ignored;
        std::filesystem::remove(staging, ignored);
        std::filesystem::remove(this->directory / "recording.m4a.capture.json.tmp", ignored);

        AVFormatContext* raw_format = nullptr;
        auto code = avformat_alloc_output_context2(
            &raw_format, nullptr, "mp4", path_to_utf8(staging).c_str()
        );
        if (code < 0) throw_ffmpeg("avformat_alloc_output_context2", code);
        if (!raw_format) throw std::runtime_error("avformat_alloc_output_context2 failed");
        format.reset(raw_format);

        const AVCodec* encoder = avcodec_find_encoder_by_name("aac");
        if (!encoder || encoder->id != AV_CODEC_ID_AAC) {
            throw std::runtime_error("native AAC encoder is unavailable");
        }
        codec.reset(avcodec_alloc_context3(encoder));
        if (!codec) throw std::runtime_error("avcodec_alloc_context3 failed");
        codec->bit_rate = bit_rate;
        codec->sample_rate = sample_rate;
        codec->sample_fmt = encoder_sample_format(encoder);
        codec->time_base = AVRational{1, sample_rate};
        codec->profile = AV_PROFILE_AAC_LOW;
        AVChannelLayout mono = AV_CHANNEL_LAYOUT_MONO;
        code = av_channel_layout_copy(&codec->ch_layout, &mono);
        if (code < 0) throw_ffmpeg("av_channel_layout_copy", code);
        if (format->oformat->flags & AVFMT_GLOBALHEADER) codec->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
        code = avcodec_open2(codec.get(), encoder, nullptr);
        if (code < 0) throw_ffmpeg("avcodec_open2", code);
        if (codec->frame_size <= 0) throw std::runtime_error("AAC encoder has an invalid frame size");

        stream = avformat_new_stream(format.get(), nullptr);
        if (!stream) throw std::runtime_error("avformat_new_stream failed");
        stream->time_base = codec->time_base;
        code = avcodec_parameters_from_context(stream->codecpar, codec.get());
        if (code < 0) throw_ffmpeg("avcodec_parameters_from_context", code);

        SwrContext* raw_resampler = nullptr;
        code = swr_alloc_set_opts2(
            &raw_resampler, &codec->ch_layout, codec->sample_fmt, sample_rate,
            &mono, AV_SAMPLE_FMT_S16, sample_rate, 0, nullptr
        );
        if (code < 0) throw_ffmpeg("swr_alloc_set_opts2", code);
        if (!raw_resampler) throw std::runtime_error("swr_alloc_set_opts2 returned no resampler");
        resampler.reset(raw_resampler);
        code = swr_init(resampler.get());
        if (code < 0) throw_ffmpeg("swr_init", code);

        code = avio_open(&format->pb, path_to_utf8(staging).c_str(), AVIO_FLAG_WRITE);
        if (code < 0) throw_ffmpeg("avio_open", code);
        code = avformat_write_header(format.get(), nullptr);
        if (code < 0) throw_ffmpeg("avformat_write_header", code);
        packet.reset(av_packet_alloc());
        frame.reset(av_frame_alloc());
        if (!packet || !frame) throw std::runtime_error("failed to allocate AAC frame");
        pending.reserve(static_cast<std::size_t>(codec->frame_size) * 2);
    }

    void drain_packets() {
        while (true) {
            const auto code = avcodec_receive_packet(codec.get(), packet.get());
            if (code == AVERROR(EAGAIN) || code == AVERROR_EOF) return;
            if (code < 0) throw_ffmpeg("avcodec_receive_packet", code);
            packet->stream_index = stream->index;
            av_packet_rescale_ts(packet.get(), codec->time_base, stream->time_base);
            const auto write = av_interleaved_write_frame(format.get(), packet.get());
            if (write < 0) throw_ffmpeg("av_interleaved_write_frame", write);
            av_packet_unref(packet.get());
        }
    }

    void submit(const std::int16_t* samples) {
        av_frame_unref(frame.get());
        frame->format = codec->sample_fmt;
        frame->sample_rate = sample_rate;
        const auto layout = av_channel_layout_copy(&frame->ch_layout, &codec->ch_layout);
        if (layout < 0) throw_ffmpeg("av_channel_layout_copy", layout);
        frame->nb_samples = codec->frame_size;
        frame->pts = submitted_samples;
        auto code = av_frame_get_buffer(frame.get(), 0);
        if (code < 0) throw_ffmpeg("av_frame_get_buffer", code);
        const std::uint8_t* input[] = {reinterpret_cast<const std::uint8_t*>(samples)};
        code = swr_convert(
            resampler.get(), frame->data, frame->nb_samples,
            input, frame->nb_samples
        );
        if (code != frame->nb_samples) {
            if (code < 0) throw_ffmpeg("swr_convert", code);
            throw std::runtime_error("AAC resampler returned a partial frame");
        }
        code = avcodec_send_frame(codec.get(), frame.get());
        if (code < 0) throw_ffmpeg("avcodec_send_frame", code);
        submitted_samples += codec->frame_size;
        drain_packets();
    }

    void append(std::span<const std::int16_t> samples) {
        if (committed) throw std::runtime_error("live M4A writer is closed");
        if (samples.empty()) return;
        if (appended_samples > std::numeric_limits<std::uint64_t>::max() - samples.size()) {
            throw std::overflow_error("live M4A duration overflow");
        }
        appended_samples += samples.size();
        pending.insert(pending.end(), samples.begin(), samples.end());
        const auto frame_size = static_cast<std::size_t>(codec->frame_size);
        while (pending.size() >= frame_size) {
            submit(pending.data());
            pending.erase(pending.begin(), pending.begin() + codec->frame_size);
        }
    }
};

LiveM4aWriter::LiveM4aWriter(std::unique_ptr<Impl> impl) : impl_(std::move(impl)) {}

std::unique_ptr<LiveM4aWriter> LiveM4aWriter::create(
    const std::filesystem::path& directory,
    std::string session_id,
    NanoSessionSource source
) {
    try {
        return std::unique_ptr<LiveM4aWriter>(new LiveM4aWriter(
            std::make_unique<Impl>(directory, std::move(session_id), source)
        ));
    } catch (...) {
        std::error_code ignored;
        std::filesystem::remove(directory / "recording.m4a.staging", ignored);
        throw;
    }
}

LiveM4aWriter::~LiveM4aWriter() { abandon(); }

void LiveM4aWriter::append_mono(std::span<const std::int16_t> samples) {
    if (impl_->source != NanoSessionSource::offline) {
        throw std::invalid_argument("mono audio does not match the live M4A source");
    }
    impl_->append(samples);
}

void LiveM4aWriter::append_conference(
    std::span<const std::int16_t> microphone,
    std::span<const std::int16_t> system
) {
    if (impl_->source != NanoSessionSource::online || microphone.size() != system.size()) {
        throw std::invalid_argument("conference tracks do not match the live M4A source");
    }
    std::vector<std::int16_t> mixed(microphone.size());
    for (std::size_t index = 0; index < mixed.size(); ++index) {
        mixed[index] = static_cast<std::int16_t>(
            static_cast<std::int32_t>(microphone[index]) / 2 +
            static_cast<std::int32_t>(system[index]) / 2
        );
    }
    impl_->append(mixed);
}

LiveM4aCheckpoint LiveM4aWriter::finish(std::uint64_t duration_samples) {
    if (duration_samples == 0 || duration_samples != impl_->appended_samples) {
        throw std::invalid_argument("live M4A duration does not match appended audio");
    }
    if (!impl_->pending.empty()) {
        impl_->pending.resize(static_cast<std::size_t>(impl_->codec->frame_size), 0);
        impl_->submit(impl_->pending.data());
        impl_->pending.clear();
    }
    impl_->codec->trailing_padding = static_cast<int>(
        (static_cast<std::uint64_t>(impl_->codec->frame_size) -
         duration_samples % static_cast<std::uint64_t>(impl_->codec->frame_size)) %
        static_cast<std::uint64_t>(impl_->codec->frame_size)
    );
    impl_->stream->duration = static_cast<std::int64_t>(duration_samples);
    auto code = avcodec_send_frame(impl_->codec.get(), nullptr);
    if (code < 0) throw_ffmpeg("avcodec_send_frame flush", code);
    impl_->drain_packets();
    code = av_write_trailer(impl_->format.get());
    if (code < 0) throw_ffmpeg("av_write_trailer", code);
    code = avio_closep(&impl_->format->pb);
    if (code < 0) throw_ffmpeg("avio_closep", code);
    detail::flush_file(impl_->staging, "cannot open staged live M4A", "cannot flush staged live M4A");
    const auto verified = verify_m4a_export(impl_->staging, duration_samples);

    LiveM4aCheckpoint checkpoint{
        .session_id = impl_->session_id,
        .source = impl_->source,
        .duration_samples = duration_samples,
        .m4a_sha256 = sha256_file(impl_->staging),
        .m4a_byte_size = verified.byte_size,
    };
    if (impl_->source == NanoSessionSource::online) {
        checkpoint.microphone_pcm_sha256 = sha256_file(impl_->directory / "audio-microphone.pcm");
        checkpoint.system_pcm_sha256 = sha256_file(impl_->directory / "audio-system.pcm");
    } else {
        checkpoint.mono_pcm_sha256 = sha256_file(impl_->directory / "audio.pcm");
    }
    detail::replace_file(impl_->staging, impl_->destination, "cannot publish captured live M4A");
    detail::flush_directory(impl_->directory, "cannot open live M4A directory", "cannot flush live M4A directory");
    if (std::filesystem::file_size(impl_->destination) != checkpoint.m4a_byte_size ||
        sha256_file(impl_->destination) != checkpoint.m4a_sha256) {
        throw std::runtime_error("captured live M4A changed during publication");
    }
    write_checkpoint(impl_->directory, checkpoint);
    impl_->committed = true;
    return checkpoint;
}

void LiveM4aWriter::abandon() noexcept {
    if (!impl_ || impl_->committed) return;
    impl_->format.reset();
    std::error_code ignored;
    std::filesystem::remove(impl_->staging, ignored);
    std::filesystem::remove(impl_->directory / "recording.m4a.capture.json.tmp", ignored);
    impl_->committed = true;
}

}  // namespace portable
