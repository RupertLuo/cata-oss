#include "nano_recognizer.hpp"

#include <cstring>
#include <stdexcept>
#include <utility>

#include "sherpa-onnx/c-api/c-api.h"

namespace nano_sidecar {

struct SherpaNanoRecognizer::Impl {
    const SherpaOnnxOfflineRecognizer* recognizer{};
};

SherpaNanoRecognizer::SherpaNanoRecognizer(
    const std::filesystem::path& model_directory,
    int threads
) : impl_(std::make_unique<Impl>()) {
    const auto encoder = (model_directory / "encoder_adaptor.int8.onnx").string();
    const auto embedding = (model_directory / "embedding.int8.onnx").string();
    const auto llm = (model_directory / "llm.int8.onnx").string();
    const auto tokenizer = (model_directory / "Qwen3-0.6B").string();
    for (const auto& required : {encoder, embedding, llm}) {
        if (!std::filesystem::is_regular_file(required)) {
            throw std::runtime_error("Fun-ASR-Nano model is missing: " + required);
        }
    }
    if (!std::filesystem::is_directory(tokenizer)) {
        throw std::runtime_error("Fun-ASR-Nano tokenizer is missing: " + tokenizer);
    }

    SherpaOnnxOfflineRecognizerConfig config;
    std::memset(&config, 0, sizeof(config));
    config.decoding_method = "greedy_search";
    config.feat_config.sample_rate = 16000;
    config.feat_config.feature_dim = 80;
    config.model_config.debug = 0;
    config.model_config.num_threads = threads;
    config.model_config.provider = "cpu";
    config.model_config.funasr_nano.encoder_adaptor = encoder.c_str();
    config.model_config.funasr_nano.embedding = embedding.c_str();
    config.model_config.funasr_nano.llm = llm.c_str();
    config.model_config.funasr_nano.tokenizer = tokenizer.c_str();
    impl_->recognizer = SherpaOnnxCreateOfflineRecognizer(&config);
    if (impl_->recognizer == nullptr) {
        throw std::runtime_error("cannot initialize Fun-ASR-Nano recognizer");
    }
}

SherpaNanoRecognizer::~SherpaNanoRecognizer() {
    if (impl_ && impl_->recognizer) SherpaOnnxDestroyOfflineRecognizer(impl_->recognizer);
}
SherpaNanoRecognizer::SherpaNanoRecognizer(SherpaNanoRecognizer&&) noexcept = default;
SherpaNanoRecognizer& SherpaNanoRecognizer::operator=(SherpaNanoRecognizer&&) noexcept = default;

std::string SherpaNanoRecognizer::decode(std::span<const float> samples) {
    if (samples.empty()) return {};
    const auto* stream = SherpaOnnxCreateOfflineStream(impl_->recognizer);
    if (stream == nullptr) throw std::runtime_error("cannot create Fun-ASR-Nano stream");
    SherpaOnnxAcceptWaveformOffline(
        stream, 16000, samples.data(), static_cast<std::int32_t>(samples.size())
    );
    SherpaOnnxDecodeOfflineStream(impl_->recognizer, stream);
    const auto* result = SherpaOnnxGetOfflineStreamResult(stream);
    if (result == nullptr) {
        SherpaOnnxDestroyOfflineStream(stream);
        throw std::runtime_error("Fun-ASR-Nano returned no result");
    }
    std::string text = result->text == nullptr ? "" : result->text;
    SherpaOnnxDestroyOfflineRecognizerResult(result);
    SherpaOnnxDestroyOfflineStream(stream);
    return text;
}

}  // namespace nano_sidecar
