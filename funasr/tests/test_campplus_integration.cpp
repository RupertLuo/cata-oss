#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <cmath>
#include <cstdlib>
#include <filesystem>
#include <numeric>

#include "funasr_portable/audio.hpp"
#include "funasr_portable/speaker.hpp"

TEST_CASE("CAM++ public samples preserve speaker similarity") {
    const char* model_root = std::getenv("FUNASR_MODELS");
    const char* sample_root = std::getenv("FUNASR_SPEAKER_SAMPLES");
    if (model_root == nullptr || sample_root == nullptr) {
        MESSAGE("set FUNASR_MODELS and FUNASR_SPEAKER_SAMPLES to run this opt-in smoke test");
        return;
    }

    portable::CampPlus model(
        std::filesystem::u8path(model_root) / "campplus/model.onnx"
    );
    const auto samples = std::filesystem::u8path(sample_root);
    const auto first = portable::decode_audio(samples / "speaker1_a_cn_16k.wav");
    const auto same = portable::decode_audio(samples / "speaker1_b_cn_16k.wav");
    const auto different = portable::decode_audio(samples / "speaker2_a_cn_16k.wav");
    const auto first_embedding = model.embed(first.samples, first.sample_rate);
    const auto same_embedding = model.embed(same.samples, same.sample_rate);
    const auto different_embedding = model.embed(different.samples, different.sample_rate);

    const auto norm = std::sqrt(std::inner_product(
        first_embedding.begin(),
        first_embedding.end(),
        first_embedding.begin(),
        0.0
    ));
    CHECK(norm == doctest::Approx(1.0).epsilon(1e-4));
    CHECK(portable::cosine_similarity(first_embedding, same_embedding) >
          portable::cosine_similarity(first_embedding, different_embedding));
}
