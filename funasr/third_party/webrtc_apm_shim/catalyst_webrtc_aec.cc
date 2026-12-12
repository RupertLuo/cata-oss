#include "catalyst_webrtc_aec.h"

#include <algorithm>
#include <cmath>
#include <memory>
#include <string>
#include <vector>

#include "api/audio/audio_processing.h"
#include "api/audio/builtin_audio_processing_builder.h"
#include "api/environment/environment_factory.h"
#include "api/scoped_refptr.h"

struct catalyst_webrtc_aec {
    webrtc::scoped_refptr<webrtc::AudioProcessing> apm;
    int sample_rate_hz{};
    int delay_ms{};
    std::string error;
};

namespace {

void set_error(catalyst_webrtc_aec* instance, const char* operation, int code) {
    instance->error = std::string(operation) + " failed with code " +
        std::to_string(code);
}

}  // namespace

extern "C" catalyst_webrtc_aec* catalyst_webrtc_aec_create(
    int sample_rate_hz,
    int delay_ms
) {
    if (sample_rate_hz != 16000 || delay_ms < 0 || delay_ms > 500) {
        return nullptr;
    }

    webrtc::AudioProcessing::Config config;
    config.echo_canceller.enabled = true;
    config.noise_suppression.enabled = false;
    config.gain_controller1.enabled = false;
    config.gain_controller2.enabled = false;

    auto apm = webrtc::BuiltinAudioProcessingBuilder(config).Build(
        webrtc::CreateEnvironment()
    );
    if (!apm) {
        return nullptr;
    }
    const auto initialize_result = apm->Initialize();
    if (initialize_result != webrtc::AudioProcessing::kNoError) {
        return nullptr;
    }

    auto instance = std::make_unique<catalyst_webrtc_aec>();
    instance->apm = std::move(apm);
    instance->sample_rate_hz = sample_rate_hz;
    instance->delay_ms = delay_ms;
    return instance.release();
}

extern "C" int catalyst_webrtc_aec_process(
    catalyst_webrtc_aec* instance,
    const int16_t* render,
    const int16_t* capture,
    size_t frames,
    int16_t* clean_capture
) {
    if (instance == nullptr || render == nullptr || capture == nullptr ||
        clean_capture == nullptr) {
        return -1;
    }
    const auto expected_frames = static_cast<size_t>(
        webrtc::AudioProcessing::GetFrameSize(instance->sample_rate_hz)
    );
    if (frames != expected_frames) {
        instance->error = "invalid 10 ms block geometry";
        return -2;
    }

    std::vector<float> render_float(frames);
    std::vector<float> capture_float(frames);
    for (size_t index = 0; index < frames; ++index) {
        render_float[index] = static_cast<float>(render[index]) / 32768.0f;
        capture_float[index] = static_cast<float>(capture[index]) / 32768.0f;
    }

    const webrtc::StreamConfig stream_config(instance->sample_rate_hz, 1);
    const float* render_source[] = {render_float.data()};
    float* render_destination[] = {render_float.data()};
    auto result = instance->apm->ProcessReverseStream(
        render_source,
        stream_config,
        stream_config,
        render_destination
    );
    if (result != webrtc::AudioProcessing::kNoError) {
        set_error(instance, "ProcessReverseStream", result);
        return -3;
    }

    result = instance->apm->set_stream_delay_ms(instance->delay_ms);
    if (result != webrtc::AudioProcessing::kNoError) {
        set_error(instance, "set_stream_delay_ms", result);
        return -4;
    }

    const float* capture_source[] = {capture_float.data()};
    float* capture_destination[] = {capture_float.data()};
    result = instance->apm->ProcessStream(
        capture_source,
        stream_config,
        stream_config,
        capture_destination
    );
    if (result != webrtc::AudioProcessing::kNoError) {
        set_error(instance, "ProcessStream", result);
        return -5;
    }

    for (size_t index = 0; index < frames; ++index) {
        const auto scaled = std::lround(
            std::clamp(capture_float[index], -1.0f, 1.0f) * 32767.0f
        );
        clean_capture[index] = static_cast<int16_t>(
            std::clamp(scaled, -32768L, 32767L)
        );
    }
    instance->error.clear();
    return 0;
}

extern "C" const char* catalyst_webrtc_aec_last_error(
    const catalyst_webrtc_aec* instance
) {
    return instance == nullptr ? "aec instance is null" : instance->error.c_str();
}

extern "C" void catalyst_webrtc_aec_destroy(catalyst_webrtc_aec* instance) {
    delete instance;
}
