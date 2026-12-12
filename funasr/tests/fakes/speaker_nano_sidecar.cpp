#include <iostream>
#include <string>
#include "funasr_portable/nano_protocol.hpp"

// Owns only segmentation/ASR output; the integration test uses real durable PCM,
// native postprocessing, CAM++ and speaker windows.
int main() {
    std::uint64_t previous = 0;
    std::uint64_t sequence = 0;
    std::string line;
    while (std::getline(std::cin, line)) {
        const auto command = portable::parse_nano_protocol(
            line, portable::NanoProtocolRole::command
        );
        const auto emit = [&](std::string type, nlohmann::json fields) {
            portable::NanoProtocolMessage event;
            event.session_id = command.session_id;
            event.event_id = type + ":" + std::to_string(sequence);
            event.type = std::move(type);
            event.fields = std::move(fields);
            std::cout << portable::serialize_nano_protocol(event) << '\n' << std::flush;
        };
        const auto append = [&](std::uint64_t end) {
            if (end > previous) {
                ++sequence;
                emit("segment.final", {
                    {"segmentId", portable::stable_nano_segment_id(command.session_id, sequence, previous, end)},
                    {"sequence", sequence}, {"startSample", previous}, {"endSample", end},
                    {"decoderStartSample", previous}, {"decoderEndSample", end},
                    {"text", "short reply"}, {"speaker", ""},
                    {"speakerCommitted", false}, {"source", "mono"},
                });
                previous = end;
            }
            emit("audio.ack", {{"endSample", end}});
            emit("progress", {
                {"queuedSegments", 0}, {"discoveredSegments", sequence},
                {"completedSegments", sequence}, {"completedThroughSample", end},
                {"totalSegmentsKnown", false}, {"speakerWindowState", "draft"},
            });
        };
        if (command.type == "start") {
            emit("ready", {{"ackedSample", 0}, {"vadConsumedSample", 0}, {"completedSequence", 0}});
            append(command.fields.at("durableEndSample").get<std::uint64_t>());
        } else if (command.type == "audio.appended") {
            append(command.fields.at("endSample").get<std::uint64_t>());
        } else if (command.type == "stop") {
            emit("drained", {{"consumedSample", previous}, {"completedSequence", sequence}});
        } else if (command.type == "abort") {
            return 0;
        }
    }
}
