import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

export const PROJECT_TEST_PROFILES = Object.freeze([
  "quick",
  "affected",
  "module",
  "source-complete",
]);

const TOP_LEVEL_KEYS = new Set([
  "$schema",
  "schemaVersion",
  "revision",
  "profiles",
  "selectionRules",
  "suites",
]);
const SUITE_KEYS = new Set([
  "id",
  "owner",
  "module",
  "adapter",
  "sourceComplete",
  "sourceScopes",
  "entry",
  "qualification",
  "proves",
  "doesNotProve",
  "selectionEdges",
  "sharedResources",
  "resultPolicy",
]);
const RESULT_STATUSES = new Set(["failed-product", "failed-test"]);
const ADAPTERS = new Set(["vitest", "node-test", "cargo-test"]);
const QUALIFIED_TARGETS = new Set(["darwin-arm64", "win32-x64"]);
const QUALIFIED_CAPABILITIES = new Set(["loopback-listener"]);
const SAFE_ID = /^[a-z0-9][a-z0-9.-]*$/u;
const SAFE_RESOURCE_ID = /^[a-z0-9][a-z0-9:.-]*$/u;
const SAFE_COMMAND = /^[A-Za-z0-9._+-]+$/u;

function assertObject(value, location) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${location} must be an object`);
  }
}

function assertExactKeys(value, allowed, location) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`${location} has unknown field ${key}`);
  }
}

function assertString(value, location, pattern) {
  if (typeof value !== "string" || value.length === 0 || (pattern && !pattern.test(value))) {
    throw new Error(`${location} must be a valid non-empty string`);
  }
}

function assertStringList(value, location, { allowEmpty = false } = {}) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new Error(`${location} must be ${allowEmpty ? "an" : "a non-empty"} array`);
  }
  const seen = new Set();
  for (const item of value) {
    assertString(item, `${location} item`);
    if (seen.has(item)) throw new Error(`${location} contains duplicate ${item}`);
    seen.add(item);
  }
}

function assertRelativePath(value, location) {
  assertString(value, location);
  if (value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value) || value.split(/[\\/]/u).includes("..")) {
    throw new Error(`${location} must stay within the repository`);
  }
}

function validateEntry(entry, location) {
  assertObject(entry, location);
  assertExactKeys(
    entry,
    new Set(["command", "args", "cwd", "testPatterns", "excludeTestPatterns"]),
    location,
  );
  assertString(entry.command, `${location}.command`, SAFE_COMMAND);
  if (!Array.isArray(entry.args) || entry.args.some((arg) => typeof arg !== "string")) {
    throw new Error(`${location}.args must be an argv array`);
  }
  assertRelativePath(entry.cwd, `${location}.cwd`);
  if (entry.testPatterns !== undefined) {
    assertStringList(entry.testPatterns, `${location}.testPatterns`);
    for (const pattern of entry.testPatterns) assertRelativePath(pattern, `${location}.testPatterns item`);
  }
  if (entry.excludeTestPatterns !== undefined) {
    if (entry.testPatterns === undefined) {
      throw new Error(`${location}.excludeTestPatterns requires testPatterns`);
    }
    assertStringList(entry.excludeTestPatterns, `${location}.excludeTestPatterns`);
    for (const pattern of entry.excludeTestPatterns) {
      assertRelativePath(pattern, `${location}.excludeTestPatterns item`);
    }
  }
}

function validateQualification(value, location, adapter) {
  assertObject(value, location);
  assertExactKeys(
    value,
    new Set(["targets", "features", "tools", "capabilities", "external", "targetSkips"]),
    location,
  );
  assertStringList(value.targets, `${location}.targets`);
  for (const target of value.targets) {
    if (!QUALIFIED_TARGETS.has(target)) throw new Error(`${location} has unsupported target ${target}`);
  }
  assertStringList(value.features, `${location}.features`);
  assertStringList(value.tools, `${location}.tools`);
  assertStringList(value.capabilities, `${location}.capabilities`, { allowEmpty: true });
  for (const capability of value.capabilities) {
    if (!QUALIFIED_CAPABILITIES.has(capability)) {
      throw new Error(`${location} has unsupported capability ${capability}`);
    }
  }
  assertStringList(value.external, `${location}.external`, { allowEmpty: true });
  if (value.targetSkips !== undefined) {
    if (adapter !== "node-test") throw new Error(`${location}.targetSkips requires node-test adapter`);
    if (!Array.isArray(value.targetSkips) || value.targetSkips.length === 0) {
      throw new Error(`${location}.targetSkips must be a non-empty array`);
    }
    const targets = new Set();
    for (const [index, targetSkip] of value.targetSkips.entries()) {
      const itemLocation = `${location}.targetSkips[${index}]`;
      assertObject(targetSkip, itemLocation);
      assertExactKeys(targetSkip, new Set(["target", "testNames"]), itemLocation);
      assertString(targetSkip.target, `${itemLocation}.target`);
      if (!value.targets.includes(targetSkip.target)) {
        throw new Error(`${itemLocation}.target must be declared in qualification.targets`);
      }
      if (targets.has(targetSkip.target)) {
        throw new Error(`${location}.targetSkips contains duplicate target ${targetSkip.target}`);
      }
      targets.add(targetSkip.target);
      assertStringList(targetSkip.testNames, `${itemLocation}.testNames`);
    }
  }
}

function validateResources(resources, location) {
  if (!Array.isArray(resources)) throw new Error(`${location} must be an array`);
  const ids = new Set();
  for (const [index, resource] of resources.entries()) {
    const itemLocation = `${location}[${index}]`;
    assertObject(resource, itemLocation);
    assertExactKeys(resource, new Set(["id", "access"]), itemLocation);
    assertString(resource.id, `${itemLocation}.id`, SAFE_RESOURCE_ID);
    if (!new Set(["shared", "exclusive"]).has(resource.access)) {
      throw new Error(`${itemLocation}.access must be shared or exclusive`);
    }
    if (ids.has(resource.id)) throw new Error(`${location} contains duplicate ${resource.id}`);
    ids.add(resource.id);
  }
}

function validateResultPolicy(policy, location) {
  assertObject(policy, location);
  assertExactKeys(policy, new Set(["failureStatus", "timeoutMs", "retry", "allowSkip"]), location);
  if (!RESULT_STATUSES.has(policy.failureStatus)) throw new Error(`${location}.failureStatus is invalid`);
  if (!Number.isInteger(policy.timeoutMs) || policy.timeoutMs < 1000) {
    throw new Error(`${location}.timeoutMs must be an integer of at least 1000`);
  }
  if (policy.retry !== 0) throw new Error(`${location}.retry must be zero`);
  if (typeof policy.allowSkip !== "boolean") throw new Error(`${location}.allowSkip must be boolean`);
}

export function validateCatalog(catalog) {
  assertObject(catalog, "catalog");
  assertExactKeys(catalog, TOP_LEVEL_KEYS, "catalog");
  if (catalog.schemaVersion !== 2) throw new Error("catalog.schemaVersion must be 2");
  assertString(catalog.revision, "catalog.revision", SAFE_ID);
  if (JSON.stringify(catalog.profiles) !== JSON.stringify(PROJECT_TEST_PROFILES)) {
    throw new Error("catalog.profiles must contain the four T2 profiles in stable order");
  }
  if (!Array.isArray(catalog.suites) || catalog.suites.length === 0) {
    throw new Error("catalog.suites must be non-empty");
  }

  const suitesById = new Map();
  for (const [index, suite] of catalog.suites.entries()) {
    const location = `catalog.suites[${index}]`;
    assertObject(suite, location);
    assertExactKeys(suite, SUITE_KEYS, location);
    assertString(suite.id, `${location}.id`, SAFE_ID);
    if (suitesById.has(suite.id)) throw new Error(`duplicate suite id ${suite.id}`);
    assertString(suite.owner, `${location}.owner`);
    assertString(suite.module, `${location}.module`, SAFE_ID);
    if (!ADAPTERS.has(suite.adapter)) throw new Error(`${location}.adapter is invalid`);
    if (typeof suite.sourceComplete !== "boolean") {
      throw new Error(`${location}.sourceComplete must be boolean`);
    }
    assertStringList(suite.sourceScopes, `${location}.sourceScopes`);
    for (const scope of suite.sourceScopes) assertRelativePath(scope, `${location}.sourceScopes item`);
    validateEntry(suite.entry, `${location}.entry`);
    validateQualification(suite.qualification, `${location}.qualification`, suite.adapter);
    if (
      suite.sourceComplete
      && (suite.qualification.external.length > 0
        || JSON.stringify(suite.qualification.targets) !== JSON.stringify(["darwin-arm64", "win32-x64"]))
    ) {
      throw new Error(`${location}.sourceComplete cannot require a qualified target or external dependency`);
    }
    assertStringList(suite.proves, `${location}.proves`);
    assertStringList(suite.doesNotProve, `${location}.doesNotProve`);
    assertStringList(suite.selectionEdges, `${location}.selectionEdges`, { allowEmpty: true });
    validateResources(suite.sharedResources, `${location}.sharedResources`);
    validateResultPolicy(suite.resultPolicy, `${location}.resultPolicy`);
    suitesById.set(suite.id, suite);
  }
  if (!catalog.suites.some((suite) => suite.sourceComplete)) {
    throw new Error("catalog must contain at least one source-complete suite");
  }

  for (const suite of catalog.suites) {
    for (const edge of suite.selectionEdges) {
      if (!suitesById.has(edge)) throw new Error(`suite ${suite.id} references unknown edge ${edge}`);
      if (edge === suite.id) throw new Error(`suite ${suite.id} cannot select itself as an edge`);
    }
  }

  if (!Array.isArray(catalog.selectionRules)) throw new Error("catalog.selectionRules must be an array");
  const ruleIds = new Set();
  for (const [index, rule] of catalog.selectionRules.entries()) {
    const location = `catalog.selectionRules[${index}]`;
    assertObject(rule, location);
    assertExactKeys(rule, new Set(["id", "patterns", "selectSuites"]), location);
    assertString(rule.id, `${location}.id`, SAFE_ID);
    if (ruleIds.has(rule.id)) throw new Error(`duplicate selection rule id ${rule.id}`);
    ruleIds.add(rule.id);
    assertStringList(rule.patterns, `${location}.patterns`);
    for (const pattern of rule.patterns) assertRelativePath(pattern, `${location}.patterns item`);
    assertStringList(rule.selectSuites, `${location}.selectSuites`);
    for (const id of rule.selectSuites) {
      if (!suitesById.has(id)) throw new Error(`selection rule ${rule.id} references unknown suite ${id}`);
    }
  }

  return Object.freeze({ ...catalog, suitesById });
}

export async function loadCatalog(url = new URL("./catalog.json", import.meta.url)) {
  const source = await readFile(url, "utf8");
  return validateCatalog(JSON.parse(source));
}

export function catalogDigest(catalog) {
  const serializable = { ...catalog };
  delete serializable.suitesById;
  return createHash("sha256").update(JSON.stringify(serializable)).digest("hex");
}
