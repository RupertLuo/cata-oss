import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const TOP_LEVEL_KEYS = new Set(["schemaVersion", "revision", "modules"]);
const ENTRY_KEYS = new Set([
  "id", "owner", "consumers", "schema", "privacy", "retention", "loss",
  "analyzer", "tests", "deprecation",
]);
const MODULE_KEYS = new Set([...ENTRY_KEYS, "signals"]);
const SCHEMA_KEYS = new Set(["current", "accepted", "compatibility", "source"]);
const SOURCE_KEYS = new Set(["path", "export"]);
const PRIVACY_KEYS = new Set(["classification", "content", "controls"]);
const RETENTION_KEYS = new Set(["kind", "location", "maximumBytes", "generations"]);
const LOSS_KEYS = new Set(["states", "interpretation"]);
const ANALYZER_KEYS = new Set(["rule", "requires"]);
const DEPRECATION_KEYS = new Set(["status", "since", "replacement", "conditions"]);
const SAFE_ID = /^[a-z0-9][a-z0-9.-]*$/u;
const SAFE_REVISION = /^[a-z0-9][a-z0-9.-]*$/u;
const REGISTRY_REVISION = /^[0-9]+$/u;
const EXPORT_NAME = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const DEPRECATION_STATES = new Set(["active", "deprecated"]);
const SOURCE_MODULE_ALLOWLIST = new Set([
  "apps/desktop/electron/observability-contract.mjs",
]);
const DEFAULT_REGISTRY_URL = new URL("./diagnostics-registry.json", import.meta.url);
const DEFAULT_BASELINE_URL = new URL("./diagnostics-registry-baseline.json", import.meta.url);

function fail(location, message) {
  throw new Error(`${location} ${message}`);
}

function object(value, location) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(location, "must be an object");
  }
}

function exactKeys(value, expected, location) {
  object(value, location);
  const actual = Object.keys(value);
  const unknown = actual.find((key) => !expected.has(key));
  if (unknown) fail(location, `has unknown field ${unknown}`);
  const missing = [...expected].find((key) => !Object.hasOwn(value, key));
  if (missing) fail(location, `is missing required field ${missing}`);
}

function string(value, location, pattern) {
  if (typeof value !== "string" || value.length === 0 || (pattern && !pattern.test(value))) {
    fail(location, "must be a valid non-empty string");
  }
}

function stringList(value, location, { allowEmpty = false } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    fail(location, `must be ${allowEmpty ? "an" : "a non-empty"} array`);
  }
  const seen = new Set();
  for (const item of value) {
    string(item, `${location} item`);
    if (seen.has(item)) fail(location, `contains duplicate ${item}`);
    seen.add(item);
  }
}

function repositoryPath(root, value, location) {
  string(value, location);
  if (path.isAbsolute(value) || value.split(/[\\/]/u).includes("..")) {
    fail(location, "must stay within the repository");
  }
  const absolute = path.resolve(root, value);
  const relative = path.relative(root, absolute);
  if (relative.startsWith("..") || path.isAbsolute(relative) || !fs.statSync(absolute).isFile()) {
    fail(location, `does not reference a repository file: ${value}`);
  }
  return absolute;
}

async function validateSchema(value, location, root) {
  exactKeys(value, SCHEMA_KEYS, location);
  if (!Number.isSafeInteger(value.current) || value.current < 1) fail(`${location}.current`, "must be positive");
  if (!Array.isArray(value.accepted) || value.accepted.length === 0
    || value.accepted.some((version) => !Number.isSafeInteger(version) || version < 1)
    || new Set(value.accepted).size !== value.accepted.length
    || !value.accepted.includes(value.current)) {
    fail(`${location}.accepted`, "must contain unique positive versions including current");
  }
  string(value.compatibility, `${location}.compatibility`);
  exactKeys(value.source, SOURCE_KEYS, `${location}.source`);
  const sourcePath = repositoryPath(root, value.source.path, `${location}.source.path`);
  if (!SOURCE_MODULE_ALLOWLIST.has(value.source.path)) {
    fail(`${location}.source.path`, `is not an allowlisted diagnostics source: ${value.source.path}`);
  }
  string(value.source.export, `${location}.source.export`, EXPORT_NAME);
  const source = await import(pathToFileURL(sourcePath).href);
  if (!Object.hasOwn(source, value.source.export)) {
    fail(`${location}.source.export`, `does not exist in ${value.source.path}`);
  }
  const exportedVersion = source[value.source.export];
  if (!Number.isSafeInteger(exportedVersion) || exportedVersion < 1) {
    fail(`${location}.source.export`, `must be a positive integer in ${value.source.path}`);
  }
  if (exportedVersion !== value.current) {
    fail(
      `${location}.current`,
      `must equal ${value.source.path} export ${value.source.export} (${exportedVersion})`,
    );
  }
}

function validateDeprecation(value, location) {
  exactKeys(value, DEPRECATION_KEYS, location);
  if (!DEPRECATION_STATES.has(value.status)) fail(`${location}.status`, "must be active or deprecated");
  stringList(value.conditions, `${location}.conditions`, { allowEmpty: value.status === "active" });
  if (value.status === "active") {
    if (value.since !== null || value.replacement !== null || value.conditions.length !== 0) {
      fail(location, "active entries cannot declare deprecation metadata");
    }
  } else {
    string(value.since, `${location}.since`, SAFE_REVISION);
    if (value.replacement !== null) string(value.replacement, `${location}.replacement`, SAFE_ID);
  }
}

async function validateEntry(value, location, root, keys) {
  exactKeys(value, keys, location);
  string(value.id, `${location}.id`, SAFE_ID);
  string(value.owner, `${location}.owner`, SAFE_ID);
  stringList(value.consumers, `${location}.consumers`);
  await validateSchema(value.schema, `${location}.schema`, root);
  exactKeys(value.privacy, PRIVACY_KEYS, `${location}.privacy`);
  string(value.privacy.classification, `${location}.privacy.classification`);
  string(value.privacy.content, `${location}.privacy.content`);
  stringList(value.privacy.controls, `${location}.privacy.controls`);
  exactKeys(value.retention, RETENTION_KEYS, `${location}.retention`);
  string(value.retention.kind, `${location}.retention.kind`);
  string(value.retention.location, `${location}.retention.location`);
  for (const key of ["maximumBytes", "generations"]) {
    const candidate = value.retention[key];
    if (candidate !== null && (!Number.isSafeInteger(candidate) || candidate < 1)) {
      fail(`${location}.retention.${key}`, "must be null or a positive integer");
    }
  }
  exactKeys(value.loss, LOSS_KEYS, `${location}.loss`);
  stringList(value.loss.states, `${location}.loss.states`);
  string(value.loss.interpretation, `${location}.loss.interpretation`);
  exactKeys(value.analyzer, ANALYZER_KEYS, `${location}.analyzer`);
  string(value.analyzer.rule, `${location}.analyzer.rule`, SAFE_ID);
  stringList(value.analyzer.requires, `${location}.analyzer.requires`, { allowEmpty: true });
  stringList(value.tests, `${location}.tests`);
  for (const testPath of value.tests) repositoryPath(root, testPath, `${location}.tests`);
  validateDeprecation(value.deprecation, `${location}.deprecation`);
}

export async function validateDiagnosticsRegistry(registry, {
  root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.."),
} = {}) {
  exactKeys(registry, TOP_LEVEL_KEYS, "registry");
  if (registry.schemaVersion !== 1) fail("registry.schemaVersion", "must be 1");
  string(registry.revision, "registry.revision", REGISTRY_REVISION);
  if (!Array.isArray(registry.modules) || registry.modules.length === 0) {
    fail("registry.modules", "must be a non-empty array");
  }

  const modules = new Map();
  const signals = new Map();
  for (const [moduleIndex, module] of registry.modules.entries()) {
    const moduleLocation = `registry.modules[${moduleIndex}]`;
    await validateEntry(module, moduleLocation, root, MODULE_KEYS);
    if (modules.has(module.id)) fail(moduleLocation, `duplicates module ${module.id}`);
    modules.set(module.id, module);
    if (!Array.isArray(module.signals) || module.signals.length === 0) {
      fail(`${moduleLocation}.signals`, "must be a non-empty array");
    }
    for (const [signalIndex, signal] of module.signals.entries()) {
      const signalLocation = `${moduleLocation}.signals[${signalIndex}]`;
      await validateEntry(signal, signalLocation, root, ENTRY_KEYS);
      if (signals.has(signal.id)) fail(signalLocation, `duplicates signal ${signal.id}`);
      signals.set(signal.id, { moduleId: module.id, signal });
    }
  }

  for (const [moduleId, module] of modules) {
    for (const required of module.analyzer.requires) {
      if (!signals.has(required)) fail(`module ${moduleId}`, `references unknown signal ${required}`);
    }
    if (module.deprecation.replacement !== null && !modules.has(module.deprecation.replacement)) {
      fail(`module ${moduleId}`, `references unknown replacement ${module.deprecation.replacement}`);
    }
  }
  for (const [signalId, { signal }] of signals) {
    for (const required of signal.analyzer.requires) {
      if (!signals.has(required)) fail(`signal ${signalId}`, `references unknown signal ${required}`);
    }
    if (signal.deprecation.replacement !== null && !signals.has(signal.deprecation.replacement)) {
      fail(`signal ${signalId}`, `references unknown replacement ${signal.deprecation.replacement}`);
    }
  }
  return Object.freeze({ registry, modules, signals });
}

function assertPreservedList(before, after, location) {
  for (const value of before) {
    if (!after.includes(value)) fail(location, `must preserve ${value}`);
  }
}

function assertUnchanged(before, after, location) {
  if (JSON.stringify(before) !== JSON.stringify(after)) fail(location, "cannot change for an existing entry");
}

function canonicalRegistryValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalRegistryValue).sort((left, right) => (
      JSON.stringify(left).localeCompare(JSON.stringify(right), "en")
    ));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [
      key,
      canonicalRegistryValue(value[key]),
    ]));
  }
  return value;
}

function registrySemantics(registry) {
  const { revision: _revision, ...semanticRegistry } = registry;
  return JSON.stringify(canonicalRegistryValue(semanticRegistry));
}

function validateEntryEvolution(before, after, location) {
  if (before.owner !== after.owner) fail(location, "cannot change owner");
  assertPreservedList(before.consumers, after.consumers, `${location}.consumers`);
  assertPreservedList(before.tests, after.tests, `${location}.tests`);
  assertPreservedList(before.privacy.controls, after.privacy.controls, `${location}.privacy.controls`);
  assertUnchanged(before.privacy.classification, after.privacy.classification, `${location}.privacy.classification`);
  assertUnchanged(before.privacy.content, after.privacy.content, `${location}.privacy.content`);
  assertUnchanged(before.retention, after.retention, `${location}.retention`);
  assertPreservedList(before.loss.states, after.loss.states, `${location}.loss.states`);
  assertUnchanged(before.loss.interpretation, after.loss.interpretation, `${location}.loss.interpretation`);
  assertUnchanged(before.analyzer.rule, after.analyzer.rule, `${location}.analyzer.rule`);
  assertPreservedList(before.analyzer.requires, after.analyzer.requires, `${location}.analyzer.requires`);
  assertPreservedList(before.schema.accepted, after.schema.accepted, `${location}.schema.accepted`);
  if (after.schema.current < before.schema.current) fail(`${location}.schema.current`, "cannot decrease");
  if (before.schema.compatibility !== after.schema.compatibility) {
    fail(`${location}.schema.compatibility`, "cannot change for an existing entry");
  }
  if (before.schema.source.path !== after.schema.source.path
    || before.schema.source.export !== after.schema.source.export) {
    fail(`${location}.schema.source`, "cannot change for an existing entry");
  }
  if (before.deprecation.status === "deprecated" && after.deprecation.status !== "deprecated") {
    fail(`${location}.deprecation`, "cannot reactivate a deprecated entry");
  }
  if (before.deprecation.status === "deprecated") {
    assertUnchanged(before.deprecation, after.deprecation, `${location}.deprecation`);
  }
}

export async function validateDiagnosticsRegistryEvolution(previous, next, options) {
  const before = await validateDiagnosticsRegistry(previous, options);
  const after = await validateDiagnosticsRegistry(next, options);
  const previousRevision = BigInt(previous.revision);
  const nextRevision = BigInt(next.revision);
  if (nextRevision < previousRevision) {
    fail("registry.revision", `cannot decrease from ${previous.revision} to ${next.revision}`);
  }
  const previousSemantics = registrySemantics(previous);
  const nextSemantics = registrySemantics(next);
  if (previousSemantics !== nextSemantics && nextRevision <= previousRevision) {
    fail("registry.revision", "must advance for semantic registry changes");
  }
  for (const [moduleId, module] of before.modules) {
    const nextModule = after.modules.get(moduleId);
    if (!nextModule) fail("registry.modules", `cannot omit module ${moduleId}; retain a deprecated tombstone`);
    validateEntryEvolution(module, nextModule, `module ${moduleId}`);
  }
  for (const [signalId, { moduleId, signal }] of before.signals) {
    const nextSignal = after.signals.get(signalId);
    if (!nextSignal) fail("registry.signals", `cannot omit signal ${signalId}; retain a deprecated tombstone`);
    if (nextSignal.moduleId !== moduleId) fail(`signal ${signalId}`, "cannot move between modules");
    validateEntryEvolution(signal, nextSignal.signal, `signal ${signalId}`);
  }
  return after;
}

export async function diagnosticsRegistryRuntimeReferences(registry, options) {
  const validated = await validateDiagnosticsRegistry(registry, options);
  return [...validated.modules.values(), ...[...validated.signals.values()].map(({ signal }) => signal)]
    .map(({ id, schema }) => ({ id, ...schema.source }))
    .sort((left, right) => left.id.localeCompare(right.id, "en"));
}

export async function loadDiagnosticsRegistry(
  registryPath = DEFAULT_REGISTRY_URL,
  options,
) {
  return (await validateDiagnosticsRegistry(
    JSON.parse(fs.readFileSync(registryPath, "utf8")),
    options,
  )).registry;
}

export async function loadMaintainedDiagnosticsRegistry({
  registryPath = DEFAULT_REGISTRY_URL,
  baselinePath = DEFAULT_BASELINE_URL,
  ...options
} = {}) {
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  return (await validateDiagnosticsRegistryEvolution(baseline, registry, options)).registry;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await loadMaintainedDiagnosticsRegistry();
  console.log("Diagnostics registry and maintained baseline evolution are valid.");
}
