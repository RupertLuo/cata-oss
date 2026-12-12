import assert from "node:assert/strict";
import test from "node:test";
import { emitTelemetry, opaqueTelemetryId } from "./telemetry-hooks.mjs";

test("telemetry hook only receives bounded opaque identifiers", async () => {
  const events = [];
  emitTelemetry((event) => events.push(event), {
    eventId: "x".repeat(500),
    module: "workspace_files",
    action: "file_opened",
    success: true,
    durationMs: 5,
    errorCode: "path/contents",
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].eventId.length, 128);
  assert.equal(events[0].errorCode, "path_contents");
  assert.match(opaqueTelemetryId("/private/path/report.docx"), /^[a-f0-9]{24}$/u);
  assert.doesNotMatch(JSON.stringify(events), /private|report\.docx/u);
});

test("telemetry hook exceptions are swallowed", () => {
  assert.doesNotThrow(() => emitTelemetry(() => { throw new Error("offline"); }, {
    eventId: "id", module: "browser", action: "opened", success: true,
  }));
});
