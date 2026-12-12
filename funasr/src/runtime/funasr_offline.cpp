#include "funasr_portable/asr.hpp"

#include <chrono>
#include <climits>
#include <map>
#include <stdexcept>
#include <utility>

#include <funasrruntime.h>

#include "runtime_directory.hpp"

namespace portable {
namespace {

std::string path_string(const std::filesystem::path& path) {
    const auto value = path.generic_u8string();
    return {reinterpret_cast<const char*>(value.data()), value.size()};
}

std::string copy_nullable(const char* value) {
    return value == nullptr ? std::string{} : std::string{value};
}

class ResultGuard {
public:
    explicit ResultGuard(FUNASR_RESULT result) : result_(result) {}
    ~ResultGuard() {
        if (result_ != nullptr) {
            FunASRFreeResult(result_);
        }
    }

    ResultGuard(const ResultGuard&) = delete;
    ResultGuard& operator=(const ResultGuard&) = delete;

private:
    FUNASR_RESULT result_{};
};

}  // namespace

struct OfflineAsr::Impl {
    FUNASR_HANDLE handle{};

    ~Impl() {
        if (handle != nullptr) {
            FunOfflineUninit(handle);
        }
    }
};

OfflineAsr::OfflineAsr(
    const AppConfig& config,
    const std::filesystem::path& model_root,
    bool quantized
) : impl_(std::make_unique<Impl>()) {
    runtime_detail::ModelDirectoryGuard directory_guard(model_root);
    const auto runtime_root = runtime_detail::relative_model_root(model_root);
    const auto quantize = quantized ? "true" : "false";
    std::map<std::string, std::string> model_paths{
        {"model-dir", path_string(runtime_root / "offline")},
        {"quantize", quantize},
        {"vad-dir", path_string(runtime_root / "vad")},
        {"vad-quant", quantize},
        {"punc-dir", path_string(runtime_root / "punc")},
        {"punc-quant", quantize},
    };

    impl_->handle = FunOfflineInit(model_paths, config.threads, false, 1);
    if (impl_->handle == nullptr) {
        throw std::runtime_error("FunOfflineInit returned null");
    }
}

OfflineAsr::~OfflineAsr() = default;
OfflineAsr::OfflineAsr(OfflineAsr&&) noexcept = default;
OfflineAsr& OfflineAsr::operator=(OfflineAsr&&) noexcept = default;

OfflineResult OfflineAsr::transcribe(std::span<const std::int16_t> pcm) {
    if (pcm.size_bytes() > static_cast<std::size_t>(INT_MAX)) {
        throw std::runtime_error("audio buffer is too large for FunASR");
    }

    const auto started = std::chrono::steady_clock::now();
    const std::vector<std::vector<float>> no_hotwords{{0.0F}};
    FUNASR_RESULT raw = FunOfflineInferBuffer(
        impl_->handle,
        reinterpret_cast<const char*>(pcm.data()),
        static_cast<int>(pcm.size_bytes()),
        RASR_NONE,
        nullptr,
        no_hotwords,
        16000,
        "pcm",
        true,
        nullptr
    );
    if (raw == nullptr) {
        throw std::runtime_error("FunOfflineInferBuffer returned null");
    }
    ResultGuard guard(raw);

    const auto text = copy_nullable(FunASRGetResult(raw, 0));
    const auto token_json = copy_nullable(FunASRGetStamp(raw));
    const auto sentence_json = copy_nullable(FunASRGetStampSents(raw));
    const auto finished = std::chrono::steady_clock::now();

    OfflineResult result;
    result.text = text;
    result.token_timestamps = parse_token_timestamps(token_json);
    result.sentences = parse_sentence_timestamps(sentence_json);
    result.audio_ms = static_cast<std::int64_t>(pcm.size()) * 1000 / 16000;
    result.inference_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        finished - started
    ).count();
    return result;
}

}  // namespace portable
