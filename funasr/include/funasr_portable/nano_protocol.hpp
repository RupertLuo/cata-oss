#pragma once

#include <cstdint>
#include <optional>
#include <string>

#include <nlohmann/json.hpp>

namespace portable {

enum class NanoProtocolRole {
    command,
    event,
};

struct NanoProtocolMessage {
    int schema{1};
    std::string session_id;
    std::string event_id;
    std::string type;
    nlohmann::json fields = nlohmann::json::object();
};

std::string stable_nano_segment_id(
    const std::string& session_id,
    std::uint64_t sequence,
    std::uint64_t start_sample,
    std::uint64_t end_sample
);

NanoProtocolMessage parse_nano_protocol(
    const std::string& line,
    NanoProtocolRole expected_role
);
std::string serialize_nano_protocol(const NanoProtocolMessage& message);

class NanoProtocolStreamValidator {
public:
    explicit NanoProtocolStreamValidator(NanoProtocolRole role);
    void accept(const NanoProtocolMessage& message);
    const std::optional<std::string>& session_id() const { return session_id_; }

private:
    NanoProtocolRole role_;
    std::optional<std::string> session_id_;
    std::optional<std::uint64_t> last_audio_sample_;
};

}  // namespace portable
