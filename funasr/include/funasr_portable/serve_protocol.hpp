#pragma once

#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

#include <nlohmann/json.hpp>

namespace portable {

inline constexpr int serve_protocol_version = 1;

struct RealtimeStartRequest {
    std::string session_id;
    int sample_rate{};
    int channels{};
    bool speaker{};
    std::filesystem::path output_directory;
    bool conference{};
};

struct AudioRequest {
    std::string session_id;
    std::uint64_t sequence{};
    std::vector<std::int16_t> interleaved_pcm;
};

struct RealtimeStopRequest {
    std::string session_id;
};

struct FileStartRequest {
    std::string job_id;
    std::filesystem::path path;
    std::filesystem::path output_directory;
    std::optional<std::int64_t> limit_ms;
    bool speaker{};
};

struct CancelRequest {
    std::string id;
};

struct ShutdownRequest {};

using ServeRequest = std::variant<
    RealtimeStartRequest,
    AudioRequest,
    RealtimeStopRequest,
    FileStartRequest,
    CancelRequest,
    ShutdownRequest
>;

struct ServeEvent {
    std::string type;
    std::string id;
    nlohmann::json payload{nlohmann::json::object()};
};

ServeRequest parse_serve_request(std::string_view line);
std::string serialize_serve_event(const ServeEvent& event);

}  // namespace portable
