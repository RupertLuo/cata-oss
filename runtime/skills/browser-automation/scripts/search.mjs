#!/usr/bin/env node
// Boundary: browser-automation search skill CLI adapter.
// Owns the skill-facing command-line entry for native/API search with OpenCLI browser fallback.
// Does not own native search HTTP internals, OpenCLI child-process internals, selected files and source links ingestion, HTTP routes, or report synthesis.

import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { runCatalystSearch } from "../../../tools/search/catalyst-search-runtime.mjs";
import { createUsageObservationCallback } from "./usage-reporter.mjs";
import { createPaidSearchPermitCallback } from "./paid-search-permit-client.mjs";

const DEFAULT_LIMIT = 8;
const DEFAULT_FORMAT = "markdown";
const DEFAULT_SESSION = "catalyst-skill-search";
const DEFAULT_WINDOW = "background";

export function parseBrowserSearchCliArgs(argv = []) {
  const args = Array.isArray(argv) ? [...argv] : [];
  const options = {
    query: "",
    queryFile: "",
    limit: DEFAULT_LIMIT,
    format: DEFAULT_FORMAT,
    session: DEFAULT_SESSION,
    window: DEFAULT_WINDOW,
    settingsFile: "",
    metasoApiKey: "",
    timeoutMs: 60000,
    output: "",
    provider: "auto",
    help: false,
  };
  const positional = [];

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--query" || arg === "-q") {
      options.query = String(args[++index] || "").trim();
    } else if (arg === "--query-file") {
      options.queryFile = String(args[++index] || "").trim();
    } else if (arg === "--limit" || arg === "-n") {
      options.limit = clampInteger(args[++index], 1, 20, DEFAULT_LIMIT);
    } else if (arg === "--format" || arg === "-f") {
      options.format = normalizeFormat(args[++index]);
    } else if (arg === "--session") {
      options.session = String(args[++index] || DEFAULT_SESSION).trim() || DEFAULT_SESSION;
    } else if (arg === "--window") {
      options.window = normalizeWindow(args[++index]);
    } else if (arg === "--settings-file") {
      options.settingsFile = String(args[++index] || "").trim();
    } else if (arg === "--provider") {
      options.provider = normalizeProvider(args[++index]);
    } else if (arg === "--timeout-ms") {
      options.timeoutMs = clampInteger(args[++index], 1000, 10 * 60 * 1000, 60000);
    } else if (arg === "--output" || arg === "-o") {
      options.output = String(args[++index] || "").trim();
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (!options.query && positional.length) {
    options.query = positional.join(" ").trim();
  }
  return options;
}

export function formatBrowserSearchResult(result = {}, format = DEFAULT_FORMAT) {
  const normalizedFormat = normalizeFormat(format);
  if (normalizedFormat === "json") {
    return JSON.stringify(publicResult(result), null, 2);
  }

  const lines = [
    `# Browser Search: ${result.query || ""}`.trim(),
    "",
    `Provider: ${result.provider || "opencli_browser_bing"}`,
    result.search_url ? `Search URL: ${result.search_url}` : "",
    result.page_url ? `Result page: ${result.page_url}` : "",
    "",
  ].filter((line, index, all) => line || all[index - 1]);

  const items = Array.isArray(result.items) ? result.items : [];
  if (!items.length) {
    lines.push("No usable search candidates were found.");
    if (result.error) {
      lines.push("", `Error: ${result.error}`);
    }
    return lines.join("\n");
  }

  for (const [index, item] of items.entries()) {
    lines.push(`${index + 1}. [${cleanLine(item.title || item.url || "Untitled")}](${item.url || ""})`);
    lines.push(`   Source: ${cleanLine(item.source || "")}`);
    if (item.published_at) {
      lines.push(`   Date: ${cleanLine(item.published_at)}`);
    }
    if (item.description) {
      lines.push(`   Summary: ${cleanLine(item.description)}`);
    }
    lines.push("");
  }
  return lines.join("\n").trim();
}

export async function runBrowserSearchCli(argv = process.argv.slice(2), deps = {}) {
  let options;
  try {
    options = parseBrowserSearchCliArgs(argv);
  } catch (error) {
    return { exitCode: 1, output: "", errorOutput: `${error.message}\n\n${usage()}` };
  }
  if (options.help) {
    return { exitCode: 0, output: usage(), errorOutput: "" };
  }
  if (options.queryFile) {
    try {
      options.query = String(await readFile(options.queryFile, "utf8")).replace(/^\uFEFF/, "").trim();
    } catch (error) {
      return {
        exitCode: 1,
        output: "",
        errorOutput: `Unable to read --query-file: ${error?.message || String(error)}\n\n${usage()}`,
      };
    }
  }
  if (!options.query || options.query.length < 2) {
    return { exitCode: 1, output: "", errorOutput: `Missing --query.\n\n${usage()}` };
  }
  options.metasoApiKey = deps.metasoApiKey || await readMetasoApiKeyFromSettings(options.settingsFile);

  const result = await runCatalystSearch(options, {
    metasoSearch: deps.fetchMetasoWebSearchItemsForQuery,
    newsSearch: deps.fetchNewsSearchItemsForQuery,
    browserSearch: deps.fetchBrowserSearchItemsForQuery,
    env: deps.env || process.env,
    fetchImpl: deps.fetchImpl || deps.fetch,
    sleep: deps.sleep,
    onUsage: createUsageObservationCallback(options.query, {
      reportUsage: deps.reportUsage,
      env: deps.env || process.env,
    }),
    beforeRequest: createPaidSearchPermitCallback({
      requestPermit: deps.requestSearchPermit,
      env: deps.env || process.env,
      sleep: deps.sleep,
    }),
  });
  const output = formatBrowserSearchResult(result, options.format);
  if (options.output) {
    await writeFile(options.output, `${output}\n`, "utf8");
    return {
      exitCode: result.ok ? 0 : 2,
      output: `Browser search result written to ${options.output}`,
      errorOutput: result.ok ? "" : result.error || "Browser search did not return usable candidates.",
    };
  }
  return {
    exitCode: result.ok ? 0 : 2,
    output,
    errorOutput: result.ok ? "" : result.error || "",
  };
}

function usage() {
  return [
    "Usage:",
    "  <node-runtime> skills/browser-automation/scripts/search.mjs --query \"中国游戏行业 2026\" [--limit 8] [--format markdown|json]",
    "",
    "Use CATALYST_NODE_PATH or CODEX_NODE_PATH as <node-runtime> when Catalyst injects one.",
    "Options:",
    "  --query, -q       Search query. Positional text is also accepted.",
    "  --query-file      UTF-8 text file containing the search query; useful on Windows for long/non-ASCII queries.",
    "  --limit, -n       Candidate count, 1-20. Default: 8.",
    "  --format, -f      markdown or json. Default: markdown.",
    "  --provider        auto, native, news, rss, or browser. Default: auto.",
    "  --session         OpenCLI browser session name. Default: catalyst-skill-search.",
    "  --window          foreground or background. Default: background. Use foreground only when the user asks to watch or take over the browser.",
    "  --settings-file   Catalyst settings JSON path for Metaso key fallback.",
    "  --timeout-ms      OpenCLI command timeout. Default: 60000.",
    "  --output, -o      Optional output file path.",
  ].join("\n");
}

function publicResult(result = {}) {
  return {
    ok: Boolean(result.ok),
    provider: result.provider || "opencli_browser_bing",
    query: result.query || "",
    count: Array.isArray(result.items) ? result.items.length : 0,
    search_url: result.search_url || "",
    page_url: result.page_url || "",
    error: result.error || "",
    items: Array.isArray(result.items) ? result.items : [],
  };
}

function normalizeFormat(value = DEFAULT_FORMAT) {
  const format = String(value || DEFAULT_FORMAT).trim().toLowerCase();
  return format === "json" ? "json" : "markdown";
}

function normalizeWindow(value = DEFAULT_WINDOW) {
  const mode = String(value || DEFAULT_WINDOW).trim().toLowerCase();
  return ["foreground", "background"].includes(mode) ? mode : DEFAULT_WINDOW;
}

function normalizeProvider(value = "auto") {
  const provider = String(value || "auto").trim().toLowerCase();
  return ["auto", "native", "news", "rss", "browser"].includes(provider) ? provider : "auto";
}

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(Math.floor(number), max)) : fallback;
}

function cleanLine(value = "") {
  return String(value || "").replace(/\s+/g, " ").trim();
}

async function readMetasoApiKeyFromSettings(settingsFile = "") {
  const file = String(settingsFile || "").trim();
  if (!file) {
    return "";
  }
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return String(parsed.metaso_api_key || parsed.metasoApiKey || "").trim();
  } catch {
    return "";
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runBrowserSearchCli();
  if (result.output) {
    console.log(result.output);
  }
  if (result.errorOutput) {
    console.error(result.errorOutput);
  }
  process.exitCode = result.exitCode;
}
