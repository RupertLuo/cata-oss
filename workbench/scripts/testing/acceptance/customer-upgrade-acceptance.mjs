#!/usr/bin/env node

// Boundary: low-cost Workbench customer-upgrade acceptance gate. It composes the direct storage,
// Renderer, Local API, conversation, meeting, and automation recovery proofs without GUI, network,
// model calls, packaged assets, or the private Agent Runtime repository.

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const vitest = path.join(repositoryRoot, "apps", "desktop", "node_modules", "vitest", "vitest.mjs");

export const CUSTOMER_UPGRADE_ACCEPTANCE_CHECKS = Object.freeze([
  nodeTest("storage-relocation", [
    "apps/desktop/electron/data-root-relocation-executor.test.mjs",
    "apps/desktop/electron/migration/customer-reconciliation.test.mjs",
  ]),
  {
    id: "renderer-history-and-business-ready",
    command: process.execPath,
    args: [
      vitest,
      "run",
      "src/state/commands/RuntimeCommands.pagination.test.ts",
      "src/local-backend/local-api-ipc-adapter.test.ts",
      "src/app/session/connect-local-backend.test.ts",
      "src/features/workspace/thread-read-state.test.ts",
      "src/features/workspace/project-pin-settings.test.ts",
      "src/features/workspace/project-collapse-settings.test.ts",
      "src/features/workspace/groups/group-preferences.test.ts",
      "src/features/workspace/navigation-order.test.ts",
    ],
    cwd: path.join(repositoryRoot, "apps", "desktop"),
  },
  cargoTest(
    "event-replay-ack",
    "catalyst-local-api",
    "subscription_ack_follows_replay_and_binds_service_identity",
    ["--lib"],
  ),
  cargoTest(
    "conversation-continue",
    "catalyst-core-service",
    "turn_start_loads_a_restored_thread_once_per_runtime",
    ["--test", "runtime"],
  ),
  cargoTest(
    "account-outage-boundary",
    "catalyst-core-service",
    "authentication_service_outage_blocks_startup_instead_of_becoming_signed_out",
    ["--lib"],
  ),
  cargoTest(
    "account-lkg-degraded-boundary",
    "catalyst-core-service",
    "outage_with_active_lkg_starts_degraded_without_overwriting_projection",
    ["--lib"],
  ),
  cargoTest(
    "account-thread-artifact-owner",
    "catalyst-core-service",
    "runtime_threads_are_isolated_across_account_a_b_a_and_guessed_ids_are_not_forwarded",
    ["--test", "command_port"],
  ),
  cargoTest(
    "account-project-task-owner",
    "catalyst-core-service",
    "project_task_file_and_placement_membership_follow_account_a_b_a",
    ["--test", "workspace_command_port"],
  ),
  cargoTest(
    "meeting-job-recovery",
    "catalyst-core-service",
    "restart_interrupts_the_exact_persisted_job_without_creating_another",
    ["--test", "meeting_recovery"],
  ),
  cargoTest(
    "meeting-live-recovery-order",
    "catalyst-core-service",
    "runtime_recovery_processes_publications_before_landed_live_recordings",
    ["--test", "meeting_recovery"],
  ),
  cargoTest(
    "automation-run-recovery",
    "catalyst-core-service",
    "restart_reconciles_authoritative_native_turn_without_replaying_start",
    ["--test", "automations"],
  ),
]);

function nodeTest(id, files) {
  return {
    id,
    command: process.execPath,
    args: ["--test", ...files],
    cwd: repositoryRoot,
  };
}

function cargoTest(id, packageName, filter, target = []) {
  return {
    id,
    command: "cargo",
    args: ["test", "--locked", "-p", packageName, ...target, filter],
    cwd: repositoryRoot,
    expectedPassedTests: 1,
  };
}

export function runCustomerUpgradeAcceptance({
  checks = CUSTOMER_UPGRADE_ACCEPTANCE_CHECKS,
  environment = process.env,
  run = spawnSync,
} = {}) {
  const results = [];
  for (const check of checks) {
    const startedAt = performance.now();
    process.stderr.write(`[customer-upgrade] ${check.id}\n`);
    const captureTestSummary = Number.isSafeInteger(check.expectedPassedTests);
    const options = {
      cwd: check.cwd,
      env: sanitizedEnvironment(environment),
      stdio: captureTestSummary ? ["ignore", "pipe", "pipe"] : "inherit",
      ...(captureTestSummary ? { encoding: "utf8" } : {}),
    };
    const result = run(check.command, check.args, options);
    if (captureTestSummary) {
      if (result.stdout) process.stdout.write(result.stdout);
      if (result.stderr) process.stderr.write(result.stderr);
    }
    const passedCount = captureTestSummary ? cargoPassedTestCount(result.stdout) : null;
    const passed = result.status === 0 && (
      !captureTestSummary || passedCount === check.expectedPassedTests
    );
    if (result.status === 0 && captureTestSummary && !passed) {
      process.stderr.write(
        `[customer-upgrade] ${check.id} expected ${check.expectedPassedTests} passed test, got ${passedCount ?? "an unreadable test summary"}\n`,
      );
    }
    results.push({
      id: check.id,
      durationMs: Math.round(performance.now() - startedAt),
      status: passed ? "passed" : "failed",
    });
    if (!passed) break;
  }
  const report = {
    schemaVersion: 1,
    status: results.length === checks.length && results.every((result) => result.status === "passed")
      ? "passed"
      : "failed",
    checks: results,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report;
}

function cargoPassedTestCount(output) {
  const counts = [...String(output ?? "").matchAll(/test result: ok\.\s+(\d+) passed;/gu)]
    .map((match) => Number(match[1]));
  return counts.length === 1 ? counts[0] : null;
}

function sanitizedEnvironment(environment) {
  const clean = { ...environment };
  for (const name of [
    "CATALYST_TEST_ACCOUNT_EMAIL",
    "CATALYST_TEST_ACCOUNT_PASSWORD",
    "CATALYST_E2E_ACCOUNT_EMAIL",
    "CATALYST_E2E_ACCOUNT_PASSWORD",
    "CATALYST_RELEASE_TOKEN",
    "GH_TOKEN",
    "GITHUB_TOKEN",
  ]) delete clean[name];
  return clean;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = runCustomerUpgradeAcceptance();
  if (report.status !== "passed") process.exitCode = 1;
}
