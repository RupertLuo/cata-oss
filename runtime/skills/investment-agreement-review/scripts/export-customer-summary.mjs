#!/usr/bin/env node

// Boundary: Customer-safe metadata exporter for investment-agreement-review; strips internal absolute paths and run details without changing findings or professional content.

import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

async function readJsonFile(filePath, label) {
  const absolute = path.resolve(filePath);
  const stat = await lstat(absolute);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular non-symlink file: ${absolute}`);
  }
  const bytes = await readFile(absolute);
  try {
    return {
      path: absolute,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      value: JSON.parse(bytes.toString("utf8")),
    };
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

function basename(filePath) {
  return path.basename(String(filePath ?? ""));
}

async function writeCustomerJsonExclusive(filePath, value) {
  const absolute = path.resolve(filePath);
  const directory = path.dirname(absolute);
  await mkdir(directory, { recursive: true });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Customer output directory must be a regular non-symlink directory: ${directory}`);
  }
  const handle = await open(absolute, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function exportCustomerSummary({ deliveryMapPath, outputPath }) {
  const mapFile = await readJsonFile(deliveryMapPath, "Delivery map");
  const deliveryMap = mapFile.value;
  const manifestFile = await readJsonFile(
    deliveryMap?.agreement_delivery_manifest?.path ?? "",
    "Agreement delivery manifest",
  );
  if (deliveryMap?.agreement_delivery_manifest?.sha256 !== manifestFile.sha256) {
    throw new Error("Agreement delivery manifest hash is stale");
  }
  const manifest = manifestFile.value;
  if (manifest?.status !== "complete") throw new Error("Agreement delivery manifest is not complete");
  const summary = {
    schema_version: 1,
    type: "investment-agreement-review-customer-summary",
    report: {
      file: basename(deliveryMap?.report?.path),
      sha256: deliveryMap?.report?.sha256,
    },
    agreements: (manifest?.outputs ?? []).map((output) => ({
      source_id: output.source_id,
      source_sha256: output.source_sha256,
      file: basename(output.final_path),
      output_sha256: output.output_sha256,
      status: output.status,
    })),
    findings: (deliveryMap?.report_entries ?? []).map((entry) => {
      const action = (manifest?.actions ?? []).find((candidate) => candidate.finding_id === entry.finding_id);
      return {
        finding_id: entry.finding_id,
        report_quote: entry.quote,
        agreement_action: action
          ? { type: action.action_type, source_id: action.source_id, status: action.status }
          : { type: "report_only", status: "not_applicable" },
      };
    }),
  };
  const serialized = JSON.stringify(summary);
  if (/(?:[A-Za-z]:\\\\|\/(?:Users|home|private|var|tmp)\/)/u.test(serialized)) {
    throw new Error("Customer summary still contains an absolute local path");
  }
  await writeCustomerJsonExclusive(outputPath, summary);
  return summary;
}

function parseCli(argv) {
  const values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const token = argv[index];
    const value = argv[index + 1];
    if (!token?.startsWith("--") || value == null || value.startsWith("--")) {
      throw new Error(`Invalid argument near ${token ?? "<missing>"}`);
    }
    values[token.slice(2)] = value;
  }
  if (!values["delivery-map"] || !values.output) {
    throw new Error("Usage: export-customer-summary.mjs --delivery-map FILE --output FILE");
  }
  return values;
}

export async function main(argv = process.argv.slice(2)) {
  const values = parseCli(argv);
  const summary = await exportCustomerSummary({
    deliveryMapPath: values["delivery-map"],
    outputPath: values.output,
  });
  process.stdout.write(`${JSON.stringify({ output: path.resolve(values.output), findings: summary.findings.length })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
