#include <iostream>
#include <string>

#include "funasr_portable/nano_protocol.hpp"

namespace {

portable::NanoProtocolMessage event_for(const portable::NanoProtocolMessage& command) {
    portable::NanoProtocolMessage event;
    event.session_id = command.session_id;
    if (command.type == "start") {
        event.event_id = "ready:fake";
        event.type = "ready";
        event.fields = {
            {"ackedSample", 0},
            {"vadConsumedSample", 0},
            {"completedSequence", 0},
        };
    } else if (command.type == "audio.appended") {
        const auto end = command.fields.at("endSample");
        event.event_id = "ack:" + end.dump();
        event.type = "audio.ack";
        event.fields = {{"endSample", end}};
    } else {
        event.event_id = "drained:fake";
        event.type = "drained";
        event.fields = {
            {"consumedSample", command.fields.at("endSample")},
            {"completedSequence", 0},
        };
    }
    return event;
}

portable::NanoProtocolMessage segment_event_for(
    const portable::NanoProtocolMessage& command
) {
    const auto end = command.fields.at("endSample");
    portable::NanoProtocolMessage event;
    event.session_id = command.session_id;
    event.event_id = "segment:fake:" + end.dump();
    event.type = "segment.final";
    event.fields = {
        {"segmentId", "fake-segment"},
        {"sequence", 1},
        {"startSample", 0},
        {"endSample", end},
        {"decoderStartSample", 0},
        {"decoderEndSample", end},
        {"text", "live segment"},
        {"speaker", ""},
        {"speakerCommitted", false},
        {"source", "mono"},
    };
    return event;
}

}  // namespace

int main() {
    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) continue;
        const auto command = portable::parse_nano_protocol(
            line, portable::NanoProtocolRole::command
        );
        if (command.type == "abort") return 0;
        if (command.type == "audio.appended") {
            std::cout << portable::serialize_nano_protocol(segment_event_for(command))
                      << '\n' << std::flush;
        }
        std::cout << portable::serialize_nano_protocol(event_for(command))
                  << '\n' << std::flush;
    }
    return 0;
}
