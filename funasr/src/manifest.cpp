#include "funasr_portable/manifest.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <fstream>
#include <stdexcept>
#include <string>

#include <nlohmann/json.hpp>

#include "funasr_portable/hash.hpp"

namespace portable {
namespace {

bool is_safe_relative_path(const std::filesystem::path& path) {
    if (path.empty() || path.is_absolute() || path.has_root_name() || path.has_root_directory()) {
        return false;
    }
    return std::none_of(path.begin(), path.end(), [](const auto& component) {
        return component == "..";
    });
}

bool is_lower_hex_sha256(const std::string& value) {
    return value.size() == 64 && std::all_of(value.begin(), value.end(), [](unsigned char character) {
        return std::isdigit(character) != 0 || (character >= 'a' && character <= 'f');
    });
}

}  // namespace

ModelManifest load_manifest(const std::filesystem::path& path) {
    std::ifstream input(path);
    if (!input) {
        throw std::runtime_error("cannot open manifest: " + path.string());
    }

    const auto json = nlohmann::json::parse(input);
    ModelManifest manifest;
    manifest.digest = sha256_file(path);

    for (const auto& item : json.at("files")) {
        ManifestFile file;
        file.path = item.at("path").get<std::string>();
        file.sha256 = item.at("sha256").get<std::string>();
        file.bytes = item.at("bytes").get<std::uintmax_t>();
        if (!is_lower_hex_sha256(file.sha256)) {
            throw std::runtime_error("manifest contains invalid sha256: " + file.path.string());
        }
        manifest.files.push_back(std::move(file));
    }

    return manifest;
}

VerificationReport verify_models(
    const ModelManifest& manifest,
    const std::filesystem::path& root
) {
    VerificationReport report{true, {}};

    for (const auto& entry : manifest.files) {
        if (!is_safe_relative_path(entry.path)) {
            report.ok = false;
            report.errors.push_back("unsafe path: " + entry.path.string());
            continue;
        }

        const auto path = (root / entry.path).lexically_normal();
        try {
            if (!std::filesystem::is_regular_file(path)) {
                report.ok = false;
                report.errors.push_back("missing file: " + entry.path.string());
                continue;
            }
            if (std::filesystem::file_size(path) != entry.bytes) {
                report.ok = false;
                report.errors.push_back("byte size mismatch: " + entry.path.string());
                continue;
            }
            if (sha256_file(path) != entry.sha256) {
                report.ok = false;
                report.errors.push_back("sha256 mismatch: " + entry.path.string());
            }
        } catch (const std::exception& error) {
            report.ok = false;
            report.errors.push_back(entry.path.string() + ": " + error.what());
        }
    }

    return report;
}

VerificationReport verify_nano_runtime(
    const ModelManifest& manifest,
    const std::filesystem::path& root
) {
    auto report = verify_models(manifest, root);
    const std::array required{
        "nano/silero_vad.onnx",
        "nano/sherpa-onnx-funasr-nano-int8-2025-12-30/encoder_adaptor.int8.onnx",
        "nano/sherpa-onnx-funasr-nano-int8-2025-12-30/embedding.int8.onnx",
        "nano/sherpa-onnx-funasr-nano-int8-2025-12-30/llm.int8.onnx",
        "nano/sherpa-onnx-funasr-nano-int8-2025-12-30/Qwen3-0.6B/tokenizer.json",
        "nano/sherpa-onnx-funasr-nano-int8-2025-12-30/Qwen3-0.6B/merges.txt",
        "nano/sherpa-onnx-funasr-nano-int8-2025-12-30/Qwen3-0.6B/vocab.json",
        "campplus/model.onnx",
    };
    for (const auto* relative : required) {
        const auto declared = std::any_of(
            manifest.files.begin(), manifest.files.end(), [relative](const auto& entry) {
                return entry.path.generic_string() == relative;
            }
        );
        if (!declared) {
            report.ok = false;
            report.errors.push_back(std::string("missing Nano runtime model: ") + relative);
        }
    }
    return report;
}

}  // namespace portable
