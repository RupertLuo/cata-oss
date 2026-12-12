#pragma once

#include <array>
#include <cstdint>
#include <filesystem>
#include <string>
#include <vector>

namespace portable {

struct StreamConfig {
    int capture_ms{20};
    int feed_ms{50};
    std::array<int, 3> chunk_size{5, 10, 5};
};

struct SpeakerConfig {
    bool enabled{true};
    double threshold{0.55};
    int min_ms{1000};
    int max_speakers{8};
    int merge_gap_ms{800};
};

struct AecConfig {
    bool enabled{true};
    int initial_delay_ms{50};
    bool diagnostics{false};
};

struct AppConfig {
    std::filesystem::path models_dir;
    std::filesystem::path output_dir;
    int threads{4};
    StreamConfig stream;
    SpeakerConfig speaker;
    AecConfig aec;
};

struct ManifestFile {
    std::filesystem::path path;
    std::string sha256;
    std::uintmax_t bytes{};
};

struct ModelManifest {
    std::vector<ManifestFile> files;
    std::string digest;
};

struct VerificationReport {
    bool ok{};
    std::vector<std::string> errors;
};

struct Timestamp {
    std::int64_t start_ms{};
    std::int64_t end_ms{};
};

struct Sentence {
    std::string text;
    std::string punctuation;
    std::int64_t start_ms{};
    std::int64_t end_ms{};
    std::vector<Timestamp> token_timestamps;
};

struct Segment {
    std::int64_t start_ms{};
    std::int64_t end_ms{};
    std::string text;
    std::string speaker;
};

struct Transcript {
    std::int64_t audio_ms{};
    std::int64_t decode_ms{};
    std::int64_t inference_ms{};
    std::string model_manifest_digest;
    std::string command;
    int thread_count{};
    bool complete{true};
    std::vector<std::string> warnings;
    std::vector<Segment> segments;
};

}  // namespace portable
