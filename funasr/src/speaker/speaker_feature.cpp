#include "funasr_portable/speaker.hpp"

#include <cmath>
#include <complex>
#include <iostream>
#include <limits>
#include <mutex>
#include <stdexcept>

#include "feature/feature_basic.h"
#include "feature/feature_common.h"
#include "feature/feature_functions.h"

namespace portable {
namespace {

class ScopedCoutToCerr {
public:
    ScopedCoutToCerr() : previous_(std::cout.rdbuf(std::cerr.rdbuf())) {}
    ~ScopedCoutToCerr() { std::cout.rdbuf(previous_); }

    ScopedCoutToCerr(const ScopedCoutToCerr&) = delete;
    ScopedCoutToCerr& operator=(const ScopedCoutToCerr&) = delete;

private:
    std::streambuf* previous_;
};

class FbankEngine {
public:
    FbankEngine()
        : frame_options_(),
          mel_options_(80),
          preprocessor_(configure_frame_options()),
          mel_processor_(mel_options_) {
        frame_options_ = configure_frame_options();
        const auto fft_size = speakerlab::round_up_to_nearest_power_of_two(frame_length());
        speakerlab::init_sin_tbl(sine_table_, fft_size);
        speakerlab::init_bit_reverse_index(bit_reverse_, fft_size);
        // The vendored CAM++ feature extractor writes its one-time mel-bin diagnostic to
        // stdout. Keep stdout reserved for the JSONL protocol and route that diagnostic
        // to stderr instead.
        ScopedCoutToCerr redirect_diagnostic;
        mel_processor_.init_mel_bins(16000.0F, fft_size);
    }

    SpeakerFeature compute(std::span<const std::int16_t> pcm) {
        std::scoped_lock lock(mutex_);
        const auto window = frame_length();
        const auto shift = frame_shift();
        if (pcm.size() < static_cast<std::size_t>(window)) {
            throw std::invalid_argument("speaker audio is shorter than one frame");
        }

        const auto frame_count = 1 + (pcm.size() - static_cast<std::size_t>(window)) /
            static_cast<std::size_t>(shift);
        const auto fft_size = speakerlab::round_up_to_nearest_power_of_two(window);
        const auto mel_bins = mel_processor_.get_mel_bins();
        const auto epsilon = std::numeric_limits<float>::epsilon();
        SpeakerFeature features(frame_count, std::vector<float>(80));

        for (std::size_t frame_index = 0; frame_index < frame_count; ++frame_index) {
            std::vector<float> frame(static_cast<std::size_t>(window));
            const auto offset = frame_index * static_cast<std::size_t>(shift);
            for (std::size_t sample = 0; sample < frame.size(); ++sample) {
                frame[sample] = static_cast<float>(pcm[offset + sample]) / 32767.0F;
            }
            preprocessor_.frame_pre_process(frame);

            std::vector<std::complex<float>> spectrum(static_cast<std::size_t>(fft_size));
            for (std::size_t sample = 0; sample < frame.size(); ++sample) {
                spectrum[sample] = {frame[sample], 0.0F};
            }
            speakerlab::custom_fft(bit_reverse_, sine_table_, spectrum);

            std::vector<float> power(static_cast<std::size_t>(fft_size / 2));
            for (std::size_t bin = 0; bin < power.size(); ++bin) {
                power[bin] = std::norm(spectrum[bin]);
            }

            for (std::size_t mel = 0; mel < mel_bins.size(); ++mel) {
                float energy{};
                const auto start = mel_bins[mel].first;
                for (std::size_t bin = 0; bin < mel_bins[mel].second.size(); ++bin) {
                    energy += mel_bins[mel].second[bin] *
                        power[static_cast<std::size_t>(start) + bin];
                }
                features[frame_index][mel] = std::log(std::max(energy, epsilon));
            }
        }

        speakerlab::subtract_feature_mean(features);
        return features;
    }

private:
    static speakerlab::FrameExtractionOptions configure_frame_options() {
        speakerlab::FrameExtractionOptions options;
        options.sample_freq = 16000.0F;
        options.frame_shift_ms = 10.0F;
        options.frame_length_ms = 25.0F;
        options.dither = 0.0F;
        options.pre_emphasis_coefficient = 0.97F;
        options.remove_dc_offset = true;
        options.window_type = "povey";
        options.round_to_power_of_two = true;
        options.snip_edges = true;
        return options;
    }

    int frame_length() {
        return frame_options_.compute_window_size();
    }

    int frame_shift() {
        return frame_options_.compute_window_shift();
    }

    speakerlab::FrameExtractionOptions frame_options_;
    speakerlab::MelBanksOptions mel_options_;
    speakerlab::FramePreprocessor preprocessor_;
    speakerlab::MelBankProcessor mel_processor_;
    std::vector<int> bit_reverse_;
    std::vector<float> sine_table_;
    std::mutex mutex_;
};

}  // namespace

SpeakerFeature speaker_fbank(std::span<const std::int16_t> pcm, int sample_rate) {
    if (sample_rate != 16000) {
        throw std::invalid_argument("CAM++ requires 16 kHz audio");
    }
    static FbankEngine engine;
    return engine.compute(pcm);
}

}  // namespace portable
