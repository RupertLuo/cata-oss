#define DOCTEST_CONFIG_IMPLEMENT_WITH_MAIN
#include <doctest/doctest.h>

#include <algorithm>
#include <array>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <sstream>
#include <string>

#include "funasr_portable/config.hpp"
#include "funasr_portable/cli.hpp"
#include "funasr_portable/hash.hpp"
#include "funasr_portable/manifest.hpp"
#include "funasr_portable/runtime_paths.hpp"

namespace {

std::filesystem::path fresh_temp_dir(const std::string& name) {
    const auto root = std::filesystem::temp_directory_path() / name;
    std::error_code error;
    std::filesystem::remove_all(root, error);
    std::filesystem::create_directories(root);
    return root;
}

std::filesystem::path write_verified_cli_fixture(const std::string& name) {
    const auto root = fresh_temp_dir(name);
    const auto models = root / "models";
    std::filesystem::create_directories(models);
    std::ofstream(models / "model.onnx", std::ios::binary) << "original";
    const auto digest = portable::sha256_file(models / "model.onnx");
    std::ofstream(models / "manifest.json")
        << "{\"files\":[{\"path\":\"model.onnx\",\"sha256\":\""
        << digest
        << "\",\"bytes\":8}]}";
    std::ofstream(root / "config.json") << R"({
        "models_dir":"models",
        "output_dir":"output",
        "threads":4,
        "stream":{"capture_ms":20,"feed_ms":50,"chunk_size":[5,10,5]},
        "speaker":{"enabled":true,"threshold":0.55,"min_ms":1000,"max_speakers":8,"merge_gap_ms":800}
    })";
    return root;
}

}  // namespace

TEST_CASE("config resolves model paths below its own directory") {
    const auto root = fresh_temp_dir("funasr-portable-config-test");
    std::filesystem::create_directories(root / "models/offline");
    std::ofstream(root / "config.json") << R"({
        "models_dir":"models",
        "output_dir":"output",
        "threads":4,
        "stream":{"capture_ms":20,"feed_ms":50,"chunk_size":[5,10,5]},
        "speaker":{"enabled":true,"threshold":0.55,"min_ms":1000,"max_speakers":8,"merge_gap_ms":800}
    })";

    const auto config = portable::load_config(root / "config.json");

    CHECK(config.models_dir == std::filesystem::weakly_canonical(root / "models"));
    CHECK(config.output_dir == std::filesystem::absolute(root / "output"));
    CHECK(config.stream.feed_ms == 50);
    CHECK(config.stream.chunk_size == std::array<int, 3>{5, 10, 5});
    CHECK(config.aec.enabled);
    CHECK(config.aec.initial_delay_ms == 50);
    CHECK_FALSE(config.aec.diagnostics);
}

TEST_CASE("Nano sidecar follows the FunASR executable when models are external") {
    const auto install_root = fresh_temp_dir("funasr-portable-installed-runtime");
    const auto external_models = fresh_temp_dir("funasr-portable-external-models");
#ifdef _WIN32
    const auto program = install_root / "bin/catalyst-funasr.exe";
    const auto expected = install_root / "bin/nano/catalyst-funasr-nano-sidecar.exe";
#else
    const auto program = install_root / "funasr";
    const auto expected = install_root / "funasr-nano-sidecar";
#endif

    const auto sidecar = portable::nano_sidecar_executable(program);

    CHECK(sidecar == expected);
    CHECK(sidecar.string().find(external_models.string()) == std::string::npos);
}

TEST_CASE("config accepts explicit AEC settings") {
    const auto root = fresh_temp_dir("funasr-portable-aec-config-test");
    std::filesystem::create_directories(root / "models");
    std::ofstream(root / "config.json") << R"({
        "models_dir":"models",
        "output_dir":"output",
        "threads":4,
        "stream":{"capture_ms":20,"feed_ms":50,"chunk_size":[5,10,5]},
        "speaker":{"enabled":true,"threshold":0.55,"min_ms":1000,"max_speakers":8,"merge_gap_ms":800},
        "aec":{"enabled":false,"initial_delay_ms":125,"diagnostics":true}
    })";

    const auto config = portable::load_config(root / "config.json");

    CHECK_FALSE(config.aec.enabled);
    CHECK(config.aec.initial_delay_ms == 125);
    CHECK(config.aec.diagnostics);
}

TEST_CASE("config rejects AEC delay outside supported range") {
    const auto root = fresh_temp_dir("funasr-portable-invalid-aec-config-test");
    std::filesystem::create_directories(root / "models");
    for (const auto delay : {-1, 501}) {
        std::ofstream(root / "config.json")
            << "{\"models_dir\":\"models\",\"output_dir\":\"output\","
               "\"threads\":4,\"stream\":{\"capture_ms\":20,\"feed_ms\":50,"
               "\"chunk_size\":[5,10,5]},\"speaker\":{\"enabled\":true,"
               "\"threshold\":0.55,\"min_ms\":1000,\"max_speakers\":8,"
               "\"merge_gap_ms\":800},\"aec\":{\"initial_delay_ms\":"
            << delay << "}}";

        CHECK_THROWS_WITH_AS(
            portable::load_config(root / "config.json"),
            "invalid config values",
            std::runtime_error
        );
    }
}

#ifdef __APPLE__
TEST_CASE("conference CLI constructs configured echo cancellation") {
    portable::AecConfig enabled;
    auto production = portable::make_conference_echo_canceller(enabled);
    REQUIRE(production != nullptr);
    CHECK(production->process({}, {}) == portable::AecBlock{});

    portable::AecConfig disabled;
    disabled.enabled = false;
    auto bypass = portable::make_conference_echo_canceller(disabled);
    portable::AecBlock capture{};
    capture.fill(1234);
    CHECK(bypass->process({}, capture) == capture);

    enabled.initial_delay_ms = 501;
    CHECK_THROWS_AS(
        portable::make_conference_echo_canceller(enabled),
        std::invalid_argument
    );
}
#endif

TEST_CASE("verification rejects a changed model with unchanged byte length") {
    const auto root = fresh_temp_dir("funasr-portable-manifest-test");
    std::ofstream(root / "model.onnx", std::ios::binary) << "original";
    const auto digest = portable::sha256_file(root / "model.onnx");
    std::ofstream(root / "manifest.json")
        << "{\"files\":[{\"path\":\"model.onnx\",\"sha256\":\""
        << digest
        << "\",\"bytes\":8}]}";

    const auto manifest = portable::load_manifest(root / "manifest.json");
    CHECK(portable::verify_models(manifest, root).ok);

    std::ofstream(root / "model.onnx", std::ios::binary | std::ios::trunc) << "changed!";
    const auto report = portable::verify_models(manifest, root);

    CHECK_FALSE(report.ok);
    REQUIRE_FALSE(report.errors.empty());
    CHECK(report.errors.front().find("sha256") != std::string::npos);
}

TEST_CASE("verification rejects manifest path traversal") {
    portable::ModelManifest manifest;
    manifest.files.push_back({"../outside.onnx", std::string(64, '0'), 1});

    const auto report = portable::verify_models(
        manifest,
        fresh_temp_dir("funasr-portable-traversal-test")
    );

    CHECK_FALSE(report.ok);
    REQUIRE_FALSE(report.errors.empty());
    CHECK(report.errors.front().find("unsafe path") != std::string::npos);
}

TEST_CASE("Nano runtime verification rejects a valid legacy-only manifest") {
    const auto root = fresh_temp_dir("funasr-portable-nano-profile-test");
    std::filesystem::create_directories(root / "offline");
    std::ofstream(root / "offline/model_quant.onnx", std::ios::binary) << "legacy";
    portable::ModelManifest manifest;
    manifest.files.push_back({
        "offline/model_quant.onnx",
        portable::sha256_file(root / "offline/model_quant.onnx"),
        6,
    });

    CHECK(portable::verify_models(manifest, root).ok);
    const auto report = portable::verify_nano_runtime(manifest, root);

    CHECK_FALSE(report.ok);
    CHECK(std::any_of(report.errors.begin(), report.errors.end(), [](const auto& error) {
        return error.find("encoder_adaptor.int8.onnx") != std::string::npos;
    }));
}

TEST_CASE("verify-models command returns zero for a valid manifest") {
    const auto root = write_verified_cli_fixture("funasr-portable-cli-valid-test");

    const auto code = portable::run_cli({
        "funasr",
        "verify-models",
        "--config",
        (root / "config.json").string()
    });

    CHECK(code == 0);
}

TEST_CASE("verify-models command returns three for a changed model") {
    const auto root = write_verified_cli_fixture("funasr-portable-cli-invalid-test");
    std::ofstream(root / "models/model.onnx", std::ios::binary | std::ios::trunc) << "changed!";

    const auto code = portable::run_cli({
        "funasr",
        "verify-models",
        "--config",
        (root / "config.json").string()
    });

    CHECK(code == 3);
}

TEST_CASE("transcribe rejects conflicting speaker flags") {
    const auto root = write_verified_cli_fixture("funasr-portable-speaker-cli-test");
    std::ostringstream errors;
    auto* previous = std::cerr.rdbuf(errors.rdbuf());
    const auto code = portable::run_cli({
        "funasr",
        "transcribe",
        "input.wav",
        "--config",
        (root / "config.json").string(),
        "--speaker",
        "--no-speaker",
    });
    std::cerr.rdbuf(previous);

    CHECK(code == 2);
    CHECK(errors.str().find("excludes") != std::string::npos);
}

TEST_CASE("serve requires explicit stdio transport") {
    std::ostringstream errors;
    auto* previous = std::cerr.rdbuf(errors.rdbuf());
    const auto code = portable::run_cli({"funasr", "serve"});
    std::cerr.rdbuf(previous);

    CHECK(code == 2);
    CHECK(errors.str().find("--stdio") != std::string::npos);
}
