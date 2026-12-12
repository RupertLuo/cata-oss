#!/usr/bin/env node

// Boundary: Investment-agreement-review source inventory CLI; writes local coverage artifacts and fingerprints, not legal conclusions or customer deliverables.
// Safety: source order and fingerprints are stable inputs to the later approval gate.

import path from "node:path";
import { pathToFileURL } from "node:url";

import { hashBytes, inspectDocx } from "./ooxml-inspection-core.mjs";
import {
  ensurePrivateDirectory,
  writePrivateFileExclusive,
  writePrivateJsonExclusive,
} from "./safe-fs.mjs";

function parseCli(argv) {
  const values = { input: [] };
  for (let index = 0; index < argv.length; index += 2) {
    const token = argv[index];
    const value = argv[index + 1];
    if (!token?.startsWith("--") || value == null || value.startsWith("--")) {
      throw new Error(`Invalid argument near ${token ?? "<missing>"}; expected --option value`);
    }
    const key = token.slice(2);
    if (key === "input") values.input.push(value);
    else if (values[key] != null) throw new Error(`Duplicate option: --${key}`);
    else values[key] = value;
  }
  if (values.input.length === 0 || !values.output) {
    throw new Error("Usage: inspect-source.mjs --input FILE [--input FILE ...] --output inspection.json");
  }
  return values;
}

export async function writeSourceInspection({ inputPaths, outputPath }) {
  const absoluteOutput = path.resolve(outputPath);
  const outputDirectory = path.dirname(absoluteOutput);
  await ensurePrivateDirectory(outputDirectory);
  const sources = [];
  for (let index = 0; index < inputPaths.length; index += 1) {
    const sourceId = `source-${String(index + 1).padStart(3, "0")}`;
    const inspected = await inspectDocx(inputPaths[index], { sourceId });
    const artifacts = {};
    for (const [role, text] of Object.entries({
      visible_text: inspected.visible_text,
      deleted_text: inspected.deleted_text,
      comments_text: inspected.comments_text,
    })) {
      const artifactPath = path.join(outputDirectory, `${sourceId}.${role.replaceAll("_", "-")}.txt`);
      const contents = `${text}\n`;
      await writePrivateFileExclusive(artifactPath, contents);
      artifacts[role] = {
        path: artifactPath,
        sha256: hashBytes(contents),
        characters: text.length,
      };
    }
    const locatedRecordsPath = path.join(outputDirectory, `${sourceId}.located-records.jsonl`);
    const locatedRecordsContents = `${inspected.located_records.map((record) => JSON.stringify(record)).join("\n")}\n`;
    await writePrivateFileExclusive(locatedRecordsPath, locatedRecordsContents);
    artifacts.located_records = {
      path: locatedRecordsPath,
      sha256: hashBytes(locatedRecordsContents),
      records: inspected.located_records.length,
    };
    sources.push({ ...inspected.record, artifacts });
  }
  const inspection = {
    schema_version: 1,
    type: "investment-agreement-review-source-inspection",
    generated_at: new Date().toISOString(),
    source_count: sources.length,
    sources,
    totals: {
      bytes: sources.reduce((sum, item) => sum + item.bytes, 0),
      visible_characters: sources.reduce((sum, item) => sum + item.coverage.visible_characters, 0),
      paragraphs: sources.reduce((sum, item) => sum + item.coverage.paragraphs, 0),
      tables: sources.reduce((sum, item) => sum + item.coverage.tables, 0),
      comments: sources.reduce((sum, item) => sum + item.coverage.comments, 0),
      revisions: sources.reduce(
        (sum, item) => sum + item.coverage.tracked_insertions + item.coverage.tracked_deletions,
        0,
      ),
      placeholders: sources.reduce((sum, item) => sum + item.coverage.placeholders, 0),
      missing_cross_reference_candidates: sources.reduce(
        (sum, item) => sum + item.cross_references.filter((entry) => entry.status === "missing_candidate").length,
        0,
      ),
    },
  };
  await writePrivateJsonExclusive(absoluteOutput, inspection);
  return inspection;
}

export async function main(argv = process.argv.slice(2)) {
  const values = parseCli(argv);
  const result = await writeSourceInspection({ inputPaths: values.input, outputPath: values.output });
  process.stdout.write(`${JSON.stringify({
    output: path.resolve(values.output),
    source_count: result.source_count,
    totals: result.totals,
  })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
