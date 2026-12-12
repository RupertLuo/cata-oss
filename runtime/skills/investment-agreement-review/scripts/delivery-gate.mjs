#!/usr/bin/env node

// Boundary: Investment-review business delivery gate. Owns frozen-input hashes
// and finding correspondence state; never creates, formats, or renders DOCX.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { validateDeliveryCorrespondence } from "./validate-delivery-correspondence.mjs";
import { validateFindingLedger } from "./validate-finding-ledger.mjs";

const STATE_NAME = "delivery-gate.json";

async function fingerprint(filePath, label) {
  const absolute = path.resolve(filePath);
  const metadata = await stat(absolute);
  if (!metadata.isFile()) throw new Error(`${label} must be a regular file: ${absolute}`);
  const bytes = await readFile(absolute);
  return { path: absolute, sha256: createHash("sha256").update(bytes).digest("hex") };
}

async function writeJsonAtomic(filePath, value) {
  const temporary = `${filePath}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(temporary, filePath);
}

async function loadState(workspace) {
  const statePath = path.join(path.resolve(workspace), STATE_NAME);
  const state = JSON.parse(await readFile(statePath, "utf8"));
  if (state?.schema_version !== 1 || state?.type !== "investment-agreement-review-delivery-gate") {
    throw new Error("Delivery gate state is invalid");
  }
  return { state, statePath };
}

export async function initializeGate(
  { workspace, inspectionPath, ledgerPath, reviewPath } = {},
  validateLedger = validateFindingLedger,
) {
  const absoluteWorkspace = path.resolve(workspace ?? "");
  await mkdir(absoluteWorkspace, { recursive: true });
  const [inspection, ledger, review] = await Promise.all([
    fingerprint(inspectionPath, "Source inspection"),
    fingerprint(ledgerPath, "Finding ledger"),
    fingerprint(reviewPath, "Frozen review Markdown"),
  ]);
  const approval = await validateLedger({ inspectionPath: inspection.path, ledgerPath: ledger.path });
  if (approval?.passed !== true) {
    throw new Error(`Finding ledger failed approval with ${approval?.errors?.length ?? 1} error(s)`);
  }
  const state = {
    schema_version: 1,
    type: "investment-agreement-review-delivery-gate",
    status: "frozen",
    frozen_inputs: { source_inspection: inspection, finding_ledger: ledger, review_markdown: review },
    delivery: null,
  };
  await writeJsonAtomic(path.join(absoluteWorkspace, STATE_NAME), state);
  return state;
}

export async function verifyFrozenInputs({ workspace } = {}, validateLedger = validateFindingLedger) {
  const { state } = await loadState(workspace);
  for (const [role, expected] of Object.entries(state.frozen_inputs)) {
    const current = await fingerprint(expected.path, `Frozen input ${role}`);
    if (current.sha256 !== expected.sha256) throw new Error(`Frozen input changed after init: ${role}`);
  }
  const approval = await validateLedger({
    inspectionPath: state.frozen_inputs.source_inspection.path,
    ledgerPath: state.frozen_inputs.finding_ledger.path,
  });
  if (approval?.passed !== true) throw new Error("Frozen finding ledger no longer passes approval");
  return state.frozen_inputs;
}

export async function finalizeGate(
  { workspace, deliveryMapPath, correspondenceOutput } = {},
  validators = {},
) {
  const validateLedger = validators.validateLedger ?? validateFindingLedger;
  const validateCorrespondence = validators.validateCorrespondence ?? validateDeliveryCorrespondence;
  await verifyFrozenInputs({ workspace }, validateLedger);
  const { state, statePath } = await loadState(workspace);
  const deliveryMap = await fingerprint(deliveryMapPath, "Delivery map");
  if (path.dirname(deliveryMap.path) !== path.resolve(workspace)) {
    throw new Error("Delivery map must stay directly inside the owned run workspace");
  }
  const outputPath = path.resolve(correspondenceOutput ?? path.join(path.resolve(workspace), "delivery-correspondence-approval.json"));
  const approval = await validateCorrespondence({
    inspectionPath: state.frozen_inputs.source_inspection.path,
    ledgerPath: state.frozen_inputs.finding_ledger.path,
    deliveryMapPath: deliveryMap.path,
    outputPath,
  });
  if (approval?.passed !== true) {
    throw new Error(`Delivery correspondence failed with ${approval?.errors?.length ?? 1} error(s)`);
  }
  state.status = "complete";
  state.delivery = {
    delivery_map: deliveryMap,
    correspondence_approval: await fingerprint(outputPath, "Correspondence approval"),
  };
  await writeJsonAtomic(statePath, state);
  return state;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const values = {};
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index];
    if (!key?.startsWith("--") || rest[index + 1] == null) throw new Error(`Invalid argument: ${key ?? "<missing>"}`);
    values[key.slice(2)] = rest[index + 1];
  }
  return { command, values };
}

export async function main(argv = process.argv.slice(2)) {
  const { command, values } = parseArgs(argv);
  let result;
  if (command === "init") {
    result = await initializeGate({ workspace: values.workspace, inspectionPath: values.inspection, ledgerPath: values.ledger, reviewPath: values.review });
  } else if (command === "verify-frozen") {
    result = await verifyFrozenInputs({ workspace: values.workspace });
  } else if (command === "finalize") {
    result = await finalizeGate({ workspace: values.workspace, deliveryMapPath: values["delivery-map"], correspondenceOutput: values.output });
  } else {
    throw new Error("Usage: delivery-gate.mjs init|verify-frozen|finalize [options]");
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
