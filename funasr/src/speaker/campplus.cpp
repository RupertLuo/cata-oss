#include "funasr_portable/speaker.hpp"

#include <array>
#include <cstring>
#include <stdexcept>

#include <onnxruntime_cxx_api.h>

namespace portable {

struct CampPlus::Impl {
    Ort::Env environment{ORT_LOGGING_LEVEL_WARNING, "funasr-portable-campplus"};
    Ort::SessionOptions options;
    std::unique_ptr<Ort::Session> session;

    explicit Impl(const std::filesystem::path& model_path) {
        options.SetIntraOpNumThreads(1);
        options.SetGraphOptimizationLevel(ORT_ENABLE_ALL);
        session = std::make_unique<Ort::Session>(
            environment,
            model_path.c_str(),
            options
        );

        if (session->GetInputCount() != 1 || session->GetOutputCount() != 1) {
            throw std::runtime_error("unexpected CAM++ input/output count");
        }
        Ort::AllocatorWithDefaultOptions allocator;
        const auto input_name = session->GetInputNameAllocated(0, allocator);
        const auto output_name = session->GetOutputNameAllocated(0, allocator);
        if (std::strcmp(input_name.get(), "feature") != 0 ||
            std::strcmp(output_name.get(), "embedding") != 0) {
            throw std::runtime_error("unexpected CAM++ input/output names");
        }
    }
};

CampPlus::CampPlus(const std::filesystem::path& model_path)
    : impl_(std::make_unique<Impl>(model_path)) {}

CampPlus::~CampPlus() = default;
CampPlus::CampPlus(CampPlus&&) noexcept = default;
CampPlus& CampPlus::operator=(CampPlus&&) noexcept = default;

Embedding CampPlus::embed(std::span<const std::int16_t> pcm, int sample_rate) {
    if (sample_rate != 16000) {
        throw std::invalid_argument("CAM++ requires 16 kHz audio");
    }
    if (pcm.size() < minimum_samples) {
        throw std::invalid_argument("CAM++ segment shorter than 1000 ms");
    }

    const auto feature = speaker_fbank(pcm, sample_rate);
    std::vector<float> values;
    values.reserve(feature.size() * 80);
    for (const auto& frame : feature) {
        if (frame.size() != 80) {
            throw std::runtime_error("unexpected speaker feature dimension");
        }
        values.insert(values.end(), frame.begin(), frame.end());
    }

    const std::array<std::int64_t, 3> shape{
        1,
        static_cast<std::int64_t>(feature.size()),
        80,
    };
    auto memory = Ort::MemoryInfo::CreateCpu(OrtArenaAllocator, OrtMemTypeDefault);
    auto input = Ort::Value::CreateTensor<float>(
        memory,
        values.data(),
        values.size(),
        shape.data(),
        shape.size()
    );
    constexpr const char* input_names[]{"feature"};
    constexpr const char* output_names[]{"embedding"};
    auto outputs = impl_->session->Run(
        Ort::RunOptions{nullptr},
        input_names,
        &input,
        1,
        output_names,
        1
    );
    if (outputs.size() != 1 || !outputs.front().IsTensor()) {
        throw std::runtime_error("CAM++ returned no embedding tensor");
    }
    const auto count = outputs.front().GetTensorTypeAndShapeInfo().GetElementCount();
    if (count != 192) {
        throw std::runtime_error("unexpected CAM++ embedding size");
    }
    const auto* data = outputs.front().GetTensorData<float>();
    return l2_normalize(Embedding(data, data + count));
}

}  // namespace portable
