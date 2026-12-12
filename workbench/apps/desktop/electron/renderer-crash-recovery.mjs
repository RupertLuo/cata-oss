// Boundary: privacy-safe renderer-loss diagnostics and bounded main-window recovery policy.

import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { recordElectronBestEffortFailure } from "./best-effort-diagnostics.mjs";

export const RENDERER_CRASH_LOG_MAX_BYTES = 4 * 1024 * 1024;
const DIAGNOSTIC_ACTIONS = new Set([
  "auto-reload",
  "ignored",
  "prompt-failed",
  "quit",
  "reload",
]);

export async function appendRendererCrashRecord({
  directory,
  maxBytes = RENDERER_CRASH_LOG_MAX_BYTES,
  record,
}) {
  const active = path.join(directory, "renderer-crashes.jsonl");
  const previous = path.join(directory, "renderer-crashes.previous.jsonl");
  const safeRecord = {
    timestamp: record.timestamp,
    reason: record.reason,
    exitCode: Number.isInteger(record.exitCode) ? record.exitCode : 0,
    appVersion: record.appVersion,
    platform: record.platform,
    arch: record.arch,
    action: DIAGNOSTIC_ACTIONS.has(record.action) ? record.action : "ignored",
  };
  const line = `${JSON.stringify(safeRecord)}\n`;
  const lineBytes = Buffer.byteLength(line);

  await mkdir(directory, { recursive: true });
  let activeBytes = 0;
  try {
    activeBytes = (await stat(active)).size;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  if (activeBytes > 0 && activeBytes + lineBytes > maxBytes) {
    await rm(previous, { force: true });
    await rename(active, previous);
  }
  await appendFile(active, line, "utf8");
}

const RECOVERABLE_REASONS = new Set([
  "abnormal-exit",
  "clean-exit",
  "crashed",
  "killed",
  "memory-eviction",
  "oom",
]);
const IMMEDIATE_PROMPT_REASONS = new Set([
  "integrity-failure",
  "launch-failed",
]);
const REPEAT_WINDOW_MS = 60_000;

export function createRendererCrashRecovery({
  appVersion,
  arch,
  isShuttingDown,
  now = Date.now,
  platform,
  prompt,
  quit,
  reload,
  report,
  writeRecord,
}) {
  let lastRecoverableLossAt = null;

  const persist = async (details, action, eventAt) => {
    try {
      await writeRecord({
        timestamp: new Date(eventAt).toISOString(),
        reason: String(details.reason),
        exitCode: Number.isInteger(details.exitCode) ? details.exitCode : 0,
        appVersion,
        platform,
        arch,
        action,
      });
    } catch {
      report();
    }
  };

  const recoverWithPrompt = async (details, eventAt) => {
    let choice;
    try {
      choice = await prompt(details);
    } catch (error) {
      // error-policy: best-effort native crash prompt failure cannot replace the persisted crash outcome
      recordElectronBestEffortFailure("renderer-crash.prompt", error);
      await persist(details, "prompt-failed", eventAt);
      report();
      return;
    }

    if (choice === "quit") {
      quit();
      await persist(details, "quit", eventAt);
      return;
    }
    try {
      reload();
      await persist(details, "reload", eventAt);
    } catch {
      await persist(details, "prompt-failed", eventAt);
      report();
    }
  };

  return async function handleRendererGone(details) {
    const eventAt = now();
    if (isShuttingDown()) {
      await persist(details, "ignored", eventAt);
      return;
    }

    const reason = String(details.reason);
    if (IMMEDIATE_PROMPT_REASONS.has(reason)) {
      await recoverWithPrompt(details, eventAt);
      return;
    }
    if (!RECOVERABLE_REASONS.has(reason)) {
      await persist(details, "ignored", eventAt);
      return;
    }

    const repeated = lastRecoverableLossAt !== null
      && eventAt - lastRecoverableLossAt <= REPEAT_WINDOW_MS;
    lastRecoverableLossAt = eventAt;
    if (repeated) {
      await recoverWithPrompt(details, eventAt);
      return;
    }

    try {
      reload();
      await persist(details, "auto-reload", eventAt);
    } catch {
      await recoverWithPrompt(details, eventAt);
    }
  };
}

const recoveryInstalled = new WeakSet();

export function installRendererCrashRecovery(webContents, handleRendererGone) {
  if (recoveryInstalled.has(webContents)) return false;
  recoveryInstalled.add(webContents);
  webContents.on("render-process-gone", (_event, details) => {
    void handleRendererGone(details);
  });
  return true;
}

export function sendToLiveRenderer(window, channel, payload) {
  try {
    if (!window || window.isDestroyed()) return false;
    const contents = window.webContents;
    if (!contents || contents.isDestroyed() || contents.isCrashed()) return false;
    contents.send(channel, payload);
    return true;
  } catch {
    return false;
  }
}
