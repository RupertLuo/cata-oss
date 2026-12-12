#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ERROR_SURFACE_BASELINE_PATH_RENAMES,
  replayBaselineCandidates,
} from "./error-surface-policy.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const auditPath = path.join(root, "scripts/governance/error-surfaces/error-surface-audit.json");
const STRUCTURAL_BEST_EFFORT = new Map([
  ["apps/desktop/electron/error-log.mjs:719",
    "Diagnostic-directory creation is part of the sink itself; failure returns a false persistence status and can only emit static sink-failure metadata."],
  ["apps/desktop/electron/error-log.mjs:777",
    "Oversized diagnostic-generation cleanup is internal sink maintenance; failure returns a false persistence status and emits static sink-failure metadata."],
  ["apps/desktop/electron/error-log.mjs:807",
    "Diagnostic-generation rotation is internal sink maintenance; failure preserves the existing generation, returns false, and emits static sink-failure metadata."],
  ["apps/desktop/electron/error-log.mjs:839",
    "Diagnostic lock acquisition and guarded append are internal sink operations; failure returns a false persistence status and emits static sink-failure metadata."],
  ["apps/desktop/electron/fatal-error-log-helper.mjs:22",
    "Detached fatal-record persistence has no status consumer: the helper runs with ignored stdio and an unref'ed parent, so failure can only emit static sink metadata."],
  ["apps/desktop/electron/local-backend-process.mjs:291",
    "Core log size probing is diagnostic-only; its sanitized warning cannot prevent Core startup."],
  ["apps/desktop/electron/error-log.mjs:1021",
    "Diagnostic-log initialization failure cannot be user-visible through the sink that failed; only static sink metadata is emitted."],
  ["apps/desktop/electron/migration/index.mjs:40",
    "An absent legacy session identity is an expected migration probe result represented by a null source fingerprint."],
  ["apps/desktop/electron/migration/index.mjs:48",
    "An absent or invalid migration manifest is an expected probe result that safely forces a verified migration rerun."],
  ["apps/desktop/electron/migration/reclaim.mjs:30",
    "Legacy size probing is informational cleanup telemetry; a sanitized warning is retained while the guarded reclaim outcome remains authoritative."],
  ["apps/desktop/electron/migration/reclaim.mjs:37",
    "Legacy directory enumeration is informational cleanup telemetry; a sanitized warning is retained while the guarded reclaim outcome remains authoritative."],
  ["apps/desktop/electron/migration/reclaim.mjs:84",
    "An unreadable or invalid migration manifest fails the deletion safety probe closed and cannot initiate destructive reclaim."],
  ["apps/desktop/electron/browser/browser-host.mjs:246",
    "BrowserHost connection polling records a sanitized warning and schedules the next bounded attempt without replacing browser workflow status."],
  ["apps/desktop/electron/browser/browser-host.mjs:285",
    "BrowserHost socket connection failure retains bounded retry state and records a sanitized warning without replacing browser workflow status."],
  ["apps/desktop/electron/browser/browser-host.mjs:480",
    "Screenshot persistence failure falls back to the complete inline image and records a sanitized warning without losing the capture result."],
  ["apps/desktop/electron/renderer-crash-recovery.mjs:96",
    "Native crash-prompt failure is durably recorded as prompt-failed and emits a sanitized diagnostic without replacing the persisted crash outcome."],
  ["apps/desktop/electron/startup-stage-client.mjs:65",
    "Startup-stage delivery falls back to its bounded spool and cannot replace the authoritative startup outcome."],
  ["apps/desktop/electron/startup-stage-client.mjs:69",
    "Startup pipe failure records a sanitized warning and falls back to the authoritative bounded spool without replacing product startup status."],
  ["apps/desktop/src/features/conversation/ConversationItem.tsx:490",
    "Selection-copy failure leaves the selected message and toolbar authoritative and records only a sanitized warning."],
  ["apps/desktop/src/features/conversation/MainChatCodeBlock.tsx:50",
    "Syntax-highlighting failure falls back to the complete plain code block and records only a sanitized warning."],
  ["apps/desktop/src/features/conversation/useConversationImage.ts:35",
    "Thumbnail failure falls back to the existing image placeholder and is recorded once by the shared thumbnail loader."],
  ["apps/desktop/src/features/preview/DocumentPreview.tsx:318",
    "Stale presentation cleanup cannot replace preview state and observes the start owner's settled outcome without a second record."],
  ["apps/desktop/src/features/selected-channel/wechat/WechatAccountAvatar.tsx:44",
    "Avatar loading falls back to account initials and records only a sanitized warning."],
  ["apps/desktop/src/state/commands/WorkbenchCommands.ts:111",
    "Post-account automation refresh cannot replace the committed account result and records one background diagnostic."],
  ["apps/desktop/src/state/commands/ThreadLifecycleCommands.ts:469",
    "Retired-model migration failure preserves the still-usable original thread and records one background diagnostic."],
]);
const STRUCTURAL_USER_VISIBLE = new Set([
  "apps/desktop/src/features/account/AccountForms.tsx:48",
  "apps/desktop/src/features/account/AccountForms.tsx:85",
  "apps/desktop/src/features/account/AccountForms.tsx:134",
  "apps/desktop/src/features/ppt-pro/PptProFeature.tsx:188",
  "apps/desktop/src/features/selected-channel/home/HomeConversationHistory.tsx:45",
  "apps/desktop/src/features/selected-channel/wechat/useWechatConfigurationController.ts:108",
  "apps/desktop/src/features/selected-channel/wechat/useWechatConfigurationController.ts:125",
]);
const STRUCTURAL_STATUS_VISIBLE = new Set([
  "apps/desktop/electron/browser-tool-server.mjs:93",
  "apps/desktop/src/local-backend/client/local-api-transport.ts:82",
  "apps/desktop/src/local-backend/client/local-api-transport.ts:91",
  "apps/desktop/src/local-backend/client/local-api-transport.ts:136",
  "apps/desktop/src/local-backend/client/local-api-transport.ts:148",
  "apps/desktop/src/local-backend/local-api-client.ts:151",
  "apps/desktop/src/local-backend/local-api-client.ts:158",
  "apps/desktop/src/state/commands/SettingsCommands.ts:421",
  "apps/desktop/src/state/commands/ThreadLifecycleCommands.ts:281",
  "apps/desktop/src/state/commands/ThreadLifecycleCommands.ts:397",
  "apps/desktop/src/state/meeting/controller.ts:421",
  "crates/selected-channel/src/followed_companies/scripts/advance_table_page.js:96",
  "scripts/release/verify-desktop-release-inputs.mjs:63",
  "apps/desktop/electron/main.mjs:1391",
  "scripts/diagnostics/verification/verify-error-log.mjs:88",
  "scripts/development/dev-vendor.mjs:93",
  "scripts/development/verify-dependencies.mjs:35",
  "scripts/packaging/electron/electron-vendor-cache.mjs:22",
  "scripts/funasr-release.mjs:255",
  "scripts/packaging/platform/macos/macos-code-signing.mjs:77",
  "scripts/prepare-electron-vendor.mjs:174",
]);

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  generateAudit();
}

function generateAudit() {
  const previous = JSON.parse(fs.readFileSync(auditPath, "utf8"));
  const candidates = replayBaselineCandidates(root, previous.baselineRevision);
  const priorEntries = new Map(previous.entries.map((entry) => [candidateKey(entry), entry]));
  const mappingCounts = new Map();
  const entries = candidates.map((candidate) => {
    const classified = classifyReviewedCandidate(candidate, priorEntries);
    mappingCounts.set(classified.mapping, (mappingCounts.get(classified.mapping) ?? 0) + 1);
    return {
      ...candidate,
      disposition: classified.disposition,
      ...(classified.reason ? { reason: classified.reason } : {}),
    };
  });
  const audit = {
    version: 2,
    baselineRevision: previous.baselineRevision,
    candidateCount: candidates.length,
    candidateSha256: sha256(candidates),
    classificationSha256: classificationDigest(entries),
    entries,
  };
  fs.writeFileSync(auditPath, `${JSON.stringify(audit, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify(Object.fromEntries(mappingCounts), null, 2)}\n`);
}

export function classifyReviewedCandidate(candidate, priorEntries = new Map()) {
  const structuralBestEffortReason = STRUCTURAL_BEST_EFFORT.get(
    `${candidate.path}:${candidate.line}`,
  );
  if (structuralBestEffortReason) {
    return {
      disposition: "best-effort-diagnostic-only",
      mapping: "override-structural-best-effort",
      reason: structuralBestEffortReason,
    };
  }
  if (STRUCTURAL_USER_VISIBLE.has(`${candidate.path}:${candidate.line}`)) {
    return { disposition: "user-visible", mapping: "override-structural-user-visible" };
  }
  if (STRUCTURAL_STATUS_VISIBLE.has(`${candidate.path}:${candidate.line}`)) {
    return { disposition: "status-visible", mapping: "override-structural-status-visible" };
  }
  if (candidate.path === "apps/desktop/src/features/side-panel/panel-width.ts") {
    return {
      disposition: "best-effort-diagnostic-only",
      mapping: "override-panel-width",
      reason: "Local side-panel width persistence is optional UI preference state; a durable sanitized warning records failure while the visible panel keeps its safe fallback width.",
    };
  }
  if (candidate.path === "scripts/prepare-electron-vendor.mjs" && candidate.line === 208) {
    return {
      disposition: "best-effort-diagnostic-only",
      mapping: "override-vendor-rollback",
      reason: "Rollback restoration cannot replace the authoritative vendor activation failure; only static operation and code metadata may reach stderr.",
    };
  }
  if (candidate.path === "apps/desktop/src/features/settings/DataMigrationSettings.tsx"
    && candidate.line === 60) {
    return { disposition: "user-visible", mapping: "override-data-migration" };
  }
  const prior = priorEntries.get(candidateKey(candidate));
  if (prior) return fromPrior(prior, "exact");
  const historicalPath = Object.entries(ERROR_SURFACE_BASELINE_PATH_RENAMES)
    .find(([, currentPath]) => currentPath === candidate.path)?.[0];
  if (historicalPath) {
    const historical = priorEntries.get(candidateKey({ ...candidate, path: historicalPath }));
    if (historical) return fromPrior(historical, "renamed-path");
  }
  throw new Error(`Unreviewed error-surface candidate: ${candidateKey(candidate)}`);
}

function fromPrior(entry, mapping) {
  return {
    disposition: entry.disposition,
    mapping,
    ...(entry.reason ? { reason: entry.reason } : {}),
  };
}

function candidateKey(candidate) {
  return `${candidate.path}:${candidate.line}:${candidate.construct}:${candidate.ruleId}`;
}

function sha256(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function classificationDigest(values) {
  return sha256(values.map(({
    path: candidatePath,
    line,
    construct,
    operation,
    ruleId,
    disposition,
    reason,
    sourceSha256,
  }) => ({
    path: candidatePath,
    line,
    construct,
    operation,
    ruleId,
    disposition,
    reason: reason ?? null,
    sourceSha256,
  })));
}
