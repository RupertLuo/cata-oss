#!/usr/bin/env python3
import json
import sys


def emit(session_id, event_id, event_type, **fields):
    record = {
        "schema": 1,
        "sessionId": session_id,
        "eventId": event_id,
        "type": event_type,
        **fields,
    }
    print(json.dumps(record, separators=(",", ":")), flush=True)


for line in sys.stdin:
    command = json.loads(line)
    session_id = command["sessionId"]
    if command["type"] == "start":
        emit(
            session_id,
            "ready:fake",
            "ready",
            ackedSample=0,
            vadConsumedSample=0,
            completedSequence=0,
        )
    elif command["type"] == "audio.appended":
        emit(
            session_id,
            f"ack:{command['endSample']}",
            "audio.ack",
            endSample=command["endSample"],
        )
    elif command["type"] == "stop":
        emit(
            session_id,
            "drained:fake",
            "drained",
            consumedSample=command["endSample"],
            completedSequence=0,
        )
    elif command["type"] == "abort":
        break
