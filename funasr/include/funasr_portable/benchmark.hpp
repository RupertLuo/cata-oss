#pragma once

#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

#include "funasr_portable/config.hpp"

namespace portable {

double realtime_multiple(double audio_ms, double inference_ms);
double rtf(double audio_ms, double inference_ms);
double percentile(std::vector<double> values, double probability);
double normalized_character_difference(
    const std::string& candidate,
    const std::string& reference
);

struct BenchmarkRequest {
    std::filesystem::path input;
    std::filesystem::path output;
    std::optional<std::int64_t> limit_ms;
    std::optional<std::filesystem::path> reference_models;
    std::optional<std::filesystem::path> baseline_json;
    bool paced_streaming{true};
};

struct BenchmarkReport {
    std::int64_t audio_ms{};
    std::int64_t decode_ms{};
    double cold_model_ready_ms{};
    double warm_model_ready_ms{};
    double offline_inference_ms{};
    double offline_rtf{};
    double offline_realtime_multiple{};
    std::uint64_t peak_private_bytes{};
    std::uint64_t package_bytes{};
    double streaming_p50_ms{};
    double streaming_p95_ms{};
    double streaming_p99_ms{};
    double first_text_ms{-1.0};
    std::size_t streaming_event_count{};
    std::optional<double> fp32_normalized_difference;
    std::optional<double> baseline_normalized_difference;
    std::string candidate_text_sha256;
    std::string fp32_text_sha256;
    std::string baseline_text_sha256;
    std::string hardware;
    int thread_count{};
    std::string model_manifest_digest;
};

BenchmarkReport run_benchmark(
    const BenchmarkRequest& request,
    const AppConfig& config,
    const std::string& manifest_digest
);

void write_benchmark_atomic(
    const BenchmarkReport& report,
    const std::filesystem::path& output_directory
);

}  // namespace portable
