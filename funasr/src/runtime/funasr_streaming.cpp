#include "funasr_portable/streaming.hpp"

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

struct StreamingAsr::Impl {
    FUNASR_HANDLE root{};
    FUNASR_HANDLE online{};
    std::vector<std::vector<std::string>> punc_cache{2};
    std::vector<std::vector<float>> no_hotwords;
    std::vector<int> chunk_size{5, 10, 5};

    void reset_online() {
        if (online != nullptr) {
            FunTpassOnlineUninit(online);
            online = nullptr;
        }
        punc_cache.assign(2, {});
        online = FunTpassOnlineInit(root, chunk_size);
        if (online == nullptr) {
            throw std::runtime_error("FunTpassOnlineInit returned null while resetting session");
        }
    }

    ~Impl() {
        if (online != nullptr) {
            FunTpassOnlineUninit(online);
        }
        if (root != nullptr) {
            FunTpassUninit(root);
        }
    }
};

StreamingAsr::StreamingAsr(
    const AppConfig& config,
    const std::filesystem::path& model_root,
    bool quantized
) : impl_(std::make_unique<Impl>()) {
    runtime_detail::ModelDirectoryGuard directory_guard(model_root);
    const auto runtime_root = runtime_detail::relative_model_root(model_root);
    const auto quantize = quantized ? "true" : "false";
    std::map<std::string, std::string> model_paths{
        {"model-dir", path_string(runtime_root / "offline")},
        {"online-model-dir", path_string(runtime_root / "online")},
        {"quantize", quantize},
        {"vad-dir", path_string(runtime_root / "vad")},
        {"vad-quant", quantize},
        {"punc-dir", path_string(runtime_root / "punc-online")},
        {"punc-quant", quantize},
        {"mode", "2pass"},
    };

    impl_->root = FunTpassInit(model_paths, config.threads);
    if (impl_->root == nullptr) {
        throw std::runtime_error("FunTpassInit returned null");
    }

    std::string hotwords;
    impl_->no_hotwords = CompileHotwordEmbedding(impl_->root, hotwords, ASR_TWO_PASS);
    impl_->chunk_size.assign(config.stream.chunk_size.begin(), config.stream.chunk_size.end());
    impl_->reset_online();
}

StreamingAsr::~StreamingAsr() = default;
StreamingAsr::StreamingAsr(StreamingAsr&&) noexcept = default;
StreamingAsr& StreamingAsr::operator=(StreamingAsr&&) noexcept = default;

std::vector<StreamEvent> StreamingAsr::push(
    std::span<const std::int16_t> pcm,
    bool final
) {
    if (pcm.size_bytes() > static_cast<std::size_t>(INT_MAX)) {
        throw std::runtime_error("streaming audio block is too large for FunASR");
    }

    const auto started = std::chrono::steady_clock::now();
    FUNASR_RESULT raw = FunTpassInferBuffer(
        impl_->root,
        impl_->online,
        reinterpret_cast<const char*>(pcm.data()),
        static_cast<int>(pcm.size_bytes()),
        impl_->punc_cache,
        final,
        16000,
        "pcm",
        ASR_TWO_PASS,
        impl_->no_hotwords,
        true,
        nullptr
    );
    if (raw == nullptr) {
        throw std::runtime_error("FunTpassInferBuffer returned null");
    }
    std::string partial_text;
    std::string final_text;
    std::int64_t final_start{};
    std::int64_t final_end{};
    {
        ResultGuard guard(raw);
        partial_text = copy_nullable(FunASRGetResult(raw, 0));
        final_text = copy_nullable(FunASRGetTpassResult(raw, 0));
        final_start = FunASRGetTpassStart(raw);
        final_end = FunASRGetTpassEnd(raw);
    }
    const auto finished = std::chrono::steady_clock::now();
    const auto inference_ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        finished - started
    ).count();

    std::vector<StreamEvent> events;
    if (!partial_text.empty()) {
        events.push_back({
            StreamEventKind::Partial,
            partial_text,
            -1,
            -1,
            {},
            inference_ms,
        });
    }
    if (!final_text.empty()) {
        events.push_back({
            StreamEventKind::Final,
            final_text,
            final_start,
            final_end,
            {},
            inference_ms,
        });
    }
    if (final) {
        impl_->reset_online();
    }
    return events;
}

}  // namespace portable
