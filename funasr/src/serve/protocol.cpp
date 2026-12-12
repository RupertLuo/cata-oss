#include "funasr_portable/serve_protocol.hpp"

#include <algorithm>
#include <array>
#include <limits>
#include <set>
#include <stdexcept>
#include <string>

namespace portable {
namespace {

constexpr std::size_t max_line_bytes = 1024 * 1024;
constexpr std::size_t max_audio_bytes = 192000 * 8 * sizeof(std::int16_t);

[[noreturn]] void protocol_error(const std::string& code) {
    throw std::runtime_error(code);
}

void require_object(const nlohmann::json& value) {
    if (!value.is_object()) {
        protocol_error("request_must_be_object");
    }
}

void require_exact_keys(
    const nlohmann::json& value,
    std::initializer_list<std::string_view> expected
) {
    std::set<std::string, std::less<>> expected_keys;
    for (const auto key : expected) {
        expected_keys.emplace(key);
    }
    if (value.size() != expected_keys.size()) {
        protocol_error("invalid_request_fields");
    }
    for (auto iterator = value.begin(); iterator != value.end(); ++iterator) {
        if (!expected_keys.contains(iterator.key())) {
            protocol_error("invalid_request_fields");
        }
    }
}

std::string required_nonempty_string(
    const nlohmann::json& value,
    std::string_view key
) {
    const auto iterator = value.find(std::string(key));
    if (iterator == value.end() || !iterator->is_string()) {
        protocol_error("invalid_" + std::string(key));
    }
    auto result = iterator->get<std::string>();
    if (result.empty()) {
        protocol_error("invalid_" + std::string(key));
    }
    return result;
}

std::filesystem::path utf8_path(const std::string& value) {
    return std::filesystem::u8path(value);
}

int base64_value(char value) {
    if (value >= 'A' && value <= 'Z') return value - 'A';
    if (value >= 'a' && value <= 'z') return value - 'a' + 26;
    if (value >= '0' && value <= '9') return value - '0' + 52;
    if (value == '+') return 62;
    if (value == '/') return 63;
    return -1;
}

std::vector<unsigned char> decode_base64(const std::string& encoded) {
    if (encoded.empty() || encoded.size() % 4 != 0) {
        protocol_error("invalid_base64");
    }

    std::vector<unsigned char> output;
    output.reserve(encoded.size() / 4 * 3);
    for (std::size_t offset = 0; offset < encoded.size(); offset += 4) {
        const bool last = offset + 4 == encoded.size();
        const char c0 = encoded[offset];
        const char c1 = encoded[offset + 1];
        const char c2 = encoded[offset + 2];
        const char c3 = encoded[offset + 3];
        const int v0 = base64_value(c0);
        const int v1 = base64_value(c1);
        if (v0 < 0 || v1 < 0) {
            protocol_error("invalid_base64");
        }

        if (c2 == '=') {
            if (!last || c3 != '=' || (v1 & 0x0f) != 0) {
                protocol_error("invalid_base64");
            }
            output.push_back(static_cast<unsigned char>((v0 << 2) | (v1 >> 4)));
            continue;
        }
        const int v2 = base64_value(c2);
        if (v2 < 0) {
            protocol_error("invalid_base64");
        }
        output.push_back(static_cast<unsigned char>((v0 << 2) | (v1 >> 4)));
        if (c3 == '=') {
            if (!last || (v2 & 0x03) != 0) {
                protocol_error("invalid_base64");
            }
            output.push_back(static_cast<unsigned char>((v1 << 4) | (v2 >> 2)));
            continue;
        }
        const int v3 = base64_value(c3);
        if (v3 < 0) {
            protocol_error("invalid_base64");
        }
        output.push_back(static_cast<unsigned char>((v1 << 4) | (v2 >> 2)));
        output.push_back(static_cast<unsigned char>((v2 << 6) | v3));
    }
    return output;
}

std::vector<std::int16_t> decode_pcm(const std::string& encoded) {
    const auto bytes = decode_base64(encoded);
    if (bytes.size() % sizeof(std::int16_t) != 0 || bytes.size() > max_audio_bytes) {
        protocol_error("invalid_audio_payload");
    }
    std::vector<std::int16_t> samples(bytes.size() / sizeof(std::int16_t));
    for (std::size_t index = 0; index < samples.size(); ++index) {
        samples[index] = static_cast<std::int16_t>(
            static_cast<unsigned int>(bytes[index * 2]) |
            (static_cast<unsigned int>(bytes[index * 2 + 1]) << 8)
        );
    }
    return samples;
}

void require_version(const nlohmann::json& value) {
    const auto iterator = value.find("protocolVersion");
    if (iterator == value.end() || !iterator->is_number_integer() ||
        iterator->get<int>() != serve_protocol_version) {
        protocol_error("unsupported_protocol");
    }
}

}  // namespace

ServeRequest parse_serve_request(std::string_view line) {
    if (line.size() > max_line_bytes) {
        protocol_error("line_too_large");
    }
    const auto json = nlohmann::json::parse(line);
    require_object(json);
    require_version(json);
    const auto type = required_nonempty_string(json, "type");

    if (type == "realtime.start") {
        if (json.contains("conference")) {
            require_exact_keys(json, {
                "protocolVersion", "type", "sessionId", "sampleRate", "channels",
                "format", "speaker", "conference", "outputDirectory",
            });
        } else {
            require_exact_keys(json, {
                "protocolVersion", "type", "sessionId", "sampleRate", "channels",
                "format", "speaker", "outputDirectory",
            });
        }
        if (!json.at("sampleRate").is_number_integer() ||
            !json.at("channels").is_number_integer() ||
            !json.at("speaker").is_boolean() ||
            (json.contains("conference") && !json.at("conference").is_boolean()) ||
            required_nonempty_string(json, "format") != "pcm_s16le") {
            protocol_error("invalid_realtime_start");
        }
        const auto rate = json.at("sampleRate").get<int>();
        const auto channels = json.at("channels").get<int>();
        if (rate < 8000 || rate > 192000 || channels < 1 || channels > 8) {
            protocol_error("invalid_realtime_geometry");
        }
        return RealtimeStartRequest{
            required_nonempty_string(json, "sessionId"),
            rate,
            channels,
            json.at("speaker").get<bool>(),
            utf8_path(required_nonempty_string(json, "outputDirectory")),
            json.value("conference", false),
        };
    }

    if (type == "audio") {
        require_exact_keys(json, {
            "protocolVersion", "type", "sessionId", "sequence", "pcmBase64",
        });
        if (!json.at("sequence").is_number_unsigned()) {
            protocol_error("invalid_sequence");
        }
        return AudioRequest{
            required_nonempty_string(json, "sessionId"),
            json.at("sequence").get<std::uint64_t>(),
            decode_pcm(required_nonempty_string(json, "pcmBase64")),
        };
    }

    if (type == "realtime.stop") {
        require_exact_keys(json, {"protocolVersion", "type", "sessionId"});
        return RealtimeStopRequest{required_nonempty_string(json, "sessionId")};
    }

    if (type == "file.start") {
        require_exact_keys(json, {
            "protocolVersion", "type", "jobId", "path", "speaker",
            "outputDirectory", "limitMs",
        });
        if (!json.at("speaker").is_boolean()) {
            protocol_error("invalid_speaker");
        }
        std::optional<std::int64_t> limit;
        if (!json.at("limitMs").is_null()) {
            if (!json.at("limitMs").is_number_integer()) {
                protocol_error("invalid_limit");
            }
            const auto value = json.at("limitMs").get<std::int64_t>();
            if (value <= 0) {
                protocol_error("invalid_limit");
            }
            limit = value;
        }
        return FileStartRequest{
            required_nonempty_string(json, "jobId"),
            utf8_path(required_nonempty_string(json, "path")),
            utf8_path(required_nonempty_string(json, "outputDirectory")),
            limit,
            json.at("speaker").get<bool>(),
        };
    }

    if (type == "cancel") {
        require_exact_keys(json, {"protocolVersion", "type", "id"});
        return CancelRequest{required_nonempty_string(json, "id")};
    }

    if (type == "shutdown") {
        require_exact_keys(json, {"protocolVersion", "type"});
        return ShutdownRequest{};
    }

    protocol_error("unknown_request_type");
}

std::string serialize_serve_event(const ServeEvent& event) {
    if (event.type.empty() || !event.payload.is_object()) {
        protocol_error("invalid_event");
    }
    if (event.type == "progress" && event.payload.contains("stage")) {
        static const std::set<std::string, std::less<>> stages{
            "validating", "decoding", "segmenting", "transcribing",
            "diarizing", "merging", "writing",
        };
        const auto stage = required_nonempty_string(event.payload, "stage");
        if (!stages.contains(stage)) protocol_error("invalid_progress_stage");
        const auto nonnegative = [&](std::string_view key, bool nullable = false) {
            const auto& value = event.payload.at(std::string(key));
            if (nullable && value.is_null()) return std::optional<std::uint64_t>{};
            if ((!value.is_number_integer() && !value.is_number_unsigned()) ||
                (value.is_number_integer() && value.get<std::int64_t>() < 0)) {
                protocol_error("invalid_progress_counter");
            }
            return std::optional<std::uint64_t>{value.get<std::uint64_t>()};
        };
        const auto processed = nonnegative("processedMs").value();
        const auto total = nonnegative("totalMs", true);
        const auto completed = nonnegative("completedSegments").value();
        const auto total_segments = nonnegative("totalSegments", true);
        if ((total && processed > *total) ||
            (total_segments && completed > *total_segments)) {
            protocol_error("inconsistent_progress");
        }
    }
    if (event.type == "final" && event.payload.contains("segmentId")) {
        required_nonempty_string(event.payload, "segmentId");
        if (!event.payload.at("startMs").is_number_unsigned() ||
            !event.payload.at("endMs").is_number_unsigned() ||
            event.payload.at("endMs").get<std::uint64_t>() <
                event.payload.at("startMs").get<std::uint64_t>()) {
            protocol_error("invalid_file_segment_range");
        }
        required_nonempty_string(event.payload, "source");
    }
    nlohmann::json json{
        {"protocolVersion", serve_protocol_version},
        {"type", event.type},
    };
    if (!event.id.empty()) {
        json["id"] = event.id;
    }
    for (auto iterator = event.payload.begin(); iterator != event.payload.end(); ++iterator) {
        if (iterator.key() == "protocolVersion" || iterator.key() == "type" ||
            iterator.key() == "id") {
            protocol_error("reserved_event_field");
        }
        json[iterator.key()] = iterator.value();
    }
    return json.dump();
}

}  // namespace portable
