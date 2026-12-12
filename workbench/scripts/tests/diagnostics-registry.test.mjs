import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  diagnosticsRegistryRuntimeReferences,
  loadMaintainedDiagnosticsRegistry,
  validateDiagnosticsRegistry,
  validateDiagnosticsRegistryEvolution,
} from "../diagnostics/registry/diagnostics-registry.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const source = JSON.parse(fs.readFileSync(
  path.join(root, "scripts/diagnostics/registry/diagnostics-registry.json"),
  "utf8",
));
const baseline = JSON.parse(fs.readFileSync(
  path.join(root, "scripts/diagnostics/registry/diagnostics-registry-baseline.json"),
  "utf8",
));
const copy = (value) => structuredClone(value);

test("registry CLI validates the maintained pair with stable output", () => {
  const script = path.join(
    root,
    "scripts/diagnostics/registry/diagnostics-registry.mjs",
  );
  const result = spawnSync(process.execPath, [script], {
    cwd: root,
    encoding: "utf8",
  });

  assert.equal(result.status, 0);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, "");
  assert.equal(
    result.stdout,
    "Diagnostics registry and maintained baseline evolution are valid.\n",
  );
});

test("the maintained diagnostics registry evolves validly from its frozen baseline", async () => {
  const registry = await loadMaintainedDiagnosticsRegistry();
  const references = await diagnosticsRegistryRuntimeReferences(registry);

  assert.equal(baseline.revision, "001");
  assert.equal(registry.revision, baseline.revision);
  assert.equal(registry.modules[0].owner, "electron-main");
  assert.deepEqual(registry.modules[0].signals.map(({ id }) => id), [
    "observability.events-v1",
    "observability.safe-errors-v2",
    "observability.evidence-loss-v1",
  ]);
  assert.ok(references.some(({ export: exportName }) => (
    exportName === "DIAGNOSTICS_ARTIFACT_CONTRACT_VERSION"
  )));
});

test("registry evolution permits an additive extension with an advanced revision", async () => {
  const next = copy(source);
  next.revision = "002";
  next.modules[0].signals.push({
    ...copy(next.modules[0].signals[0]),
    id: "observability.future-signal-v1",
    analyzer: { rule: "validate-future-signal", requires: ["observability.events-v1"] },
  });

  await assert.doesNotReject(validateDiagnosticsRegistryEvolution(source, next, { root }));
});

test("registry evolution permits additive metadata", async () => {
  const next = copy(source);
  next.revision = "002";
  const signal = next.modules[0].signals[0];
  signal.consumers.push("release-qualification");
  signal.tests.push("scripts/project-tests/catalog.test.mjs");

  await assert.doesNotReject(validateDiagnosticsRegistryEvolution(source, next, { root }));
});

test("registry evolution permits deprecation with an advanced revision and explicit conditions", async () => {
  const next = copy(source);
  next.revision = "002";
  next.modules[0].signals.push({
    ...copy(next.modules[0].signals[0]),
    id: "observability.events-v2",
  });
  next.modules[0].signals[0].deprecation = {
    status: "deprecated",
    since: "002",
    replacement: "observability.events-v2",
    conditions: [
      "all supported analyzers accept observability.events-v2",
      "supported release retention no longer requires observability.events-v1",
    ],
  };

  await assert.doesNotReject(validateDiagnosticsRegistryEvolution(source, next, { root }));

  next.modules[0].signals[0].deprecation.conditions = [];
  await assert.rejects(
    validateDiagnosticsRegistry(next, { root }),
    /conditions must be a non-empty array/u,
  );
});

test("registry evolution rejects removal from the frozen baseline", async () => {
  const next = copy(baseline);
  next.revision = "002";
  next.modules[0].signals.shift();

  await assert.rejects(
    validateDiagnosticsRegistryEvolution(baseline, next, { root }),
    /references unknown signal observability\.events-v1/u,
  );
});

test("registry evolution requires an unreferenced removed signal to remain as a tombstone", async () => {
  const previous = copy(baseline);
  previous.revision = "002";
  previous.modules[0].signals.push({
    ...copy(previous.modules[0].signals[0]),
    id: "observability.tombstone-probe-v1",
  });
  const next = copy(previous);
  next.revision = "003";
  next.modules[0].signals.pop();

  await assert.rejects(
    validateDiagnosticsRegistryEvolution(previous, next, { root }),
    /cannot omit signal observability\.tombstone-probe-v1/u,
  );
});

test("registry evolution rejects immutable metadata drift", async () => {
  const next = copy(baseline);
  next.revision = "002";
  next.modules[0].signals[0].owner = "local-backend";

  await assert.rejects(
    validateDiagnosticsRegistryEvolution(baseline, next, { root }),
    /signal observability\.events-v1 cannot change owner/u,
  );
});

test("registry evolution rejects semantic changes without revision advancement", async () => {
  const next = copy(baseline);
  next.modules[0].signals[0].consumers.push("release-qualification");

  await assert.rejects(
    validateDiagnosticsRegistryEvolution(baseline, next, { root }),
    /registry\.revision must advance for semantic registry changes/u,
  );
});

test("registry validation rejects a declared current version that differs from its source export", async () => {
  const mismatched = copy(source);
  mismatched.modules[0].signals[0].schema.current = 999;
  mismatched.modules[0].signals[0].schema.accepted = [999];

  await assert.rejects(
    validateDiagnosticsRegistry(mismatched, { root }),
    /schema\.current must equal .*DIAGNOSTICS_EVENT_SCHEMA_VERSION \(1\)/u,
  );
});

test("registry validation rejects missing exact keys and unsafe paths", async () => {
  const missing = copy(source);
  delete missing.modules[0].signals[0].privacy;
  await assert.rejects(
    validateDiagnosticsRegistry(missing, { root }),
    /missing required field privacy/u,
  );

  const escaped = copy(source);
  escaped.modules[0].tests[0] = "../outside.test.mjs";
  await assert.rejects(
    validateDiagnosticsRegistry(escaped, { root }),
    /must stay within the repository/u,
  );

  const unallowlisted = copy(source);
  unallowlisted.modules[0].schema.source.path = (
    "scripts/diagnostics/registry/diagnostics-registry.mjs"
  );
  await assert.rejects(
    validateDiagnosticsRegistry(unallowlisted, { root }),
    /is not an allowlisted diagnostics source/u,
  );
});
