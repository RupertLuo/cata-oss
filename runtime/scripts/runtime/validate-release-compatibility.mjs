import { readFileSync } from "node:fs";

function fail(reason, detail = "") {
  process.stderr.write(`${reason}${detail ? `: ${detail}` : ""}\n`);
  process.exit(1);
}

let bundleFormatSource;
let protocolSource;
try {
  bundleFormatSource = readFileSync(
    new URL("../../crates/catalyst-private-skills/src/bundle_format.rs", import.meta.url),
    "utf8",
  );
  protocolSource = readFileSync(
    new URL("../../crates/catalyst-app-server-protocol/src/types.rs", import.meta.url),
    "utf8",
  );
} catch {
  fail("RELEASE_COMPATIBILITY_READ_PARSE_FAILURE");
}

const bundleFormatMatch = bundleFormatSource.match(
  /^pub const BUNDLE_FORMAT_VERSION: u32 = (\d+);$/mu,
);
if (!bundleFormatMatch) fail("RELEASE_COMPATIBILITY_SOURCE_CONSTANT_MISSING");
const privateSkillBundleFormat = Number(bundleFormatMatch[1]);

const protocolMatch = protocolSource.match(
  /^pub const PRIVATE_PROTOCOL_VERSION: u32 = (\d+);$/mu,
);
if (!protocolMatch) fail("RELEASE_COMPATIBILITY_SOURCE_CONSTANT_MISSING");
const runtimePrivateProtocolVersion = Number(protocolMatch[1]);
const minimumSkillProtocolMatch = protocolSource.match(
  /^pub const MINIMUM_SKILL_PRIVATE_PROTOCOL_VERSION: u32 = (\d+);$/mu,
);
if (!minimumSkillProtocolMatch) fail("RELEASE_COMPATIBILITY_SOURCE_CONSTANT_MISSING");
const minimumSkillPrivateProtocolVersion = Number(minimumSkillProtocolMatch[1]);

const path = process.argv[2];
let text;
let contract;
try {
  text = readFileSync(path, "utf8");
} catch (error) {
  fail("RELEASE_COMPATIBILITY_READ_PARSE_FAILURE", `${path}: ${error.message}`);
}
try {
  contract = JSON.parse(text);
} catch (error) {
  const location = error.message.match(/at position \d+(?: \(line \d+ column \d+\))?/u)?.[0];
  fail("RELEASE_COMPATIBILITY_READ_PARSE_FAILURE", `${path}: invalid JSON${location ? ` ${location}` : ""}`);
}
const expectedKeys = [
  "maximumSkillPrivateProtocolVersion",
  "minimumSkillPrivateProtocolVersion",
  "privateSkillBundleFormat",
  "runtimePrivateProtocolVersion",
];
if (contract === null || Array.isArray(contract) || typeof contract !== "object") {
  fail("RELEASE_COMPATIBILITY_INVALID_OBJECT");
}
if (JSON.stringify(Object.keys(contract).sort()) !== JSON.stringify(expectedKeys)) {
  fail("RELEASE_COMPATIBILITY_INVALID_OBJECT");
}

function exactToken(name) {
  const matches = [...text.matchAll(new RegExp(`"${name}"\\s*:\\s*([^,}\\s]+)`, "g"))];
  return matches.length === 1 ? matches[0][1] : null;
}

if (
  typeof contract.privateSkillBundleFormat !== "number" ||
  !Number.isInteger(contract.privateSkillBundleFormat) ||
  contract.privateSkillBundleFormat !== privateSkillBundleFormat ||
  exactToken("privateSkillBundleFormat") !== String(privateSkillBundleFormat)
) fail("RELEASE_COMPATIBILITY_FIELD_MISMATCH_PRIVATE_SKILL_BUNDLE_FORMAT");
if (
  typeof contract.runtimePrivateProtocolVersion !== "number" ||
  !Number.isInteger(contract.runtimePrivateProtocolVersion) ||
  contract.runtimePrivateProtocolVersion !== runtimePrivateProtocolVersion ||
  exactToken("runtimePrivateProtocolVersion") !== String(runtimePrivateProtocolVersion)
) fail("RELEASE_COMPATIBILITY_FIELD_MISMATCH_RUNTIME_PRIVATE_PROTOCOL_VERSION");
if (
  typeof contract.minimumSkillPrivateProtocolVersion !== "number" ||
  !Number.isInteger(contract.minimumSkillPrivateProtocolVersion) ||
  contract.minimumSkillPrivateProtocolVersion !== minimumSkillPrivateProtocolVersion ||
  exactToken("minimumSkillPrivateProtocolVersion") !== String(minimumSkillPrivateProtocolVersion)
) fail("RELEASE_COMPATIBILITY_FIELD_MISMATCH_MINIMUM_SKILL_PRIVATE_PROTOCOL_VERSION");
if (
  typeof contract.maximumSkillPrivateProtocolVersion !== "number" ||
  !Number.isInteger(contract.maximumSkillPrivateProtocolVersion) ||
  contract.maximumSkillPrivateProtocolVersion !== runtimePrivateProtocolVersion ||
  exactToken("maximumSkillPrivateProtocolVersion") !== String(runtimePrivateProtocolVersion)
) fail("RELEASE_COMPATIBILITY_FIELD_MISMATCH_MAXIMUM_SKILL_PRIVATE_PROTOCOL_VERSION");

if (process.argv[3] === "--shell-values") {
  process.stdout.write([
    contract.privateSkillBundleFormat,
    contract.runtimePrivateProtocolVersion,
    contract.minimumSkillPrivateProtocolVersion,
    contract.maximumSkillPrivateProtocolVersion,
  ].join(" "));
}
