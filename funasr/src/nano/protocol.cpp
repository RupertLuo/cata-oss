#include "funasr_portable/nano_protocol.hpp"

#include <array>
#include <filesystem>
#include <iomanip>
#include <sstream>
#include <stdexcept>
#include <string_view>

namespace portable {
namespace {

using Json = nlohmann::json;

constexpr std::array<std::string_view, 4> kCommands{
    "start", "audio.appended", "stop", "abort"
};
constexpr std::array<std::string_view, 8> kEvents{
    "ready", "audio.ack", "segment.final", "speaker.update", "speaker.commit",
    "progress", "drained", "error"
};

template <std::size_t Size>
bool contains(const std::array<std::string_view, Size>& values, const std::string& value) {
    for (const auto candidate : values) {
        if (candidate == value) return true;
    }
    return false;
}

void require_object(const Json& value, const std::string& field) {
    if (!value.contains(field) || !value.at(field).is_object()) {
        throw std::runtime_error(field + " must be an object");
    }
}

std::uint64_t require_sample(const Json& value, const std::string& field) {
    if (!value.contains(field) ||
        !(value.at(field).is_number_unsigned() || value.at(field).is_number_integer())) {
        throw std::runtime_error(field + " must be a non-negative integer");
    }
    const auto signed_value = value.at(field).get<std::int64_t>();
    if (signed_value < 0) {
        throw std::runtime_error(field + " must be a non-negative integer");
    }
    return static_cast<std::uint64_t>(signed_value);
}

std::string require_string(const Json& value, const std::string& field, bool allow_empty = false) {
    if (!value.contains(field) || !value.at(field).is_string()) {
        throw std::runtime_error(field + " must be a string");
    }
    const auto result = value.at(field).get<std::string>();
    if (!allow_empty && result.empty()) {
        throw std::runtime_error(field + " cannot be empty");
    }
    return result;
}

bool require_bool(const Json& value, const std::string& field) {
    if (!value.contains(field) || !value.at(field).is_boolean()) {
        throw std::runtime_error(field + " must be a boolean");
    }
    return value.at(field).get<bool>();
}

void validate_start(const Json& fields) {
    const auto session_path = require_string(fields, "sessionPath");
    const std::filesystem::path path(session_path);
    bool has_parent_reference = false;
    for (const auto& component : path) {
        if (component == "..") has_parent_reference = true;
    }
    if (!path.is_absolute() || has_parent_reference || path.lexically_normal() != path) {
        throw std::runtime_error("start.sessionPath must be an absolute normalized path");
    }
    if (!fields.contains("sampleRate") || !fields.at("sampleRate").is_number_integer() ||
        fields.at("sampleRate").get<int>() != 16000) {
        throw std::runtime_error("start.sampleRate must be 16000");
    }
    require_sample(fields, "durableEndSample");
}

void validate_command(const NanoProtocolMessage& message) {
    const auto& fields = message.fields;
    if (message.type == "start") {
        validate_start(fields);
    } else if (message.type == "audio.appended" || message.type == "stop") {
        require_sample(fields, message.type == "audio.appended" ? "endSample" : "endSample");
    } else if (message.type == "abort") {
        require_bool(fields, "discard");
    }
}

void validate_event(const NanoProtocolMessage& message) {
    const auto& fields = message.fields;
    if (message.type == "ready") {
        require_sample(fields, "ackedSample");
        require_sample(fields, "vadConsumedSample");
        require_sample(fields, "completedSequence");
    } else if (message.type == "audio.ack") {
        require_sample(fields, "endSample");
    } else if (message.type == "segment.final") {
        require_string(fields, "segmentId");
        require_sample(fields, "sequence");
        const auto start = require_sample(fields, "startSample");
        const auto end = require_sample(fields, "endSample");
        const auto decoder_start = require_sample(fields, "decoderStartSample");
        const auto decoder_end = require_sample(fields, "decoderEndSample");
        if (end <= start || decoder_end <= decoder_start || decoder_start > start ||
            decoder_end < end) {
            throw std::runtime_error("segment.final sample ranges are inconsistent");
        }
        require_string(fields, "text", true);
        require_string(fields, "speaker", true);
        require_bool(fields, "speakerCommitted");
    } else if (message.type == "speaker.update") {
        require_string(fields, "windowId");
        require_object(fields, "assignments");
        for (const auto& [segment, speaker] : fields.at("assignments").items()) {
            if (segment.empty() || !speaker.is_string() || speaker.get<std::string>().empty()) {
                throw std::runtime_error("speaker.update assignments must map IDs to speakers");
            }
        }
    } else if (message.type == "speaker.commit") {
        require_string(fields, "windowId");
        require_sample(fields, "committedThroughSample");
    } else if (message.type == "progress") {
        require_sample(fields, "queuedSegments");
        const auto discovered = require_sample(fields, "discoveredSegments");
        const auto completed = require_sample(fields, "completedSegments");
        require_sample(fields, "completedThroughSample");
        require_bool(fields, "totalSegmentsKnown");
        if (completed > discovered) {
            throw std::runtime_error("progress completed segments exceed discovered segments");
        }
        require_string(fields, "speakerWindowState");
    } else if (message.type == "drained") {
        require_sample(fields, "consumedSample");
        require_sample(fields, "completedSequence");
    } else if (message.type == "error") {
        require_string(fields, "code");
        require_string(fields, "message");
        require_bool(fields, "retryable");
        if (fields.contains("segmentId") && !fields.at("segmentId").is_null()) {
            require_string(fields, "segmentId");
        }
    }
}

void validate_envelope(const NanoProtocolMessage& message, NanoProtocolRole role) {
    if (message.schema != 1) {
        throw std::runtime_error("unsupported Nano protocol schema");
    }
    if (message.session_id.empty()) {
        throw std::runtime_error("Nano protocol sessionId cannot be empty");
    }
    if (message.event_id.empty()) {
        throw std::runtime_error("Nano protocol eventId cannot be empty");
    }
    const bool command = contains(kCommands, message.type);
    const bool event = contains(kEvents, message.type);
    if (role == NanoProtocolRole::command && !command) {
        throw std::runtime_error("Nano protocol type is not a command: " + message.type);
    }
    if (role == NanoProtocolRole::event && !event) {
        throw std::runtime_error("Nano protocol type is not an event: " + message.type);
    }
    if (command) validate_command(message);
    if (event) validate_event(message);
}

}  // namespace

std::string stable_nano_segment_id(
    const std::string& session_id,
    std::uint64_t sequence,
    std::uint64_t start_sample,
    std::uint64_t end_sample
) {
    const auto material = session_id + ":" + std::to_string(sequence) + ":" +
                          std::to_string(start_sample) + ":" + std::to_string(end_sample);
    auto fnv = [&](std::uint64_t seed) {
        auto value = seed;
        for (const auto byte : material) {
            value ^= static_cast<unsigned char>(byte);
            value *= 1099511628211ULL;
        }
        return value;
    };
    std::ostringstream output;
    output << std::hex << std::setfill('0') << std::setw(16)
           << fnv(14695981039346656037ULL) << std::setw(8)
           << static_cast<std::uint32_t>(fnv(1099511628211ULL));
    return output.str();
}

NanoProtocolMessage parse_nano_protocol(const std::string& line, NanoProtocolRole expected_role) {
    Json record;
    try {
        record = Json::parse(line);
    } catch (const Json::exception&) {
        throw std::runtime_error("invalid Nano protocol JSON");
    }
    if (!record.is_object()) {
        throw std::runtime_error("invalid Nano protocol JSON");
    }

    NanoProtocolMessage message;
    try {
        message.schema = record.at("schema").get<int>();
        message.session_id = record.at("sessionId").get<std::string>();
        message.event_id = record.at("eventId").get<std::string>();
        message.type = record.at("type").get<std::string>();
    } catch (const Json::exception&) {
        throw std::runtime_error("Nano protocol envelope is incomplete");
    }
    record.erase("schema");
    record.erase("sessionId");
    record.erase("eventId");
    record.erase("type");
    message.fields = std::move(record);
    validate_envelope(message, expected_role);
    return message;
}

std::string serialize_nano_protocol(const NanoProtocolMessage& message) {
    const bool command = contains(kCommands, message.type);
    const bool event = contains(kEvents, message.type);
    if (!command && !event) {
        throw std::runtime_error("unknown Nano protocol type: " + message.type);
    }
    validate_envelope(message, command ? NanoProtocolRole::command : NanoProtocolRole::event);
    Json record = message.fields;
    record["schema"] = message.schema;
    record["sessionId"] = message.session_id;
    record["eventId"] = message.event_id;
    record["type"] = message.type;
    return record.dump();
}

NanoProtocolStreamValidator::NanoProtocolStreamValidator(NanoProtocolRole role) : role_(role) {}

void NanoProtocolStreamValidator::accept(const NanoProtocolMessage& message) {
    validate_envelope(message, role_);
    if (!session_id_) {
        session_id_ = message.session_id;
    } else if (*session_id_ != message.session_id) {
        throw std::runtime_error("Nano protocol session changed on one stream");
    }

    std::optional<std::uint64_t> audio_sample;
    if (role_ == NanoProtocolRole::command) {
        if (message.type == "start") {
            audio_sample = require_sample(message.fields, "durableEndSample");
        } else if (message.type == "audio.appended" || message.type == "stop") {
            audio_sample = require_sample(message.fields, "endSample");
        }
    } else if (message.type == "ready") {
        audio_sample = require_sample(message.fields, "ackedSample");
    } else if (message.type == "audio.ack") {
        audio_sample = require_sample(message.fields, "endSample");
    }
    if (audio_sample && last_audio_sample_ && *audio_sample < *last_audio_sample_) {
        throw std::runtime_error("Nano protocol sample offset cannot decrease");
    }
    if (audio_sample) last_audio_sample_ = audio_sample;
}

}  // namespace portable
