#include "funasr_portable/config.hpp"

#include <fstream>
#include <stdexcept>
#include <string>

#include <nlohmann/json.hpp>

namespace portable {

AppConfig load_config(const std::filesystem::path& path) {
    std::ifstream input(path);
    if (!input) {
        throw std::runtime_error("cannot open config: " + path.string());
    }

    const auto json = nlohmann::json::parse(input);
    const auto base = std::filesystem::absolute(path).parent_path();

    AppConfig config;
    config.models_dir = std::filesystem::weakly_canonical(
        base / json.at("models_dir").get<std::string>()
    );
    config.output_dir = std::filesystem::absolute(
        base / json.at("output_dir").get<std::string>()
    );
    config.threads = json.at("threads").get<int>();
    config.stream.capture_ms = json.at("stream").at("capture_ms").get<int>();
    config.stream.feed_ms = json.at("stream").at("feed_ms").get<int>();
    config.stream.chunk_size = json.at("stream").at("chunk_size").get<std::array<int, 3>>();
    config.speaker.enabled = json.at("speaker").at("enabled").get<bool>();
    config.speaker.threshold = json.at("speaker").at("threshold").get<double>();
    config.speaker.min_ms = json.at("speaker").at("min_ms").get<int>();
    config.speaker.max_speakers = json.at("speaker").at("max_speakers").get<int>();
    config.speaker.merge_gap_ms = json.at("speaker").at("merge_gap_ms").get<int>();
    if (json.contains("aec")) {
        const auto& aec = json.at("aec");
        if (!aec.is_object()) {
            throw std::runtime_error("invalid config values");
        }
        config.aec.enabled = aec.value("enabled", true);
        config.aec.initial_delay_ms = aec.value("initial_delay_ms", 50);
        config.aec.diagnostics = aec.value("diagnostics", false);
    }

    if (config.threads < 1 ||
        config.stream.capture_ms < 5 ||
        config.stream.feed_ms != 50 ||
        config.stream.chunk_size[1] <= 0 ||
        config.speaker.threshold <= 0.0 ||
        config.speaker.threshold >= 1.0 ||
        config.speaker.min_ms < 1 ||
        config.speaker.max_speakers < 1 ||
        config.speaker.merge_gap_ms < 0 ||
        config.aec.initial_delay_ms < 0 ||
        config.aec.initial_delay_ms > 500) {
        throw std::runtime_error("invalid config values");
    }

    return config;
}

}  // namespace portable
