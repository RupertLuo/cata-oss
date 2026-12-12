#include "funasr_portable/audio_normalizer.hpp"

#include <cstdint>
#include <limits>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

extern "C" {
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

int output_capacity(SwrContext* context, int input_sample_rate, int input_frames) {
    const auto capacity = av_rescale_rnd(
        swr_get_delay(context, input_sample_rate) + input_frames,
        output_sample_rate,
        input_sample_rate,
        AV_ROUND_UP
    );
    if (capacity < 0 || capacity > std::numeric_limits<int>::max()) {
        throw std::runtime_error("invalid resampler output capacity");
    }
    return static_cast<int>(capacity);
}

}  // namespace

struct StreamingAudioNormalizer::Impl {
    Impl(int sample_rate, int channels, PcmSampleFormat sample_format, bool is_planar)
        : input_sample_rate(sample_rate),
          input_channels(channels),
          format(sample_format),
          planar(is_planar) {
        if (sample_rate < 8000 || sample_rate > 192000) {
            throw std::invalid_argument("input sample rate must be between 8000 and 192000");
        }
        if (channels < 1 || channels > 8) {
            throw std::invalid_argument("input channels must be between 1 and 8");
        }
        if (format == PcmSampleFormat::Signed16 && planar) {
            throw std::invalid_argument("planar signed 16-bit PCM is not supported");
        }

        AVChannelLayout input_layout{};
        AVChannelLayout output_layout = AV_CHANNEL_LAYOUT_MONO;
        av_channel_layout_default(&input_layout, channels);
        const auto input_format = format == PcmSampleFormat::Signed16
            ? AV_SAMPLE_FMT_S16
            : (planar ? AV_SAMPLE_FMT_FLTP : AV_SAMPLE_FMT_FLT);
        const auto code = swr_alloc_set_opts2(
            &context,
            &output_layout,
            AV_SAMPLE_FMT_S16,
            output_sample_rate,
            &input_layout,
            input_format,
            sample_rate,
            0,
            nullptr
        );
        av_channel_layout_uninit(&input_layout);
        if (code < 0) {
            throw_ffmpeg("swr_alloc_set_opts2", code);
        }
        if (context == nullptr) {
            throw std::runtime_error("swr_alloc_set_opts2 returned a null context");
        }
        const auto init_code = swr_init(context);
        if (init_code < 0) {
            swr_free(&context);
            throw_ffmpeg("swr_init", init_code);
        }
    }

    ~Impl() {
        swr_free(&context);
    }

    std::vector<std::int16_t> convert(
        const std::uint8_t* const* input_planes,
        int frames
    ) {
        if (flushed) {
            throw std::logic_error("cannot push audio after the normalizer was flushed");
        }
        if (frames == 0) {
            return {};
        }
        const auto capacity = output_capacity(
            context,
            input_sample_rate,
            frames
        );
        std::vector<std::int16_t> output(static_cast<std::size_t>(capacity));
        std::uint8_t* output_planes[]{
            reinterpret_cast<std::uint8_t*>(output.data())
        };
        const auto count = swr_convert(
            context,
            output_planes,
            capacity,
            input_planes,
            frames
        );
        if (count < 0) {
            throw_ffmpeg("swr_convert", count);
        }
        output.resize(static_cast<std::size_t>(count));
        return output;
    }

    std::vector<std::int16_t> push_interleaved_s16(
        std::span<const std::int16_t> pcm
    ) {
        if (format != PcmSampleFormat::Signed16 || planar) {
            throw std::logic_error("normalizer is not configured for interleaved signed 16-bit PCM");
        }
        if (pcm.size() % static_cast<std::size_t>(input_channels) != 0) {
            throw std::invalid_argument("PCM sample count is not aligned to a channel frame");
        }
        const auto frames = pcm.size() / static_cast<std::size_t>(input_channels);
        if (frames > static_cast<std::size_t>(std::numeric_limits<int>::max())) {
            throw std::invalid_argument("PCM chunk is too large");
        }
        const std::uint8_t* input_planes[]{
            reinterpret_cast<const std::uint8_t*>(pcm.data())
        };
        return convert(input_planes, static_cast<int>(frames));
    }

    std::vector<std::int16_t> push_interleaved_f32(std::span<const float> pcm) {
        if (format != PcmSampleFormat::Float32 || planar) {
            throw std::logic_error("normalizer is not configured for interleaved float PCM");
        }
        if (pcm.size() % static_cast<std::size_t>(input_channels) != 0) {
            throw std::invalid_argument("PCM sample count is not aligned to a channel frame");
        }
        const auto frames = pcm.size() / static_cast<std::size_t>(input_channels);
        if (frames > static_cast<std::size_t>(std::numeric_limits<int>::max())) {
            throw std::invalid_argument("PCM chunk is too large");
        }
        const std::uint8_t* input_planes[]{
            reinterpret_cast<const std::uint8_t*>(pcm.data())
        };
        return convert(input_planes, static_cast<int>(frames));
    }

    std::vector<std::int16_t> push_planar_f32(
        std::span<const std::span<const float>> planes
    ) {
        if (format != PcmSampleFormat::Float32 || !planar) {
            throw std::logic_error("normalizer is not configured for planar float PCM");
        }
        if (planes.size() != static_cast<std::size_t>(input_channels)) {
            throw std::invalid_argument("PCM plane count does not match the channel count");
        }
        const auto frames = planes.empty() ? 0 : planes.front().size();
        if (frames > static_cast<std::size_t>(std::numeric_limits<int>::max())) {
            throw std::invalid_argument("PCM chunk is too large");
        }
        std::vector<const std::uint8_t*> input_planes;
        input_planes.reserve(planes.size());
        for (const auto plane : planes) {
            if (plane.size() != frames) {
                throw std::invalid_argument("PCM planes have different frame counts");
            }
            input_planes.push_back(reinterpret_cast<const std::uint8_t*>(plane.data()));
        }
        return convert(input_planes.data(), static_cast<int>(frames));
    }

    std::vector<std::int16_t> flush() {
        if (flushed) {
            return {};
        }

        std::vector<std::int16_t> output;
        while (true) {
            const auto capacity = output_capacity(context, input_sample_rate, 0);
            if (capacity == 0) {
                break;
            }
            const auto offset = output.size();
            output.resize(offset + static_cast<std::size_t>(capacity));
            std::uint8_t* output_planes[]{
                reinterpret_cast<std::uint8_t*>(output.data() + offset)
            };
            const auto count = swr_convert(
                context,
                output_planes,
                capacity,
                nullptr,
                0
            );
            if (count < 0) {
                throw_ffmpeg("swr_convert flush", count);
            }
            output.resize(offset + static_cast<std::size_t>(count));
            if (count == 0) {
                break;
            }
        }
        flushed = true;
        return output;
    }

    int input_sample_rate;
    int input_channels;
    PcmSampleFormat format;
    bool planar;
    SwrContext* context{nullptr};
    bool flushed{false};
};

StreamingAudioNormalizer::StreamingAudioNormalizer(
    int input_sample_rate,
    int input_channels
) : StreamingAudioNormalizer(
        input_sample_rate,
        input_channels,
        PcmSampleFormat::Signed16,
        false
    ) {}

StreamingAudioNormalizer::StreamingAudioNormalizer(
    int input_sample_rate,
    int input_channels,
    PcmSampleFormat format,
    bool planar
) : impl_(std::make_unique<Impl>(input_sample_rate, input_channels, format, planar)) {}

StreamingAudioNormalizer::~StreamingAudioNormalizer() = default;

StreamingAudioNormalizer::StreamingAudioNormalizer(
    StreamingAudioNormalizer&&
) noexcept = default;

StreamingAudioNormalizer& StreamingAudioNormalizer::operator=(
    StreamingAudioNormalizer&&
) noexcept = default;

std::vector<std::int16_t> StreamingAudioNormalizer::push(
    std::span<const std::int16_t> interleaved_pcm
) {
    if (!impl_) {
        throw std::logic_error("normalizer has been moved from");
    }
    return impl_->push_interleaved_s16(interleaved_pcm);
}

std::vector<std::int16_t> StreamingAudioNormalizer::push_interleaved_s16(
    std::span<const std::int16_t> pcm
) {
    if (!impl_) {
        throw std::logic_error("normalizer has been moved from");
    }
    return impl_->push_interleaved_s16(pcm);
}

std::vector<std::int16_t> StreamingAudioNormalizer::push_interleaved_f32(
    std::span<const float> pcm
) {
    if (!impl_) {
        throw std::logic_error("normalizer has been moved from");
    }
    return impl_->push_interleaved_f32(pcm);
}

std::vector<std::int16_t> StreamingAudioNormalizer::push_planar_f32(
    std::span<const std::span<const float>> planes
) {
    if (!impl_) {
        throw std::logic_error("normalizer has been moved from");
    }
    return impl_->push_planar_f32(planes);
}

std::vector<std::int16_t> StreamingAudioNormalizer::flush() {
    if (!impl_) {
        throw std::logic_error("normalizer has been moved from");
    }
    return impl_->flush();
}

}  // namespace portable
