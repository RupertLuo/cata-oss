#pragma once

#include <string>

#include "funasr_portable/nano_protocol.hpp"

namespace nano_sidecar {

using Message = portable::NanoProtocolMessage;

Message parse_command(const std::string& line);
Message parse_event(const std::string& line);
std::string serialize(const Message& message);

}  // namespace nano_sidecar
