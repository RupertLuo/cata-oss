#include "protocol.hpp"

namespace nano_sidecar {

Message parse_command(const std::string& line) {
    return portable::parse_nano_protocol(line, portable::NanoProtocolRole::command);
}

Message parse_event(const std::string& line) {
    return portable::parse_nano_protocol(line, portable::NanoProtocolRole::event);
}

std::string serialize(const Message& message) {
    return portable::serialize_nano_protocol(message);
}

}  // namespace nano_sidecar
