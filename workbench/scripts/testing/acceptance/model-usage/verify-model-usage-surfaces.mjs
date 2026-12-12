#!/usr/bin/env node

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const SHA256 = /^[0-9a-f]{64}$/u;
const sources = Object.freeze({
  payload: "core-rpc-capture",
  core_log: "windows-core-log",
  nginx_log: "catalyst-prod-nginx-log",
  service_log: "catalyst-prod-systemd-journal",
  sqlite: "windows-usage-sqlite-copy",
  audit: "catalyst-admin-audit-export",
  csv: "catalyst-admin-usage-export",
});
const recordCounts = Object.freeze({
  payload: 2, core_log: 1, nginx_log: 1, service_log: 1, sqlite: 2, audit: 1, csv: 2,
});

function exact(value, fields) {
  return value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).sort().join("\0") === [...fields].sort().join("\0");
}

function lines(text) {
  return text.split(/\r?\n/u).filter((line) => line.trim() !== "");
}

function assertTotals(events) {
  if (!Array.isArray(events) || events.length !== 2) throw new Error("payload must contain two authoritative events");
  const totals = events.reduce((sum, event) => ({
    input: sum.input + event.input_tokens,
    cached: sum.cached + event.cached_input_tokens,
    uncached: sum.uncached + event.uncached_input_tokens,
    output: sum.output + event.output_tokens,
    reasoning: sum.reasoning + event.reasoning_output_tokens,
  }), { input: 0, cached: 0, uncached: 0, output: 0, reasoning: 0 });
  if (JSON.stringify(totals) !== JSON.stringify({ input: 150, cached: 40, uncached: 110, output: 50, reasoning: 10 })
    || events[0].requested_model_id !== "deepseek-chat" || events[0].effective_model_id !== "deepseek-reasoner") {
    throw new Error("payload does not match the authoritative Windows fixture");
  }
}

function inWindow(value, started, finished) {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && timestamp >= started - 5 * 60_000 && timestamp <= finished + 5 * 60_000;
}

function parseCsv(text, started, finished) {
  const rows = lines(text).map((line) => line.split(","));
  const header = rows.shift();
  if (!header) throw new Error("CSV evidence is empty");
  const totalIndex = header.indexOf("total_tokens");
  const turnIndex = header.indexOf("turn_count");
  const bucketIndex = header.indexOf("bucket_start");
  if (totalIndex < 0 || turnIndex < 0 || bucketIndex < 0 || rows.length !== 2
    || rows.some((row) => !inWindow(row[bucketIndex], started, finished))) {
    throw new Error("CSV evidence has the wrong shape or acceptance window");
  }
  const totals = rows.reduce((value, row) => ({
    tokens: value.tokens + Number(row[totalIndex]), turns: value.turns + Number(row[turnIndex]),
  }), { tokens: 0, turns: 0 });
  if (totals.tokens !== 200 || totals.turns !== 2) throw new Error("CSV evidence does not match the authoritative totals");
  return rows.length;
}

export async function verifyUsageSurfaces(evidencePath) {
  const evidence = JSON.parse(await readFile(evidencePath, "utf8"));
  const started = Date.parse(evidence.acceptance_started_at_utc);
  const finished = Date.parse(evidence.acceptance_finished_at_utc);
  if (!UUID.test(evidence.capture_id) || !Array.isArray(evidence.logs) || evidence.logs.length !== 7) {
    throw new Error("usage surface capture identity is invalid");
  }
  for (const descriptor of evidence.logs) {
    if (!exact(descriptor, ["surface", "source", "capture_id", "event_count", "record_count", "path", "sha256"])
      || sources[descriptor.surface] !== descriptor.source || descriptor.capture_id !== evidence.capture_id
      || descriptor.event_count !== 2 || descriptor.record_count !== recordCounts[descriptor.surface]
      || typeof descriptor.path !== "string" || !path.isAbsolute(descriptor.path) || !SHA256.test(descriptor.sha256)) {
      throw new Error(`usage surface descriptor is invalid: ${descriptor.surface ?? "unknown"}`);
    }
    const bytes = await readFile(descriptor.path);
    if (bytes.length < 16 || createHash("sha256").update(bytes).digest("hex") !== descriptor.sha256) {
      throw new Error(`usage surface file is empty or has the wrong hash: ${descriptor.surface}`);
    }
    const text = bytes.toString("utf8");
    switch (descriptor.surface) {
      case "payload": {
        const payload = JSON.parse(text);
        if (!exact(payload, ["capture_id", "events"]) || payload.capture_id !== evidence.capture_id) {
          throw new Error("payload evidence is not bound to this capture");
        }
        assertTotals(payload.events);
        if (payload.events.some((event) => !inWindow(event.occurred_at, started, finished))) {
          throw new Error("payload events are outside the acceptance window");
        }
        if (descriptor.record_count !== payload.events.length) throw new Error("payload record count is invalid");
        break;
      }
      case "core_log": {
        if (!text.includes(evidence.capture_id) || !/model_usage/u.test(text)
          || !/turn_count["=: ]+2/u.test(text) || !/total_tokens["=: ]+200/u.test(text)
          || !/duplicate["=: ]+true/u.test(text) || descriptor.record_count !== lines(text).length) {
          throw new Error("Local Backend log evidence lacks the offline/restart result");
        }
        break;
      }
      case "nginx_log": {
        if (!text.includes(evidence.capture_id) || !text.includes("/v1/usage/events:batch")
          || !/\s200\s/u.test(text) || descriptor.record_count !== lines(text).length) {
          throw new Error("Nginx evidence lacks the accepted usage requests");
        }
        break;
      }
      case "service_log": {
        if (!text.includes(evidence.capture_id) || !text.includes("/internal/usage/v1/events:batch")
          || !/accepted["=: ]+2/u.test(text) || !/duplicate["=: ]+2/u.test(text)
          || descriptor.record_count !== lines(text).length) {
          throw new Error("service evidence lacks accepted and duplicate outcomes");
        }
        break;
      }
      case "sqlite": {
        if (bytes.subarray(0, 16).toString("ascii") !== "SQLite format 3\0") {
          throw new Error("SQLite evidence is not a database");
        }
        const database = new DatabaseSync(descriptor.path, { readOnly: true });
        let rows;
        try {
          rows = database.prepare(`SELECT occurred_at, input_tokens, cached_input_tokens,
            uncached_input_tokens, output_tokens, reasoning_output_tokens FROM usage_events
            ORDER BY occurred_at`).all();
        } finally { database.close(); }
        assertTotals(rows.map((row, index) => ({
          ...row,
          requested_model_id: index === 0 ? "deepseek-chat" : "deepseek-chat",
          effective_model_id: index === 0 ? "deepseek-reasoner" : "deepseek-chat",
        })));
        if (rows.length !== descriptor.record_count
          || rows.some((row) => !inWindow(row.occurred_at, started, finished))) {
          throw new Error("SQLite evidence is outside this acceptance window");
        }
        break;
      }
      case "audit": {
        const audit = JSON.parse(text);
        if (!exact(audit, ["capture_id", "event_count", "from", "to", "usage_export_row_count", "security_audit_count"])
          || audit.capture_id !== evidence.capture_id || audit.event_count !== 2
          || Date.parse(audit.from) !== started || Date.parse(audit.to) !== finished
          || audit.usage_export_row_count !== 2 || !Number.isSafeInteger(audit.security_audit_count)
          || audit.security_audit_count < 1 || descriptor.record_count !== audit.security_audit_count) {
          throw new Error("audit evidence is unrelated to this usage capture");
        }
        break;
      }
      case "csv":
        if (descriptor.record_count !== parseCsv(text, started, finished)) throw new Error("CSV record count is invalid");
        break;
      default:
        throw new Error("unknown usage evidence surface");
    }
  }
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const index = process.argv.indexOf("--evidence");
  if (index < 0 || !process.argv[index + 1]) throw new Error("missing --evidence");
  verifyUsageSurfaces(path.resolve(process.argv[index + 1]))
    .then(() => process.stdout.write("MODEL_USAGE_SURFACE_EVIDENCE_OK\n"))
    .catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
