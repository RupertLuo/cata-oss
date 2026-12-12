#!/usr/bin/env node
// Boundary: browser-automation skill CLI adapter.
// Owns the skill-facing command-line entry for generic OpenCLI browser operations.
// Does not own OpenCLI child-process internals, selected files and source links ingestion, HTTP routes, product prompts, or report synthesis.

import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createOpenCliClient as defaultCreateOpenCliClient } from "../../../tools/opencli/opencli-client.mjs";
import { readCatalystUrl } from "../../../tools/search/catalyst-search-runtime.mjs";
import { createUsageObservationCallback } from "./usage-reporter.mjs";
import { createPaidSearchPermitCallback } from "./paid-search-permit-client.mjs";

const DEFAULT_FORMAT = "markdown";
const DEFAULT_SESSION = "catalyst-agent-browser";
const DEFAULT_WINDOW = "background";
const DEFAULT_TIMEOUT_MS = 60000;
const ACTION_ALIASES = new Map([
  ["press", "keys"],
  ["key", "keys"],
  ["url", "read-url"],
  ["readurl", "read-url"],
]);

export function parseBrowserAutomationCliArgs(argv = []) {
  const args = Array.isArray(argv) ? [...argv] : [];
  const options = {
    action: "",
    actionArgs: [],
    format: DEFAULT_FORMAT,
    session: DEFAULT_SESSION,
    window: DEFAULT_WINDOW,
    settingsFile: "",
    readerProvider: "auto",
    timeoutMs: DEFAULT_TIMEOUT_MS,
    output: "",
    help: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index] || "");
    if (arg === "--help" || arg === "-h") {
      options.help = true;
    } else if (arg === "--session") {
      options.session = cleanSession(args[++index]);
    } else if (arg === "--window") {
      options.window = normalizeWindow(args[++index]);
    } else if (arg === "--settings-file") {
      options.settingsFile = String(args[++index] || "").trim();
    } else if (arg === "--reader-provider" || arg === "--read-provider") {
      options.readerProvider = normalizeReaderProvider(args[++index]);
    } else if (arg === "--format" || arg === "-f") {
      options.format = normalizeFormat(args[++index]);
    } else if (arg === "--timeout-ms") {
      options.timeoutMs = clampInteger(args[++index], 1000, 10 * 60 * 1000, DEFAULT_TIMEOUT_MS);
    } else if (arg === "--output" || arg === "-o") {
      options.output = String(args[++index] || "").trim();
    } else if (arg === "--") {
      options.actionArgs.push(...args.slice(index + 1).map((value) => String(value)));
      break;
    } else if (!options.action && !arg.startsWith("-")) {
      options.action = normalizeActionAlias(arg);
    } else {
      options.actionArgs.push(arg);
    }
  }

  return options;
}

export function formatBrowserAutomationResult(result = {}, format = DEFAULT_FORMAT) {
  const normalizedFormat = normalizeFormat(format);
  if (normalizedFormat === "json") {
    return JSON.stringify(publicResult(result), null, 2);
  }

  const action = result.action || "browser";
  const session = result.session || DEFAULT_SESSION;
  const body = formatBrowserActionBody(result);
  if (body) {
    return body;
  }
  if (result.ok) {
    return `OpenCLI browser action completed: ${action} (${session})`;
  }
  return [
    `OpenCLI browser action failed: ${action} (${session})`,
    result.error || result.stderr || result.stdout || "",
  ].filter(Boolean).join("\n");
}

export async function runBrowserAutomationCli(argv = process.argv.slice(2), deps = {}) {
  let options;
  try {
    options = parseBrowserAutomationCliArgs(argv);
  } catch (error) {
    return { exitCode: 1, output: "", errorOutput: `${error.message}\n\n${usage()}` };
  }
  if (options.help) {
    return { exitCode: 0, output: usage(), errorOutput: "" };
  }
  if (!options.action) {
    return { exitCode: 1, output: "", errorOutput: `Missing browser action.\n\n${usage()}` };
  }

  const createOpenCliClient = deps.createOpenCliClient || defaultCreateOpenCliClient;
  const client = deps.openCliClient || createOpenCliClient({
    timeoutMs: options.timeoutMs,
  });
  const metasoApiKey = deps.metasoApiKey || await readMetasoApiKeyFromSettings(options.settingsFile);
  const action = normalizeRunnableAction(options);
  const result = action === "doctor"
    ? await runDoctor(client, options)
    : action === "read-url"
      ? await runUrlRead(client, { ...options, metasoApiKey }, deps)
      : await client.browserCommand({
        action,
        args: await normalizeBrowserCommandArgsForRun(client, action, options),
        session: options.session,
        window: options.window,
        timeoutMs: options.timeoutMs,
      });
  const output = formatBrowserAutomationResult(result, options.format);
  if (options.output) {
    await writeFile(options.output, `${output}\n`, "utf8");
    return {
      exitCode: result.ok ? 0 : 2,
      output: `Browser action result written to ${options.output}`,
      errorOutput: result.ok ? "" : result.error || result.stderr || "OpenCLI browser action failed.",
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
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs <action> [args...] [--session catalyst-agent-browser] [--format markdown|json]",
    "",
    "Use CATALYST_NODE_PATH or CODEX_NODE_PATH as <node-runtime> when Catalyst injects one.",
    "Examples:",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs doctor",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs read-url https://example.com --format markdown",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs open https://www.bing.com --session research",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs state --session research",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs click 12 --session research",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs fill \"#sb_form_q\" \"中国游戏行业 2026\" --session research",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs keys Enter --session research",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs scroll down --amount 900 --session research",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs find --role button --name 登录 --session research",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs get value \"#sb_form_q\" --session research",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs tab new https://example.com --session research",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs state --tab PAGE_ID --session research",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs wait text \"结果\" --session research",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs extract --session research --format markdown",
    "  <node-runtime> skills/browser-automation/scripts/browser.mjs screenshot ./browser-shot.png --session research",
    "",
    "Options:",
    "  --session         OpenCLI browser session name. Default: catalyst-agent-browser.",
    "  --window          foreground or background. Default: background. Use foreground only when the user asks to watch or take over the browser.",
    "  --settings-file   Catalyst settings JSON path for Metaso key fallback.",
    "  --reader-provider auto, native, or opencli for read-url. Default: auto.",
    "  --format, -f      markdown or json. Default: markdown.",
    "  --timeout-ms      OpenCLI command timeout. Default: 60000.",
    "  --output, -o      Optional output file path.",
    "",
    "OpenCLI passthrough:",
    "  All arguments after <action> are passed to `opencli browser <session> <action>` unchanged.",
    "  Use official OpenCLI syntax: scroll down|up [--amount N], --tab <PAGE_ID>,",
    "  semantic locator flags like --role/--name/--text/--css/--nth, and tab new/list/select/close.",
    "  For raw passthrough after Catalyst wrapper options, insert `--` before the OpenCLI args.",
  ].join("\n");
}

async function runDoctor(client, options) {
  const result = await client.doctor({ timeoutMs: options.timeoutMs });
  return {
    ...result,
    session: options.session,
    action: "doctor",
    content: String(result.stdout || result.stderr || result.error || "").trim(),
  };
}

async function runUrlRead(client, options, deps = {}) {
  const url = String(options.actionArgs[0] || "").trim();
  if (!looksLikeHttpUrl(url)) {
    return {
      ok: false,
      session: options.session,
      action: "read-url",
      content: "",
      error: "read-url requires an http(s) URL.",
    };
  }

  const result = await readCatalystUrl({
    url,
    provider: options.readerProvider,
    session: options.session,
    timeoutMs: options.timeoutMs,
    format: options.format,
    metasoApiKey: options.metasoApiKey || deps.metasoApiKey,
  }, {
    metasoReader: deps.fetchMetasoWebContent,
    openCliReader: (request) => client.webRead(request),
    env: deps.env || process.env,
    fetchImpl: deps.fetchImpl || deps.fetch,
    sleep: deps.sleep,
    onUsage: createUsageObservationCallback(url, {
      reportUsage: deps.reportUsage,
      env: deps.env || process.env,
    }),
    beforeRequest: createPaidSearchPermitCallback({
      requestPermit: deps.requestSearchPermit,
      env: deps.env || process.env,
      sleep: deps.sleep,
    }),
  });
  return {
    ...result,
    session: options.session,
    action: "read-url",
  };
}

function publicResult(result = {}) {
  return {
    ok: Boolean(result.ok),
    action: result.action || "",
    provider: result.provider || "",
    session: result.session || "",
    exit_code: result.exitCode ?? null,
    signal: result.signal || "",
    error_code: result.errorCode || "",
    error: result.error || "",
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    content: result.content || "",
    envelope: result.envelope || null,
  };
}

function formatBrowserActionBody(result = {}) {
  if (result.envelope && typeof result.envelope === "object") {
    if (result.envelope.content != null) {
      return String(result.envelope.content || "").trim();
    }
    return JSON.stringify(result.envelope, null, 2);
  }
  return String(result.content || result.stdout || result.stderr || "").trim();
}

function normalizeActionAlias(value = "") {
  const action = String(value || "").trim().toLowerCase();
  return ACTION_ALIASES.get(action) || action;
}

function normalizeRunnableAction(options = {}) {
  const action = String(options.action || "").trim().toLowerCase();
  if (action === "read" && looksLikeHttpUrl(options.actionArgs?.[0])) {
    return "read-url";
  }
  if (action === "read") {
    return "extract";
  }
  return action;
}

export function normalizeOpenCliBrowserActionArgs(action = "", args = []) {
  const normalizedAction = String(action || "").trim().toLowerCase();
  const source = Array.isArray(args) ? args : [args];
  const output = [];
  for (let index = 0; index < source.length; index += 1) {
    const arg = String(source[index] || "");
    if (normalizedAction === "scroll" && arg === "--direction") {
      const direction = String(source[index + 1] || "").trim();
      if (direction) {
        output.push(direction);
        index += 1;
        continue;
      }
    }
    if (normalizedAction === "scroll" && arg.startsWith("--direction=")) {
      const direction = arg.slice("--direction=".length).trim();
      if (direction) {
        output.push(direction);
        continue;
      }
    }
    output.push(arg);
  }
  return normalizeCommonOpenCliArgumentMistakes(normalizedAction, output);
}

function normalizeCommonOpenCliArgumentMistakes(action = "", args = []) {
  let normalized = [...args];
  if (action === "eval") {
    normalized = positionalizeOptionValue(normalized, "--code");
  }
  if (cssTargetActions().has(action)) {
    normalized = positionalizeCssTarget(action, normalized);
  }
  if (["fill", "type"].includes(action)) {
    normalized = positionalizeFillText(normalized);
  }
  return normalized;
}

function cssTargetActions() {
  return new Set(["check", "click", "dblclick", "fill", "focus", "get", "hover", "select", "type", "uncheck"]);
}

function positionalizeOptionValue(args = [], optionName = "") {
  const index = args.findIndex((arg) => String(arg || "") === optionName);
  if (index < 0 || index + 1 >= args.length) {
    return args;
  }
  const value = args[index + 1];
  const rest = [...args.slice(0, index), ...args.slice(index + 2)];
  return [value, ...rest];
}

function positionalizeCssTarget(action = "", args = []) {
  const cssIndex = args.findIndex((arg) => String(arg || "") === "--css");
  if (cssIndex < 0 || cssIndex + 1 >= args.length) {
    return args;
  }
  const cssTarget = args[cssIndex + 1];
  const withoutCss = [...args.slice(0, cssIndex), ...args.slice(cssIndex + 2)];
  const insertAt = action === "get" && withoutCss[0] && !String(withoutCss[0]).startsWith("-") ? 1 : 0;
  if (hasPositionalAt(withoutCss, insertAt)) {
    return withoutCss;
  }
  return [...withoutCss.slice(0, insertAt), cssTarget, ...withoutCss.slice(insertAt)];
}

function positionalizeFillText(args = []) {
  const textIndex = args.findIndex((arg) => String(arg || "") === "--text");
  if (textIndex < 0 || textIndex + 1 >= args.length) {
    return args;
  }
  const textValue = args[textIndex + 1];
  const withoutText = [...args.slice(0, textIndex), ...args.slice(textIndex + 2)];
  const hasTarget = hasPositionalAt(withoutText, 0);
  const insertAt = hasTarget ? 1 : 0;
  if (hasPositionalAt(withoutText, insertAt)) {
    return args;
  }
  if (!hasTarget && !hasSemanticLocator(withoutText)) {
    return args;
  }
  return [...withoutText.slice(0, insertAt), textValue, ...withoutText.slice(insertAt)];
}

function hasPositionalAt(args = [], targetPosition = 0) {
  let position = 0;
  for (let index = 0; index < args.length; index += 1) {
    const arg = String(args[index] || "");
    if (arg.startsWith("-")) {
      if (optionTakesValue(arg) && index + 1 < args.length) {
        index += 1;
      }
      continue;
    }
    if (position === targetPosition) {
      return true;
    }
    position += 1;
  }
  return false;
}

function hasSemanticLocator(args = []) {
  return args.some((arg) => ["--role", "--name", "--label", "--testid", "--nth"].includes(String(arg || "")));
}

function optionTakesValue(optionName = "") {
  return !["--annotate", "--compare-sources", "--full-page"].includes(String(optionName || ""));
}

async function normalizeBrowserCommandArgsForRun(client, action, options = {}) {
  const args = normalizeOpenCliBrowserActionArgs(action, options.actionArgs);
  if (String(action || "").trim().toLowerCase() !== "tab") {
    return args;
  }
  const targetArgIndex = browserTabNumericTargetArgIndex(args);
  if (targetArgIndex < 0) {
    return args;
  }
  const targetIndex = Number(args[targetArgIndex]);
  const listResult = await client.browserCommand({
    action: "tab",
    args: ["list"],
    session: options.session,
    window: options.window,
    timeoutMs: options.timeoutMs,
  }).catch(() => null);
  const tabs = parseTabListResult(listResult);
  const page = tabs[targetIndex]?.page;
  if (typeof page !== "string" || !page.trim()) {
    return args;
  }
  const resolved = [...args];
  resolved[targetArgIndex] = page;
  return resolved;
}

function browserTabNumericTargetArgIndex(args = []) {
  const subcommand = String(args[0] || "").trim().toLowerCase();
  if (!["select", "close"].includes(subcommand)) {
    return -1;
  }
  if (isNonNegativeIntegerText(args[1])) {
    return 1;
  }
  const tabFlagIndex = args.findIndex((arg) => String(arg || "") === "--tab");
  if (tabFlagIndex >= 0 && isNonNegativeIntegerText(args[tabFlagIndex + 1])) {
    return tabFlagIndex + 1;
  }
  return -1;
}

function parseTabListResult(result = null) {
  if (!result || !result.ok) {
    return [];
  }
  if (Array.isArray(result.envelope)) {
    return result.envelope;
  }
  try {
    const parsed = JSON.parse(String(result.stdout || result.content || "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function isNonNegativeIntegerText(value = "") {
  return /^(?:0|[1-9]\d*)$/.test(String(value || "").trim());
}

function looksLikeHttpUrl(value = "") {
  return /^https?:\/\//i.test(String(value || "").trim());
}

function normalizeFormat(value = DEFAULT_FORMAT) {
  const format = String(value || DEFAULT_FORMAT).trim().toLowerCase();
  return format === "json" ? "json" : "markdown";
}

function normalizeWindow(value = DEFAULT_WINDOW) {
  const mode = String(value || DEFAULT_WINDOW).trim().toLowerCase();
  return ["foreground", "background"].includes(mode) ? mode : DEFAULT_WINDOW;
}

function normalizeReaderProvider(value = "auto") {
  const provider = String(value || "auto").trim().toLowerCase();
  return ["auto", "native", "opencli"].includes(provider) ? provider : "auto";
}

function cleanSession(value = DEFAULT_SESSION) {
  return String(value || DEFAULT_SESSION).trim() || DEFAULT_SESSION;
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

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(min, Math.min(Math.floor(number), max)) : fallback;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runBrowserAutomationCli();
  if (result.output) {
    console.log(result.output);
  }
  if (result.errorOutput) {
    console.error(result.errorOutput);
  }
  process.exitCode = result.exitCode;
}
