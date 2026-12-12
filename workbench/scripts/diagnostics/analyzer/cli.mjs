#!/usr/bin/env node

import path from "node:path";

import { analyzeBundle } from "../../../apps/desktop/electron/diagnostics-analyzer.mjs";

function parseArguments(argv) {
  if (argv.length !== 4 || argv[0] !== "--bundle" || argv[2] !== "--output"
    || !argv[1] || !argv[3]) {
    throw new Error("Usage: pnpm diagnostics:analyze --bundle <bundle.json> --output <case-directory>");
  }
  return { bundlePath: path.resolve(argv[1]), outputPath: path.resolve(argv[3]) };
}

try {
  const result = await analyzeBundle(parseArguments(process.argv.slice(2)));
  process.stdout.write(`Diagnostics: ${result.analysis.completeness}; events=${result.analysis.evidence.eventCount}; errors=${result.analysis.evidence.errorCount}.\nRead summary.md in the requested output directory first; analysis.json and the input bundle contain details.\n`);
  process.exitCode = result.exitCode;
} catch (error) {
  process.stderr.write(`diagnostics_analyzer_failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
}
